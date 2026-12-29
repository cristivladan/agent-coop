import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { canDeliver, decide, DEFAULTS, INLINE_MAX_ITEM_BYTES, INLINE_MAX_TOTAL_BYTES, message, MIN_SYNC_INTERVAL_SEC, pending, prKey, resolveIntervalSec } from '../skills/agent-coop/scripts/coop-wake.mjs';

const now = Date.parse('2026-12-19T08:00:00Z');
const at = (min) => new Date(now - min * 60_000).toISOString();
const mail = (id, toAgent, min, mode = 'plan', fromAgent = 'codex') => ({ id, toAgent, fromAgent, mode, goal: 'x', createdAt: at(min) });
const board = (handoffs = [], events = [], locks = []) => ({ handoffs, events, locks });
const target = { name: 'ag', agents: ['antigravity', 'antigravity-architect'], via: 'command', command: ['x'], architect: true };
const prs = [{ number: 1, headRefOid: 'a'.repeat(40) }, { number: 2, headRefOid: 'b'.repeat(40) }];
const ask = (over) => decide({ target, board: board(), prs: [], global: null, memory: null, now, ...over });

test('an idle LLM with an unread handoff is woken, a quiet board wakes nobody', () => {
  assert.equal(ask({}).action, 'none');
  const r = ask({ board: board([mail('m1', 'antigravity-architect', 30)]) });
  assert.equal(r.action, 'send');
  assert.deepEqual(r.mail.map((m) => m.id), ['m1']);
});

test('acting on the board counts as reading, being written to does not', () => {
  const list = [mail('old', 'antigravity', 60), mail('new', 'antigravity', 20)];
  const acted = [{ ts: at(40), type: 'claim_acquired', agent: 'antigravity' }];
  assert.deepEqual(pending(board(list, acted), target.agents, now).map((m) => m.id), ['new']);
  const addressed = [{ ts: at(1), type: 'handoff_written', fromAgent: 'codex', toAgent: 'antigravity' }];
  assert.equal(pending(board(list, addressed), target.agents, now).length, 2);
});

test('acknowledgements, own notes and old notes wake nobody, so two LLMs cannot keep each other up', () => {
  const list = [mail('a', 'antigravity', 30, 'ack'), mail('s', 'antigravity', 30, 'status'),
    mail('own', 'antigravity', 30, 'plan', 'antigravity-architect'), mail('old', 'antigravity', DEFAULTS.maxAgeHours * 60 + 5)];
  assert.equal(ask({ board: board(list) }).action, 'none');
});

test('a working LLM is left alone', () => {
  const list = [mail('m', 'antigravity', 1)];
  assert.equal(ask({ board: board(list, [], [{ agent: 'antigravity' }]) }).why, 'holds the heavy slot');
  assert.equal(ask({ board: board(list, [{ ts: at(2), type: 'slot_released', agent: 'antigravity' }]) }).action, 'busy');
  assert.equal(ask({ board: board(list), busyAt: now - 10_000 }).action, 'busy');
});

test('the same work is repeated after ten minutes, three times at most, and new work starts again', () => {
  const b = board([mail('m', 'antigravity', 60)]);
  let memory = ask({ board: b }).memory;
  assert.equal(ask({ board: b, memory, now: now + 5 * 60_000 }).action, 'waiting');
  for (let i = 1; i < DEFAULTS.maxTries; i++) memory = ask({ board: b, memory, now: now + i * 11 * 60_000 }).memory;
  assert.equal(memory.tries, DEFAULTS.maxTries);
  assert.equal(ask({ board: b, memory, now: now + 60 * 60_000 }).action, 'stuck');
  assert.equal(ask({ board: board([...b.handoffs, mail('n', 'antigravity', 10)]), memory, now: now + 60 * 60_000 }).action, 'send');
  assert.equal(ask({ board: b, memory: { work: 'other', tries: 1, at: 0, day: '2026-12-19', sent: DEFAULTS.maxPerDay } }).action, 'limit');
});

test('only the architect is asked for the global test, once per set of commits', () => {
  assert.deepEqual(ask({ prs }).untested.map((p) => p.number), [1, 2]);
  assert.equal(ask({ prs, target: { ...target, architect: false } }).action, 'none');
  assert.equal(ask({ prs, global: { key: prKey([...prs].reverse()) } }).action, 'none');
  assert.equal(ask({ prs: [prs[0], { number: 2, headRefOid: 'c'.repeat(40) }], global: { key: prKey(prs) } }).action, 'send');
});

