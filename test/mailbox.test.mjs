import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, rmSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inbox, isSafeMailBodyFile, post, readVerifiedMessageBody, receive } from '../skills/agent-coop/scripts/mailbox.mjs';

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mail-test-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  return dir;
}
const ask = {id:'q',topic:'design',kind:'question',from:'claude',to:'grok',text:'Use the new parser?'};
const answer = {id:'a',topic:'design',kind:'answer',from:'grok',to:'claude',text:'Yes. Fixture passes.'};
const close = {id:'d',topic:'design',kind:'decision',from:'claude',text:'Use the new parser after the fixture passed.'};
test('idempotent delivery, cursor isolation and a bounded decision record', t => {
  const dir = sandbox(t);
  assert.throws(() => post(dir, answer));
  assert.equal(post(dir, ask).seq, post(dir, ask).seq);
  assert.throws(() => post(dir, {...ask, text:'Different'}));
  assert.throws(() => post(dir, close));
  assert.equal(inbox(dir,'other').events.length, 0);
  assert.equal(inbox(dir,'grok').events[0].text, ask.text);
  post(dir,answer);
  assert.throws(() => post(dir,{...answer,id:'a2'}));
  post(dir,close);
  assert.throws(() => post(dir,{...ask,id:'q2'}));
  assert.deepEqual(inbox(dir,'claude',1).events.map(x=>x.kind),['answer','decision']);
  assert.equal(inbox(dir,'claude',3).events.length,0);
});
test('capacity expires, shares one bucket across sessions and drops extra fields', t => {
  const dir = sandbox(t);
  const a = {id:'1',topic:'budget',from:'a',kind:'capacity',pool:'shared',band:'limited',ttlSec:60};
  post(dir,{...a,unwanted:'must-not-persist'},1000);
  assert.throws(()=>post(dir,{...a,text:'avoid raw numbers'}));
  post(dir,{...a,id:'2',from:'b',band:'available'},2000);
  assert.deepEqual(inbox(dir,'c',0,3000).capacity,[{pool:'shared',band:'available',seq:2}]);
  assert.equal(inbox(dir,'c',2,62000).capacity[0].band,'unknown');
  assert.ok(!readFileSync(join(dir,'mail.jsonl'),'utf8').includes('must-not-persist'));
});
test('a waiting reader wakes on a targeted event and does not send an acknowledgement', async t => {
  const dir = sandbox(t);
  const pending = receive(dir,'grok',0,5);
  setTimeout(()=>post(dir,ask),40);
  assert.equal((await pending).events[0].id, 'q');
  assert.equal(inbox(dir,'claude').cursor,1);
});

test('regression: receive and inbox verify file-backed mailbox bodies and fail closed on tampering, deletion, or unpaired metadata', async t => {
  const dir = sandbox(t);
  const posted = post(dir, {
    id: 'msg-verified',
    topic: 'integrity',
    from: 'claude',
    to: 'grok',
    kind: 'question',
    body: '# Full Question\n\nVerified payload body.\n',
  });
  const got = await receive(dir, 'grok', 0, 0);
  assert.equal(got.events.length, 1);
  assert.equal(got.events[0].bodyPath, join(dir, 'messages', 'msg-verified.md'));
  const readBack = readVerifiedMessageBody(dir, got.events[0]);
  assert.match(readBack.body, /Verified payload body/);

  // Tampering with messages/msg-verified.md must fail closed on receive() and inbox().
  const bodyFilePath = join(dir, 'messages', 'msg-verified.md');
  const origBody = readFileSync(bodyFilePath, 'utf8');
  writeFileSync(bodyFilePath, 'TAMPERED MAIL BODY\n', 'utf8');
  await assert.rejects(() => receive(dir, 'grok', 0, 0), /ARTIFACT_INTEGRITY_ERROR/);
  assert.throws(() => inbox(dir, 'grok', 0), /ARTIFACT_INTEGRITY_ERROR/);

  // Deleting messages/msg-verified.md must also fail closed.
  unlinkSync(bodyFilePath);
  await assert.rejects(() => receive(dir, 'grok', 0, 0), /ARTIFACT_INTEGRITY_ERROR/);

  // Restoring the original body restores verified reads.
  writeFileSync(bodyFilePath, origBody, 'utf8');
  assert.equal((await receive(dir, 'grok', 0, 0)).events[0].id, 'msg-verified');

  // Malformed raw UTF-8 bytes that decode to the same U+FFFD replacement char MUST fail raw-Buffer digest check.
  const fffdRow = post(dir, {
    id: 'msg-fffd',
    topic: 'utf8-bytes',
    from: 'claude',
    to: 'grok',
    kind: 'status',
    body: 'Marker \uFFFD end',
  });
  const fffdPath = join(dir, fffdRow.bodyFile);
  assert.equal(readVerifiedMessageBody(dir, fffdRow).body, 'Marker \uFFFD end\n');
  // Replace UTF-8 EF BF BD with invalid single byte 0xFF (which decodes to U+FFFD in UTF-8 string decoding!).
  writeFileSync(fffdPath, Buffer.concat([Buffer.from('Marker ', 'utf8'), Buffer.from([0xff]), Buffer.from(' end\n', 'utf8')]));
  assert.throws(() => readVerifiedMessageBody(dir, fffdRow), /ARTIFACT_INTEGRITY_ERROR/);
  await assert.rejects(() => receive(dir, 'grok', 0, 0), /ARTIFACT_INTEGRITY_ERROR/);
  // Clean up tampered body before subsequent unpaired metadata test.
  writeFileSync(fffdPath, Buffer.from('Marker \uFFFD end\n', 'utf8'));

  // Boundary check on shared 80-char message stem validator: 80 chars accepted, 81 chars rejected.
  const stem80 = 'm'.repeat(80);
  const stem81 = 'm'.repeat(81);
  assert.equal(isSafeMailBodyFile(`messages/${stem80}.md`), true);
  assert.equal(isSafeMailBodyFile(`messages/${stem81}.md`), false);
  const row80 = post(dir, {
    id: stem80,
    topic: 'stem-boundary',
    from: 'claude',
    to: 'grok',
    kind: 'status',
    body: 'Boundary 80 body',
  });
  assert.equal(readVerifiedMessageBody(dir, row80).body, 'Boundary 80 body\n');
  const body81 = 'Boundary 81 body\n';
  writeFileSync(join(dir, 'messages', `${stem81}.md`), body81, 'utf8');
  const sha81 = createHash('sha256').update(body81, 'utf8').digest('hex');
  assert.throws(
    () => readVerifiedMessageBody(dir, { id: 'over', bodyFile: `messages/${stem81}.md`, bodySha256: sha81 }),
    /ARTIFACT_INTEGRITY_ERROR/,
  );

  // Unpaired bodyFile without bodySha256 fails closed.
  appendFileSync(
    join(dir, 'mail.jsonl'),
    JSON.stringify({
      id: 'msg-unpaired', topic: 'integrity2', from: 'claude', to: 'grok', kind: 'status',
      text: 'bad [file: messages/msg-verified.md]', bodyFile: 'messages/msg-verified.md', seq: 3, at: Date.now(),
    }) + '\n',
  );
  await assert.rejects(() => receive(dir, 'grok', 0, 0), /ARTIFACT_INTEGRITY_ERROR/);
});
