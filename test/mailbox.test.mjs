import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inbox, post, receive } from '../skills/agent-coop/scripts/mailbox.mjs';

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