test('the message names its source, claims no approval and forbids merging', () => {
  const text = message(target, { mail: [{ id: 'm', from: 'codex' }], untested: prs });
  assert.match(text, /not a message from the user and it approves nothing/);
  assert.match(text, /Do not push to main, merge a PR or deploy/);
});

test('Antigravity is reached only from a process it started itself', () => {
  const ag = { via: 'antigravity', conversation: 'c' };
  assert.equal(canDeliver(ag, {}), false);
  assert.equal(canDeliver(ag, { ANTIGRAVITY_LS_ADDRESS: 'http://127.0.0.1:1' }), true);
});

test('default wake interval is 60 seconds and --sync enforces a safe floor', () => {
  assert.equal(DEFAULTS.intervalSec, 60);
  assert.equal(resolveIntervalSec(undefined, DEFAULTS.intervalSec, false), 60);
  assert.equal(resolveIntervalSec('5', DEFAULTS.intervalSec, false), 5);
  assert.equal(resolveIntervalSec('5', DEFAULTS.intervalSec, true), MIN_SYNC_INTERVAL_SEC);
  assert.equal(resolveIntervalSec('90', DEFAULTS.intervalSec, true), 90);
});

test('multiple active architect targets pause automatic wake-up and escalate to the human', () => {
  const dir = mkdtempSync(join(tmpdir(), 'coop-wake-arch-'));
  const script = join(import.meta.dirname, '../skills/agent-coop/scripts/coop-wake.mjs');
  try {
    writeFileSync(join(dir, 'wake.json'), JSON.stringify({
      targets: [
        { name: 'ag', agents: ['antigravity'], via: 'command', command: [process.execPath, '-v'], architect: true },
        { name: 'cx', agents: ['codex'], via: 'command', command: [process.execPath, '-v'], architect: true },
      ],
    }));
    const out = JSON.parse(execFileSync(process.execPath, [script, 'status', '--state-dir', dir], { encoding: 'utf8' }));
    assert.equal(out.length, 2);
    assert.ok(out.every((r) => r.action === 'needs_human' && /human must decide/.test(r.why)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the command line delivers once, remembers it, and wait returns when a handoff arrives', () => {
  const dir = mkdtempSync(join(tmpdir(), 'coop-wake-'));
  const script = join(import.meta.dirname, '../skills/agent-coop/scripts/coop-wake.mjs');
  const cli = (...args) => execFileSync(process.execPath, [script, ...args, '--state-dir', dir], { encoding: 'utf8' });
  try {
    mkdirSync(join(dir, 'handoffs'));
    const out = join(dir, 'delivered.txt');
    writeFileSync(join(dir, 'wake.json'), JSON.stringify({ targets: [{ name: 't', agents: ['t'], via: 'command',
      command: [process.execPath, '-e', 'require("fs").appendFileSync(process.argv[1],process.argv[2]+"\\n--\\n")', out, '{message}'] }] }));
    writeFileSync(join(dir, 'handoffs', 'h.json'), JSON.stringify({ id: 'h', toAgent: 't', fromAgent: 'x', mode: 'plan', createdAt: new Date(Date.now() - 1000).toISOString() }));
    assert.match(cli('serve', '--once', '--dry-run'), /"action":"send"/);
    const config = JSON.parse(readFileSync(join(dir, 'wake.json'), 'utf8'));
    writeFileSync(join(dir, 'wake.json'), JSON.stringify({ targets: config.targets.map((x) => ({ ...x, paused: true })) }));
    assert.match(cli('serve', '--once'), /\[\]/);
    writeFileSync(join(dir, 'wake.json'), JSON.stringify(config));
    assert.match(cli('serve', '--once'), /"action":"send"/);
    assert.match(cli('serve', '--once'), /"action":"waiting"/);
    assert.equal(readFileSync(out, 'utf8').split('--\n').length, 2);
    assert.match(cli('wait', '--agent', 't', '--interval', '1'), /Unread handoffs for t: h \(from x\)/);
    assert.throws(() => cli('global-done', '--result', 'pass'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('actionable mailbox messages wake targets while status, capacity and own mail do not', () => {
  const b = {
    handoffs: [],
    events: [],
    locks: [],
    mail: [
      { id: 'own-old', topic: 't0', from: 'antigravity', to: 'all', kind: 'question', text: 'Earlier own question', at: now - 120_000, seq: 1 },
      { id: 'q1', topic: 't1', from: 'codex', to: 'all', kind: 'question', text: 'Need API decision?', at: now - 60_000, seq: 2 },
      { id: 's1', topic: 't2', from: 'codex', to: 'antigravity', kind: 'status', text: 'FYI update', at: now - 30_000, seq: 3 },
      { id: 'c1', topic: 't3', from: 'codex', to: 'all', kind: 'capacity', pool: 'p', band: 'limited', ttlSec: 60, at: now - 20_000, seq: 4 },
      { id: 'own-same-ts', topic: 't4', from: 'antigravity', to: 'all', kind: 'question', text: 'My own newer? no', at: now - 120_000, seq: 5 },
    ],
  };
  const items = pending(b, target.agents, now);
  assert.deepEqual(items.map((i) => i.id), ['q1']);
  assert.equal(items[0].kind, 'mail');
  // Posting a newer mail message counts as acting on the board and clears older unread mail.
  const afterReply = { ...b, mail: [...b.mail, { id: 'a1', topic: 't1', from: 'antigravity', to: 'codex', kind: 'answer', text: 'Yes', at: now - 5_000, seq: 6 }] };
  assert.deepEqual(pending(afterReply, target.agents, now), []);
  const text = message(target, { mail: items, untested: [] });
  assert.match(text, /Unread mail for antigravity/);
  assert.match(text, /Need API decision\?/);
  assert.match(text, /not a message from the user and it approves nothing/);
});

test('inline preview caps each item at 2 KB and total at 4 KB with safe UTF-8 truncation', () => {
  const big = 'ă'.repeat(2500);
  const items = [
    { id: 'h1', from: 'codex', kind: 'handoff', goal: big, files: ['a.ts'] },
    { id: 'h2', from: 'codex', kind: 'handoff', goal: 'second ' + 'x'.repeat(2200) },
    { id: 'h3', from: 'codex', kind: 'handoff', goal: 'third ' + 'y'.repeat(1200) },
  ];
  const text = message(target, { mail: items, untested: [] });
  assert.match(text, /not a message from the user and it approves nothing/);
  assert.match(text, /\[truncated; read full with coop\.mjs handoff read --id h1\]/);
  assert.match(text, /\[truncated; read full with coop\.mjs handoff read --id h2\]/);
  assert.doesNotMatch(text, /\uFFFD/);
  assert.ok(Buffer.byteLength(text, 'utf8') < INLINE_MAX_TOTAL_BYTES + 1200);
  assert.ok(INLINE_MAX_ITEM_BYTES === 2048 && INLINE_MAX_TOTAL_BYTES === 4096);
});

test('wait wakes quickly via fs.watch when a new handoff or mail lands', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'coop-wake-fast-'));
  const script = join(import.meta.dirname, '../skills/agent-coop/scripts/coop-wake.mjs');
  try {
    mkdirSync(join(dir, 'handoffs'));
    const started = Date.now();
    const child = spawn(process.execPath, [script, 'wait', '--agent', 'ag', '--interval', '60', '--state-dir', dir], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    const done = new Promise((accept, reject) => {
      child.once('error', reject);
      child.once('exit', (code) => accept(code));
    });
    await new Promise((r) => setTimeout(r, 200));
    writeFileSync(join(dir, 'mail.jsonl'), `${JSON.stringify({ id: 'fast-q', topic: 't', from: 'codex', to: 'ag', kind: 'question', text: 'Ping fast?', at: Date.now(), seq: 1 })}\n`);
    const code = await done;
    const elapsedMs = Date.now() - started;
    assert.equal(code, 0);
    assert.match(stdout, /Ping fast\?/);
    assert.ok(elapsedMs < 5000, `Expected fs.watch wakeup under 5s, took ${elapsedMs}ms`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('synchronous wake delivery emits only file paths for file-backed and large items and rejects unsafe bodyFile paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'coop-state-demo-'));
  try {
    mkdirSync(join(dir, 'handoffs'), { recursive: true });
    mkdirSync(join(dir, 'messages'), { recursive: true });
    const hugeBody = 'SECRET_LARGE_BODY_MARKER ' + 'detail '.repeat(120);
    const hBody = `${hugeBody}\n`;
    const mBody = `${hugeBody}\n`;
    writeFileSync(join(dir, 'handoffs', 'h-file.md'), hBody, 'utf8');
    writeFileSync(join(dir, 'messages', 'm-file.md'), mBody, 'utf8');
    const hSha = createHash('sha256').update(hBody, 'utf8').digest('hex');
    const mSha = createHash('sha256').update(mBody, 'utf8').digest('hex');
    const stem80 = 'm'.repeat(80);
    const stem81 = 'm'.repeat(81);
    writeFileSync(join(dir, 'messages', `${stem80}.md`), mBody, 'utf8');
    writeFileSync(join(dir, 'messages', `${stem81}.md`), mBody, 'utf8');
    const items = [
      { id: 'h-file', from: 'codex', kind: 'handoff', goal: hugeBody, bodyFile: 'handoffs/h-file.md', bodySha256: hSha },
      { id: 'm-file', from: 'claude', kind: 'mail', mailKind: 'question', text: hugeBody, bodyFile: 'messages/m-file.md', bodySha256: mSha },
      { id: 'm-stem-80', from: 'claude', kind: 'mail', mailKind: 'question', text: 'stem 80', bodyFile: `messages/${stem80}.md`, bodySha256: mSha },
      { id: 'm-stem-81', from: 'claude', kind: 'mail', mailKind: 'question', text: 'STEM_81_MUST_FAIL', bodyFile: `messages/${stem81}.md`, bodySha256: mSha },
      { id: 'h-large-inline', from: 'grok', kind: 'handoff', goal: hugeBody },
      { id: 'h-short', from: 'codex', kind: 'handoff', goal: 'Short ping' },
      { id: 'h-evil', from: 'codex', kind: 'handoff', goal: 'EVIL_INLINE_MUST_NOT_FALLTHROUGH', bodyFile: '../../.env', bodySha256: hSha },
      { id: 'm-digest-only', from: 'codex', kind: 'mail', mailKind: 'question', text: 'DIGEST_ONLY_MUST_NOT_FALLTHROUGH', bodySha256: mSha },
      { id: 'm-no-sha', from: 'codex', kind: 'mail', mailKind: 'question', text: 'UNPAIRED_MUST_NOT_FALLTHROUGH', bodyFile: 'messages/m-file.md' },
      { id: 'm-cross-dir', from: 'codex', kind: 'mail', mailKind: 'question', text: 'CROSS_DIR_MAIL_MUST_FAIL', bodyFile: 'handoffs/h-file.md', bodySha256: hSha },
      { id: 'h-cross-dir', from: 'codex', kind: 'handoff', goal: 'CROSS_DIR_HANDOFF_MUST_FAIL', bodyFile: 'messages/m-file.md', bodySha256: mSha },
    ];
    const text = message(target, { mail: items, untested: [] }, { stateDir: dir });
    assert.ok(text.includes(join(dir, 'handoffs', 'h-file.md')), 'file-backed handoff must include exact file path');
    assert.ok(text.includes(join(dir, 'messages', 'm-file.md')), 'file-backed mail must include exact file path');
    assert.ok(text.includes(join(dir, 'messages', `${stem80}.md`)), '80-char mail stem must match mailbox.mjs and be accepted');
    assert.equal(text.includes(`read file ${join(dir, 'messages', `${stem81}.md`)}`), false, '81-char mail stem must be rejected by shared mailbox validator');
    assert.doesNotMatch(text, /STEM_81_MUST_FAIL/);
    assert.match(text, /m-stem-81[\s\S]*ARTIFACT_INTEGRITY_ERROR/);
    assert.ok(text.includes(join(dir, 'handoffs', 'h-large-inline.json')), 'large inline handoff must point to its JSON file');
    assert.doesNotMatch(text, /SECRET_LARGE_BODY_MARKER/, 'large/file-backed bodies must not be inlined in synchronous wake delivery');
    assert.match(text, /Short ping/, 'short messages remain concise inline');
    assert.doesNotMatch(text, /\.env/, 'unsafe traversal bodyFile must never be emitted as a path');
    assert.doesNotMatch(text, /EVIL_INLINE_MUST_NOT_FALLTHROUGH/, 'malformed bodyFile must fail closed with no inline fallthrough');
    assert.doesNotMatch(text, /DIGEST_ONLY_MUST_NOT_FALLTHROUGH/, 'digest-only metadata must fail closed with no inline fallthrough');
    assert.doesNotMatch(text, /UNPAIRED_MUST_NOT_FALLTHROUGH/, 'unpaired bodyFile without digest must fail closed with no inline fallthrough');
    assert.doesNotMatch(text, /CROSS_DIR_MAIL_MUST_FAIL/, 'cross-directory mail bodyFile must fail closed with no inline fallthrough');
    assert.doesNotMatch(text, /CROSS_DIR_HANDOFF_MUST_FAIL/, 'cross-directory handoff bodyFile must fail closed with no inline fallthrough');
    assert.match(text, /h-evil[\s\S]*ARTIFACT_INTEGRITY_ERROR/);
    assert.match(text, /m-digest-only[\s\S]*ARTIFACT_INTEGRITY_ERROR/);
    assert.match(text, /m-no-sha[\s\S]*ARTIFACT_INTEGRITY_ERROR/);
    assert.match(text, /m-cross-dir[\s\S]*ARTIFACT_INTEGRITY_ERROR: bodyFile must stay under messages\//);
    assert.match(text, /h-cross-dir[\s\S]*ARTIFACT_INTEGRITY_ERROR: bodyFile must stay under handoffs\//);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('regression: wake message verifies on-disk raw-byte digests and fails closed when tampered, malformed UTF-8, missing, or stateDir does not exist', async () => {
  const { post } = await import('../skills/agent-coop/scripts/mailbox.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'wake-integrity-'));
  try {
    const now = Date.now();
    const row = post(dir, {
      id: 'mail-wake-1',
      topic: 'arch',
      from: 'codex',
      to: 'claude',
      kind: 'question',
      body: 'TRUSTED_MAIL_BODY \uFFFD ' + 'x'.repeat(600),
    }, now);
    const board = { handoffs: [], events: [], locks: [], mail: [row] };
    const mailItems = pending(board, ['claude'], now + 1000, { ...DEFAULTS, quietSec: 0 });
    assert.equal(mailItems.length, 1);
    assert.equal(mailItems[0].bodySha256, row.bodySha256);

    const bodyPath = join(dir, 'messages', 'mail-wake-1.md');
    const okNotice = message(target, { mail: mailItems, untested: [] }, { stateDir: dir });
    assert.ok(okNotice.includes(bodyPath), 'verified mailbox body path should be emitted');
    assert.doesNotMatch(okNotice, /TRUSTED_MAIL_BODY/);

    // Invalid raw UTF-8 byte 0xFF that decodes to U+FFFD MUST fail raw-Buffer SHA-256 verification.
    writeFileSync(
      bodyPath,
      Buffer.concat([Buffer.from('TRUSTED_MAIL_BODY ', 'utf8'), Buffer.from([0xff]), Buffer.from(' ' + 'x'.repeat(600) + '\n', 'utf8')]),
    );
    const badUtf8Notice = message(target, { mail: mailItems, untested: [] }, { stateDir: dir });
    assert.match(badUtf8Notice, /ARTIFACT_INTEGRITY_ERROR: body digest mismatch/);
    assert.equal(badUtf8Notice.includes(`read file ${bodyPath}`), false);

    // Tamper with the on-disk message body -> wake notice must NOT direct recipient to tampered file.
    writeFileSync(bodyPath, 'TAMPERED_PAYLOAD\n', 'utf8');
    const tamperedNotice = message(target, { mail: mailItems, untested: [] }, { stateDir: dir });
    assert.match(tamperedNotice, /ARTIFACT_INTEGRITY_ERROR/);
    assert.equal(tamperedNotice.includes(`read file ${bodyPath}`), false);

    // Delete the on-disk message body -> wake notice must also fail closed.
    rmSync(bodyPath, { force: true });
    const missingNotice = message(target, { mail: mailItems, untested: [] }, { stateDir: dir });
    assert.match(missingNotice, /ARTIFACT_INTEGRITY_ERROR/);
    assert.equal(missingNotice.includes(`read file ${bodyPath}`), false);

    // Supplied-but-missing stateDir must ALSO fail closed (distinct from omitted stateDir).
    const missingDir = join(dir, 'non-existent-state-dir');
    const missingDirNotice = message(target, { mail: mailItems, untested: [] }, { stateDir: missingDir });
    assert.match(missingDirNotice, /ARTIFACT_INTEGRITY_ERROR: missing state directory/);
    assert.equal(missingDirNotice.includes(`read file ${join(missingDir, 'messages', 'mail-wake-1.md')}`), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
