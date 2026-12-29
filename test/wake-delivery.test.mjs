import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import * as wake from '../skills/agent-coop/scripts/coop-wake.mjs';
import { deliver } from '../skills/agent-coop/scripts/wake-adapters.mjs';
import { appendWakeJournal, commitWakeMemory, readWakeMemory, wakeHealth } from '../skills/agent-coop/scripts/wake-state.mjs';

const script = join(import.meta.dirname, '../skills/agent-coop/scripts/coop-wake.mjs');
const status = join(import.meta.dirname, '../skills/agent-coop/scripts/coop-status.mjs');
const target = { name: 'probe', agents: ['agent', 'alias'], via: 'codex', thread: 'test-thread' };
const options = { quietSec: 0, retryMin: 1, maxTries: 2 };
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'coop-delivery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  mkdirSync(join(dir, 'handoffs'));
  const put = (file, value) => writeFileSync(join(dir, file), typeof value === 'string' ? value : JSON.stringify(value));
  const configure = (targets = [target]) => put('wake.json', '\uFEFF' + JSON.stringify({ targets, options }));
  configure();
  const cli = (file, ...args) => execFileSync(process.execPath, [file, ...args, '--state-dir', dir], { encoding: 'utf8', stdio: 'pipe' });
  const handoff = (id, fields = {}) => put('handoffs/' + id + '.json', {
    id, fromAgent: 'sender', toAgent: 'agent', createdAt: new Date().toISOString(), mode: 'handoff', ...fields,
  });
  const sent = [];
  const step = async (send = async (_, text) => { sent.push(text); return { queued: true, resume: 'requested' }; }) =>
    (await wake.pass(dir, {}, { send })).report[0];
  return { dir, put, configure, cli, handoff, sent, step };
}

test('BOM-prefixed wake.json works in CLI, Markdown and HTML. Invalid or missing routes are visible', (t) => {
  const { dir, cli, put } = fixture(t);
  assert.equal(JSON.parse(cli(script, 'status', '--only', 'probe'))[0]?.target, 'probe');
  cli(status, 'serve', '--once');
  assert.match(readFileSync(join(dir, 'STATUS.html'), 'utf8'), /test-thread/);
  assert.match(cli(status, 'report'), /probe.*test-thread/);
  for (const [bad, why] of [['{ "secret-value"', /invalid JSON/i], [{ targets: [] }, /no (targets|routes)/i]]) {
    put('wake.json', bad);
    assert.throws(() => cli(script, 'status'), why);
    const md = cli(status, 'report');
    assert.match(md, why);
    assert.doesNotMatch(md, /secret-value/);
  }
  rmSync(join(dir, 'wake.json'));
  assert.throws(() => cli(script, 'status'), /wake.json.*missing/i);
});

test('collapsible wake section keeps the route count, config and latest confirmed receipt together', (t) => {
  const { dir, put, cli } = fixture(t);
  mkdirSync(join(dir, 'wake'));
  put('wake/probe.json', { lastReceipt: { id: 'probe-2', at: Date.now(), session: 'codex:test-thread' } });
  cli(status, 'serve', '--once');
  const html = readFileSync(join(dir, 'STATUS.html'), 'utf8');
  const section = html.match(/<details [^>]*data-section="targets"[^>]*>([\s\S]*?)<\/details>/)?.[1];
  assert.ok(section);
  assert.match(section, /id="count-targets"[^>]*>1<\/span>/);
  assert.match(section, /id="wake-config"[^>]*>wake\.json/);
  assert.match(section, /Last receipt .*probe-2/);
});

test('pinned worker refuses missing, duplicated, paused, redirected or expanded routes', (t) => {
  const { configure, cli } = fixture(t);
  const check = () => cli(script, 'status', '--only', 'probe', '--expect-agent', 'agent', '--expect-thread', 'test-thread');
  const route = { ...target, agents: ['agent'] };
  for (const targets of [[{ ...route, name: 'other' }], [route, { ...route, name: 'other' }],
    [{ ...route, paused: true }], [{ ...route, thread: 'wrong' }], [target], [{ ...route, via: 'command' }]]) {
    configure(targets);
    assert.throws(check, /wake.json|paused|route/i);
  }
  configure([route]);
  assert.match(check(), /probe/);
});

test('exit zero can mean queued with a failed resume, never proof of receipt', async () => {
  for (const warning of ['warning: failed to resume thread', 'Warning: thread resume failed']) {
    const result = await deliver(target, 'notice', { codexPath: process.execPath }, {
      runImpl: async () => ({ stdout: 'Queued message', stderr: warning }),
    });
    assert.equal(result.queued, true);
    assert.equal(result.resume, 'failed');
  }
});

test('a later message survives unrelated activity, each receipt is specific and durable across restarts', async (t) => {
  const { cli, handoff, put, sent, step, dir } = fixture(t);
  handoff('first', { createdAt: new Date(Date.now() - 2000).toISOString() });
  put('events.jsonl', JSON.stringify({ ts: new Date(Date.now() - 1000).toISOString(), agent: 'alias', type: 'claim_acquired' }));
  assert.deepEqual((await step()).mail, ['first']);
  const receipt = sent[0].match(/wake-ack-[a-f0-9]+/)[0];
  handoff('second');
  handoff(receipt, { mode: 'ack', fromAgent: 'alias', toAgent: 'sender' });
  handoff('ignore', { mode: 'status' });
  put('mail.jsonl', JSON.stringify({ id: 'quiet', kind: 'ack', from: 'sender', to: 'agent', at: Date.now() }));
  assert.deepEqual((await step()).mail, ['second']);
  assert.doesNotMatch(sent[1], /first/);
  assert.doesNotMatch(cli(status, 'report'), /Last receipt.*first/i);
  handoff(receipt, { mode: 'ack', fromAgent: 'agent', toAgent: 'sender' });
  await step();
  assert.match(cli(status, 'report'), /Last receipt.*first/i);
  rmSync(join(dir, 'handoffs', receipt + '.json'));
  assert.doesNotMatch(cli(script, 'status'), /"action": "send"/);
  assert.equal(sent.length, 2);
});

test('resume warning survives restart and cannot queue a duplicate, even after retry delay', async (t) => {
  const { step, handoff, cli, dir } = fixture(t);
  handoff('lost');
  const report = await step(async () => ({ queued: true, resume: 'failed' }));
  assert.equal(report.action, 'resume_failed');
  const file = join(dir, 'wake/probe.json');
  const memory = JSON.parse(readFileSync(file, 'utf8'));
  for (const entry of Object.values(memory.items)) entry.at -= 120000;
  writeFileSync(file, JSON.stringify(memory));
  assert.match(cli(script, 'status'), /resume_failed/);
  assert.match(cli(status, 'report'), /resume_failed.*lost|lost.*resume_failed/);
});

test('known pre-queue failures back off, stop at the retry limit and remain visible', async (t) => {
  const { dir, handoff, step, cli } = fixture(t);
  handoff('retry');
  let tries = 0;
  const fail = async () => { tries++; throw Object.assign(new Error('not installed'), { code: 'ENOENT' }); };
  await step(fail);
  await step(fail);
  assert.equal(tries, 1);
  const file = join(dir, 'wake/probe.json');
  const memory = JSON.parse(readFileSync(file, 'utf8'));
  for (const entry of Object.values(memory.items)) entry.at -= 120000;
  writeFileSync(file, JSON.stringify(memory));
  await step(fail);
  await step(fail);
  assert.equal(tries, 2);
  assert.match(cli(script, 'status'), /stuck/);
});

test('only one live worker owns a route and a dead worker cannot block restart', async (t) => {
  const { dir, cli } = fixture(t);
  const child = spawn(process.execPath, [script, 'serve', '--only', 'probe', '--state-dir', dir], { windowsHide: true });
  const done = once(child, 'exit');
  try {
    await once(child.stdout, 'data');
    assert.throws(() => cli(script, 'serve', '--once', '--only', 'probe'), /already running/);
    assert.match(cli(status, 'report'), /Running/);
  } finally { child.kill(); await done; }
  cli(script, 'serve', '--once', '--only', 'probe');
  assert.ok(existsSync(join(dir, 'wake')));
});

test('direct-only cutover excludes old handoffs and broadcasts, but preserves new direct mail', async (t) => {
  const { configure, handoff, put, step } = fixture(t);
  const since = new Date(Date.now() - 15000).toISOString();
  configure([{ ...target, since, directOnly: true }]);
  handoff('old', { createdAt: since });
  handoff('new', { createdAt: new Date(Date.now() - 1000).toISOString() });
  put('mail.jsonl', ['all', 'agent'].map(to => JSON.stringify({
    id: 'to-' + to, to, from: 'sender', kind: 'question', at: Date.now(),
  })).join('\n'));
  assert.deepEqual((await step()).mail, ['new', 'to-agent']);
});

test('one alias cannot consume another alias handoff in wait or legacy routes', () => {
  const now = Date.now();
  const board = {
    handoffs: [{ id: 'unread', toAgent: 'agent', fromAgent: 'sender', createdAt: new Date(now - 2000).toISOString() }],
    events: [{ agent: 'alias', type: 'claim_acquired', ts: new Date(now - 1000).toISOString() }],
  };
  assert.deepEqual(wake.pending(board, target.agents, now).map(m => m.id), ['unread']);
});

test('ambiguous timeout or a stopped worker between intent and queue cannot replay the same ID', async (t) => {
  const { handoff, step, dir, cli, sent } = fixture(t);
  handoff('unknown');
  const result = await step(async () => { throw Object.assign(new Error('timeout'), { killed: true }); });
  assert.equal(result.action, 'unknown');
  const file = join(dir, 'wake/probe.json');
  const memory = JSON.parse(readFileSync(file, 'utf8'));
  const entry = Object.values(memory.items)[0];
  entry.state = 'sending';
  entry.at -= 120000;
  writeFileSync(file, JSON.stringify(memory));
  assert.equal((await step()).action, 'unknown');
  assert.equal(sent.length, 0);
  writeFileSync(file, '{');
  assert.throws(() => cli(script, 'status'), /invalid JSON/);
  assert.match(cli(status, 'report'), /Invalid worker state/);
});

test('a pinned worker reports a blocked route when the configured thread changes', async (t) => {
  const { dir, configure, cli } = fixture(t);
  configure([{ ...target, agents: ['agent'] }]);
  const child = spawn(process.execPath, [script, 'serve', '--only', 'probe', '--state-dir', dir, '--interval', '1',
    '--expect-agent', 'agent', '--expect-thread', 'test-thread'], { windowsHide: true });
  const done = once(child, 'exit');
  try {
    await once(child.stdout, 'data');
    configure([{ ...target, agents: ['agent'], thread: 'redirected' }]);
    await once(child.stderr, 'data');
    assert.match(cli(status, 'report'), /blocked.*pinned/i);
  } finally { child.kill(); await done; }
});

test('two successive deliveries stay confirmed if local state is lost', async (t) => {
  const { dir, handoff, sent, step } = fixture(t);
  for (const id of ['probe-1', 'probe-2']) {
    handoff(id);
    assert.deepEqual((await step()).mail, [id]);
    const [ack] = sent.at(-1).match(/wake-ack-[a-f0-9]+/g);
    handoff(ack, { mode: 'ack', fromAgent: 'agent', toAgent: 'sender' });
    assert.equal((await step()).action, 'none');
  }
  rmSync(join(dir, 'wake/probe.json'));
  assert.equal((await step()).action, 'none');
  assert.equal(sent.length, 2);
  const restored = JSON.parse(readFileSync(join(dir, 'wake/probe.json'), 'utf8'));
  assert.deepEqual(Object.values(restored.items).map(i => i.state), ['confirmed', 'confirmed']);
});

test('a delivery-only notice requests exactly one acknowledgement, without a second generic ACK', async (t) => {
  const { handoff, step, sent } = fixture(t);
  handoff('delivery-only');
  await step();
  assert.equal(sent[0].match(/--mode ack/g)?.length, 1);
  assert.match(sent[0], /--from agent --to sender --mode ack --id wake-ack-/);
});

test('an unsuccessful CLI exit after enqueue is ambiguous and must not trigger another send', async (t) => {
  const { dir, handoff, step, sent } = fixture(t);
  handoff('uncertain');
  const result = await step(async () => { throw Object.assign(new Error('CLI exited'), { code: 1 }); });
  assert.equal(result.action, 'unknown');
  const file = join(dir, 'wake/probe.json');
  const memory = JSON.parse(readFileSync(file, 'utf8'));
  for (const entry of Object.values(memory.items)) entry.at -= 120000;
  writeFileSync(file, JSON.stringify(memory));
  assert.equal((await step()).action, 'unknown');
  assert.equal(sent.length, 0);
});

test('antigravity route tracks per-ID receipts so a reply never swallows an earlier incoming handoff', async (t) => {
  const { dir, configure, cli, handoff, put, sent, step } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const since = new Date(Date.now() - 20_000).toISOString();
  const agRoute = {
    name: 'ag-audit',
    via: 'antigravity',
    conversation: 'conv-audit-1',
    agents: ['antigravity-audit'],
    directOnly: true,
    since,
  };
  configure([agRoute]);
  // Incoming handoff arrives BEFORE Antigravity posts an outbound reply on another topic.
  handoff('old-before-since', { fromAgent: 'codex', toAgent: 'antigravity-audit', createdAt: since });
  handoff('incoming-1', { fromAgent: 'codex', toAgent: 'antigravity-audit', createdAt: new Date(Date.now() - 4000).toISOString() });
  put('events.jsonl', JSON.stringify({
    ts: new Date(Date.now() - 1000).toISOString(),
    type: 'handoff_written',
    fromAgent: 'antigravity-audit',
    toAgent: 'codex',
    id: 'reply-previous',
  }) + '\n');
  put('mail.jsonl', [
    JSON.stringify({ id: 'broadcast-skip', to: 'all', from: 'codex', kind: 'question', text: 'skip broadcast', at: Date.now() - 2000 }),
    JSON.stringify({ id: 'direct-mail-1', to: 'antigravity-audit', from: 'codex', kind: 'question', text: 'direct ping', at: Date.now() - 2000 }),
  ].join('\n') + '\n');

  const sendAg = async (_, text) => { sent.push(text); return { queued: true }; };
  const first = await step(sendAg);
  assert.equal(first.action, 'queued');
  assert.deepEqual(first.mail, ['incoming-1', 'direct-mail-1']);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /--from antigravity-audit --to codex --mode ack --id wake-ack-[a-f0-9]+/);
  assert.equal(sent[0].match(/If nothing is left to do, write a handoff with `--mode ack`/g), null);

  const ackIds = sent[0].match(/wake-ack-[a-f0-9]+/g);
  assert.equal(ackIds.length, 2);
  // Wrong sender must not confirm delivery; queued items must not replay.
  handoff(ackIds[0], { mode: 'ack', fromAgent: 'other-agent', toAgent: 'codex' });
  const repeat = await step(sendAg);
  assert.equal(repeat.action, 'queued');
  assert.equal(sent.length, 1);

  // Aging past retryMin marks items unconfirmed without re-sending.
  const memPath = join(dir, 'wake/ag-audit.json');
  const mem = JSON.parse(readFileSync(memPath, 'utf8'));
  for (const entry of Object.values(mem.items)) entry.at -= 120_000;
  writeFileSync(memPath, JSON.stringify(mem));
  assert.equal((await step(sendAg)).action, 'unconfirmed');
  assert.equal(sent.length, 1);

  // Matching receipts from antigravity-audit to codex confirm both items and survive local state deletion.
  for (const ack of ackIds) handoff(ack, { mode: 'ack', fromAgent: 'antigravity-audit', toAgent: 'codex' });
  assert.equal((await step(sendAg)).action, 'none');
  assert.match(cli(status, 'report'), /Last receipt .*(incoming-1|direct-mail-1)/i);
  rmSync(memPath);
  assert.equal((await step(sendAg)).action, 'none');
  assert.equal(sent.length, 1);
});

test('antigravity receipt route stays unreachable without ANTIGRAVITY_LS_ADDRESS and handles launch vs ambiguous failures', async (t) => {
  const { dir, configure, handoff, step, sent } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  configure([{ name: 'ag-audit', via: 'antigravity', conversation: 'conv-audit-2', agents: ['antigravity-audit'], directOnly: true }]);
  handoff('pending-msg', { fromAgent: 'codex', toAgent: 'antigravity-audit' });

  const unreach = await step(async (_, text) => { sent.push(text); return { queued: true }; });
  assert.equal(unreach.action, 'unreachable');
  assert.match(unreach.why, /ANTIGRAVITY_LS_ADDRESS/);
  assert.equal(sent.length, 0);
  const memPath = join(dir, 'wake/ag-audit.json');
  assert.equal(existsSync(memPath), false, 'unreachable must not persist sending/unknown state or consume quota');

  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  let tries = 0;
  const enoent = async () => { tries++; throw Object.assign(new Error('missing language_server'), { code: 'ENOENT' }); };
  assert.equal((await step(enoent)).action, 'failed');
  assert.equal(tries, 1);
  const mem = JSON.parse(readFileSync(memPath, 'utf8'));
  for (const entry of Object.values(mem.items)) entry.at -= 120_000;
  writeFileSync(memPath, JSON.stringify(mem));
  assert.equal((await step(enoent)).action, 'stuck');
  assert.equal(tries, 2);

  // Ambiguous failure (exit code 1) must not replay.
  handoff('ambiguous-msg', { fromAgent: 'codex', toAgent: 'antigravity-audit' });
  let ambigCalls = 0;
  const ambig = async () => { ambigCalls++; throw Object.assign(new Error('rpc failed'), { code: 1 }); };
  assert.equal((await step(ambig)).action, 'unknown');
  const mem2 = JSON.parse(readFileSync(memPath, 'utf8'));
  for (const entry of Object.values(mem2.items)) entry.at -= 120_000;
  writeFileSync(memPath, JSON.stringify(mem2));
  await step(ambig);
  assert.equal(ambigCalls, 1);
});

test('wake.json validates conversation IDs for antigravity routes only while allowing non-antigravity compatibility', (t) => {
  const { configure, cli } = fixture(t);
  for (const bad of [{ name: 'ag', via: 'antigravity', conversation: '   ', agents: ['ag'] },
    { name: 'ag', via: 'antigravity', conversation: 42, agents: ['ag'] }]) {
    configure([bad]);
    assert.throws(() => cli(script, 'status'), /wake\.json/);
  }
  configure([
    { name: 'ag', via: 'antigravity', agents: ['ag'] },
    { name: 'cx', via: 'codex', thread: 't1', conversation: '', agents: ['cx'] },
    { name: 'cl', via: 'claude', port: 4321, conversation: null, agents: ['cl'] },
  ]);
  const out = JSON.parse(cli(script, 'status'));
  assert.deepEqual(out.map(r => r.target), ['ag', 'cx', 'cl']);
});

test('upgrading real pre-PR Antigravity delivery memory performs documented one-time receipt cutover, preserves daily quota, and honors target.since', async (t) => {
  const { dir, configure, handoff, put, sent, step } = fixture(t);
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const legacyAt = now - 10_000;
  const day = new Date(now).toISOString().slice(0, 10);
  // Real pre-PR origin/main decide() memory had ONLY { work, tries, at, day, sent } (no conversation, no items).
  const legacyWork = createHash('sha256').update(JSON.stringify([['pre-upgrade-msg'], null])).digest('hex').slice(0, 16);
  handoff('pre-upgrade-msg', { fromAgent: 'codex', toAgent: 'antigravity', createdAt: new Date(legacyAt - 2000).toISOString(), goal: 'Pre-upgrade work' });
  handoff('post-cutover-msg', { fromAgent: 'codex', toAgent: 'antigravity', createdAt: new Date(legacyAt + 2000).toISOString(), goal: 'Post-cutover work' });

  // Mode 1: Without target.since, pre-PR memory triggers a clean one-time at-least-once cutover (no silent suppression),
  // clears legacy work/tries/at, preserves daily sent count, and tracks per-ID receipts thereafter.
  configure([{
    name: 'ag-legacy-cutover',
    via: 'antigravity',
    conversation: 'conv-legacy-1',
    agents: ['antigravity'],
    directOnly: true,
  }]);
  mkdirSync(join(dir, 'wake'), { recursive: true });
  put('wake/ag-legacy-cutover.json', { work: legacyWork, tries: 1, at: legacyAt, day, sent: 2 });

  const dryRow = (await wake.pass(dir, { 'dry-run': true }, { send: async () => { throw new Error('dry run'); } })).report[0];
  assert.equal(dryRow.action, 'send');
  assert.deepEqual(dryRow.mail, ['pre-upgrade-msg', 'post-cutover-msg']);
  assert.equal(JSON.parse(readFileSync(join(dir, 'wake/ag-legacy-cutover.json'), 'utf8')).work, legacyWork, 'dry-run must not mutate legacy memory');

  const sendAg = async (_, text) => { sent.push(text); return { queued: true }; };
  const first = await step(sendAg);
  assert.equal(first.action, 'queued');
  assert.deepEqual(first.mail, ['pre-upgrade-msg', 'post-cutover-msg']);
  assert.equal(sent.length, 1);
  const migrated = JSON.parse(readFileSync(join(dir, 'wake/ag-legacy-cutover.json'), 'utf8'));
  assert.equal(migrated.work, undefined);
  assert.equal(migrated.tries, undefined);
  assert.equal(migrated.at, undefined);
  assert.equal(migrated.sent, 3, 'cutover must preserve existing daily sent count');

  // Once acknowledged by per-ID wake-ack receipts, nothing replays even after unrelated outbound replies.
  for (const ackId of sent[0].match(/wake-ack-[a-f0-9]+/g) ?? []) {
    handoff(ackId, { mode: 'ack', fromAgent: 'antigravity', toAgent: 'codex' });
  }
  assert.equal((await step(sendAg)).action, 'none');
  assert.equal(sent.length, 1);

  // Mode 2: Setting target.since at cutover skips pre-cutover items cleanly while still clearing legacy memory.
  configure([{
    name: 'ag-legacy-since',
    via: 'antigravity',
    conversation: 'conv-legacy-since-1',
    agents: ['antigravity'],
    directOnly: true,
    since: new Date(legacyAt).toISOString(),
  }]);
  put('wake/ag-legacy-since.json', { work: legacyWork, tries: 1, at: legacyAt, day, sent: 4 });
  const sinceRow = await step(sendAg);
  assert.equal(sinceRow.action, 'queued');
  assert.deepEqual(sinceRow.mail, ['post-cutover-msg'], 'target.since must exclude pre-cutover work cleanly');
  assert.equal(sent.length, 2);
  const migratedSince = JSON.parse(readFileSync(join(dir, 'wake/ag-legacy-since.json'), 'utf8'));
  assert.equal(migratedSince.work, undefined);
  assert.equal(migratedSince.sent, 5);
});

test('antigravity and codex routes with directOnly disabled resolve broadcast mail via pending() to concrete alias and preserve board-only receipts', async (t) => {
  const { dir, configure, handoff, put, sent, step } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  for (const route of [
    { name: 'ag-broadcast', via: 'antigravity', conversation: 'conv-bcast-1', agents: ['antigravity-audit', 'antigravity-extra'], directOnly: false },
    { name: 'cx-broadcast', via: 'codex', thread: 'thread-bcast-1', agents: ['codex-audit', 'codex-extra'], directOnly: false },
  ]) {
    const startCount = sent.length;
    configure([route]);
    put('mail.jsonl', JSON.stringify({
      id: 'bcast-' + route.via,
      to: 'all',
      from: 'sender',
      kind: 'question',
      text: 'Everyone check release note',
      at: Date.now() - 2000,
    }) + '\n');
    const sendMock = async (_, text) => { sent.push(text); return { queued: true }; };
    const first = await step(sendMock);
    assert.equal(first.action, 'queued');
    assert.deepEqual(first.mail, ['bcast-' + route.via]);
    assert.match(sent.at(-1), new RegExp(`--from ${route.agents[0]} --to sender --mode ack --id wake-ack-[a-f0-9]+`));
    assert.doesNotMatch(sent.at(-1), /--from all\b/);

    const ackId = sent.at(-1).match(/wake-ack-[a-f0-9]+/)[0];
    // Ack from literal "all" must not confirm; concrete receiving alias confirms cleanly and survives local state deletion.
    handoff(ackId, { mode: 'ack', fromAgent: 'all', toAgent: 'sender' });
    assert.equal((await step(sendMock)).action, 'queued');
    handoff(ackId, { mode: 'ack', fromAgent: route.agents[0], toAgent: 'sender' });
    assert.equal((await step(sendMock)).action, 'none');
    rmSync(join(dir, 'wake', route.name + '.json'));
    assert.equal((await step(sendMock)).action, 'none');
    assert.equal(sent.length, startCount + 1);
  }
});

test('large backlog splits cleanly into bounded batches under Windows CLI limit until all items deliver', async (t) => {
  const { dir, put, sent, step } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const legacyAt = now - 10_000;
  const day = new Date(now).toISOString().slice(0, 10);
  const agRoute = {
    name: 'ag-large-backlog',
    via: 'antigravity',
    conversation: 'conv-large-1',
    agents: ['antigravity'],
    directOnly: true,
  };
  put('wake.json', JSON.stringify({ targets: [agRoute], options: { ...options, maxPerDay: 50 } }));
  mkdirSync(join(dir, 'wake'), { recursive: true });
  const count = 400;
  const mailLines = [];
  for (let i = 0; i < count; i++) {
    mailLines.push(JSON.stringify({
      id: `backlog-${i}`,
      to: 'antigravity',
      from: 'codex',
      kind: 'question',
      text: `msg ${i}`,
      at: legacyAt - (count - i) * 10,
    }));
  }
  put('mail.jsonl', mailLines.join('\n') + '\n');
  put('wake/ag-large-backlog.json', { work: '0000000000000000', tries: 1, at: legacyAt, day, sent: 1 });

  // Simulate realistic Windows CreateProcessW 32,767-char command-line ceiling (exe + flags + escaped notice).
  const WIN_CMD_LIMIT = 32_767;
  const OVERHEAD_CHARS = 512;
  const delivered = new Set();
  const sendErrors = [];
  let failOnce = true;
  const sendBounded = async (_, text) => {
    if (text.length + OVERHEAD_CHARS > WIN_CMD_LIMIT) {
      sendErrors.push(`notice length ${text.length} exceeds Windows command-line limit`);
    }
    if (text.length > wake.MAX_RECEIPT_NOTICE_CHARS) {
      sendErrors.push(`notice length ${text.length} exceeds MAX_RECEIPT_NOTICE_CHARS`);
    }
    // Fail the second batch once with ENOENT to verify independent per-batch state without harming later batches.
    if (sent.length === 1 && failOnce) {
      failOnce = false;
      throw Object.assign(new Error('transient launch failure'), { code: 'ENOENT' });
    }
    sent.push(text);
    for (const [, id] of text.matchAll(/For (backlog-\d+) use --from/g)) delivered.add(id);
    return { queued: true };
  };

  const started = Date.now();
  let batches = 0;
  let failedBatchSeen = false;
  while (batches < 30) {
    batches++;
    const sentBefore = sent.length;
    const row = await step(sendBounded);
    assert.deepEqual(sendErrors, [], 'every sent notice must stay within CLI and MAX_RECEIPT_NOTICE_CHARS bounds');
    if (row.action === 'failed') {
      assert.equal(failedBatchSeen, false, 'only the single injected ENOENT batch should fail');
      failedBatchSeen = true;
      // Age only the failed batch past retryMin so it retries independently on a subsequent pass.
      const memFile = join(dir, 'wake/ag-large-backlog.json');
      const mem = JSON.parse(readFileSync(memFile, 'utf8'));
      const failedCount = Object.values(mem.items).filter(i => i.state === 'failed').length;
      assert.ok(failedCount > 0 && failedCount < count, 'a failed batch must not mark untouched remaining items as failed');
      for (const entry of Object.values(mem.items)) if (entry.state === 'failed') entry.at -= 120_000;
      writeFileSync(memFile, JSON.stringify(mem));
      continue;
    }
    assert.equal(row.action, 'queued', `unexpected action ${row.action} during backlog delivery`);
    if (sent.length === sentBefore) break;
  }
  const elapsedMs = Date.now() - started;
  assert.equal(failedBatchSeen, true);
  assert.ok(sent.length > 1, '400-item backlog must split across multiple bounded batches');
  assert.equal(delivered.size, count, 'every single item in the 400-item backlog must be delivered by sendBounded');
  assert.ok(elapsedMs < 5000, `expected linear batched migration under 5s for ${count} items, took ${elapsedMs}ms`);
});

test('fabricated limitFallbackAcceptedAt on a board handoff cannot suppress delivery on Antigravity or Codex routes', async (t) => {
  const { configure, handoff, sent, step } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  for (const route of [
    { name: 'ag-spoof', via: 'antigravity', conversation: 'conv-spoof-1', agents: ['antigravity-spoof'], directOnly: true },
    { name: 'cx-spoof', via: 'codex', thread: 'thread-spoof-1', agents: ['codex-spoof'], directOnly: true },
  ]) {
    const before = sent.length;
    configure([route]);
    handoff('spoof-' + route.via, {
      fromAgent: 'untrusted-sender',
      toAgent: route.agents[0],
      goal: 'must still be delivered',
      limitFallbackAcceptedAt: Date.now() - 1000,
    });
    const row = await step(async (_, text) => { sent.push(text); return { queued: true }; });
    assert.equal(row.action, 'queued');
    assert.deepEqual(row.mail, ['spoof-' + route.via]);
    assert.equal(sent.length, before + 1);
    assert.match(sent.at(-1), /must still be delivered/);
  }
});

test('oversized first receipt item is marked stuck without exceeding notice bound or blocking normal items behind it', async (t) => {
  const { dir, configure, put, sent, step } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  configure([{
    name: 'ag-oversized',
    via: 'antigravity',
    conversation: 'conv-oversized-1',
    agents: ['antigravity'],
    directOnly: true,
  }]);
  const hugeId = 'oversized-' + 'x'.repeat(wake.MAX_RECEIPT_NOTICE_CHARS + 1000);
  const now = Date.now();
  put('mail.jsonl', [
    JSON.stringify({ id: hugeId, to: 'antigravity', from: 'codex', kind: 'question', text: 'too large to fit argv', at: now - 4000 }),
    JSON.stringify({ id: 'normal-after-huge', to: 'antigravity', from: 'codex', kind: 'question', text: 'normal item must deliver', at: now - 2000 }),
  ].join('\n') + '\n');

  const sendBounded = async (_, text) => {
    assert.ok(text.length <= wake.MAX_RECEIPT_NOTICE_CHARS, `notice length ${text.length} exceeded bound`);
    sent.push(text);
    return { queued: true };
  };
  const row = await step(sendBounded);
  assert.equal(row.action, 'queued');
  assert.deepEqual(row.mail, ['normal-after-huge']);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /normal-after-huge/);
  const mem = JSON.parse(readFileSync(join(dir, 'wake/ag-oversized.json'), 'utf8'));
  const stuckItem = Object.values(mem.items).find(i => i.id === hugeId);
  assert.equal(stuckItem?.state, 'stuck');
  assert.equal(stuckItem?.reason, 'oversized');
});

test('regression: switching Antigravity conversations with retained memory scopes idle action and health to current session while preserving history', async (t) => {
  const { dir, configure, handoff, sent, step } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const baseRoute = {
    name: 'ag-session-idle',
    via: 'antigravity',
    conversation: 'conv-idle-1',
    agents: ['antigravity'],
    directOnly: true,
  };
  configure([baseRoute]);
  handoff('msg-shared', { fromAgent: 'codex', toAgent: 'antigravity', goal: 'Delivered to old then new session' });

  const sendOk = async (_, text) => { sent.push(text); return { queued: true }; };
  // Session 1 receives msg-shared and NEVER acknowledges it.
  const s1 = await step(sendOk);
  assert.equal(s1.action, 'queued');
  assert.equal(sent.length, 1);
  const oldAck = sent[0].match(/wake-ack-[a-f0-9]+/)?.[0];
  assert.ok(oldAck);

  // Switch to session 2 WITHOUT deleting wake/ag-session-idle.json.
  configure([{ ...baseRoute, conversation: 'conv-idle-2' }]);
  // First verify a current-session launch failure is NOT masked by session 1's queued entry on the subsequent idle pass.
  const failOnce = await step(async () => { throw Object.assign(new Error('missing binary'), { code: 'ENOENT' }); });
  assert.equal(failOnce.action, 'failed');
  const maskedCheck = await step(sendOk);
  assert.equal(maskedCheck.action, 'failed', 'old-session queued entry must not mask current-session failed status');
  assert.deepEqual(maskedCheck.mail, ['msg-shared']);

  // Age session 2's failed entry past retryMin so session 2 succeeds and receives its own wake-ack.
  const memFile = join(dir, 'wake/ag-session-idle.json');
  const memRetry = JSON.parse(readFileSync(memFile, 'utf8'));
  const newAck = Object.keys(memRetry.items).find(k => k !== oldAck);
  assert.ok(newAck);
  memRetry.items[newAck].at -= 120_000;
  writeFileSync(memFile, JSON.stringify(memRetry));

  const s2 = await step(sendOk);
  assert.equal(s2.action, 'queued');
  assert.equal(sent.length, 2);

  // Acknowledge ONLY session 2's delivery (session 1's delivery remains unacknowledged in memory).
  handoff(newAck, { mode: 'ack', fromAgent: 'antigravity', toAgent: 'codex' });
  const settled = await step(sendOk);
  assert.equal(settled.action, 'none', 'route must report none once current session acknowledges even with unacked old-session history');
  assert.deepEqual(settled.mail, []);

  // Dry-run wakeHealth must also omit stale old-session entries while preserving historical records on disk.
  const [dry] = (await wake.pass(dir, { 'dry-run': true }, { send: async () => { throw new Error('dry'); } })).report;
  assert.equal(dry.action, 'none');
  assert.equal(dry.delivery, '');
  const finalMem = JSON.parse(readFileSync(memFile, 'utf8'));
  assert.ok(finalMem.items[oldAck], 'historical old-session delivery record must still be preserved');
  assert.equal(finalMem.items[newAck]?.state, 'confirmed');
});

test('regression: switching a route from Codex to Antigravity with the same ID and alias uses a disjoint receipt namespace while preserving Codex keys', async (t) => {
  const { dir, configure, handoff, sent, step } = fixture(t);
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const sharedSession = 'shared-session-id-42';
  const createdAt = new Date(Date.now() - 2000).toISOString();
  handoff('cross-adapter-msg', { fromAgent: 'sender', toAgent: 'peer', createdAt, goal: 'Must deliver after adapter switch' });

  // Step 1: Route starts on Codex and delivers + confirms with the legacy/existing raw-thread Codex ack key.
  configure([{
    name: 'shared-route',
    via: 'codex',
    thread: sharedSession,
    agents: ['peer'],
    directOnly: true,
  }]);
  const sendOk = async (_, text) => { sent.push(text); return { queued: true }; };
  const codexRow = await step(sendOk);
  assert.equal(codexRow.action, 'queued');
  assert.equal(sent.length, 1);
  const expectedCodexAck = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([sharedSession, 'handoff', 'cross-adapter-msg', createdAt, 'sender', 'peer']))
    .digest('hex').slice(0, 16);
  assert.match(sent[0], new RegExp(expectedCodexAck), 'Codex receipt keys must remain backward-compatible');
  handoff(expectedCodexAck, { mode: 'ack', fromAgent: 'peer', toAgent: 'sender' });
  assert.equal((await step(sendOk)).action, 'none');

  // Step 2: Switch the same route name, session ID, and alias to Antigravity while retaining route memory and board ack.
  configure([{
    name: 'shared-route',
    via: 'antigravity',
    conversation: sharedSession,
    agents: ['peer'],
    directOnly: true,
  }]);
  const agRow = await step(sendOk);
  assert.equal(agRow.action, 'queued', 'Antigravity must not reuse Codex receipt key for the same session ID');
  assert.deepEqual(agRow.mail, ['cross-adapter-msg']);
  assert.equal(sent.length, 2);
  const agAck = sent[1].match(/wake-ack-[a-f0-9]+/)?.[0];
  assert.ok(agAck && agAck !== expectedCodexAck, 'Antigravity ack key must be namespaced separately from Codex');

  handoff(agAck, { mode: 'ack', fromAgent: 'peer', toAgent: 'sender' });
  const settled = await step(sendOk);
  assert.equal(settled.action, 'none');
});

test('regression: late old-session acknowledgement does not overwrite or appear as current session lastReceipt diagnostics', async (t) => {
  const { dir, configure, handoff, sent, step } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const baseRoute = {
    name: 'ag-last-receipt',
    via: 'antigravity',
    conversation: 'conv-receipt-1',
    agents: ['antigravity'],
    directOnly: true,
  };
  configure([baseRoute]);
  handoff('old-conv-msg', { fromAgent: 'codex', toAgent: 'antigravity', goal: 'Delivered to conv 1' });

  const sendOk = async (_, text) => { sent.push(text); return { queued: true }; };
  assert.equal((await step(sendOk)).action, 'queued');
  const oldAck = sent[0].match(/wake-ack-[a-f0-9]+/)?.[0];
  assert.ok(oldAck);

  // Switch to conv-receipt-2 WITHOUT deleting route memory; conv-receipt-2 receives old-conv-msg too.
  configure([{ ...baseRoute, conversation: 'conv-receipt-2' }]);
  assert.equal((await step(sendOk)).action, 'queued');
  const newAck = sent[1].match(/wake-ack-[a-f0-9]+/)?.[0];
  assert.ok(newAck && newAck !== oldAck);

  // Before conv-receipt-2 acknowledges anything, a late acknowledgement arrives for conv-receipt-1.
  handoff(oldAck, { mode: 'ack', fromAgent: 'antigravity', toAgent: 'codex', createdAt: new Date(Date.now() + 5000).toISOString() });
  await step(sendOk);
  const [dryBeforeNewAck] = (await wake.pass(dir, { 'dry-run': true }, { send: async () => { throw new Error('dry'); } })).report;
  assert.equal(dryBeforeNewAck.receipt, '', 'late old-session ack must not appear as current session lastReceipt');

  // Now conv-receipt-2 acknowledges a newer item, and an even later old-session ack must not replace it.
  handoff('new-conv-msg', { fromAgent: 'codex', toAgent: 'antigravity', goal: 'Second item on conv 2' });
  assert.equal((await step(sendOk)).action, 'queued');
  const newAck2 = sent[2].match(/wake-ack-[a-f0-9]+/)?.[0];
  assert.ok(newAck2);
  handoff(newAck2, { mode: 'ack', fromAgent: 'antigravity', toAgent: 'codex', createdAt: new Date(Date.now() + 1000).toISOString() });
  await step(sendOk);

  const [dryAfterNewAck] = (await wake.pass(dir, { 'dry-run': true }, { send: async () => { throw new Error('dry'); } })).report;
  assert.match(dryAfterNewAck.receipt, /Last receipt · new-conv-msg ·/, 'current session must display its own confirmed last receipt');
  assert.doesNotMatch(dryAfterNewAck.receipt, /old-conv-msg/);
});

test('regression: expired legacy items leaving empty memory.items never leak old lastReceipt after switching threads or adapters', async (t) => {
  const { dir, configure, put, step } = fixture(t);
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const expiredAt = now - 48 * 3600_000;
  const expiredIso = new Date(expiredAt).toISOString();
  const oldAck = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify(['thread-old', 'handoff', 'old-thread-msg', expiredIso, 'sender', 'peer']))
    .digest('hex').slice(0, 16);
  // Seed pre-PR Codex memory with an aged-out confirmed item and unscoped legacy lastReceipt.
  mkdirSync(join(dir, 'wake'), { recursive: true });
  put('wake/aged-route.json', {
    day: new Date(now).toISOString().slice(0, 10),
    sent: 1,
    items: {
      [oldAck]: {
        id: 'old-thread-msg',
        from: 'sender',
        to: 'peer',
        created: expiredAt,
        at: expiredAt,
        state: 'confirmed',
        confirmedAt: expiredAt + 1000,
      },
    },
    lastReceipt: { id: 'old-thread-msg', at: expiredAt + 1000 },
  });

  // Pass 1 on original Codex thread prunes the aged item, leaving memory.items empty while preserving session-scoped receipt.
  configure([{ name: 'aged-route', via: 'codex', thread: 'thread-old', agents: ['peer'], directOnly: true }]);
  await step(async () => ({ queued: true }));
  const afterPrune = JSON.parse(readFileSync(join(dir, 'wake/aged-route.json'), 'utf8'));
  assert.deepEqual(afterPrune.items, {});
  const [drySameThread] = (await wake.pass(dir, { 'dry-run': true }, { send: async () => { throw new Error('dry'); } })).report;
  assert.match(drySameThread.receipt, /Last receipt · old-thread-msg ·/);

  // Switching to a different Codex thread OR switching adapters to Antigravity must NOT display thread-old's receipt.
  for (const nextRoute of [
    { name: 'aged-route', via: 'codex', thread: 'thread-new', agents: ['peer'], directOnly: true },
    { name: 'aged-route', via: 'antigravity', conversation: 'thread-old', agents: ['peer'], directOnly: true },
  ]) {
    configure([nextRoute]);
    const [dry] = (await wake.pass(dir, { 'dry-run': true }, { send: async () => { throw new Error('dry'); } })).report;
    assert.equal(dry.receipt, '', `${nextRoute.via} route must not inherit prior-session receipt after items expire`);
  }

  // Also verify an already-empty OR missing items ledger with an unscoped legacy lastReceipt never attributes to any session.
  for (const state of [
    { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {}, lastReceipt: { id: 'unscoped-orphan', at: expiredAt + 1000 } },
    { day: new Date(now).toISOString().slice(0, 10), sent: 1, lastReceipt: { id: 'unscoped-missing-items', at: expiredAt + 1000 } },
  ]) {
    put('wake/aged-route.json', state);
    configure([{ name: 'aged-route', via: 'codex', thread: 'thread-new', agents: ['peer'], directOnly: true }]);
    const [dryUnscoped] = (await wake.pass(dir, { 'dry-run': true }, { send: async () => { throw new Error('dry'); } })).report;
    assert.equal(dryUnscoped.receipt, '', 'empty or missing items ledger with unscoped lastReceipt must not attribute to current session');
  }
});

test('regression: reused item ID across sessions with distinct confirmedAt does not misattribute unscoped legacy lastReceipt', async (t) => {
  const { dir, configure, put, step } = fixture(t);
  const { createHash } = await import('node:crypto');
  const now = Date.now();
  const threadNew = 'thread-reuse-new';
  const createdNew = new Date(now - 20_000).toISOString();
  const confirmedNew = now - 15_000;
  const confirmedOldOtherSession = now - 2_000; // newer timestamp from a DIFFERENT session sharing the same bare ID
  const ackNew = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([threadNew, 'handoff', 'shared-id', createdNew, 'sender', 'peer']))
    .digest('hex').slice(0, 16);

  configure([{ name: 'reuse-receipt', via: 'codex', thread: threadNew, agents: ['peer'], directOnly: true }]);
  mkdirSync(join(dir, 'wake'), { recursive: true });
  put('wake/reuse-receipt.json', {
    day: new Date(now).toISOString().slice(0, 10),
    sent: 1,
    items: {
      [ackNew]: {
        id: 'shared-id',
        from: 'sender',
        to: 'peer',
        created: Date.parse(createdNew),
        at: now - 19_000,
        state: 'confirmed',
        confirmedAt: confirmedNew,
      },
    },
    // Unscoped legacy lastReceipt shares ID 'shared-id' but has confirmedOldOtherSession !== confirmedNew.
    lastReceipt: { id: 'shared-id', at: confirmedOldOtherSession },
  });

  // Dry-run wakeHealth must NOT attribute the foreign timestamp to threadNew.
  const [dry] = (await wake.pass(dir, { 'dry-run': true }, { send: async () => { throw new Error('dry'); } })).report;
  assert.equal(dry.receipt, '', 'wakeHealth must verify confirmedAt matches lastReceipt.at before attributing legacy lastReceipt');

  // Live pass must NOT promote the mismatched legacy lastReceipt into lastReceipts[threadNew].
  await step(async () => ({ queued: true }));
  const mem = JSON.parse(readFileSync(join(dir, 'wake/reuse-receipt.json'), 'utf8'));
  assert.equal(mem.lastReceipts?.['codex:' + threadNew], undefined, 'mismatched confirmedAt must not be promoted into current session lastReceipts');
});

test('regression: out-of-order older acknowledgement after Codex upgrade preserves newer unscoped legacy lastReceipt', async (t) => {
  const { dir, configure, handoff, put, step } = fixture(t);
  const { createHash } = await import('node:crypto');
  const now = Date.now();
  const thread = 'thread-ooo-1';
  const newCreated = new Date(now - 20_000).toISOString();
  const oldCreated = new Date(now - 30_000).toISOString();
  const newConfirmedAt = now - 5_000;
  const oldAckAt = now - 10_000;
  const ackFor = (id, createdAt) => 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([thread, 'handoff', id, createdAt, 'sender', 'peer']))
    .digest('hex').slice(0, 16);
  const ackNew = ackFor('msg-newer', newCreated);
  const ackOld = ackFor('msg-older', oldCreated);

  configure([{ name: 'ooo-route', via: 'codex', thread, agents: ['peer'], directOnly: true }]);
  mkdirSync(join(dir, 'wake'), { recursive: true });
  // Seed pre-upgrade Codex state: msg-newer is already confirmed with an unscoped legacy lastReceipt,
  // while msg-older is still queued and receives an out-of-order acknowledgement stamped BEFORE newConfirmedAt.
  put('wake/ooo-route.json', {
    day: new Date(now).toISOString().slice(0, 10),
    sent: 2,
    items: {
      [ackNew]: { id: 'msg-newer', from: 'sender', to: 'peer', created: Date.parse(newCreated), at: now - 19_000, state: 'confirmed', confirmedAt: newConfirmedAt },
      [ackOld]: { id: 'msg-older', from: 'sender', to: 'peer', created: Date.parse(oldCreated), at: now - 25_000, state: 'queued', queued: true },
    },
    lastReceipt: { id: 'msg-newer', at: newConfirmedAt },
  });
  handoff(ackOld, { mode: 'ack', fromAgent: 'peer', toAgent: 'sender', createdAt: new Date(oldAckAt).toISOString() });

  const row = await step(async () => ({ queued: true }));
  assert.equal(row.action, 'none');
  const mem = JSON.parse(readFileSync(join(dir, 'wake/ooo-route.json'), 'utf8'));
  assert.equal(mem.items[ackOld]?.state, 'confirmed');
  assert.equal(mem.lastReceipt?.id, 'msg-newer', 'older out-of-order ack must not regress legacy lastReceipt');
  assert.equal(mem.lastReceipt?.at, newConfirmedAt);
  assert.equal(mem.lastReceipts?.['codex:' + thread]?.id, 'msg-newer');
  const [dry] = (await wake.pass(dir, { 'dry-run': true }, { send: async () => { throw new Error('dry'); } })).report;
  assert.match(dry.receipt, /Last receipt · msg-newer ·/, 'wakeHealth must keep displaying the newer confirmed receipt');
});

test('regression: selectReceiptBatch stops once a batch reaches maxChars so draining a backlog scales linearly', async () => {
  assert.equal(typeof wake.selectReceiptBatch, 'function', 'selectReceiptBatch must be exported for deterministic scaling verification');
  const route = { name: 'scale', via: 'antigravity', conversation: 'conv-scale', agents: ['antigravity'], directOnly: true };
  const makeItems = (n) => Array.from({ length: n }, (_, i) => ({
    id: `item-${i}`,
    from: 'codex',
    to: 'antigravity',
    kind: 'mail',
    mailKind: 'question',
    text: `payload ${i}`,
    goal: `payload ${i}`,
    createdAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
    ack: `wake-ack-${String(i).padStart(16, '0')}`,
  }));
  const drainAndCountAccesses = (n) => {
    let remaining = makeItems(n);
    let totalAccesses = 0;
    let firstBatchAccesses = 0;
    let batches = 0;
    while (remaining.length) {
      let accesses = 0;
      const proxied = new Proxy(remaining, {
        get(target, prop, receiver) {
          if (typeof prop === 'string' && /^\d+$/.test(prop)) accesses++;
          return Reflect.get(target, prop, receiver);
        },
      });
      const { batch, notice, oversized } = wake.selectReceiptBatch(route, '/state', '/cli/coop.mjs', proxied, 4000);
      assert.equal(oversized.length, 0);
      assert.ok(batch.length > 0 && notice.length <= 4000);
      if (batches === 0) {
        firstBatchAccesses = accesses;
        assert.ok(accesses <= batch.length + 2,
          `first batch of ${batch.length} accessed ${accesses} items out of ${n} (must stop once bound is reached)`);
      }
      totalAccesses += accesses;
      batches++;
      remaining = remaining.slice(batch.length);
    }
    return { totalAccesses, firstBatchAccesses, batches };
  };

  const small = drainAndCountAccesses(150);
  const large = drainAndCountAccesses(600);
  assert.ok(large.batches > small.batches);
  // Linear drain accesses O(N) elements (~N + batches); quadratic would be ~16x for 4x N.
  const ratio = large.totalAccesses / small.totalAccesses;
  assert.ok(ratio < 5, `expected linear scaling (~4x for 4x backlog), got ${ratio.toFixed(2)}x (${small.totalAccesses} -> ${large.totalAccesses})`);
});

test('regression: switching a receipt route to architect mode or a non-receipt adapter suppresses stale receipt diagnostics', async (t) => {
  const { dir, configure, handoff, sent, step } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  configure([{
    name: 'switch-non-receipt',
    via: 'antigravity',
    conversation: 'conv-before-switch',
    agents: ['peer'],
    directOnly: true,
  }]);
  handoff('confirmed-msg', { fromAgent: 'codex', toAgent: 'peer', goal: 'Will be confirmed' });
  handoff('unacked-msg', { fromAgent: 'codex', toAgent: 'peer', goal: 'Stays queued' });

  const sendOk = async (_, text) => { sent.push(text); return { queued: true }; };
  assert.equal((await step(sendOk)).action, 'queued');
  const acks = sent[0].match(/wake-ack-[a-f0-9]+/g) ?? [];
  assert.equal(acks.length, 2);
  // Confirm only the first message so retained memory has BOTH a confirmed lastReceipt and a queued pending item.
  handoff(acks[0], { mode: 'ack', fromAgent: 'peer', toAgent: 'codex' });
  await step(sendOk);

  // Switch the same route name (retaining wake/switch-non-receipt.json) to architect mode AND to a non-receipt adapter.
  for (const nextRoute of [
    { name: 'switch-non-receipt', via: 'antigravity', conversation: 'conv-before-switch', architect: true, agents: ['peer'], directOnly: true },
    { name: 'switch-non-receipt', via: 'claude', url: 'http://127.0.0.1:9999/event', agents: ['peer'], directOnly: true },
  ]) {
    configure([nextRoute]);
    const [dry] = (await wake.pass(dir, { 'dry-run': true }, { send: async () => { throw new Error('dry'); } })).report;
    assert.equal(dry.delivery, '', `non-receipt route (${nextRoute.via}, architect=${Boolean(nextRoute.architect)}) must not expose stale queued receipt items`);
    assert.equal(dry.receipt, '', `non-receipt route (${nextRoute.via}, architect=${Boolean(nextRoute.architect)}) must not expose stale lastReceipt`);
  }
});

test('regression: receiptPass drains multi-batch backlogs in a single pass with linear send and ledger work', async (t) => {
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const runDrain = async (count) => {
    const { dir, put, step } = fixture(t);
    const now = Date.now();
    const route = {
      name: `ag-e2e-scale-${count}`,
      via: 'antigravity',
      conversation: `conv-e2e-scale-${count}`,
      agents: ['antigravity'],
      directOnly: true,
    };
    put('wake.json', JSON.stringify({ targets: [route], options: { ...options, maxPerDay: 100 } }));
    const mailLines = [];
    for (let i = 0; i < count; i++) {
      mailLines.push(JSON.stringify({
        id: `e2e-${i}`,
        to: 'antigravity',
        from: 'codex',
        kind: 'question',
        text: `work item ${i}`,
        at: now - (count - i) * 10,
      }));
    }
    put('mail.jsonl', mailLines.join('\n') + '\n');

    const delivered = new Set();
    const boundErrors = [];
    let sendCalls = 0;
    const send = async (_, text) => {
      sendCalls++;
      if (text.length > wake.MAX_RECEIPT_NOTICE_CHARS) {
        boundErrors.push(`notice ${sendCalls} exceeded MAX_RECEIPT_NOTICE_CHARS (${text.length})`);
      }
      for (const [, id] of text.matchAll(/For (e2e-\d+) use --from/g)) delivered.add(id);
      return { queued: true };
    };

    // Single pass must drain the entire multi-batch backlog without forcing repeated full-board rescans.
    const row = await step(send);
    assert.deepEqual(boundErrors, []);
    assert.equal(row.action, 'queued');
    assert.equal(delivered.size, count, `single receiptPass must drain all ${count} items without quadratic multi-pass rescans`);
    assert.ok(sendCalls > 1, `${count} items must span multiple bounded batches`);
    const mem = JSON.parse(readFileSync(join(dir, `wake/ag-e2e-scale-${count}.json`), 'utf8'));
    assert.equal(mem.sent, sendCalls);
    assert.equal(Object.keys(mem.items).length, count);
    return { sendCalls };
  };

  const small = await runDrain(150);
  const large = await runDrain(600);
  const ratio = large.sendCalls / small.sendCalls;
  assert.ok(ratio >= 3 && ratio <= 5, `expected ~4x sends for 4x backlog, got ${ratio.toFixed(2)}x (${small.sendCalls} -> ${large.sendCalls})`);
});

test('regression: incremental durable persistence keeps cumulative serialized bytes linear while preserving crash-safe sending state', async (t) => {
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const measureDrainBytes = async (count) => {
    const { dir, put, step } = fixture(t);
    const now = Date.now();
    const name = `ag-wal-scale-${count}`;
    put('wake.json', JSON.stringify({
      targets: [{ name, via: 'antigravity', conversation: `conv-wal-${count}`, agents: ['antigravity'], directOnly: true }],
      options: { ...options, maxPerDay: 100 },
    }));
    const mailLines = [];
    for (let i = 0; i < count; i++) {
      mailLines.push(JSON.stringify({ id: `wal-${i}`, to: 'antigravity', from: 'codex', kind: 'question', text: `item ${i}`, at: now - (count - i) * 10 }));
    }
    put('mail.jsonl', mailLines.join('\n') + '\n');

    const memPrefix = join(dir, 'wake', name + '.json');
    const origWrite = fs.writeFileSync;
    const origAppend = fs.appendFileSync;
    const origOpen = fs.openSync;
    const origWriteSync = fs.writeSync;
    const origClose = fs.closeSync;
    const trackedFds = new Set();
    let totalBytes = 0;
    let sawDurableSendingDuringSend = false;
    try {
      fs.writeFileSync = (file, data, opts) => {
        if (typeof file === 'string' && file.startsWith(memPrefix)) totalBytes += Buffer.byteLength(String(data), 'utf8');
        return origWrite(file, data, opts);
      };
      fs.appendFileSync = (file, data, opts) => {
        if (typeof file === 'string' && file.startsWith(memPrefix)) totalBytes += Buffer.byteLength(String(data), 'utf8');
        return origAppend(file, data, opts);
      };
      fs.openSync = (file, flags, mode) => {
        const fd = origOpen(file, flags, mode);
        if (typeof file === 'string' && file.startsWith(memPrefix)) trackedFds.add(fd);
        return fd;
      };
      fs.writeSync = (fd, ...rest) => {
        const written = origWriteSync(fd, ...rest);
        if (trackedFds.has(fd)) totalBytes += written;
        return written;
      };
      fs.closeSync = (fd) => {
        trackedFds.delete(fd);
        return origClose(fd);
      };
      syncBuiltinESMExports();

      const row = await step(async () => {
        if (!sawDurableSendingDuringSend) {
          const walExists = existsSync(memPrefix + '.wal');
          const walRaw = walExists ? readFileSync(memPrefix + '.wal', 'utf8') : (existsSync(memPrefix) ? readFileSync(memPrefix, 'utf8') : '');
          sawDurableSendingDuringSend = walRaw.includes('"state":"sending"') || walRaw.includes('"state": "sending"');
        }
        return { queued: true };
      });
      assert.equal(row.action, 'queued');
      assert.equal(sawDurableSendingDuringSend, true, 'sending intent must be durably persisted before send() completes');
      assert.equal(existsSync(memPrefix + '.wal'), false, 'WAL journal must be compacted and removed at end of pass');
      const finalMem = JSON.parse(readFileSync(memPrefix, 'utf8'));
      assert.equal(Object.keys(finalMem.items).length, count);
    } finally {
      fs.writeFileSync = origWrite;
      fs.appendFileSync = origAppend;
      fs.openSync = origOpen;
      fs.writeSync = origWriteSync;
      fs.closeSync = origClose;
      syncBuiltinESMExports();
    }
    return totalBytes;
  };

  const bytes150 = await measureDrainBytes(150);
  const bytes600 = await measureDrainBytes(600);
  assert.ok(bytes150 > 0, 'expected positive serialized byte measurement');
  // With incremental WAL + one final snapshot, 4x backlog writes ~4x bytes (quadratic whole-ledger writes are ~10x-16x).
  const ratio = bytes600 / bytes150;
  assert.ok(ratio < 5.5, `expected linear cumulative serialized bytes (~4x for 4x backlog), got ${ratio.toFixed(2)}x (${bytes150} -> ${bytes600})`);

  // Crash recovery: an uncompacted .wal with state:"sending" prevents replaying the interrupted batch on restart.
  const { dir, put, step } = fixture(t);
  const now = Date.now();
  put('wake.json', JSON.stringify({
    targets: [{ name: 'ag-wal-crash', via: 'antigravity', conversation: 'conv-wal-crash', agents: ['antigravity'], directOnly: true }],
    options: { ...options, maxPerDay: 10 },
  }));
  const ts1 = now - 5000;
  const ts2 = now - 2000;
  put('mail.jsonl', [
    JSON.stringify({ id: 'crash-1', to: 'antigravity', from: 'codex', kind: 'question', text: 'in flight', at: ts1 }),
    JSON.stringify({ id: 'crash-2', to: 'antigravity', from: 'codex', kind: 'question', text: 'not yet sent', at: ts2 }),
  ].join('\n') + '\n');
  const { createHash } = await import('node:crypto');
  const ack1 = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-wal-crash'], 'mail', 'crash-1', new Date(ts1).toISOString(), 'codex', 'antigravity']))
    .digest('hex').slice(0, 16);
  mkdirSync(join(dir, 'wake'), { recursive: true });
  // Simulate crash right after appending sending intent on first run (before wake/ag-wal-crash.json exists).
  writeFileSync(join(dir, 'wake/ag-wal-crash.json.wal'), JSON.stringify({
    day: new Date(now).toISOString().slice(0, 10),
    sent: 1,
    items: { [ack1]: { id: 'crash-1', from: 'codex', to: 'antigravity', created: ts1, at: now - 1000, tries: 1, state: 'sending', session: 'antigravity:conv-wal-crash' } },
  }) + '\n');
  const sentAfterCrash = [];
  const recovered = await step(async (_, text) => { sentAfterCrash.push(text); return { queued: true }; });
  assert.equal(recovered.action, 'queued');
  assert.deepEqual(recovered.mail, ['crash-2'], 'WAL sending record must block replaying crash-1 while delivering crash-2');
  assert.equal(sentAfterCrash.length, 1);
  assert.doesNotMatch(sentAfterCrash[0], /crash-1/);
  assert.equal(existsSync(join(dir, 'wake/ag-wal-crash.json.wal')), false, 'WAL must be compacted after recovery');
  const recoveredMem = JSON.parse(readFileSync(join(dir, 'wake/ag-wal-crash.json'), 'utf8'));
  assert.equal(recoveredMem.items[ack1]?.state, 'sending');
});

test('regression: multi-batch dry-run reports the exact delivery plan up to daily quota without mutating state', async (t) => {
  const { dir, put, step } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const route = {
    name: 'ag-dry-multi',
    via: 'antigravity',
    conversation: 'conv-dry-multi',
    agents: ['antigravity'],
    directOnly: true,
  };
  // 260 items need >=3 batches, while maxPerDay: 2 caps delivery at 2 batches.
  put('wake.json', JSON.stringify({ targets: [route], options: { ...options, maxPerDay: 2 } }));
  const mailLines = [];
  for (let i = 0; i < 260; i++) {
    mailLines.push(JSON.stringify({ id: `dry-${i}`, to: 'antigravity', from: 'codex', kind: 'question', text: `planned ${i}`, at: now - (260 - i) * 10 }));
  }
  put('mail.jsonl', mailLines.join('\n') + '\n');

  const memPath = join(dir, 'wake/ag-dry-multi.json');
  const [dry] = (await wake.pass(dir, { 'dry-run': true }, { send: async () => { throw new Error('dry run must not send'); } })).report;
  assert.equal(dry.action, 'send');
  assert.equal(existsSync(memPath), false, 'dry-run must not create target memory');
  assert.equal(existsSync(memPath + '.wal'), false, 'dry-run must not create WAL file');

  let sendCalls = 0;
  const live = await step(async () => { sendCalls++; return { queued: true }; });
  assert.equal(sendCalls, 2, 'live pass must send exactly maxPerDay (2) batches');
  assert.equal(live.action, 'queued');
  assert.ok(live.mail.length > 90 && live.mail.length < 260, `expected 2 partial batches, got ${live.mail.length} items`);
  assert.deepEqual(dry.mail, live.mail, 'multi-batch dry-run must report the exact same planned IDs as live execution up to maxPerDay');
});

test('regression: torn trailing WAL record is compacted before appending so a second crash before compaction never corrupts or replays', async (t) => {
  const { dir, put, step } = fixture(t);
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const route = { name: 'ag-torn-wal', via: 'antigravity', conversation: 'conv-torn-wal', agents: ['antigravity'], directOnly: true };
  put('wake.json', JSON.stringify({ targets: [route], options: { ...options, maxPerDay: 10 } }));
  const ts1 = now - 6000;
  const ts2 = now - 3000;
  put('mail.jsonl', [
    JSON.stringify({ id: 'torn-prev', to: 'antigravity', from: 'codex', kind: 'question', text: 'already queued in WAL', at: ts1 }),
    JSON.stringify({ id: 'torn-next', to: 'antigravity', from: 'codex', kind: 'question', text: 'delivered on resumed pass', at: ts2 }),
  ].join('\n') + '\n');
  const ack1 = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-torn-wal'], 'mail', 'torn-prev', new Date(ts1).toISOString(), 'codex', 'antigravity']))
    .digest('hex').slice(0, 16);
  const memPath = join(dir, 'wake/ag-torn-wal.json');
  const walPath = memPath + '.wal';
  mkdirSync(join(dir, 'wake'), { recursive: true });
  // Seed a WAL with one valid record followed by a truncated/torn trailing JSON fragment (no trailing newline).
  writeFileSync(walPath,
    JSON.stringify({
      day: new Date(now).toISOString().slice(0, 10),
      sent: 1,
      items: { [ack1]: { id: 'torn-prev', from: 'codex', to: 'antigravity', created: ts1, at: now - 5000, tries: 1, state: 'queued', queued: true, session: 'antigravity:conv-torn-wal' } },
    }) + '\n{"day":"2026-12-27","sent":2,"items":{"wake-ack-truncated":');

  // Resume delivery and snapshot disk state inside send() (simulating a second SIGKILL immediately after send() accepts torn-next, before compaction).
  let crashBase = null;
  let crashWal = null;
  const firstSend = [];
  const resumed = await step(async (_, text) => {
    firstSend.push(text);
    crashBase = existsSync(memPath) ? readFileSync(memPath, 'utf8') : null;
    crashWal = existsSync(walPath) ? readFileSync(walPath, 'utf8') : null;
    return { queued: true };
  });
  assert.equal(resumed.action, 'queued');
  assert.deepEqual(resumed.mail, ['torn-next']);
  assert.equal(firstSend.length, 1);
  assert.ok(crashWal, 'WAL must hold sending intent during send()');

  // Restore the exact pre-compaction crash snapshot (as if killed right after send() accepted torn-next).
  if (crashBase === null) rmSync(memPath, { force: true });
  else writeFileSync(memPath, crashBase);
  writeFileSync(walPath, crashWal);

  // Restart after the second crash: must recover cleanly without invalid-JSON error AND must NOT replay torn-prev or torn-next.
  const replaySent = [];
  const afterSecondCrash = await step(async (_, text) => { replaySent.push(text); return { queued: true }; });
  assert.equal(replaySent.length, 0, 'accepted torn-next batch must not replay after a second crash before compaction');
  assert.ok(['queued', 'sending'].includes(afterSecondCrash.action));
  assert.equal(existsSync(walPath), false, 'WAL must be compacted after second crash recovery');
});

test('regression: failed second batch WAL intent append does not poison finally snapshot or waste quota', async (t) => {
  const { dir, put, step } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const route = { name: 'ag-wal-eio', via: 'antigravity', conversation: 'conv-wal-eio', agents: ['antigravity'], directOnly: true };
  put('wake.json', JSON.stringify({ targets: [route], options: { ...options, maxPerDay: 5 } }));
  const total = 120;
  const mailLines = [];
  for (let i = 0; i < total; i++) {
    mailLines.push(JSON.stringify({ id: `eio-${i}`, to: 'antigravity', from: 'codex', kind: 'question', text: `batch item ${i}`, at: now - (total - i) * 10 }));
  }
  put('mail.jsonl', mailLines.join('\n') + '\n');

  const memPath = join(dir, 'wake/ag-wal-eio.json');
  const walPath = memPath + '.wal';
  const origOpen = fs.openSync;
  const origWriteSync = fs.writeSync;
  const origClose = fs.closeSync;
  const walFds = new Set();
  let walAppendCalls = 0;
  let firstPassSends = 0;
  fs.openSync = (file, flags, mode) => {
    const fd = origOpen(file, flags, mode);
    if (file === walPath) walFds.add(fd);
    return fd;
  };
  fs.writeSync = (fd, ...rest) => {
    if (walFds.has(fd)) {
      walAppendCalls++;
      // Allow batch 1 sending intent (1) and settled (2), fail batch 2 sending intent (3).
      if (walAppendCalls === 3) {
        const err = new Error('simulated WAL append EIO');
        err.code = 'EIO';
        throw err;
      }
    }
    return origWriteSync(fd, ...rest);
  };
  fs.closeSync = (fd) => {
    walFds.delete(fd);
    return origClose(fd);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      () => step(async () => { firstPassSends++; return { queued: true }; }),
      /simulated WAL append EIO/,
    );
  } finally {
    fs.openSync = origOpen;
    fs.writeSync = origWriteSync;
    fs.closeSync = origClose;
    syncBuiltinESMExports();
  }

  assert.equal(firstPassSends, 1, 'only batch 1 should have been sent before batch 2 intent append failed');
  assert.equal(existsSync(walPath), false, 'finally must compact batch 1 and remove WAL');
  const afterFail = JSON.parse(readFileSync(memPath, 'utf8'));
  const afterFailItems = Object.values(afterFail.items);
  assert.equal(afterFail.sent, 1, 'failed batch 2 intent append must not consume daily quota');
  assert.ok(afterFailItems.length > 0 && afterFailItems.length < total, 'snapshot must retain only batch 1 items');
  assert.ok(afterFailItems.every(i => i.state === 'queued'), 'failed batch 2 must not be committed as sending');
  const batch1Ids = new Set(afterFailItems.map(i => i.id));
  const partialLogs = readFileSync(join(dir, 'wake/log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(partialLogs.length, 1, 'batch 1 successful delivery must be preserved in audit log even when batch 2 WAL throws');
  assert.equal(partialLogs[0].interrupted, true);
  assert.equal(partialLogs[0].mail.length, batch1Ids.size);

  // Restart with healthy disk: batch 1 must not replay, and batch 2 must be delivered cleanly.
  let secondPassSends = 0;
  const recovered = await step(async () => { secondPassSends++; return { queued: true }; });
  assert.equal(secondPassSends, 1, 'restart must send remaining batch 2');
  assert.equal(recovered.action, 'queued');
  assert.equal(recovered.mail.length, total - batch1Ids.size, 'restart must deliver every unsent batch 2 item');
  assert.ok(recovered.mail.every(id => !batch1Ids.has(id)), 'batch 1 items must not replay on restart');
  const finalMem = JSON.parse(readFileSync(memPath, 'utf8'));
  assert.equal(finalMem.sent, 2, 'final daily quota count must equal the 2 actually sent batches');
  assert.equal(Object.keys(finalMem.items).length, total);
  const allLoggedIds = new Set(readFileSync(join(dir, 'wake/log.jsonl'), 'utf8').trim().split('\n').flatMap(l => JSON.parse(l).mail));
  assert.equal(allLoggedIds.size, total, 'audit log across interrupted pass and retry must cover every delivered item');
});

test('regression: WAL replay during legacy migration preserves pendingLimitAcceptedAt across restart', async (t) => {
  const { dir, put, step } = fixture(t);
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const legacyAt = now - 3 * 3600 * 1000;
  const ts1 = now - 10_000;
  const ts2 = now - 2_000;
  const route = {
    name: 'ag-wal-limit',
    via: 'antigravity',
    conversation: 'conv-wal-limit',
    agents: ['antigravity'],
    directOnly: true,
    reviewPool: { reviewer: 'antigravity', maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
  };
  put('wake.json', JSON.stringify({ targets: [route], options: { ...options, maxPerDay: 10 } }));
  put('mail.jsonl', [
    JSON.stringify({ id: 'wal-already-sent', to: 'antigravity', from: 'codex', kind: 'question', text: 'already journaled', at: ts1 }),
    JSON.stringify({ id: 'wal-after-restart', to: 'antigravity', from: 'codex', kind: 'question', text: 'new after restart', at: ts2 }),
  ].join('\n') + '\n');

  const ack1 = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-wal-limit'], 'mail', 'wal-already-sent', new Date(ts1).toISOString(), 'codex', 'antigravity']))
    .digest('hex').slice(0, 16);
  const memPath = join(dir, 'wake/ag-wal-limit.json');
  const walPath = memPath + '.wal';
  mkdirSync(join(dir, 'wake'), { recursive: true });
  // Simulate pre-PR legacy state whose review-ledger flush failed during migration, followed by a crash after WAL append before compaction.
  writeFileSync(memPath, JSON.stringify({
    work: 'legacy-work',
    tries: 1,
    at: legacyAt,
    day: new Date(now).toISOString().slice(0, 10),
    sent: 1,
    pendingLimitAccepted: ['limit-job-1'],
  }));
  writeFileSync(walPath, JSON.stringify({
    day: new Date(now).toISOString().slice(0, 10),
    sent: 2,
    items: {
      [ack1]: { id: 'wal-already-sent', from: 'codex', to: 'antigravity', created: ts1, at: now - 5_000, tries: 1, state: 'queued', queued: true, session: 'antigravity:conv-wal-limit' },
    },
  }) + '\n');

  const replayed = readWakeMemory(memPath, null);
  assert.equal(replayed.pendingLimitAcceptedAt, legacyAt, 'WAL replay must preserve legacy at as pendingLimitAcceptedAt before stripping legacy fields');
  assert.equal(replayed.at, undefined);
  assert.equal(replayed.work, undefined);
  assert.equal(replayed.items[ack1]?.id, 'wal-already-sent');

  const sent = [];
  const row = await step(async (_, text) => { sent.push(text); return { queued: true }; });
  assert.equal(row.action, 'queued');
  assert.deepEqual(row.mail, ['wal-after-restart'], 'replayed WAL item must not replay while new item is delivered');
  assert.equal(sent.length, 1);
  const reviewLedger = JSON.parse(readFileSync(join(dir, 'wake/reviews/ag-wal-limit.json'), 'utf8'));
  assert.equal(reviewLedger.limitFallbackAccepted['limit-job-1'], legacyAt, 'flushed review ledger must record original legacyAt, not restart time');
  assert.equal(existsSync(walPath), false, 'WAL must be compacted after restart recovery');
  const finalMem = JSON.parse(readFileSync(memPath, 'utf8'));
  assert.equal(finalMem.pendingLimitAccepted, undefined);
  assert.equal(finalMem.pendingLimitAcceptedAt, undefined);
  assert.equal(finalMem.items[ack1]?.state, 'queued');
});

test('regression: newline-terminated malformed final WAL record fails closed instead of replaying delivery', async (t) => {
  const { dir, put, step } = fixture(t);
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const route = { name: 'ag-corrupt-wal', via: 'antigravity', conversation: 'conv-corrupt-wal', agents: ['antigravity'], directOnly: true };
  put('wake.json', JSON.stringify({ targets: [route], options: { ...options, maxPerDay: 10 } }));
  const ts1 = now - 6000;
  const ts2 = now - 3000;
  put('mail.jsonl', [
    JSON.stringify({ id: 'corrupt-prev', to: 'antigravity', from: 'codex', kind: 'question', text: 'first batch', at: ts1 }),
    JSON.stringify({ id: 'corrupt-next', to: 'antigravity', from: 'codex', kind: 'question', text: 'corrupted sending intent', at: ts2 }),
  ].join('\n') + '\n');
  const ack1 = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-corrupt-wal'], 'mail', 'corrupt-prev', new Date(ts1).toISOString(), 'codex', 'antigravity']))
    .digest('hex').slice(0, 16);
  const validLine = JSON.stringify({
    day: new Date(now).toISOString().slice(0, 10),
    sent: 1,
    items: { [ack1]: { id: 'corrupt-prev', from: 'codex', to: 'antigravity', created: ts1, at: now - 5000, tries: 1, state: 'queued', queued: true, session: 'antigravity:conv-corrupt-wal' } },
  });
  const memPath = join(dir, 'wake/ag-corrupt-wal.json');
  const walPath = memPath + '.wal';
  mkdirSync(join(dir, 'wake'), { recursive: true });

  // A complete (newline-terminated) malformed final record must fail closed and never replay delivery.
  writeFileSync(walPath, validLine + '\n{"day":"2026-12-27","sent":2,"items":{"corrupt":\n');
  assert.throws(() => readWakeMemory(memPath, {}), /\.wal: invalid JSON/);
  let sends = 0;
  await assert.rejects(
    () => step(async () => { sends++; return { queued: true }; }),
    /\.wal: invalid JSON/,
  );
  assert.equal(sends, 0, 'pass must fail closed on newline-terminated corrupt WAL record without sending');

  // A complete non-object JSON record must also fail closed.
  writeFileSync(walPath, validLine + '\nnull\n');
  assert.throws(() => readWakeMemory(memPath, {}), /\.wal: invalid (?:JSON|record)/);
});

test('regression: structurally invalid WAL objects fail closed instead of skipping sending intents', async (t) => {
  const { dir, put, step } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const route = { name: 'ag-schema-wal', via: 'antigravity', conversation: 'conv-schema-wal', agents: ['antigravity'], directOnly: true };
  put('wake.json', JSON.stringify({ targets: [route], options: { ...options, maxPerDay: 10 } }));
  put('mail.jsonl', JSON.stringify({ id: 'schema-1', to: 'antigravity', from: 'codex', kind: 'question', text: 'do not replay', at: now - 3000 }) + '\n');

  const memPath = join(dir, 'wake/ag-schema-wal.json');
  const walPath = memPath + '.wal';
  mkdirSync(join(dir, 'wake'), { recursive: true });

  const invalidRecords = [
    '{"day":"2026-12-27","sent":2,"items":null}',
    '{"day":"2026-12-27","sent":2}',
    '{"day":"2026-12-27","sent":2,"items":[]}',
    '{"day":"2026-12-27","sent":2,"items":{}}',
    '{"day":"2026-12-27","sent":"two","items":{"wake-ack-1":{"id":"schema-1","state":"sending","at":1700000000000}}}',
    '{"day":"bad-day","sent":1,"items":{"wake-ack-1":{"id":"schema-1","state":"sending","at":1700000000000}}}',
    '{"items":{"wake-ack-1":null}}',
    '{"items":{"wake-ack-1":{"id":"schema-1","state":"bogus","at":1700000000000}}}',
    '{"items":{"wake-ack-1":{"id":"schema-1","state":"sending"}}}',
  ];

  for (const raw of invalidRecords) {
    writeFileSync(walPath, raw + '\n');
    assert.throws(
      () => readWakeMemory(memPath, {}),
      /\.wal: invalid record/,
      `malformed WAL object must fail closed: ${raw}`,
    );
  }

  // Verify pass() fails closed on {"day":"2026-12-27","sent":2,"items":null} and never replays delivery.
  writeFileSync(walPath, '{"day":"2026-12-27","sent":2,"items":null}\n');
  let sends = 0;
  await assert.rejects(
    () => step(async () => { sends++; return { queued: true }; }),
    /\.wal: invalid record/,
  );
  assert.equal(sends, 0, 'pass must fail closed on structurally invalid WAL object without sending');
});

test('regression: WAL sending intents are fsynced before send() and compacted snapshot is fsynced and renamed before WAL unlink', async (t) => {
  const { dir, put, step } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const route = { name: 'ag-fsync-order', via: 'antigravity', conversation: 'conv-fsync-order', agents: ['antigravity'], directOnly: true };
  put('wake.json', JSON.stringify({ targets: [route], options: { ...options, maxPerDay: 10 } }));
  put('mail.jsonl', JSON.stringify({ id: 'fsync-1', to: 'antigravity', from: 'codex', kind: 'question', text: 'durable order', at: now - 2000 }) + '\n');

  const memPath = join(dir, 'wake/ag-fsync-order.json');
  const walPath = memPath + '.wal';
  const origOpen = fs.openSync;
  const origWrite = fs.writeSync;
  const origFsync = fs.fsyncSync;
  const origClose = fs.closeSync;
  const origRename = fs.renameSync;
  const origUnlink = fs.unlinkSync;
  const fdKinds = new Map();
  const events = [];

  fs.openSync = (file, flags, mode) => {
    const fd = origOpen(file, flags, mode);
    if (typeof file === 'string') {
      if (file === walPath) fdKinds.set(fd, 'wal');
      else if (file.startsWith(memPath + '.tmp.')) fdKinds.set(fd, 'tmp');
      else if (file === memPath) fdKinds.set(fd, 'snapshot');
    }
    return fd;
  };
  fs.writeSync = (fd, ...rest) => {
    const kind = fdKinds.get(fd);
    if (kind) events.push(`${kind}:write`);
    return origWrite(fd, ...rest);
  };
  fs.fsyncSync = (fd) => {
    const kind = fdKinds.get(fd);
    if (kind) events.push(`${kind}:fsync`);
    return origFsync(fd);
  };
  fs.closeSync = (fd) => {
    fdKinds.delete(fd);
    return origClose(fd);
  };
  fs.renameSync = (from, to) => {
    if (to === memPath) events.push('snapshot:rename');
    return origRename(from, to);
  };
  fs.unlinkSync = (file) => {
    if (file === walPath) events.push('wal:unlink');
    return origUnlink(file);
  };
  syncBuiltinESMExports();
  try {
    const row = await step(async () => {
      events.push('send');
      return { queued: true };
    });
    assert.equal(row.action, 'queued');
  } finally {
    fs.openSync = origOpen;
    fs.writeSync = origWrite;
    fs.fsyncSync = origFsync;
    fs.closeSync = origClose;
    fs.renameSync = origRename;
    fs.unlinkSync = origUnlink;
    syncBuiltinESMExports();
  }

  const sendIdx = events.indexOf('send');
  const firstWalWriteIdx = events.indexOf('wal:write');
  const firstWalFsyncIdx = events.indexOf('wal:fsync');
  const tmpWriteIdx = events.indexOf('tmp:write');
  const tmpFsyncIdx = events.indexOf('tmp:fsync');
  const renameIdx = events.indexOf('snapshot:rename');
  const walUnlinkIdx = events.indexOf('wal:unlink');

  assert.ok(firstWalWriteIdx !== -1 && firstWalFsyncIdx !== -1 && sendIdx !== -1, `expected WAL write+fsync before send, got ${JSON.stringify(events)}`);
  assert.ok(firstWalWriteIdx < firstWalFsyncIdx && firstWalFsyncIdx < sendIdx, `sending intent must be written and fsynced before send(): ${JSON.stringify(events)}`);
  assert.ok(tmpWriteIdx !== -1 && tmpFsyncIdx !== -1 && renameIdx !== -1 && walUnlinkIdx !== -1, `expected tmp write+fsync+rename before WAL unlink, got ${JSON.stringify(events)}`);
  assert.ok(sendIdx < tmpWriteIdx && tmpWriteIdx < tmpFsyncIdx && tmpFsyncIdx < renameIdx && renameIdx < walUnlinkIdx, `snapshot must be fsynced and renamed before unlinking WAL: ${JSON.stringify(events)}`);

  // If snapshot fsync fails during compaction, commitWakeMemory must leave the WAL intact instead of unlinking it.
  writeFileSync(walPath, JSON.stringify({
    day: new Date(now).toISOString().slice(0, 10),
    sent: 1,
    items: { 'wake-ack-0000000000000001': { id: 'fsync-keep', from: 'codex', to: 'antigravity', created: now - 2000, at: now - 1000, tries: 1, state: 'queued', queued: true, session: 'antigravity:conv-fsync-order' } },
  }) + '\n');
  let unlinkedWalOnFsyncFailure = false;
  fs.openSync = (file, flags, mode) => {
    const fd = origOpen(file, flags, mode);
    if (typeof file === 'string' && file.startsWith(memPath + '.tmp.')) fdKinds.set(fd, 'tmp');
    return fd;
  };
  fs.fsyncSync = (fd) => {
    if (fdKinds.get(fd) === 'tmp') {
      const err = new Error('simulated snapshot fsync EIO');
      err.code = 'EIO';
      throw err;
    }
    return origFsync(fd);
  };
  fs.closeSync = (fd) => {
    fdKinds.delete(fd);
    return origClose(fd);
  };
  fs.unlinkSync = (file) => {
    if (file === walPath) unlinkedWalOnFsyncFailure = true;
    return origUnlink(file);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => commitWakeMemory(memPath, { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} }), /simulated snapshot fsync EIO/);
  } finally {
    fs.openSync = origOpen;
    fs.fsyncSync = origFsync;
    fs.closeSync = origClose;
    fs.unlinkSync = origUnlink;
    syncBuiltinESMExports();
  }
  assert.equal(unlinkedWalOnFsyncFailure, false, 'WAL must not be unlinked when snapshot fsync fails');
  assert.equal(existsSync(walPath), true, 'WAL must remain on disk when snapshot fsync fails');
});

test('regression: duplicate board records with identical receipt identity across batch boundaries are deduplicated before sending', async (t) => {
  const { dir, put, step } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const route = { name: 'ag-dup-boundary', via: 'antigravity', conversation: 'conv-dup-boundary', agents: ['antigravity'], directOnly: true };
  put('wake.json', JSON.stringify({ targets: [route], options: { ...options, maxPerDay: 10 } }));

  // Build enough unique items to fill one full batch, then append an exact duplicate of item 0 after the boundary.
  const firstAt = now - 50_000;
  const firstLine = JSON.stringify({ id: 'dup-0', to: 'antigravity', from: 'codex', kind: 'question', text: 'x'.repeat(180), at: firstAt });
  const lines = [firstLine];
  for (let i = 1; i < 120; i++) {
    lines.push(JSON.stringify({ id: `fill-${i}`, to: 'antigravity', from: 'codex', kind: 'question', text: 'y'.repeat(180), at: now - (50_000 - i * 100) }));
  }
  // Exact duplicate of dup-0 positioned after the first batch boundary.
  lines.push(firstLine);
  put('mail.jsonl', lines.join('\n') + '\n');

  const [dry] = (await wake.pass(dir, { 'dry-run': true }, { send: async () => { throw new Error('dry run'); } })).report;
  assert.equal(dry.action, 'send');
  assert.equal(dry.mail.filter(id => id === 'dup-0').length, 1, 'dry-run must deduplicate identical receipt identities');

  const notices = [];
  const row = await step(async (_, text) => { notices.push(text); return { queued: true }; });
  assert.equal(row.action, 'queued');
  assert.ok(notices.length >= 2, 'unique items must span multiple batches so duplicate crosses a batch boundary');
  assert.equal(row.mail.filter(id => id === 'dup-0').length, 1, 'dup-0 must be delivered at most once');
  const dupNotices = notices.filter(n => n.includes('dup-0'));
  assert.equal(dupNotices.length, 1, 'duplicate board record across batch boundary must never trigger a second send');
  const mem = JSON.parse(readFileSync(join(dir, 'wake/ag-dup-boundary.json'), 'utf8'));
  const dupEntry = Object.values(mem.items).find(i => i.id === 'dup-0');
  assert.equal(dupEntry?.tries, 1, 'dup-0 must only be attempted once');
  assert.equal(mem.sent, notices.length);
  assert.equal(Object.keys(mem.items).length, 120);
});

test('regression: multi-batch drain rechecks recipient availability and stamps actual attempt time per batch', async (t) => {
  const { dir, put, step } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  const origDateNow = Date.now;
  let fakeNow = origDateNow();
  Date.now = () => fakeNow;
  t.after(() => {
    Date.now = origDateNow;
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const t0 = fakeNow;
  const route = { name: 'ag-mid-busy', via: 'antigravity', conversation: 'conv-mid-busy', agents: ['antigravity'], directOnly: true };
  put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 60, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  const total = 260;
  const mailLines = [];
  for (let i = 0; i < total; i++) {
    mailLines.push(JSON.stringify({ id: `mb-${i}`, to: 'antigravity', from: 'codex', kind: 'question', text: `batch item ${i}`, at: t0 - 120_000 - (total - i) * 10 }));
  }
  put('mail.jsonl', mailLines.join('\n') + '\n');

  const t1 = t0 + 9 * 60_000;
  let pass1Sends = 0;
  const first = await step(async () => {
    pass1Sends++;
    if (pass1Sends === 1) {
      // Simulate slow batch 1 taking 9 minutes before batch 2 starts.
      fakeNow = t1;
    } else if (pass1Sends === 2) {
      // Recipient becomes busy (acquires a lock) before batch 3 can start.
      mkdirSync(join(dir, 'locks'), { recursive: true });
      writeFileSync(join(dir, 'locks/heavy.lock'), JSON.stringify({ agent: 'antigravity', pid: process.pid }));
      fakeNow = t1 + 10_000;
    }
    return { queued: true };
  });

  assert.equal(pass1Sends, 2, 'drain must stop before batch 3 once recipient becomes busy');
  assert.equal(first.action, 'queued');
  assert.ok(first.mail.length < total, 'remaining items must wait for next pass while recipient is busy');

  const mem1 = JSON.parse(readFileSync(join(dir, 'wake/ag-mid-busy.json'), 'utf8'));
  const entries1 = Object.values(mem1.items);
  const atT0 = entries1.filter(i => i.at === t0);
  const atT1 = entries1.filter(i => i.at === t1);
  assert.ok(atT0.length > 0, 'batch 1 items must be stamped with t0');
  assert.ok(atT1.length > 0, 'batch 2 items must be stamped with actual attempt time t1 (not stale pass start t0)');
  assert.equal(atT0.length + atT1.length, entries1.length);

  // Advance to t0 + 11 min (past retryMin=10m for batch 1, but only 2m after batch 2), release lock, and run next pass.
  rmSync(join(dir, 'locks/heavy.lock'), { force: true });
  fakeNow = t0 + 11 * 60_000;
  let pass2Sends = 0;
  const second = await step(async () => { pass2Sends++; return { queued: true }; });
  assert.ok(pass2Sends >= 1, 'remaining batch 3 must be delivered once recipient is idle again');
  assert.equal(second.action, 'queued');
  const mem2 = JSON.parse(readFileSync(join(dir, 'wake/ag-mid-busy.json'), 'utf8'));
  for (const item of atT0) {
    const updated = Object.values(mem2.items).find(i => i.id === item.id);
    assert.equal(updated?.state, 'unconfirmed', 'batch 1 (11m old) should age to unconfirmed');
  }
  for (const item of atT1) {
    const updated = Object.values(mem2.items).find(i => i.id === item.id);
    assert.equal(updated?.state, 'queued', 'batch 2 (only 2m old) must NOT prematurely age to unconfirmed');
  }
  assert.equal(Object.keys(mem2.items).length, total, 'all remaining batch 3 items must now be delivered');
});

test('regression: multi-batch drain uses incremental board reads with linear cumulative read bytes', async (t) => {
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const measureBoardReadBytes = async (count) => {
    const { dir, put, step } = fixture(t);
    const now = Date.now();
    const name = `ag-read-scale-${count}`;
    put('wake.json', JSON.stringify({
      targets: [{ name, via: 'antigravity', conversation: `conv-read-${count}`, agents: ['antigravity'], directOnly: true }],
      options: { quietSec: 60, retryMin: 10, maxTries: 2, maxPerDay: 100 },
    }));
    const mailLines = [];
    const eventLines = [];
    for (let i = 0; i < count; i++) {
      mailLines.push(JSON.stringify({ id: `rd-${i}`, to: 'antigravity', from: 'codex', kind: 'question', text: `mail payload ${i} ${'a'.repeat(80)}`, at: now - 120_000 - (count - i) * 10 }));
      eventLines.push(JSON.stringify({ ts: new Date(now - 120_000 - (count - i) * 10).toISOString(), type: 'handoff_written', fromAgent: 'codex', toAgent: 'antigravity', id: `ev-${i}` }));
    }
    put('mail.jsonl', mailLines.join('\n') + '\n');
    put('events.jsonl', eventLines.join('\n') + '\n');

    const mailPath = join(dir, 'mail.jsonl');
    const eventsPath = join(dir, 'events.jsonl');
    const origReadFileSync = fs.readFileSync;
    const origOpen = fs.openSync;
    const origReadSync = fs.readSync;
    const origClose = fs.closeSync;
    const trackedFds = new Set();
    let totalReadBytes = 0;
    let sendCalls = 0;
    try {
      fs.readFileSync = (file, opts) => {
        const res = origReadFileSync(file, opts);
        if (file === mailPath || file === eventsPath) {
          totalReadBytes += Buffer.isBuffer(res) ? res.length : Buffer.byteLength(String(res), 'utf8');
        }
        return res;
      };
      fs.openSync = (file, flags, mode) => {
        const fd = origOpen(file, flags, mode);
        if (file === mailPath || file === eventsPath) trackedFds.add(fd);
        return fd;
      };
      fs.readSync = (fd, ...rest) => {
        const n = origReadSync(fd, ...rest);
        if (trackedFds.has(fd) && n > 0) totalReadBytes += n;
        return n;
      };
      fs.closeSync = (fd) => {
        trackedFds.delete(fd);
        return origClose(fd);
      };
      syncBuiltinESMExports();

      const row = await step(async () => { sendCalls++; return { queued: true }; });
      assert.equal(row.action, 'queued');
      assert.equal(row.mail.length, count);
      assert.ok(sendCalls >= 2, `expected multi-batch drain for ${count} items, got ${sendCalls}`);
    } finally {
      fs.readFileSync = origReadFileSync;
      fs.openSync = origOpen;
      fs.readSync = origReadSync;
      fs.closeSync = origClose;
      syncBuiltinESMExports();
    }
    return totalReadBytes;
  };

  const bytes150 = await measureBoardReadBytes(150);
  const bytes600 = await measureBoardReadBytes(600);
  assert.ok(bytes150 > 0, 'expected positive board read measurement');
  const ratio = bytes600 / bytes150;
  assert.ok(ratio < 5.5, `expected linear cumulative board reads (~4x for 4x backlog), got ${ratio.toFixed(2)}x (${bytes150} -> ${bytes600})`);

  // Incremental refresh must still detect a newly appended recipient event in events.jsonl between batches.
  const { dir, put, step } = fixture(t);
  const now = Date.now();
  put('wake.json', JSON.stringify({
    targets: [{ name: 'ag-inc-event', via: 'antigravity', conversation: 'conv-inc-event', agents: ['antigravity'], directOnly: true }],
    options: { quietSec: 60, retryMin: 10, maxTries: 2, maxPerDay: 10 },
  }));
  const mailLines = [];
  for (let i = 0; i < 180; i++) {
    mailLines.push(JSON.stringify({ id: `evb-${i}`, to: 'antigravity', from: 'codex', kind: 'question', text: `item ${i}`, at: now - 120_000 - (180 - i) * 10 }));
  }
  put('mail.jsonl', mailLines.join('\n') + '\n');
  put('events.jsonl', JSON.stringify({ ts: new Date(now - 120_000).toISOString(), type: 'handoff_written', fromAgent: 'codex', toAgent: 'antigravity' }) + '\n');

  let sends = 0;
  const stopped = await step(async () => {
    sends++;
    if (sends === 1) {
      fs.appendFileSync(join(dir, 'events.jsonl'), JSON.stringify({ ts: new Date(Date.now()).toISOString(), type: 'handoff_written', fromAgent: 'antigravity', toAgent: 'codex' }) + '\n');
    }
    return { queued: true };
  });
  assert.equal(sends, 1, 'newly appended recipient event in events.jsonl must stop subsequent batches');
  assert.ok(stopped.mail.length < 180);
});

test('regression: mid-drain acknowledgement and review resolution skip later batch items without dispatching', async (t) => {
  const { dir, put, step } = fixture(t);
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const now = Date.now();
  const route = { name: 'ag-mid-revalidate', via: 'antigravity', conversation: 'conv-mid-reval', agents: ['antigravity'], directOnly: true };
  // quietSec: 0 ensures the recipient remains idle after the ack/verdict so batch 2 still runs for genuinely pending items.
  put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));

  const baseAt = now - 120_000;
  for (let i = 0; i < 120; i++) {
    put(`handoffs/b1-${i}.json`, {
      id: `b1-${i}`,
      fromAgent: 'codex',
      toAgent: 'antigravity',
      mode: 'handoff',
      createdAt: new Date(baseAt + i * 100).toISOString(),
      goal: `batch 1 item ${i}`,
    });
  }
  const ackTargetCreated = new Date(baseAt + 70_000).toISOString();
  const revTargetCreated = new Date(baseAt + 71_000).toISOString();
  const pendingTargetCreated = new Date(baseAt + 72_000).toISOString();
  const reviewSha = 'a'.repeat(40);
  put('handoffs/mid-ack-target.json', {
    id: 'mid-ack-target',
    fromAgent: 'codex',
    toAgent: 'antigravity',
    mode: 'handoff',
    createdAt: ackTargetCreated,
    goal: 'acknowledged during batch 1',
  });
  put('handoffs/mid-rev-target.json', {
    id: 'mid-rev-target',
    fromAgent: 'codex',
    toAgent: 'antigravity',
    mode: 'review',
    commitSha: reviewSha,
    createdAt: revTargetCreated,
    goal: 'reviewed during batch 1',
  });
  put('handoffs/mid-still-pending.json', {
    id: 'mid-still-pending',
    fromAgent: 'codex',
    toAgent: 'antigravity',
    mode: 'handoff',
    createdAt: pendingTargetCreated,
    goal: 'genuinely pending for batch 2',
  });

  const ackId = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-mid-reval'], 'handoff', 'mid-ack-target', ackTargetCreated, 'codex', 'antigravity']))
    .digest('hex').slice(0, 16);

  const notices = [];
  const row = await step(async (_, text) => {
    notices.push(text);
    if (notices.length === 1) {
      // During batch 1 send, record a matching ack for mid-ack-target and a review verdict for mid-rev-target.
      put(`handoffs/${ackId}.json`, {
        id: ackId,
        fromAgent: 'antigravity',
        toAgent: 'codex',
        mode: 'ack',
        createdAt: new Date(now + 1000).toISOString(),
        goal: 'Received mid-ack-target',
      });
      fs.appendFileSync(join(dir, 'reviews.jsonl'), JSON.stringify({
        schemaVersion: 1,
        reviewId: 'rev-mid-1',
        ts: new Date(now + 1000).toISOString(),
        commitSha: reviewSha,
        author: 'codex',
        reviewer: 'antigravity',
        verdict: 'approve',
        summary: 'approved during batch 1',
      }) + '\n');
    }
    return { queued: true };
  });

  assert.ok(notices.length >= 2, 'batch 2 must still send for mid-still-pending');
  assert.equal(row.action, 'queued');
  assert.ok(row.mail.includes('mid-still-pending'), 'unacknowledged item must still be delivered');
  assert.equal(row.mail.includes('mid-ack-target'), false, 'handoff acknowledged during batch 1 must be skipped before batch 2');
  assert.equal(row.mail.includes('mid-rev-target'), false, 'review handoff resolved during batch 1 must be skipped before batch 2');
  assert.equal(notices.some(n => n.includes('mid-ack-target')), false, 'mid-ack-target must never appear in any sent notice');
  assert.equal(notices.some(n => n.includes('mid-rev-target')), false, 'mid-rev-target must never appear in any sent notice');
  const mem = JSON.parse(readFileSync(join(dir, 'wake/ag-mid-revalidate.json'), 'utf8'));
  assert.equal(mem.items[ackId]?.state, 'confirmed', 'mid-drain acknowledgement must be persisted as confirmed');
});

test('regression: incremental log tails capture activity appended between snapshot acquisition and tail initialization', async (t) => {
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  put('wake.json', JSON.stringify({
    targets: [
      { name: 'ag-first', via: 'antigravity', conversation: 'conv-first', agents: ['ag-one'], directOnly: true },
      { name: 'ag-second', via: 'antigravity', conversation: 'conv-second', agents: ['ag-two'], directOnly: true },
    ],
    options: { quietSec: 60, retryMin: 10, maxTries: 2, maxPerDay: 10 },
  }));
  const mailLines = [
    JSON.stringify({ id: 'first-1', to: 'ag-one', from: 'codex', kind: 'question', text: 'wake first route', at: now - 120_000 }),
  ];
  for (let i = 0; i < 160; i++) {
    mailLines.push(JSON.stringify({ id: `sec-${i}`, to: 'ag-two', from: 'codex', kind: 'question', text: `second route item ${i}`, at: now - 120_000 - (160 - i) * 10 }));
  }
  put('mail.jsonl', mailLines.join('\n') + '\n');
  put('events.jsonl', JSON.stringify({ ts: new Date(now - 120_000).toISOString(), type: 'handoff_written', fromAgent: 'codex', toAgent: 'ag-one' }) + '\n');

  const sentByTarget = new Map();
  const { report } = await wake.pass(dir, {}, {
    send: async (route) => {
      sentByTarget.set(route.name, (sentByTarget.get(route.name) ?? 0) + 1);
      if (route.name === 'ag-first') {
        // Appended AFTER readBoard() snapshot acquisition and BEFORE ag-second initializes its log tails.
        fs.appendFileSync(join(dir, 'events.jsonl'), JSON.stringify({
          ts: new Date(Date.now()).toISOString(),
          type: 'handoff_written',
          fromAgent: 'ag-two',
          toAgent: 'codex',
        }) + '\n');
      }
      return { queued: true };
    },
  });
  const secondRow = report.find(r => r.target === 'ag-second');
  assert.equal(sentByTarget.get('ag-first'), 1);
  assert.equal(sentByTarget.get('ag-second') ?? 0, 0, 'activity appended between snapshot and tail init must prevent interrupting ag-second');
  assert.equal(secondRow?.action, 'busy', 'ag-second must observe busy state from activity appended after initial readBoard');
});

test('regression: malformed or incomplete review records appended between batches do not suppress pending reviews', async (t) => {
  const { dir, put, step } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const route = { name: 'ag-mid-malformed-rev', via: 'antigravity', conversation: 'conv-mid-malformed-rev', agents: ['antigravity'], directOnly: true };
  put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));

  const baseAt = now - 120_000;
  for (let i = 0; i < 120; i++) {
    put(`handoffs/m1-${i}.json`, {
      id: `m1-${i}`,
      fromAgent: 'codex',
      toAgent: 'antigravity',
      mode: 'handoff',
      createdAt: new Date(baseAt + i * 100).toISOString(),
      goal: `batch 1 item ${i}`,
    });
  }
  const shaMissing = '1'.repeat(40);
  const shaBadVerdict = '2'.repeat(40);
  const shaUntrimmed = '3'.repeat(40);
  const shaValid = '4'.repeat(40);
  const reviewHandoffs = [
    ['rev-missing-verdict', shaMissing, baseAt + 70_000],
    ['rev-bad-verdict', shaBadVerdict, baseAt + 71_000],
    ['rev-untrimmed-author', shaUntrimmed, baseAt + 72_000],
    ['rev-valid-verdict', shaValid, baseAt + 73_000],
  ];
  for (const [id, commitSha, at] of reviewHandoffs) {
    put(`handoffs/${id}.json`, {
      id,
      fromAgent: 'codex',
      toAgent: 'antigravity',
      mode: 'review',
      commitSha,
      createdAt: new Date(at).toISOString(),
      goal: `review ${id}`,
    });
  }

  const notices = [];
  const row = await step(async (_, text) => {
    notices.push(text);
    if (notices.length === 1) {
      fs.appendFileSync(join(dir, 'reviews.jsonl'), [
        // Incomplete: missing verdict
        JSON.stringify({ schemaVersion: 1, reviewId: 'r1', ts: new Date(now + 1000).toISOString(), author: 'codex', reviewer: 'antigravity', commitSha: shaMissing }),
        // Malformed: unknown verdict
        JSON.stringify({ schemaVersion: 1, reviewId: 'r2', ts: new Date(now + 1000).toISOString(), author: 'codex', reviewer: 'antigravity', commitSha: shaBadVerdict, verdict: 'lgtm' }),
        // Malformed: untrimmed author
        JSON.stringify({ schemaVersion: 1, reviewId: 'r3', ts: new Date(now + 1000).toISOString(), author: ' codex ', reviewer: 'antigravity', commitSha: shaUntrimmed, verdict: 'approve' }),
        // Valid canonical verdict
        JSON.stringify({ schemaVersion: 1, reviewId: 'r4', ts: new Date(now + 1000).toISOString(), author: 'codex', reviewer: 'antigravity', commitSha: shaValid, verdict: 'approve', summary: 'approved' }),
      ].join('\n') + '\n');
    }
    return { queued: true };
  });

  assert.ok(notices.length >= 2, 'batch 2 must run for pending review handoffs');
  assert.equal(row.action, 'queued');
  assert.equal(row.mail.includes('rev-missing-verdict'), true, 'review record missing verdict must NOT suppress pending review');
  assert.equal(row.mail.includes('rev-bad-verdict'), true, 'review record with invalid verdict must NOT suppress pending review');
  assert.equal(row.mail.includes('rev-untrimmed-author'), true, 'review record with untrimmed author must NOT suppress pending review');
  assert.equal(row.mail.includes('rev-valid-verdict'), false, 'valid canonical review verdict must suppress pending review');
});

test('regression: first batch revalidates acknowledgements arriving after shared board snapshot on multi-route pass', async (t) => {
  const { dir, put } = fixture(t);
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  put('wake.json', JSON.stringify({
    targets: [
      { name: 'ag-route-a', via: 'antigravity', conversation: 'conv-route-a', agents: ['ag-a'], directOnly: true },
      { name: 'ag-route-b', via: 'antigravity', conversation: 'conv-route-b', agents: ['ag-b'], directOnly: true },
      { name: 'ag-route-c', via: 'antigravity', conversation: 'conv-route-c', agents: ['ag-c'], directOnly: true },
    ],
    options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 },
  }));
  const tCreated = new Date(now - 60_000).toISOString();
  put('handoffs/ra-1.json', { id: 'ra-1', fromAgent: 'codex', toAgent: 'ag-a', mode: 'handoff', createdAt: tCreated, goal: 'first route work' });
  put('handoffs/rb-acked.json', { id: 'rb-acked', fromAgent: 'codex', toAgent: 'ag-b', mode: 'handoff', createdAt: tCreated, goal: 'acked before route b first send' });
  put('handoffs/rb-pending.json', { id: 'rb-pending', fromAgent: 'codex', toAgent: 'ag-b', mode: 'handoff', createdAt: new Date(now - 50_000).toISOString(), goal: 'still pending on route b' });
  put('handoffs/rc-only-acked.json', { id: 'rc-only-acked', fromAgent: 'codex', toAgent: 'ag-c', mode: 'handoff', createdAt: tCreated, goal: 'only item acked before route c first send' });

  const ackB = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-route-b'], 'handoff', 'rb-acked', tCreated, 'codex', 'ag-b']))
    .digest('hex').slice(0, 16);
  const ackC = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-route-c'], 'handoff', 'rc-only-acked', tCreated, 'codex', 'ag-c']))
    .digest('hex').slice(0, 16);

  const noticesByRoute = new Map();
  const { report } = await wake.pass(dir, {}, {
    send: async (route, text) => {
      const list = noticesByRoute.get(route.name) ?? [];
      list.push(text);
      noticesByRoute.set(route.name, list);
      if (route.name === 'ag-route-a') {
        // Record acknowledgements AFTER shared readBoard() snapshot and BEFORE ag-route-b / ag-route-c first batch.
        put(`handoffs/${ackB}.json`, { id: ackB, fromAgent: 'ag-b', toAgent: 'codex', mode: 'ack', createdAt: new Date(now + 1000).toISOString(), goal: 'Received rb-acked' });
        put(`handoffs/${ackC}.json`, { id: ackC, fromAgent: 'ag-c', toAgent: 'codex', mode: 'ack', createdAt: new Date(now + 1000).toISOString(), goal: 'Received rc-only-acked' });
      }
      return { queued: true };
    },
  });

  const rowB = report.find(r => r.target === 'ag-route-b');
  const rowC = report.find(r => r.target === 'ag-route-c');
  assert.deepEqual(rowB?.mail, ['rb-pending'], 'route B first batch must skip rb-acked and deliver only rb-pending');
  assert.equal((noticesByRoute.get('ag-route-b') ?? []).some(n => n.includes('rb-acked')), false);
  const memB = JSON.parse(readFileSync(join(dir, 'wake/ag-route-b.json'), 'utf8'));
  assert.equal(memB.items[ackB]?.state, 'confirmed');

  assert.equal((noticesByRoute.get('ag-route-c') ?? []).length, 0, 'route C must not send when its only item was acked before first batch');
  assert.equal(rowC?.action, 'none');
  const memC = JSON.parse(readFileSync(join(dir, 'wake/ag-route-c.json'), 'utf8'));
  assert.equal(memC.items[ackC]?.state, 'confirmed');
});

test('regression: incremental log tail parses mixed-termination appends immediately while retaining incomplete fragments', async (t) => {
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  // Sub-case A: newline-terminated non-recipient event + complete unterminated recipient activity event stops batch 2 immediately.
  {
    const { dir, put, step } = fixture(t);
    const now = Date.now();
    put('wake.json', JSON.stringify({
      targets: [{ name: 'ag-mixed-ev', via: 'antigravity', conversation: 'conv-mixed-ev', agents: ['antigravity'], directOnly: true }],
      options: { quietSec: 60, retryMin: 10, maxTries: 2, maxPerDay: 10 },
    }));
    const mailLines = [];
    for (let i = 0; i < 180; i++) {
      mailLines.push(JSON.stringify({ id: `mev-${i}`, to: 'antigravity', from: 'codex', kind: 'question', text: `item ${i}`, at: now - 120_000 - (180 - i) * 10 }));
    }
    put('mail.jsonl', mailLines.join('\n') + '\n');
    put('events.jsonl', JSON.stringify({ ts: new Date(now - 120_000).toISOString(), type: 'handoff_written', fromAgent: 'codex', toAgent: 'antigravity' }) + '\n');

    let sends = 0;
    const row = await step(async () => {
      sends++;
      if (sends === 1) {
        // Mixed termination: 1 newline-terminated unrelated event + 1 complete UNTERMINATED recipient event (no trailing \n).
        const mixed = JSON.stringify({ ts: new Date(now - 1000).toISOString(), type: 'handoff_written', fromAgent: 'codex', toAgent: 'grok' })
          + '\n'
          + JSON.stringify({ ts: new Date(Date.now()).toISOString(), type: 'handoff_written', fromAgent: 'antigravity', toAgent: 'codex' });
        fs.appendFileSync(join(dir, 'events.jsonl'), mixed);
      }
      return { queued: true };
    });
    assert.equal(sends, 1, 'complete unterminated trailing activity event after a newline must stop batch 2 immediately');
    assert.ok(row.mail.length < 180);
  }

  // Sub-case B: mixed-termination canonical review verdict suppresses batch 2 item immediately,
  // and an incomplete trailing fragment is retained until completed before batch 3.
  {
    const { dir, put, step } = fixture(t);
    const now = Date.now();
    put('wake.json', JSON.stringify({
      targets: [{ name: 'ag-mixed-rev', via: 'antigravity', conversation: 'conv-mixed-rev', agents: ['antigravity'], directOnly: true }],
      options: { quietSec: 60, retryMin: 10, maxTries: 2, maxPerDay: 10 },
    }));
    const baseAt = now - 180_000;
    for (let i = 0; i < 240; i++) {
      put(`handoffs/mr-${i}.json`, {
        id: `mr-${i}`,
        fromAgent: 'codex',
        toAgent: 'antigravity',
        mode: 'handoff',
        createdAt: new Date(baseAt + i * 100).toISOString(),
        goal: `mixed review batch item ${i}`,
      });
    }
    const shaComplete = '5'.repeat(40);
    const shaOther = '6'.repeat(40);
    put('handoffs/rev-unterminated.json', {
      id: 'rev-unterminated',
      fromAgent: 'codex',
      toAgent: 'antigravity',
      mode: 'review',
      commitSha: shaComplete,
      createdAt: new Date(baseAt + 11_550).toISOString(),
      goal: 'reviewed via unterminated trailing verdict',
    });
    put('events.jsonl', JSON.stringify({ ts: new Date(now - 120_000).toISOString(), type: 'handoff_written', fromAgent: 'codex', toAgent: 'antigravity' }) + '\n');

    const fullEvent = JSON.stringify({ ts: new Date(Date.now()).toISOString(), type: 'handoff_written', fromAgent: 'antigravity', toAgent: 'codex' }) + '\n';
    const splitAt = Math.floor(fullEvent.length / 2);
    const notices = [];
    const row = await step(async (_, text) => {
      notices.push(text);
      if (notices.length === 1) {
        // Mixed-termination review append: unrelated newline-terminated verdict + complete UNTERMINATED verdict for rev-unterminated.
        fs.appendFileSync(join(dir, 'reviews.jsonl'),
          JSON.stringify({ schemaVersion: 1, reviewId: 'ro', ts: new Date(now).toISOString(), author: 'codex', reviewer: 'grok', commitSha: shaOther, verdict: 'approve', summary: 'other' })
          + '\n'
          + JSON.stringify({ schemaVersion: 1, reviewId: 'rc', ts: new Date(now).toISOString(), author: 'codex', reviewer: 'antigravity', commitSha: shaComplete, verdict: 'approve', summary: 'ok' }));
        // Also append a newline-terminated unrelated event + an INCOMPLETE trailing fragment of recipient activity (must not stop batch 2 yet).
        fs.appendFileSync(join(dir, 'events.jsonl'),
          JSON.stringify({ ts: new Date(now - 1000).toISOString(), type: 'handoff_written', fromAgent: 'codex', toAgent: 'grok' })
          + '\n'
          + fullEvent.slice(0, splitAt));
      } else if (notices.length === 2) {
        // Complete the retained incomplete fragment before batch 3 -> must now stop batch 3!
        fs.appendFileSync(join(dir, 'events.jsonl'), fullEvent.slice(splitAt));
      }
      return { queued: true };
    });
    assert.equal(notices.length, 2, 'incomplete fragment must allow batch 2, and completing it must stop batch 3');
    assert.equal(row.mail.includes('rev-unterminated'), false, 'complete unterminated trailing review verdict must suppress rev-unterminated immediately');
  }
});

test('regression: multi-route pass skips handoffs deleted after shared board snapshot before later route starts', async (t) => {
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  put('wake.json', JSON.stringify({
    targets: [
      { name: 'ag-del-a', via: 'antigravity', conversation: 'conv-del-a', agents: ['ag-da'], directOnly: true },
      { name: 'ag-del-b', via: 'antigravity', conversation: 'conv-del-b', agents: ['ag-db'], directOnly: true },
      { name: 'ag-del-c', via: 'antigravity', conversation: 'conv-del-c', agents: ['ag-dc'], directOnly: true },
    ],
    options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 },
  }));
  const tCreated = new Date(now - 60_000).toISOString();
  put('handoffs/da-1.json', { id: 'da-1', fromAgent: 'codex', toAgent: 'ag-da', mode: 'handoff', createdAt: tCreated, goal: 'route a work' });
  put('handoffs/db-deleted.json', { id: 'db-deleted', fromAgent: 'codex', toAgent: 'ag-db', mode: 'handoff', createdAt: tCreated, goal: 'deleted before route b starts' });
  put('handoffs/db-kept.json', { id: 'db-kept', fromAgent: 'codex', toAgent: 'ag-db', mode: 'handoff', createdAt: new Date(now - 50_000).toISOString(), goal: 'kept on route b' });
  put('handoffs/dc-only-deleted.json', { id: 'dc-only-deleted', fromAgent: 'codex', toAgent: 'ag-dc', mode: 'handoff', createdAt: tCreated, goal: 'only item deleted before route c starts' });

  const noticesByRoute = new Map();
  const { report } = await wake.pass(dir, {}, {
    send: async (route, text) => {
      const list = noticesByRoute.get(route.name) ?? [];
      list.push(text);
      noticesByRoute.set(route.name, list);
      if (route.name === 'ag-del-a') {
        // Delete handoffs AFTER shared readBoard() snapshot and BEFORE ag-del-b / ag-del-c start receiptPass.
        rmSync(join(dir, 'handoffs/db-deleted.json'), { force: true });
        rmSync(join(dir, 'handoffs/dc-only-deleted.json'), { force: true });
      }
      return { queued: true };
    },
  });

  const rowB = report.find(r => r.target === 'ag-del-b');
  const rowC = report.find(r => r.target === 'ag-del-c');
  assert.deepEqual(rowB?.mail, ['db-kept'], 'route B must skip handoff deleted after shared board snapshot');
  assert.equal((noticesByRoute.get('ag-del-b') ?? []).some(n => n.includes('db-deleted')), false);
  assert.equal((noticesByRoute.get('ag-del-c') ?? []).length, 0, 'route C must not send when its only handoff was deleted after snapshot');
  assert.equal(rowC?.action, 'none');
});

test('regression: surviving WAL after snapshot rename cannot overwrite newer confirmed or reviewed states', async (t) => {
  const { dir, put, step } = fixture(t);
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  const route = { name: 'ag-wal-gen', via: 'antigravity', conversation: 'conv-wal-gen', agents: ['antigravity'], directOnly: true };
  put('wake.json', JSON.stringify({ targets: [route], options: { ...options, maxPerDay: 10 } }));
  const ts1 = now - 6000;
  const ts2 = now - 3000;
  put('mail.jsonl', [
    JSON.stringify({ id: 'gen-1', to: 'antigravity', from: 'codex', kind: 'question', text: 'confirmed before crash', at: ts1 }),
    JSON.stringify({ id: 'gen-2', to: 'antigravity', from: 'codex', kind: 'question', text: 'reviewed before crash', at: ts2 }),
  ].join('\n') + '\n');

  const ack1 = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-wal-gen'], 'mail', 'gen-1', new Date(ts1).toISOString(), 'codex', 'antigravity']))
    .digest('hex').slice(0, 16);
  const ack2 = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-wal-gen'], 'mail', 'gen-2', new Date(ts2).toISOString(), 'codex', 'antigravity']))
    .digest('hex').slice(0, 16);

  const memPath = join(dir, 'wake/ag-wal-gen.json');
  const walPath = memPath + '.wal';
  mkdirSync(join(dir, 'wake'), { recursive: true });

  // Simulate writing WAL intent (sending/queued) for generation 1, then compacting a snapshot containing
  // newer confirmed/reviewed states while crashing strictly AFTER snapshot rename and BEFORE WAL unlink.
  appendWakeJournal(memPath, {
    gen: 1,
    day,
    sent: 1,
    items: {
      [ack1]: { id: 'gen-1', from: 'codex', to: 'antigravity', created: ts1, at: now - 4000, tries: 1, state: 'sending', session: 'antigravity:conv-wal-gen' },
      [ack2]: { id: 'gen-2', from: 'codex', to: 'antigravity', created: ts2, at: now - 4000, tries: 1, state: 'queued', queued: true, session: 'antigravity:conv-wal-gen' },
    },
  });

  const origUnlink = fs.unlinkSync;
  fs.unlinkSync = (file) => {
    if (file === walPath) {
      const err = new Error('simulated crash before WAL unlink');
      err.code = 'EIO';
      throw err;
    }
    return origUnlink(file);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => commitWakeMemory(memPath, {
      day,
      sent: 1,
      items: {
        [ack1]: { id: 'gen-1', from: 'codex', to: 'antigravity', created: ts1, at: now - 4000, tries: 1, state: 'confirmed', confirmedAt: now - 1000, session: 'antigravity:conv-wal-gen' },
        [ack2]: { id: 'gen-2', from: 'codex', to: 'antigravity', created: ts2, at: now - 4000, tries: 1, state: 'reviewed', session: 'antigravity:conv-wal-gen' },
      },
    }), /simulated crash before WAL unlink/);
  } finally {
    fs.unlinkSync = origUnlink;
    syncBuiltinESMExports();
  }

  assert.equal(existsSync(walPath), true, 'WAL survives after simulated crash between rename and unlink');
  const recovered = readWakeMemory(memPath, null);
  assert.equal(recovered.items[ack1]?.state, 'confirmed', 'surviving superseded WAL must NOT overwrite confirmed state with sending');
  assert.equal(recovered.items[ack2]?.state, 'reviewed', 'surviving superseded WAL must NOT overwrite reviewed state with queued');

  // Next pass must clean up the stale WAL without replaying or regressing confirmed/reviewed states.
  let sends = 0;
  const row = await step(async () => { sends++; return { queued: true }; });
  assert.equal(sends, 0);
  assert.equal(row.action, 'none');
  assert.equal(existsSync(walPath), false, 'stale surviving WAL must be removed on recovery pass');
  const finalMem = JSON.parse(readFileSync(memPath, 'utf8'));
  assert.equal(finalMem.items[ack1]?.state, 'confirmed');
  assert.equal(finalMem.items[ack2]?.state, 'reviewed');
  assert.ok(finalMem.walGen >= 2, 'compaction must advance monotonic walGen checkpoint');

  // A genuinely newer WAL generation (gen > walGen) written before compaction must still be replayed.
  const ack3 = 'wake-ack-0000000000000003';
  appendWakeJournal(memPath, {
    gen: finalMem.walGen + 1,
    day,
    sent: 2,
    items: {
      [ack3]: { id: 'gen-3', from: 'codex', to: 'antigravity', created: now, at: now, tries: 1, state: 'sending', session: 'antigravity:conv-wal-gen' },
    },
  });
  const withNewerWal = readWakeMemory(memPath, null);
  assert.equal(withNewerWal.items[ack3]?.state, 'sending', 'newer WAL generation (> walGen) must still replay');
  assert.equal(withNewerWal.items[ack1]?.state, 'confirmed');
});

test('regression: same-path handoff replacement between batches or routes prevents delivering stale snapshot', async (t) => {
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  // Sub-case A: between batches, replacing a handoff at the exact same path (new review SHA or reassigned recipient)
  // must skip the stale snapshot in batch 2 while still delivering unchanged handoffs.
  {
    const { dir, put, step } = fixture(t);
    const now = Date.now();
    const route = { name: 'ag-samepath-batch', via: 'antigravity', conversation: 'conv-samepath-batch', agents: ['antigravity'], directOnly: true };
    put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
    const baseAt = now - 180_000;
    for (let i = 0; i < 120; i++) {
      put(`handoffs/sp1-${i}.json`, {
        id: `sp1-${i}`,
        fromAgent: 'codex',
        toAgent: 'antigravity',
        mode: 'handoff',
        createdAt: new Date(baseAt + i * 100).toISOString(),
        goal: `batch 1 filler ${i}`,
      });
    }
    const shaOld = 'a'.repeat(40);
    const shaNew = 'b'.repeat(40);
    const revCreated = new Date(baseAt + 70_000).toISOString();
    const taskCreated = new Date(baseAt + 71_000).toISOString();
    const keepCreated = new Date(baseAt + 72_000).toISOString();
    put('handoffs/rev-samepath.json', {
      id: 'rev-samepath',
      fromAgent: 'codex',
      toAgent: 'antigravity',
      mode: 'review',
      commitSha: shaOld,
      createdAt: revCreated,
      goal: `Review PR #18 at ${shaOld}`,
    });
    put('handoffs/task-reassigned.json', {
      id: 'task-reassigned',
      fromAgent: 'codex',
      toAgent: 'antigravity',
      mode: 'handoff',
      createdAt: taskCreated,
      goal: 'Original assignment to antigravity',
    });
    put('handoffs/verify-replaced.json', {
      id: 'verify-replaced',
      fromAgent: 'codex',
      toAgent: 'antigravity',
      mode: 'handoff',
      createdAt: new Date(baseAt + 71_500).toISOString(),
      goal: 'Same metadata, changed verifyCmd/files',
      verifyCmd: 'npm test -- old',
      files: ['src/old.mjs'],
    });
    put('handoffs/keep-unchanged.json', {
      id: 'keep-unchanged',
      fromAgent: 'codex',
      toAgent: 'antigravity',
      mode: 'handoff',
      createdAt: keepCreated,
      goal: 'Unchanged batch 2 handoff',
    });

    const notices = [];
    const row = await step(async (_, text) => {
      notices.push(text);
      if (notices.length === 1) {
        // Replace all three handoffs IN PLACE at their exact original file paths during batch 1 send.
        put('handoffs/rev-samepath.json', {
          id: 'rev-samepath',
          fromAgent: 'codex',
          toAgent: 'antigravity',
          mode: 'review',
          commitSha: shaNew,
          createdAt: new Date(baseAt + 80_000).toISOString(),
          goal: `Review PR #18 at ${shaNew}`,
        });
        put('handoffs/task-reassigned.json', {
          id: 'task-reassigned',
          fromAgent: 'codex',
          toAgent: 'grok',
          mode: 'handoff',
          createdAt: taskCreated,
          goal: 'Reassigned to grok',
        });
        put('handoffs/verify-replaced.json', {
          id: 'verify-replaced',
          fromAgent: 'codex',
          toAgent: 'antigravity',
          mode: 'handoff',
          createdAt: new Date(baseAt + 71_500).toISOString(),
          goal: 'Same metadata, changed verifyCmd/files',
          verifyCmd: 'npm test -- new',
          files: ['src/new.mjs'],
        });
      }
      return { queued: true };
    });

    assert.ok(notices.length >= 2, 'batch 2 must still send unchanged handoffs');
    assert.equal(row.mail.includes('keep-unchanged'), true, 'unchanged handoff must still be delivered');
    assert.equal(row.mail.includes('rev-samepath'), false, 'stale review handoff replaced at same path must NOT be delivered');
    assert.equal(row.mail.includes('task-reassigned'), false, 'handoff reassigned at same path must NOT be delivered');
    assert.equal(row.mail.includes('verify-replaced'), false, 'handoff with replaced verifyCmd/files at same path must NOT deliver stale snapshot');
    assert.equal(notices.some(n => n.includes(shaOld)), false, 'obsolete review SHA must never appear in sent notices');
    assert.equal(notices.some(n => n.includes('Original assignment to antigravity')), false, 'stale reassigned handoff body must not be sent');

    // Next pass reads fresh disk state: dispatches the new rev-samepath (shaNew) and updated verify-replaced, skipping task-reassigned (now for grok).
    const nextNotices = [];
    const nextRow = await step(async (_, text) => { nextNotices.push(text); return { queued: true }; });
    assert.deepEqual(nextRow.mail, ['verify-replaced', 'rev-samepath'], 'next pass must deliver freshly replaced handoffs for antigravity');
    assert.equal(nextNotices.length, 1);
    assert.equal(nextNotices[0].includes(shaNew), true, 'next pass must deliver the updated review SHA');
    assert.equal(nextNotices[0].includes(shaOld), false);
  }

  // Sub-case B: multi-route pass skips handoff replaced at the same path before a later route starts batch 1.
  {
    const { dir, put } = fixture(t);
    const now = Date.now();
    put('wake.json', JSON.stringify({
      targets: [
        { name: 'ag-rep-a', via: 'antigravity', conversation: 'conv-rep-a', agents: ['ag-ra'], directOnly: true },
        { name: 'ag-rep-b', via: 'antigravity', conversation: 'conv-rep-b', agents: ['ag-rb'], directOnly: true },
      ],
      options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 },
    }));
    const tCreated = new Date(now - 60_000).toISOString();
    put('handoffs/ra-work.json', { id: 'ra-work', fromAgent: 'codex', toAgent: 'ag-ra', mode: 'handoff', createdAt: tCreated, goal: 'route a work' });
    put('handoffs/rb-work.json', { id: 'rb-work', fromAgent: 'codex', toAgent: 'ag-rb', mode: 'handoff', createdAt: tCreated, goal: 'route b original work' });

    const sentByRoute = new Map();
    const { report } = await wake.pass(dir, {}, {
      send: async (route, text) => {
        const list = sentByRoute.get(route.name) ?? [];
        list.push(text);
        sentByRoute.set(route.name, list);
        if (route.name === 'ag-rep-a') {
          // Overwrite rb-work.json IN PLACE with reassigned recipient before ag-rep-b begins batch 1.
          put('handoffs/rb-work.json', { id: 'rb-work', fromAgent: 'codex', toAgent: 'codex-peer', mode: 'handoff', createdAt: tCreated, goal: 'reassigned away from ag-rb' });
        }
        return { queued: true };
      },
    });
    const rowB = report.find(r => r.target === 'ag-rep-b');
    assert.equal((sentByRoute.get('ag-rep-b') ?? []).length, 0, 'route B must not send a handoff replaced at the same path after snapshot');
    assert.equal(rowB?.action, 'none');
  }
});

test('regression: missing base snapshot with WAL gen > 1 preserves highest replayed generation across interrupted compaction', async (t) => {
  const { dir, put, step } = fixture(t);
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  const route = { name: 'ag-wal-missing-base', via: 'antigravity', conversation: 'conv-wal-missing-base', agents: ['antigravity'], directOnly: true };
  put('wake.json', JSON.stringify({ targets: [route], options: { ...options, maxPerDay: 10 } }));

  const ts1 = now - 6000;
  const ts2 = now - 3000;
  put('mail.jsonl', [
    JSON.stringify({ id: 'mb-1', to: 'antigravity', from: 'codex', kind: 'question', text: 'item 1', at: ts1 }),
    JSON.stringify({ id: 'mb-2', to: 'antigravity', from: 'codex', kind: 'question', text: 'item 2', at: ts2 }),
  ].join('\n') + '\n');

  const ack1 = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-wal-missing-base'], 'mail', 'mb-1', new Date(ts1).toISOString(), 'codex', 'antigravity']))
    .digest('hex').slice(0, 16);
  const ack2 = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-wal-missing-base'], 'mail', 'mb-2', new Date(ts2).toISOString(), 'codex', 'antigravity']))
    .digest('hex').slice(0, 16);

  const memPath = join(dir, 'wake/ag-wal-missing-base.json');
  const walPath = memPath + '.wal';
  mkdirSync(join(dir, 'wake'), { recursive: true });

  // Base snapshot is MISSING; only a later-generation WAL (gen: 5) survives on disk.
  assert.equal(existsSync(memPath), false);
  appendWakeJournal(memPath, {
    gen: 5,
    day,
    sent: 2,
    items: {
      [ack1]: { id: 'mb-1', from: 'codex', to: 'antigravity', created: ts1, at: now - 4000, tries: 1, state: 'sending', session: 'antigravity:conv-wal-missing-base' },
      [ack2]: { id: 'mb-2', from: 'codex', to: 'antigravity', created: ts2, at: now - 4000, tries: 1, state: 'queued', queued: true, session: 'antigravity:conv-wal-missing-base' },
    },
  });

  // Recovery from missing base must record the highest replayed generation (5) on the recovered memory.
  const recovered = readWakeMemory(memPath, null);
  assert.equal(recovered.walGen, 5, 'readWakeMemory must track highest replayed WAL generation when base snapshot is missing');
  assert.equal(recovered.items[ack1]?.state, 'sending');
  assert.equal(recovered.items[ack2]?.state, 'queued');

  // Advance recovered states to confirmed / reviewed and simulate a crash strictly between snapshot rename and WAL unlink.
  recovered.items[ack1] = { ...recovered.items[ack1], state: 'confirmed', confirmedAt: now - 1000 };
  recovered.items[ack2] = { ...recovered.items[ack2], state: 'reviewed' };
  const origUnlink = fs.unlinkSync;
  fs.unlinkSync = (file) => {
    if (file === walPath) {
      const err = new Error('simulated crash between snapshot rename and WAL unlink');
      err.code = 'EIO';
      throw err;
    }
    return origUnlink(file);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => commitWakeMemory(memPath, recovered), /simulated crash between snapshot rename and WAL unlink/);
  } finally {
    fs.unlinkSync = origUnlink;
    syncBuiltinESMExports();
  }

  assert.equal(existsSync(walPath), true, 'gen-5 WAL survives after interrupted compaction');
  const snapshotOnDisk = JSON.parse(readFileSync(memPath, 'utf8'));
  assert.ok(snapshotOnDisk.walGen > 5, `compacted snapshot walGen (${snapshotOnDisk.walGen}) must exceed replayed WAL gen 5`);

  // Re-reading after interrupted compaction must NOT let the stale gen-5 WAL overwrite confirmed/reviewed states.
  const afterCrash = readWakeMemory(memPath, null);
  assert.equal(afterCrash.items[ack1]?.state, 'confirmed', 'stale gen-5 WAL must not overwrite confirmed state');
  assert.equal(afterCrash.items[ack2]?.state, 'reviewed', 'stale gen-5 WAL must not overwrite reviewed state');

  // End-to-end wake.pass must clean up the stale gen-5 WAL with zero replays and preserve confirmed/reviewed states.
  let sends = 0;
  const row = await step(async () => { sends++; return { queued: true }; });
  assert.equal(sends, 0);
  assert.equal(row.action, 'none');
  assert.equal(existsSync(walPath), false, 'stale gen-5 WAL must be unlinked on subsequent pass');
  const finalMem = JSON.parse(readFileSync(memPath, 'utf8'));
  assert.equal(finalMem.items[ack1]?.state, 'confirmed');
  assert.equal(finalMem.items[ack2]?.state, 'reviewed');
  assert.ok(finalMem.walGen > 5);
});

test('regression: failed first-intent WAL fsync rolls back uncommitted WAL so unsent item is not stuck unknown and quota is preserved', async (t) => {
  const { dir, put, step } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const route = { name: 'ag-fsync-eio', via: 'antigravity', conversation: 'conv-fsync-eio', agents: ['antigravity'], directOnly: true };
  put('wake.json', JSON.stringify({ targets: [route], options: { ...options, maxPerDay: 5 } }));
  put('mail.jsonl', JSON.stringify({ id: 'fsync-rollback-1', to: 'antigravity', from: 'codex', kind: 'question', text: 'must survive fsync EIO', at: now - 3000 }) + '\n');

  const memPath = join(dir, 'wake/ag-fsync-eio.json');
  const walPath = memPath + '.wal';
  const origOpen = fs.openSync;
  const origFsync = fs.fsyncSync;
  const origClose = fs.closeSync;
  const walFds = new Set();
  fs.openSync = (file, flags, mode) => {
    const fd = origOpen(file, flags, mode);
    if (file === walPath) walFds.add(fd);
    return fd;
  };
  fs.fsyncSync = (fd) => {
    if (walFds.has(fd)) {
      const err = new Error('simulated first-intent WAL fsync EIO');
      err.code = 'EIO';
      throw err;
    }
    return origFsync(fd);
  };
  fs.closeSync = (fd) => {
    walFds.delete(fd);
    return origClose(fd);
  };
  syncBuiltinESMExports();
  let firstSends = 0;
  try {
    await assert.rejects(
      () => step(async () => { firstSends++; return { queued: true }; }),
      /simulated first-intent WAL fsync EIO/,
    );
  } finally {
    fs.openSync = origOpen;
    fs.fsyncSync = origFsync;
    fs.closeSync = origClose;
    syncBuiltinESMExports();
  }

  assert.equal(firstSends, 0, 'send() must never run when WAL intent fsync fails');
  assert.equal(existsSync(walPath), false, 'uncommitted first-intent WAL must be rolled back on fsync failure');

  // Restart with healthy disk: item must be delivered cleanly and quota must be 1 (not 2).
  let secondSends = 0;
  const recovered = await step(async () => { secondSends++; return { queued: true }; });
  assert.equal(secondSends, 1, 'unsent item must be delivered after WAL fsync failure recovery');
  assert.equal(recovered.action, 'queued');
  assert.deepEqual(recovered.mail, ['fsync-rollback-1']);
  const finalMem = JSON.parse(readFileSync(memPath, 'utf8'));
  assert.equal(finalMem.sent, 1, 'failed first-intent WAL fsync must not charge daily quota');

  // Directory fsync failure after file fsync on new WAL creation must ALSO roll back the uncommitted WAL.
  const dirF = fixture(t);
  const dirRoute = { name: 'ag-dir-fsync-eio', via: 'antigravity', conversation: 'conv-dir-fsync-eio', agents: ['antigravity'], directOnly: true };
  dirF.put('wake.json', JSON.stringify({ targets: [dirRoute], options: { ...options, maxPerDay: 5 } }));
  dirF.put('mail.jsonl', JSON.stringify({ id: 'dir-fsync-rollback-1', to: 'antigravity', from: 'codex', kind: 'question', text: 'must survive dir fsync EIO', at: now - 3000 }) + '\n');
  const wakeDir = join(dirF.dir, 'wake');
  const dirMemPath = join(wakeDir, 'ag-dir-fsync-eio.json');
  const dirWalPath = dirMemPath + '.wal';
  const FAKE_DIR_FD = 987654;
  fs.openSync = (file, flags, mode) => {
    if (file === wakeDir && flags === 'r') return FAKE_DIR_FD;
    return origOpen(file, flags, mode);
  };
  fs.fsyncSync = (fd) => {
    if (fd === FAKE_DIR_FD) {
      const err = new Error('simulated directory fsync EIO');
      err.code = 'EIO';
      throw err;
    }
    return origFsync(fd);
  };
  fs.closeSync = (fd) => {
    if (fd === FAKE_DIR_FD) return;
    return origClose(fd);
  };
  syncBuiltinESMExports();
  let dirFirstSends = 0;
  try {
    await assert.rejects(
      () => dirF.step(async () => { dirFirstSends++; return { queued: true }; }),
      /simulated directory fsync EIO/,
    );
  } finally {
    fs.openSync = origOpen;
    fs.fsyncSync = origFsync;
    fs.closeSync = origClose;
    syncBuiltinESMExports();
  }
  assert.equal(dirFirstSends, 0, 'send() must not run when WAL directory fsync fails');
  assert.equal(existsSync(dirWalPath), false, 'uncommitted WAL must be rolled back when directory fsync fails');
  let dirSecondSends = 0;
  const dirRecovered = await dirF.step(async () => { dirSecondSends++; return { queued: true }; });
  assert.equal(dirSecondSends, 1);
  assert.deepEqual(dirRecovered.mail, ['dir-fsync-rollback-1']);
  assert.equal(JSON.parse(readFileSync(dirMemPath, 'utf8')).sent, 1);
});

test('regression: incremental log tail detects timestamp-sorted atomic sync rewrites and suppresses already-reviewed work', async (t) => {
  const { dir, put, step } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const route = { name: 'ag-sync-rewrite', via: 'antigravity', conversation: 'conv-sync-rewrite', agents: ['antigravity'], directOnly: true };
  put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));

  const baseAt = now - 180_000;
  for (let i = 0; i < 120; i++) {
    put(`handoffs/sr-${i}.json`, {
      id: `sr-${i}`,
      fromAgent: 'codex',
      toAgent: 'antigravity',
      mode: 'handoff',
      createdAt: new Date(baseAt + i * 100).toISOString(),
      goal: `batch 1 item ${i}`,
    });
  }
  const existingSha = 'c'.repeat(40);
  const syncedEarlierSha = 'd'.repeat(40);
  put('handoffs/rev-synced-earlier.json', {
    id: 'rev-synced-earlier',
    fromAgent: 'codex',
    toAgent: 'antigravity',
    mode: 'review',
    commitSha: syncedEarlierSha,
    createdAt: new Date(baseAt + 70_000).toISOString(),
    goal: 'reviewed remotely with earlier timestamp',
  });
  put('handoffs/sr-still-pending.json', {
    id: 'sr-still-pending',
    fromAgent: 'codex',
    toAgent: 'antigravity',
    mode: 'handoff',
    createdAt: new Date(baseAt + 71_000).toISOString(),
    goal: 'still pending',
  });

  // Seed reviews.jsonl with a LATER-timestamped existing verdict so a timestamp-sorted sync rewrite inserts BEFORE it.
  const existingVerdict = JSON.stringify({
    schemaVersion: 1, reviewId: 'r-later', ts: new Date(now - 5_000).toISOString(),
    author: 'codex', reviewer: 'grok', commitSha: existingSha, verdict: 'approve', summary: 'later verdict',
  });
  const earlierSyncedVerdict = JSON.stringify({
    schemaVersion: 1, reviewId: 'r-earlier', ts: new Date(now - 60_000).toISOString(),
    author: 'codex', reviewer: 'antigravity', commitSha: syncedEarlierSha, verdict: 'approve', summary: 'synced earlier verdict',
  });
  const reviewsPath = join(dir, 'reviews.jsonl');
  writeFileSync(reviewsPath, existingVerdict + '\n');

  const notices = [];
  const row = await step(async (_, text) => {
    notices.push(text);
    if (notices.length === 1) {
      // Simulate coop-sync atomic timestamp-sorted rewrite: earlierSyncedVerdict is inserted BEFORE existingVerdict.
      const tmp = reviewsPath + '.tmp.sync';
      writeFileSync(tmp, earlierSyncedVerdict + '\n' + existingVerdict + '\n');
      fs.renameSync(tmp, reviewsPath);
    }
    return { queued: true };
  });

  assert.ok(notices.length >= 2, 'batch 2 must still deliver sr-still-pending');
  assert.ok(row.mail.includes('sr-still-pending'));
  assert.equal(row.mail.includes('rev-synced-earlier'), false, 'timestamp-sorted sync rewrite must be detected and suppress already-reviewed handoff');
  assert.equal(notices.some(n => n.includes('rev-synced-earlier')), false);

  // Also test same-inode growing in-place rewrite that preserves the trailing 64-byte anchor before oldOffset.
  {
    const f2 = fixture(t);
    const route2 = { name: 'ag-inplace-anchor', via: 'antigravity', conversation: 'conv-inplace-anchor', agents: ['antigravity'], directOnly: true };
    f2.put('wake.json', JSON.stringify({ targets: [route2], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
    for (let i = 0; i < 120; i++) {
      f2.put(`handoffs/ia-${i}.json`, {
        id: `ia-${i}`,
        fromAgent: 'codex',
        toAgent: 'antigravity',
        mode: 'handoff',
        createdAt: new Date(baseAt + i * 100).toISOString(),
        goal: `batch 1 item ${i}`,
      });
    }
    const shaTarget = '7'.repeat(40);
    const shaFiller = '8'.repeat(40);
    const shaTail = '9'.repeat(40);
    f2.put('handoffs/rev-inplace-anchor.json', {
      id: 'rev-inplace-anchor',
      fromAgent: 'codex',
      toAgent: 'antigravity',
      mode: 'review',
      commitSha: shaTarget,
      createdAt: new Date(baseAt + 70_000).toISOString(),
      goal: 'reviewed via anchor-preserving in-place rewrite',
    });
    f2.put('handoffs/ia-pending.json', {
      id: 'ia-pending',
      fromAgent: 'codex',
      toAgent: 'antigravity',
      mode: 'handoff',
      createdAt: new Date(baseAt + 71_000).toISOString(),
      goal: 'pending item',
    });
    const revPath2 = join(f2.dir, 'reviews.jsonl');
    // Line 1 is mutated in place with identical byte length; Line 2 (>64 bytes) stays byte-for-byte identical right before oldOffset!
    const line1Old = JSON.stringify({
      schemaVersion: 1, reviewId: 'r-pre', ts: new Date(now - 90_000).toISOString(),
      author: 'codex', reviewer: 'grokxxxxxxx', commitSha: shaTarget, verdict: 'approve', summary: 'pre',
    });
    const line1New = JSON.stringify({
      schemaVersion: 1, reviewId: 'r-pre', ts: new Date(now - 90_000).toISOString(),
      author: 'codex', reviewer: 'antigravity', commitSha: shaTarget, verdict: 'approve', summary: 'pre',
    });
    assert.equal(Buffer.byteLength(line1Old, 'utf8'), Buffer.byteLength(line1New, 'utf8'));
    const anchorLine = JSON.stringify({
      schemaVersion: 1, reviewId: 'r-anchor', ts: new Date(now - 30_000).toISOString(),
      author: 'codex', reviewer: 'grok', commitSha: shaFiller, verdict: 'approve', summary: 'unchanged trailing anchor > 64 bytes',
    });
    const appendedLine = JSON.stringify({
      schemaVersion: 1, reviewId: 'r-tail', ts: new Date(now - 10_000).toISOString(),
      author: 'codex', reviewer: 'grok', commitSha: shaTail, verdict: 'approve', summary: 'appended after oldOffset',
    });
    writeFileSync(revPath2, line1Old + '\n' + anchorLine + '\n');

    const notices2 = [];
    const row2 = await f2.step(async (_, text) => {
      notices2.push(text);
      if (notices2.length === 1) {
        // In-place writeFileSync (same inode), grows size > oldOffset, AND keeps exact 64 bytes before oldOffset identical!
        writeFileSync(revPath2, line1New + '\n' + anchorLine + '\n' + appendedLine + '\n');
      }
      return { queued: true };
    });
    assert.ok(notices2.length >= 2);
    assert.ok(row2.mail.includes('ia-pending'));
    assert.equal(row2.mail.includes('rev-inplace-anchor'), false, 'anchor-preserving growing in-place rewrite must still detect modified verdict');
  }
});

test('regression: review-pool scheduling skips handoffs deleted or acknowledged after shared board snapshot', async (t) => {
  const { dir, put } = fixture(t);
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const shaDel = 'e'.repeat(40);
  const shaAck = 'f'.repeat(40);
  put('wake.json', JSON.stringify({
    targets: [
      { name: 'ag-pool-first', via: 'antigravity', conversation: 'conv-pool-first', agents: ['ag-pf'], directOnly: true },
      {
        name: 'ag-pool-second',
        via: 'antigravity',
        conversation: 'conv-pool-second',
        agents: ['antigravity'],
        directOnly: true,
        reviewPool: { reviewer: 'antigravity', maxParallel: 2, base: 'origin/main', maxPerDay: 5 },
      },
    ],
    options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 },
  }));
  const tCreated = new Date(now - 30_000).toISOString();
  put('handoffs/pf-1.json', { id: 'pf-1', fromAgent: 'codex', toAgent: 'ag-pf', mode: 'handoff', createdAt: tCreated, goal: 'first route' });
  put('handoffs/pool-deleted-rev.json', { id: 'pool-deleted-rev', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: shaDel, createdAt: tCreated, goal: 'deleted before pool schedules' });
  put('handoffs/pool-acked-rev.json', { id: 'pool-acked-rev', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: shaAck, createdAt: tCreated, goal: 'acked before pool schedules' });

  const ackPool = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-pool-second'], 'handoff', 'pool-acked-rev', tCreated, 'codex', 'antigravity']))
    .digest('hex').slice(0, 16);

  const launchedShas = [];
  const { report } = await wake.pass(dir, {}, {
    send: async (route) => {
      if (route.name === 'ag-pool-first') {
        // Delete one review handoff and acknowledge the other AFTER shared readBoard() snapshot and BEFORE ag-pool-second schedules.
        rmSync(join(dir, 'handoffs/pool-deleted-rev.json'), { force: true });
        put(`handoffs/${ackPool}.json`, { id: ackPool, fromAgent: 'antigravity', toAgent: 'codex', mode: 'ack', createdAt: new Date(now + 1000).toISOString(), goal: 'Received pool-acked-rev' });
      }
      return { queued: true };
    },
    session: async (_t, _cfg, _prompt, job) => {
      launchedShas.push(job?.sha ?? 'unknown');
      return JSON.stringify({ sha: job?.sha ?? shaDel, verdict: 'approve', summary: 'should not launch' });
    },
  });

  const poolRow = report.find(r => r.target === 'ag-pool-second');
  assert.equal(launchedShas.length, 0, 'review pool must not launch jobs for deleted or newly acknowledged requests');
  assert.equal((poolRow?.reviews ?? []).length, 0, 'deleted and late-acknowledged requests must be filtered before review-pool scheduling');
});

test('regression: temporary architect-mode send preserves receipt history so returning to receipt route does not replay', async (t) => {
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const baseRoute = { name: 'ag-arch-toggle', via: 'antigravity', conversation: 'conv-arch-toggle', agents: ['antigravity'], directOnly: true };
  put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [baseRoute], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  put('mail.jsonl', JSON.stringify({ id: 'keep-receipt-1', to: 'antigravity', from: 'codex', kind: 'question', text: 'already delivered once', at: now - 30_000 }) + '\n');

  // Pass 1: normal receipt route delivers keep-receipt-1 once.
  const sent1 = [];
  const [r1] = (await wake.pass(dir, {}, { send: async (_, text) => { sent1.push(text); return { queued: true }; } })).report;
  assert.equal(r1.action, 'queued');
  assert.deepEqual(r1.mail, ['keep-receipt-1']);
  assert.equal(sent1.length, 1);

  // Pass 2: temporarily toggle architect: true on same route name (with repo configured so listPrs runs) and trigger an architect PR send.
  put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [{ ...baseRoute, architect: true }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  const sent2 = [];
  let listPrsCalls = 0;
  const [r2] = (await wake.pass(dir, {}, {
    send: async (_, text) => { sent2.push(text); return { queued: true }; },
    listPrs: async () => { listPrsCalls++; return [{ number: 99, headRefOid: '9'.repeat(40), title: 'Needs global test', isDraft: false }]; },
  })).report;
  assert.equal(listPrsCalls, 1, 'architect pass must execute listPrs when repo is configured');
  assert.equal(r2.action, 'send');
  assert.deepEqual(r2.prs, [99], 'architect send must target untested PR #99');
  assert.deepEqual(r2.mail, [], 'architect pass must exclude already-queued same-session receipt mail');
  assert.equal(sent2.length, 1);
  assert.equal(sent2[0].includes('keep-receipt-1'), false, 'architect notice must not resend already-queued mail');

  // Pass 3: switch back to the original receipt route (architect: false) -> keep-receipt-1 must NOT replay!
  put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [baseRoute], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  const sent3 = [];
  const [r3] = (await wake.pass(dir, {}, { send: async (_, text) => { sent3.push(text); return { queued: true }; } })).report;
  assert.equal(sent3.length, 0, 'returning from architect mode must preserve receipt history and never replay keep-receipt-1');
  assert.equal(r3.action, 'queued');
  const mem = JSON.parse(readFileSync(join(dir, 'wake/ag-arch-toggle.json'), 'utf8'));
  assert.equal(mem.work, undefined, 'temporary architect work fields must be cleaned when returning to receipt mode');
  assert.equal(Object.values(mem.items).some(i => i.id === 'keep-receipt-1' && i.state === 'queued'), true);

  // Also verify a capped primary review dispatched in receipt mode is NOT relaunched in the pool when toggled to architect: true with higher cap.
  const fPool = fixture(t);
  const shaCap = 'f'.repeat(40);
  const poolBase = {
    name: 'ag-arch-pool',
    via: 'antigravity',
    conversation: 'conv-arch-pool',
    agents: ['antigravity'],
    directOnly: true,
    reviewPool: { reviewer: 'antigravity', maxParallel: 2, base: 'origin/main', maxPerDay: 1 },
  };
  fPool.put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [poolBase], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  mkdirSync(join(fPool.dir, 'wake/reviews'), { recursive: true });
  // Exhaust daily pool quota (1/1) so pass 1 falls back to the primary receipt route.
  writeFileSync(join(fPool.dir, 'wake/reviews/ag-arch-pool.json'), JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} }));
  fPool.put('handoffs/capped-rev.json', {
    id: 'capped-rev', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: shaCap,
    createdAt: new Date(now - 20_000).toISOString(), goal: 'capped primary review',
  });
  let poolLaunches = 0;
  const [p1] = (await wake.pass(fPool.dir, {}, {
    send: async () => ({ queued: true }),
    session: async () => { poolLaunches++; return JSON.stringify({ sha: shaCap, verdict: 'approve', summary: 'x' }); },
  })).report;
  assert.equal(p1.action, 'queued');
  assert.deepEqual(p1.mail, ['capped-rev']);
  assert.equal(poolLaunches, 0);

  // Toggle architect: true and raise reviewPool.maxPerDay to 5: retained receipt must still prevent a pool relaunch or duplicate send!
  fPool.put('wake.json', JSON.stringify({
    repo: 'owner/test-repo',
    targets: [{ ...poolBase, architect: true, reviewPool: { ...poolBase.reviewPool, maxPerDay: 5 } }],
    options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 },
  }));
  const archPoolNotices = [];
  const [p2] = (await wake.pass(fPool.dir, {}, {
    send: async (_, text) => { archPoolNotices.push(text); return { queued: true }; },
    listPrs: async () => [{ number: 101, headRefOid: '1'.repeat(40), title: 'Architect PR', isDraft: false }],
    session: async () => { poolLaunches++; return JSON.stringify({ sha: shaCap, verdict: 'approve', summary: 'should not launch' }); },
  })).report;
  assert.equal(poolLaunches, 0, 'retained same-session receipt must block pool relaunch during architect mode even if cap rises');
  assert.deepEqual(p2.prs, [101]);
  assert.equal(archPoolNotices.some(n => n.includes('capped-rev')), false, 'architect send must not resend already-queued review');
});

test('regression: review-pool scheduling revalidates corrected existing acknowledgement during listPrs', async (t) => {
  const { dir, put } = fixture(t);
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const sha = 'a'.repeat(40);
  const createdAt = new Date(now - 30_000).toISOString();
  put('wake.json', JSON.stringify({
    repo: 'owner/test-repo',
    targets: [{
      name: 'ag-corr-ack',
      via: 'antigravity',
      conversation: 'conv-corr-ack',
      agents: ['antigravity'],
      directOnly: true,
      reviewPool: { reviewer: 'antigravity', maxParallel: 2, base: 'origin/main', maxPerDay: 5 },
    }],
    options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 },
  }));
  put('handoffs/pr204-corr.json', {
    id: 'pr204-corr', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha,
    createdAt, goal: 'Review PR #204',
  });
  const ackId = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-corr-ack'], 'handoff', 'pr204-corr', createdAt, 'codex', 'antigravity']))
    .digest('hex').slice(0, 16);
  // Initially seed an INVALID ack (wrong sender) so it is present in initial board.handoffs / acks Map.
  put(`handoffs/${ackId}.json`, {
    id: ackId, fromAgent: 'wrong-sender', toAgent: 'codex', mode: 'ack',
    createdAt: new Date(now - 10_000).toISOString(), goal: 'Invalid initial ack',
  });

  let launches = 0;
  const [row] = (await wake.pass(dir, {}, {
    send: async () => ({ queued: true }),
    listPrs: async () => {
      // Correct the existing ack file in place during listPrs (after initial readBoard, before splitForDelivery/scheduleReviews).
      put(`handoffs/${ackId}.json`, {
        id: ackId, fromAgent: 'antigravity', toAgent: 'codex', mode: 'ack',
        createdAt: new Date(now + 1000).toISOString(), goal: 'Corrected valid ack',
      });
      return [{ number: 204, headRefOid: sha, state: 'OPEN' }];
    },
    session: async () => { launches++; return JSON.stringify({ sha, verdict: 'approve', summary: 'should not run' }); },
  })).report;

  assert.equal(launches, 0, 'corrected existing ack during listPrs must prevent review-pool launch');
  assert.equal((row.reviews ?? []).length, 0);
});

test('regression: multi-batch failure preserves earlier delivered batches in report and audit log', async (t) => {
  const { dir, put, step } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const route = { name: 'ag-partial-fail', via: 'antigravity', conversation: 'conv-partial-fail', agents: ['antigravity'], directOnly: true };
  put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  const total = 175;
  const mailLines = [];
  for (let i = 0; i < total; i++) {
    mailLines.push(JSON.stringify({ id: `pf-${i}`, to: 'antigravity', from: 'codex', kind: 'question', text: `item ${i}`, at: now - (total - i) * 10 }));
  }
  put('mail.jsonl', mailLines.join('\n') + '\n');

  let calls = 0;
  const row = await step(async () => {
    calls++;
    if (calls === 2) {
      const err = new Error('batch 2 launch ENOENT');
      err.code = 'ENOENT';
      throw err;
    }
    return { queued: true };
  });

  assert.equal(calls, 2);
  assert.equal(row.action, 'failed');
  assert.ok(Array.isArray(row.deliveredMail) && row.deliveredMail.length > 0, 'earlier successful batch must be reported in deliveredMail');
  assert.ok(Array.isArray(row.failedMail) && row.failedMail.length > 0, 'failed batch must be reported in failedMail');
  assert.equal(row.deliveredMail.length + row.failedMail.length, total);
  assert.equal(row.mail.length, total, 'row.mail must preserve both delivered and failed batches');

  const logEntries = readFileSync(join(dir, 'wake/log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(logEntries.length, 1);
  assert.equal(logEntries[0].mail.length, total, 'audit log must preserve earlier delivered batches on partial failure');
  assert.deepEqual(logEntries[0].deliveredMail, row.deliveredMail);
  assert.deepEqual(logEntries[0].failedMail, row.failedMail);
});

test('regression: multi-batch drain stays linear in event log reads even when unrelated events are appended on every batch', async (t) => {
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const measureGrowingEventReads = async (count) => {
    const { dir, put, step } = fixture(t);
    const now = Date.now();
    const name = `ag-grow-ev-${count}`;
    put('wake.json', JSON.stringify({
      targets: [{ name, via: 'antigravity', conversation: `conv-grow-ev-${count}`, agents: ['antigravity'], directOnly: true }],
      options: { quietSec: 60, retryMin: 10, maxTries: 2, maxPerDay: 100 },
    }));
    const mailLines = [];
    const eventLines = [];
    for (let i = 0; i < count; i++) {
      mailLines.push(JSON.stringify({ id: `ge-${i}`, to: 'antigravity', from: 'codex', kind: 'question', text: `payload ${i} ${'b'.repeat(60)}`, at: now - 120_000 - (count - i) * 10 }));
      eventLines.push(JSON.stringify({ ts: new Date(now - 120_000 - (count - i) * 10).toISOString(), type: 'handoff_written', fromAgent: 'codex', toAgent: 'antigravity', id: `gev-${i}` }));
    }
    put('mail.jsonl', mailLines.join('\n') + '\n');
    put('events.jsonl', eventLines.join('\n') + '\n');

    const eventsPath = join(dir, 'events.jsonl');
    const origOpen = fs.openSync;
    const origReadSync = fs.readSync;
    const origClose = fs.closeSync;
    const trackedFds = new Set();
    let eventReadBytes = 0;
    let sendCalls = 0;
    fs.openSync = (file, flags, mode) => {
      const fd = origOpen(file, flags, mode);
      if (file === eventsPath) trackedFds.add(fd);
      return fd;
    };
    fs.readSync = (fd, ...rest) => {
      const n = origReadSync(fd, ...rest);
      if (trackedFds.has(fd) && n > 0) eventReadBytes += n;
      return n;
    };
    fs.closeSync = (fd) => {
      trackedFds.delete(fd);
      return origClose(fd);
    };
    syncBuiltinESMExports();
    try {
      const row = await step(async () => {
        sendCalls++;
        // Append one unrelated event on EVERY batch send (tests growing append-only events.jsonl).
        fs.appendFileSync(eventsPath, JSON.stringify({ ts: new Date(now - 1000).toISOString(), type: 'handoff_written', fromAgent: 'codex', toAgent: 'grok', id: `batch-${sendCalls}` }) + '\n');
        return { queued: true };
      });
      assert.equal(row.action, 'queued');
      assert.equal(row.mail.length, count);
      assert.ok(sendCalls >= 2);
    } finally {
      fs.openSync = origOpen;
      fs.readSync = origReadSync;
      fs.closeSync = origClose;
      syncBuiltinESMExports();
    }
    return eventReadBytes;
  };

  const bytes150 = await measureGrowingEventReads(150);
  const bytes600 = await measureGrowingEventReads(600);
  assert.ok(bytes150 > 0);
  const ratio = bytes600 / bytes150;
  assert.ok(ratio < 5.5, `expected linear event reads (~4x) under per-batch appends, got ${ratio.toFixed(2)}x (${bytes150} -> ${bytes600})`);
});

test('regression: architect-mode review-pool fallback uses activity-based timestamp so unrelated activity does not suppress it', async (t) => {
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const sha = 'a'.repeat(40);
  put('wake.json', JSON.stringify({
    targets: [{
      name: 'ag-arch-fb',
      via: 'antigravity',
      conversation: 'conv-arch-fb',
      architect: true,
      agents: ['antigravity'],
      directOnly: true,
      reviewPool: { reviewer: 'antigravity', maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
    }],
    options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 },
  }));
  // Exhaust pool daily quota (1/1) so the review falls back to primary delivery (which in architect mode uses decide()).
  mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
  writeFileSync(join(dir, 'wake/reviews/ag-arch-fb.json'), JSON.stringify({
    day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {},
  }));
  // Review handoff created at -60s; unrelated recipient activity happened at -30s (between creation and pool cap fallback).
  put('handoffs/arch-fb-rev.json', {
    id: 'arch-fb-rev', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha,
    createdAt: new Date(now - 60_000).toISOString(), goal: 'Review PR under architect mode fallback',
  });
  put('events.jsonl', JSON.stringify({
    ts: new Date(now - 30_000).toISOString(), type: 'handoff_written', fromAgent: 'antigravity', toAgent: 'codex',
  }) + '\n');

  const sent = [];
  const [row] = (await wake.pass(dir, {}, {
    send: async (_, text) => { sent.push(text); return { queued: true }; },
  })).report;

  assert.equal(sent.length, 1, 'architect-mode primary fallback must not be dropped due to earlier unrelated activity');
  assert.equal(row.action, 'send');
  assert.deepEqual(row.mail, ['arch-fb-rev']);
});

test('regression: syncing an older same-SHA duplicate without pool or before pool cutover prefers existing session receipt', async (t) => {
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  // Sub-case A: no reviewPool configured (queued item + failed-backoff item)
  {
    const { dir, put, step } = fixture(t);
    const now = Date.now();
    const shaQ = '1'.repeat(40);
    const shaF = '2'.repeat(40);
    put('wake.json', JSON.stringify({
      targets: [{ name: 'ag-nopool-dup', via: 'antigravity', conversation: 'conv-nopool-dup', agents: ['antigravity'], directOnly: true }],
      options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 },
    }));
    put('handoffs/dup-q-later.json', {
      id: 'dup-q-later', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: shaQ,
      createdAt: new Date(now - 30_000).toISOString(), goal: 'queued later handoff',
    });
    const sent1 = [];
    const r1 = await step(async (_, text) => { sent1.push(text); return { queued: true }; });
    assert.equal(r1.action, 'queued');
    assert.equal(sent1.length, 1);

    // Also create a second review that fails with ENOENT (entering retryMin backoff).
    put('handoffs/dup-f-later.json', {
      id: 'dup-f-later', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: shaF,
      createdAt: new Date(now - 25_000).toISOString(), goal: 'failed later handoff',
    });
    const rFail = await step(async () => { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; });
    assert.equal(rFail.action, 'failed');

    // Now older duplicates for BOTH SHAs sync onto the board with earlier createdAt timestamps.
    put('handoffs/dup-q-older.json', {
      id: 'dup-q-older', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: shaQ,
      createdAt: new Date(now - 90_000).toISOString(), goal: 'older synced duplicate of queued review',
    });
    put('handoffs/dup-f-older.json', {
      id: 'dup-f-older', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: shaF,
      createdAt: new Date(now - 85_000).toISOString(), goal: 'older synced duplicate of failed-backoff review',
    });

    const sent2 = [];
    await step(async (_, text) => { sent2.push(text); return { queued: true }; });
    assert.equal(sent2.length, 0, 'older synced duplicates must neither requeue queued work nor bypass failed backoff');
  }

  // Sub-case B: prePool (created before reviewPool.since cutover)
  {
    const { dir, put, step } = fixture(t);
    const now = Date.now();
    const shaPre = '3'.repeat(40);
    put('wake.json', JSON.stringify({
      targets: [{
        name: 'ag-prepool-dup',
        via: 'antigravity',
        conversation: 'conv-prepool-dup',
        agents: ['antigravity'],
        directOnly: true,
        reviewPool: { reviewer: 'antigravity', maxParallel: 1, base: 'origin/main', since: new Date(now - 10_000).toISOString() },
      }],
      options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 },
    }));
    put('handoffs/pre-later.json', {
      id: 'pre-later', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: shaPre,
      createdAt: new Date(now - 30_000).toISOString(), goal: 'pre-pool later handoff',
    });
    const sent1 = [];
    const r1 = await step(async (_, text) => { sent1.push(text); return { queued: true }; });
    assert.equal(r1.action, 'queued');
    assert.equal(sent1.length, 1);

    // Sync an older pre-pool duplicate of the same SHA.
    put('handoffs/pre-older.json', {
      id: 'pre-older', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: shaPre,
      createdAt: new Date(now - 90_000).toISOString(), goal: 'pre-pool older synced duplicate',
    });
    const sent2 = [];
    await step(async (_, text) => { sent2.push(text); return { queued: true }; });
    assert.equal(sent2.length, 0, 'older pre-pool duplicate must prefer existing session receipt and not requeue');
  }
});

test('regression: wakeHealth does not leak previous session unconfirmed heartbeat into another conversation or architect mode', (t) => {
  const { dir } = fixture(t);
  const now = Date.now();
  mkdirSync(join(dir, 'wake'), { recursive: true });
  const targetConv1 = { name: 'ag-hb-leak', via: 'antigravity', conversation: 'conv-1', agents: ['antigravity'] };
  const targetConv2 = { name: 'ag-hb-leak', via: 'antigravity', conversation: 'conv-2', agents: ['antigravity'] };
  const targetArch = { name: 'ag-hb-leak', via: 'antigravity', conversation: 'conv-1', architect: true, agents: ['antigravity'] };

  writeFileSync(join(dir, 'wake/ag-hb-leak.json'), JSON.stringify({
    day: new Date(now).toISOString().slice(0, 10),
    sent: 1,
    items: {
      'wake-ack-0000000000000002': { id: 'old-item', from: 'codex', to: 'antigravity', created: now - 600_000, at: now - 600_000, tries: 1, state: 'unconfirmed', session: 'antigravity:conv-1' },
    },
  }));

  // Case 1: unscoped legacy heartbeat (no session field) with action: 'unconfirmed'
  writeFileSync(join(dir, 'wake/ag-hb-leak.service.json'), JSON.stringify({
    at: now, pid: process.pid, intervalSec: 30, action: 'unconfirmed',
  }));
  const h1 = wakeHealth(dir, 'ag-hb-leak', now, targetConv1);
  assert.match(h1.delivery, /unconfirmed · old-item/, 'same session must still show its own unconfirmed item');
  const h2 = wakeHealth(dir, 'ag-hb-leak', now, targetConv2);
  assert.doesNotMatch(h2.delivery, /unconfirmed/, 'different conversation must not leak previous session unconfirmed heartbeat');
  const hArch = wakeHealth(dir, 'ag-hb-leak', now, targetArch);
  assert.doesNotMatch(hArch.delivery, /unconfirmed/, 'architect mode must not leak previous session unconfirmed heartbeat');

  // Case 2: session-scoped heartbeat from conv-1 with action: 'failed'
  writeFileSync(join(dir, 'wake/ag-hb-leak.service.json'), JSON.stringify({
    at: now, pid: process.pid, intervalSec: 30, action: 'failed', session: 'antigravity:conv-1',
  }));
  assert.doesNotMatch(wakeHealth(dir, 'ag-hb-leak', now, targetConv2).delivery, /failed/, 'session-scoped heartbeat from conv-1 must not leak to conv-2');
  assert.doesNotMatch(wakeHealth(dir, 'ag-hb-leak', now, targetArch).delivery, /failed/, 'session-scoped heartbeat from conv-1 must not leak to architect mode');
});

test('regression: valid snapshot ACK replaced with invalid sender during listPrs does not persist confirmed', async (t) => {
  const { dir, put } = fixture(t);
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const sha = 'b'.repeat(40);
  const createdAt = new Date(now - 30_000).toISOString();
  put('wake.json', JSON.stringify({
    repo: 'owner/test-repo',
    targets: [{ name: 'ag-stale-ack', via: 'antigravity', conversation: 'conv-stale-ack', agents: ['antigravity'], directOnly: true }],
    options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 },
  }));
  put('handoffs/pr301-rev.json', {
    id: 'pr301-rev', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha,
    createdAt, goal: 'Review PR #301',
  });
  // Also include a non-review handoff whose initially valid ACK is replaced with an invalid sender during listPrs.
  put('handoffs/task-stale-ack.json', {
    id: 'task-stale-ack', fromAgent: 'codex', toAgent: 'antigravity', mode: 'handoff',
    createdAt, goal: 'Task with ACK replaced during listPrs',
  });
  const ackTask = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-stale-ack'], 'handoff', 'task-stale-ack', createdAt, 'codex', 'antigravity']))
    .digest('hex').slice(0, 16);
  // Seed a VALID ACK before readBoard() snapshot so board.handoffs / acks Map initially contains it.
  put(`handoffs/${ackTask}.json`, {
    id: ackTask, fromAgent: 'antigravity', toAgent: 'codex', mode: 'ack',
    createdAt: new Date(now - 10_000).toISOString(), goal: 'Initial valid ACK',
  });

  const sent = [];
  const [row] = (await wake.pass(dir, {}, {
    send: async (_, text) => { sent.push(text); return { queued: true }; },
    listPrs: async () => {
      // Replace the ACK file in place with an INVALID sender during listPrs (after readBoard, before receiptPass).
      put(`handoffs/${ackTask}.json`, {
        id: ackTask, fromAgent: 'wrong-sender', toAgent: 'codex', mode: 'ack',
        createdAt: new Date(now + 1000).toISOString(), goal: 'Replaced with wrong sender',
      });
      return [{ number: 301, headRefOid: sha, state: 'OPEN' }];
    },
  })).report;

  assert.equal(sent.length, 1);
  assert.ok(row.mail.includes('task-stale-ack'), 'handoff whose ACK was replaced with invalid sender during listPrs must be delivered, not confirmed');
  const mem = JSON.parse(readFileSync(join(dir, 'wake/ag-stale-ack.json'), 'utf8'));
  assert.equal(mem.items[ackTask]?.state, 'queued', 'replaced wrong-sender ACK must NOT persist confirmed');
});

test('regression: architect mode without pool does not resend older same-SHA duplicate when later duplicate is already queued', async (t) => {
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const sha = 'd'.repeat(40);
  const baseRoute = { name: 'ag-arch-nopool-dup', via: 'antigravity', conversation: 'conv-arch-nopool-dup', agents: ['antigravity'], directOnly: true };
  put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [baseRoute], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  put('handoffs/arch-dup-later.json', {
    id: 'arch-dup-later', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha,
    createdAt: new Date(now - 30_000).toISOString(), goal: 'Later same-SHA review',
  });

  // Pass 1 (receipt mode): queues arch-dup-later.
  const [r1] = (await wake.pass(dir, {}, {
    send: async () => ({ queued: true }),
    listPrs: async () => [],
  })).report;
  assert.equal(r1.action, 'queued');
  assert.deepEqual(r1.mail, ['arch-dup-later']);

  // Older duplicate for the exact same SHA syncs in, and route toggles to architect: true (without reviewPool).
  put('handoffs/arch-dup-older.json', {
    id: 'arch-dup-older', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha,
    createdAt: new Date(now - 90_000).toISOString(), goal: 'Older synced duplicate for same SHA',
  });
  put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [{ ...baseRoute, architect: true }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));

  const sent2 = [];
  const [r2] = (await wake.pass(dir, {}, {
    send: async (_, text) => { sent2.push(text); return { queued: true }; },
    listPrs: async () => [{ number: 105, headRefOid: 'e'.repeat(40), title: 'Needs global test', isDraft: false }],
  })).report;

  assert.equal(r2.action, 'send');
  assert.deepEqual(r2.prs, [105]);
  assert.deepEqual(r2.mail, [], 'architect mode without pool must use retained session receipts when grouping same-SHA duplicates');
  assert.equal(sent2.length, 1);
  assert.equal(sent2[0].includes('arch-dup-older'), false);
  assert.equal(sent2[0].includes('arch-dup-later'), false);
});

test('regression: architect mode with review pool respects board-only ACK without local memory and does not relaunch', async (t) => {
  const { dir, put } = fixture(t);
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const sha = 'a'.repeat(40);
  const createdAt = new Date(now - 30_000).toISOString();
  const route = {
    name: 'ag-arch-board-ack',
    via: 'antigravity',
    conversation: 'conv-arch-board-ack',
    agents: ['antigravity'],
    directOnly: true,
    architect: true,
    reviewPool: { reviewer: 'antigravity', maxParallel: 2, base: 'origin/main', maxPerDay: 5, since: new Date(now - 120_000).toISOString() },
  };
  put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  put('handoffs/pr-board-ack.json', {
    id: 'pr-board-ack', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha,
    createdAt, goal: 'Review PR already ACKed on board without local memory',
  });
  const ackId = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-arch-board-ack'], 'handoff', 'pr-board-ack', createdAt, 'codex', 'antigravity']))
    .digest('hex').slice(0, 16);
  // Board-only ACK with NO local wake/ag-arch-board-ack.json memory and NO events.jsonl activity.
  put(`handoffs/${ackId}.json`, {
    id: ackId, fromAgent: 'antigravity', toAgent: 'codex', mode: 'ack',
    createdAt: new Date(now - 10_000).toISOString(), goal: 'Received pr-board-ack',
  });

  let poolLaunches = 0;
  const [row] = (await wake.pass(dir, {}, {
    send: async () => ({ queued: true }),
    listPrs: async () => [],
    session: async () => { poolLaunches++; return JSON.stringify({ sha, verdict: 'approve', summary: 'duplicate relaunch' }); },
  })).report;

  assert.equal(poolLaunches, 0, 'board-only ACK must block pool relaunch in architect mode');
  assert.equal(row.reviews ?? undefined, undefined, 'confirmed board-only ACK must remove job from review pool requests');
  assert.deepEqual(row.mail, [], 'board-only ACK must not fall back to primary mail delivery');
});

test('regression: architect mode with retained confirmed receipt delivers newer same-SHA follow-up in both pool and non-pool routes', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const sha = 'b'.repeat(40);
  const oldCreated = new Date(now - 90_000).toISOString();
  const olderDupCreated = new Date(now - 100_000).toISOString();
  const followupCreated = new Date(now - 30_000).toISOString();
  const sentAt = now - 80_000;
  const confirmedAt = now - 75_000;

  // 1) Review-pool architect route: confirmed earlier receipt must not suppress newer same-SHA follow-up into 'primary'.
  const fPool = fixture(t);
  const poolRoute = {
    name: 'ag-arch-conf-pool',
    via: 'antigravity',
    conversation: 'conv-arch-conf-pool',
    agents: ['antigravity'],
    directOnly: true,
    architect: true,
    reviewPool: { reviewer: 'antigravity', maxParallel: 2, base: 'origin/main', maxPerDay: 5, since: new Date(now - 120_000).toISOString() },
  };
  fPool.put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [poolRoute], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  fPool.put('handoffs/rev-old.json', { id: 'rev-old', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha, createdAt: oldCreated, goal: 'Initial review' });
  fPool.put('handoffs/rev-older-dup.json', { id: 'rev-older-dup', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha, createdAt: olderDupCreated, goal: 'Older duplicate before confirmation' });
  fPool.put('handoffs/rev-followup.json', { id: 'rev-followup', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha, createdAt: followupCreated, goal: 'Newer follow-up after confirmation' });
  const ackOldPool = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-arch-conf-pool'], 'handoff', 'rev-old', oldCreated, 'codex', 'antigravity']))
    .digest('hex').slice(0, 16);
  mkdirSync(join(fPool.dir, 'wake'), { recursive: true });
  writeFileSync(join(fPool.dir, 'wake/ag-arch-conf-pool.json'), JSON.stringify({
    day: new Date(now).toISOString().slice(0, 10),
    sent: 1,
    items: {
      [ackOldPool]: {
        id: 'rev-old', from: 'codex', to: 'antigravity', created: Date.parse(oldCreated),
        at: sentAt, tries: 1, state: 'confirmed', confirmedAt, session: 'antigravity:conv-arch-conf-pool',
      },
    },
  }));
  const [poolRow] = (await wake.pass(fPool.dir, { 'dry-run': true }, { listPrs: async () => [] })).report;
  assert.equal(poolRow.reviews?.length, 1, 'newer same-SHA follow-up must remain a review-pool request');
  assert.deepEqual(poolRow.reviews[0].ids, ['rev-followup'], 'confirmed old receipt and pre-confirmation duplicate must be filtered out');
  assert.notEqual(poolRow.reviews[0].state, 'primary', 'newer follow-up must not be suppressed into primary by an older confirmed receipt');

  // 2) Non-pool architect route: confirmed earlier receipt must not suppress newer same-SHA follow-up in decide().
  const fNoPool = fixture(t);
  const noPoolRoute = {
    name: 'ag-arch-conf-nopool',
    via: 'antigravity',
    conversation: 'conv-arch-conf-nopool',
    agents: ['antigravity'],
    directOnly: true,
    architect: true,
  };
  fNoPool.put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [noPoolRoute], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  fNoPool.put('handoffs/rev-old.json', { id: 'rev-old', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha, createdAt: oldCreated, goal: 'Initial review' });
  fNoPool.put('handoffs/rev-older-dup.json', { id: 'rev-older-dup', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha, createdAt: olderDupCreated, goal: 'Older duplicate before confirmation' });
  fNoPool.put('handoffs/rev-followup.json', { id: 'rev-followup', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha, createdAt: followupCreated, goal: 'Newer follow-up after confirmation' });
  const ackOldNoPool = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-arch-conf-nopool'], 'handoff', 'rev-old', oldCreated, 'codex', 'antigravity']))
    .digest('hex').slice(0, 16);
  mkdirSync(join(fNoPool.dir, 'wake'), { recursive: true });
  writeFileSync(join(fNoPool.dir, 'wake/ag-arch-conf-nopool.json'), JSON.stringify({
    day: new Date(now).toISOString().slice(0, 10),
    sent: 1,
    items: {
      [ackOldNoPool]: {
        id: 'rev-old', from: 'codex', to: 'antigravity', created: Date.parse(oldCreated),
        at: sentAt, tries: 1, state: 'confirmed', confirmedAt, session: 'antigravity:conv-arch-conf-nopool',
      },
    },
  }));
  const sentNoPool = [];
  const [noPoolRow] = (await wake.pass(fNoPool.dir, {}, {
    send: async (_, text) => { sentNoPool.push(text); return { queued: true }; },
    listPrs: async () => [],
  })).report;
  assert.equal(noPoolRow.action, 'send');
  assert.deepEqual(noPoolRow.mail, ['rev-followup'], 'non-pool architect mode must deliver newer same-SHA follow-up after prior confirmation');
  assert.equal(sentNoPool.length, 1);
  assert.match(sentNoPool[0], /rev-followup/);
  assert.doesNotMatch(sentNoPool[0], /rev-old\b|rev-older-dup/);
});

test('regression: WAL sending intent torn immediately before trailing newline is ignored without consuming quota or marking unknown', async (t) => {
  const { dir, put, step } = fixture(t);
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  const ts1 = now - 10_000;
  const ts2 = now - 5_000;
  const route = { name: 'ag-wal-no-nl', via: 'antigravity', conversation: 'conv-wal-no-nl', agents: ['antigravity'], directOnly: true };
  put('wake.json', JSON.stringify({ targets: [route], options: { ...options, maxPerDay: 5 } }));
  put('mail.jsonl', [
    JSON.stringify({ id: 'm-done', to: 'antigravity', from: 'codex', kind: 'question', text: 'already committed', at: ts1 }),
    JSON.stringify({ id: 'm-torn', to: 'antigravity', from: 'codex', kind: 'question', text: 'torn right before newline', at: ts2 }),
  ].join('\n') + '\n');
  const ackDone = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-wal-no-nl'], 'mail', 'm-done', new Date(ts1).toISOString(), 'codex', 'antigravity']))
    .digest('hex').slice(0, 16);
  const ackTorn = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-wal-no-nl'], 'mail', 'm-torn', new Date(ts2).toISOString(), 'codex', 'antigravity']))
    .digest('hex').slice(0, 16);
  const memPath = join(dir, 'wake/ag-wal-no-nl.json');
  const walPath = memPath + '.wal';
  mkdirSync(join(dir, 'wake'), { recursive: true });

  // Sole WAL record torn right before '\n' (valid JSON, no trailing newline) must not replay or consume quota.
  const tornIntent = JSON.stringify({
    gen: 1, day, sent: 1,
    items: { [ackTorn]: { id: 'm-torn', from: 'codex', to: 'antigravity', created: ts2, at: now - 1000, tries: 1, state: 'sending', session: 'antigravity:conv-wal-no-nl' } },
  });
  writeFileSync(walPath, tornIntent);
  const soloRecovered = readWakeMemory(memPath, {});
  assert.equal(soloRecovered.sent, undefined, 'unterminated sole WAL record must not consume quota');
  assert.equal(soloRecovered.items?.[ackTorn], undefined, 'unterminated sole WAL sending intent must not be replayed');

  // Complete batch 1 record followed by batch 2 sending intent torn right before '\n'.
  const completeBatch1 = JSON.stringify({
    gen: 1, day, sent: 1,
    items: { [ackDone]: { id: 'm-done', from: 'codex', to: 'antigravity', created: ts1, at: now - 2000, tries: 1, state: 'queued', queued: true, session: 'antigravity:conv-wal-no-nl' } },
  });
  const tornBatch2 = JSON.stringify({
    gen: 1, day, sent: 2,
    items: { [ackTorn]: { id: 'm-torn', from: 'codex', to: 'antigravity', created: ts2, at: now - 1000, tries: 1, state: 'sending', session: 'antigravity:conv-wal-no-nl' } },
  });
  writeFileSync(walPath, completeBatch1 + '\n' + tornBatch2);

  const mem = readWakeMemory(memPath, {});
  assert.equal(mem.sent, 1, 'torn batch 2 sending intent without trailing newline must not charge quota');
  assert.equal(mem.items[ackDone]?.state, 'queued');
  assert.equal(mem.items[ackTorn], undefined, 'torn batch 2 sending intent without trailing newline must not mark item sending');

  const sent = [];
  const res = await step(async (_, text) => { sent.push(text); return { queued: true }; });
  assert.equal(res.action, 'queued');
  assert.deepEqual(res.mail, ['m-torn'], 'unsent item from torn WAL record must be delivered on restart');
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0], /m-done/);
  assert.equal(existsSync(walPath), false, 'WAL must be compacted and unlinked');
  const finalMem = JSON.parse(readFileSync(memPath, 'utf8'));
  assert.equal(finalMem.sent, 2, 'final quota must equal only the 2 actually sent batches');
  assert.equal(finalMem.items[ackTorn]?.state, 'queued');
});

test('regression: heartbeat EIO after committed multi-batch receiptPass still preserves all batches in wake/log.jsonl', async (t) => {
  const { dir, put, step } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const route = { name: 'ag-hb-eio', via: 'antigravity', conversation: 'conv-hb-eio', agents: ['antigravity'], directOnly: true };
  put('wake.json', JSON.stringify({ targets: [route], options: { ...options, maxPerDay: 10 } }));
  const total = 240;
  const mailLines = [];
  for (let i = 0; i < total; i++) {
    mailLines.push(JSON.stringify({ id: `hb-${i}`, to: 'antigravity', from: 'codex', kind: 'question', text: `multi batch item ${i}`, at: now - (total - i) * 10 }));
  }
  put('mail.jsonl', mailLines.join('\n') + '\n');

  const serviceTmpPrefix = join(dir, 'wake/ag-hb-eio.service.json.tmp.');
  const origWriteFileSync = fs.writeFileSync;
  let sendCount = 0;
  fs.writeFileSync = (file, ...rest) => {
    if (typeof file === 'string' && file.startsWith(serviceTmpPrefix)) {
      const err = new Error('simulated heartbeat EIO');
      err.code = 'EIO';
      throw err;
    }
    return origWriteFileSync(file, ...rest);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      () => step(async () => { sendCount++; return { queued: true }; }),
      /simulated heartbeat EIO/,
    );
  } finally {
    fs.writeFileSync = origWriteFileSync;
    syncBuiltinESMExports();
  }

  assert.ok(sendCount >= 3, `expected at least 3 batches, got ${sendCount}`);
  const mem = JSON.parse(readFileSync(join(dir, 'wake/ag-hb-eio.json'), 'utf8'));
  assert.equal(Object.keys(mem.items).length, total, 'all batches must be committed in wake memory');
  const logLines = readFileSync(join(dir, 'wake/log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(logLines.length, 1, 'audit log must record the committed batches even if heartbeat throws EIO');
  assert.equal(logLines[0].mail.length, total, 'audit log must contain every delivered item across all committed batches');

  // Subsequent healthy recovery must not replay any already-committed batch.
  let retrySends = 0;
  const after = await step(async () => { retrySends++; return { queued: true }; });
  assert.equal(retrySends, 0);
  assert.equal(after.action, 'queued');
});

test('regression: board-only ACK after local memory loss uses ACK timestamp cutoff so same-SHA duplicate before ACK does not relaunch architect pool', async (t) => {
  const { dir, put } = fixture(t);
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const sha = 'c'.repeat(40);
  const origCreated = new Date(now - 90_000).toISOString();
  const dupBeforeAckCreated = new Date(now - 80_000).toISOString();
  const ackCreated = new Date(now - 60_000).toISOString();
  const route = {
    name: 'ag-arch-ack-cutoff',
    via: 'antigravity',
    conversation: 'conv-arch-ack-cutoff',
    agents: ['antigravity'],
    directOnly: true,
    architect: true,
    reviewPool: { reviewer: 'antigravity', maxParallel: 2, base: 'origin/main', maxPerDay: 5, since: new Date(now - 120_000).toISOString() },
  };
  put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  put('handoffs/rev-orig.json', { id: 'rev-orig', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha, createdAt: origCreated, goal: 'Original review' });
  // Duplicate created AFTER rev-orig.createdAt but BEFORE the board ACK timestamp.
  put('handoffs/rev-dup-before-ack.json', { id: 'rev-dup-before-ack', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha, createdAt: dupBeforeAckCreated, goal: 'Duplicate before ACK' });
  const ackOrig = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-arch-ack-cutoff'], 'handoff', 'rev-orig', origCreated, 'codex', 'antigravity']))
    .digest('hex').slice(0, 16);
  // Board-only ACK (no local wake/ag-arch-ack-cutoff.json memory, no events.jsonl).
  put(`handoffs/${ackOrig}.json`, { id: ackOrig, fromAgent: 'antigravity', toAgent: 'codex', mode: 'ack', createdAt: ackCreated, goal: 'Received rev-orig' });

  let poolLaunches = 0;
  const [r1] = (await wake.pass(dir, { 'dry-run': true }, {
    listPrs: async () => [],
    session: async () => { poolLaunches++; return JSON.stringify({ sha, verdict: 'approve', summary: 'relaunch' }); },
  })).report;
  assert.equal(poolLaunches, 0);
  assert.equal(r1.reviews ?? undefined, undefined, 'same-SHA duplicate created before ACK timestamp must not be eligible for architect pool relaunch after local memory loss');
  assert.deepEqual(r1.mail, []);

  // A follow-up created AFTER the ACK timestamp must still be scheduled.
  put('handoffs/rev-after-ack.json', { id: 'rev-after-ack', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha, createdAt: new Date(now - 20_000).toISOString(), goal: 'Follow-up after ACK' });
  const [r2] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => [] })).report;
  assert.equal(r2.reviews?.length, 1);
  assert.deepEqual(r2.reviews[0].ids, ['rev-after-ack']);
});

test('regression: array-valued or non-object items in wake memory fails closed without deleting WAL or resending queued work', async (t) => {
  const { dir, put, step } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  const route = { name: 'ag-bad-items', via: 'antigravity', conversation: 'conv-bad-items', agents: ['antigravity'], directOnly: true };
  put('wake.json', JSON.stringify({ targets: [route], options: { ...options, maxPerDay: 10 } }));
  put('mail.jsonl', JSON.stringify({ id: 'm-keep', to: 'antigravity', from: 'codex', kind: 'question', text: 'do not lose', at: now - 5000 }) + '\n');

  const memPath = join(dir, 'wake/ag-bad-items.json');
  const walPath = memPath + '.wal';
  mkdirSync(join(dir, 'wake'), { recursive: true });
  writeFileSync(memPath, JSON.stringify({ day, sent: 1, items: [] }));
  writeFileSync(walPath, JSON.stringify({
    gen: 1, day, sent: 1,
    items: { 'wake-ack-0000000000000001': { id: 'm-keep', from: 'codex', to: 'antigravity', created: now - 5000, at: now - 2000, tries: 1, state: 'queued', queued: true } },
  }) + '\n');

  assert.throws(() => readWakeMemory(memPath, {}), /invalid memory/);
  assert.equal(wakeHealth(dir, 'ag-bad-items', now, route).service, 'Invalid worker state');

  let sends = 0;
  await assert.rejects(() => step(async () => { sends++; return { queued: true }; }), /invalid memory/);
  assert.equal(sends, 0, 'corrupted array items must fail closed without sending');
  assert.equal(existsSync(walPath), true, 'corrupted array items must not compact away the WAL');

  assert.throws(() => commitWakeMemory(memPath, { day, sent: 1, items: [] }), /invalid memory/);
  assert.equal(existsSync(walPath), true, 'commitWakeMemory with array items must not unlink WAL');

  for (const raw of ['null', '[]', '{"day":"2026-12-27","items":"bad"}']) {
    writeFileSync(memPath, raw);
    assert.throws(() => readWakeMemory(memPath, {}), /invalid memory/, `must reject invalid memory JSON: ${raw}`);
  }
});

test('regression: architect mode honors route-level directOnly and since for broadcasts and pre-cutover handoffs', async (t) => {
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const sinceIso = new Date(now - 60_000).toISOString();
  const route = {
    name: 'ag-arch-filter',
    via: 'antigravity',
    conversation: 'conv-arch-filter',
    agents: ['antigravity'],
    directOnly: true,
    since: sinceIso,
    architect: true,
  };
  put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  put('mail.jsonl', [
    JSON.stringify({ id: 'bcast-1', to: 'all', from: 'codex', kind: 'question', text: 'broadcast should be excluded', at: now - 10_000 }),
    JSON.stringify({ id: 'mail-old', to: 'antigravity', from: 'codex', kind: 'question', text: 'pre-cutover mail', at: now - 90_000 }),
  ].join('\n') + '\n');
  put('handoffs/ho-old.json', { id: 'ho-old', fromAgent: 'codex', toAgent: 'antigravity', mode: 'handoff', createdAt: new Date(now - 90_000).toISOString(), goal: 'pre-cutover handoff' });
  put('handoffs/ho-new.json', { id: 'ho-new', fromAgent: 'codex', toAgent: 'antigravity', mode: 'handoff', createdAt: new Date(now - 10_000).toISOString(), goal: 'post-cutover direct handoff' });

  const [revOnly] = (await wake.pass(dir, { 'dry-run': true, 'review-only': true }, { listPrs: async () => [] })).report;
  assert.equal(revOnly.suppressedMail, 1, '--review-only suppressed count must honor directOnly and since');

  const sent = [];
  const [row] = (await wake.pass(dir, {}, {
    send: async (_, text) => { sent.push(text); return { queued: true }; },
    listPrs: async () => [],
  })).report;
  assert.equal(row.action, 'send');
  assert.deepEqual(row.mail, ['ho-new'], 'architect mode must exclude broadcast mail (directOnly) and pre-cutover handoffs/mail (since)');
  assert.equal(sent.length, 1);
  assert.match(sent[0], /ho-new/);
  assert.doesNotMatch(sent[0], /bcast-1|mail-old|ho-old/);
});

test('regression: architect mode does not drop unconfirmed queued original on unrelated activity between same-SHA duplicates', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const sha = 'e'.repeat(40);
  const origCreated = new Date(now - 100_000).toISOString();
  const actTs = new Date(now - 60_000).toISOString();
  const dupCreated = new Date(now - 30_000).toISOString();

  // Subcase A: non-pool architect route with unrelated activity between queued original and newer duplicate.
  const f1 = fixture(t);
  const base1 = { name: 'ag-arch-mid-act', via: 'antigravity', conversation: 'conv-arch-mid-act', agents: ['antigravity'], directOnly: true };
  f1.put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [base1], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  f1.put('handoffs/rev-orig.json', { id: 'rev-orig', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha, createdAt: origCreated, goal: 'Original queued review' });
  const [p1] = (await wake.pass(f1.dir, {}, { send: async () => ({ queued: true }), listPrs: async () => [] })).report;
  assert.equal(p1.action, 'queued');
  assert.deepEqual(p1.mail, ['rev-orig']);

  // Unrelated activity + newer same-SHA duplicate + switch to architect: true.
  f1.put('events.jsonl', JSON.stringify({ ts: actTs, type: 'handoff_written', fromAgent: 'antigravity', toAgent: 'other' }) + '\n');
  f1.put('handoffs/rev-dup.json', { id: 'rev-dup', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha, createdAt: dupCreated, goal: 'Duplicate after unrelated activity' });
  f1.put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [{ ...base1, architect: true }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  const sent1 = [];
  const [p2] = (await wake.pass(f1.dir, {}, {
    send: async (_, text) => { sent1.push(text); return { queued: true }; },
    listPrs: async () => [{ number: 201, headRefOid: '1'.repeat(40), title: 'Global test PR', isDraft: false }],
  })).report;
  assert.equal(p2.action, 'send');
  assert.deepEqual(p2.prs, [201]);
  assert.deepEqual(p2.mail, [], 'queued original must stay grouped so duplicate after unrelated activity is not resent in architect mode');
  assert.equal(sent1.length, 1);
  assert.doesNotMatch(sent1[0], /rev-orig|rev-dup/);

  // Subcase B: pool architect route where reviewPool.since falls between queued original and newer duplicate.
  const f2 = fixture(t);
  const poolRoute = {
    name: 'ag-arch-mid-act-pool',
    via: 'antigravity',
    conversation: 'conv-arch-mid-act-pool',
    agents: ['antigravity'],
    directOnly: true,
    architect: true,
    reviewPool: { reviewer: 'antigravity', maxParallel: 2, base: 'origin/main', maxPerDay: 5, since: new Date(now - 70_000).toISOString() },
  };
  f2.put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [poolRoute], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  f2.put('handoffs/rev-orig.json', { id: 'rev-orig', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha, createdAt: origCreated, goal: 'Original queued review' });
  f2.put('events.jsonl', JSON.stringify({ ts: actTs, type: 'handoff_written', fromAgent: 'antigravity', toAgent: 'other' }) + '\n');
  f2.put('handoffs/rev-dup.json', { id: 'rev-dup', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha, createdAt: dupCreated, goal: 'Duplicate after pool.since and unrelated activity' });
  const ackOrig = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-arch-mid-act-pool'], 'handoff', 'rev-orig', origCreated, 'codex', 'antigravity']))
    .digest('hex').slice(0, 16);
  mkdirSync(join(f2.dir, 'wake'), { recursive: true });
  writeFileSync(join(f2.dir, 'wake/ag-arch-mid-act-pool.json'), JSON.stringify({
    day: new Date(now).toISOString().slice(0, 10),
    sent: 1,
    items: {
      [ackOrig]: { id: 'rev-orig', from: 'codex', to: 'antigravity', created: Date.parse(origCreated), at: now - 90_000, tries: 1, state: 'queued', queued: true, session: 'antigravity:conv-arch-mid-act-pool' },
    },
  }));
  const [poolRow] = (await wake.pass(f2.dir, { 'dry-run': true }, { listPrs: async () => [] })).report;
  assert.equal((poolRow.reviews ?? []).some(r => r.state === 'ready'), false, 'queued original must prevent pool from marking newer same-SHA duplicate ready');
  assert.deepEqual(poolRow.mail, [], 'pre-pool duplicate must not fall back to primary when original is already queued');
});

test('regression: new mail accepted during temporary architect pass is recorded in session receipts and not re-queued on return to receipt mode', async (t) => {
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const baseRoute = { name: 'ag-arch-roundtrip', via: 'antigravity', conversation: 'conv-arch-roundtrip', agents: ['antigravity'], directOnly: true };
  put('wake.json', JSON.stringify({ targets: [{ ...baseRoute, architect: true }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  put('handoffs/arch-ho-1.json', { id: 'arch-ho-1', fromAgent: 'codex', toAgent: 'antigravity', mode: 'handoff', createdAt: new Date(now - 20_000).toISOString(), goal: 'New handoff during architect pass' });
  put('mail.jsonl', JSON.stringify({ id: 'arch-mail-1', to: 'antigravity', from: 'codex', kind: 'question', text: 'New mail during architect pass', at: now - 10_000 }) + '\n');

  const sent1 = [];
  const [r1] = (await wake.pass(dir, {}, {
    send: async (_, text) => { sent1.push(text); return { queued: true }; },
    listPrs: async () => [],
  })).report;
  assert.equal(r1.action, 'send');
  assert.deepEqual(r1.mail, ['arch-ho-1', 'arch-mail-1']);
  assert.equal(sent1.length, 1);

  // Switch back to receipt mode in the same conversation: accepted mail/handoff must NOT be re-queued!
  put('wake.json', JSON.stringify({ targets: [baseRoute], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  const sent2 = [];
  const [r2] = (await wake.pass(dir, {}, {
    send: async (_, text) => { sent2.push(text); return { queued: true }; },
    listPrs: async () => [],
  })).report;
  assert.equal(sent2.length, 0, 'items accepted during temporary architect pass must not be re-queued on returning to receipt mode');
  assert.equal(r2.action, 'queued');
  assert.deepEqual(r2.mail.sort(), ['arch-ho-1', 'arch-mail-1']);
});

test('regression: route directOnly=true overrides global options.directOnly=false in architect mode and --review-only', async (t) => {
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const route = { name: 'ag-direct-override', via: 'antigravity', conversation: 'conv-direct-override', agents: ['antigravity'], directOnly: true, architect: true };
  put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, directOnly: false } }));
  put('mail.jsonl', [
    JSON.stringify({ id: 'bcast-global-false', to: 'all', from: 'codex', kind: 'question', text: 'broadcast', at: now - 10_000 }),
    JSON.stringify({ id: 'direct-ok', to: 'antigravity', from: 'codex', kind: 'question', text: 'direct', at: now - 5_000 }),
  ].join('\n') + '\n');

  const [revOnly] = (await wake.pass(dir, { 'dry-run': true, 'review-only': true }, { listPrs: async () => [] })).report;
  assert.equal(revOnly.suppressedMail, 1, 'route directOnly=true must override global options.directOnly=false in --review-only');

  const sent = [];
  const [row] = (await wake.pass(dir, {}, {
    send: async (_, text) => { sent.push(text); return { queued: true }; },
    listPrs: async () => [],
  })).report;
  assert.equal(row.action, 'send');
  assert.deepEqual(row.mail, ['direct-ok'], 'route directOnly=true must override global options.directOnly=false in architect mode');
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0], /bcast-global-false/);
});

test('regression: malformed receipt item values and invalid walGen fail closed before WAL replay and compaction', async (t) => {
  const { dir, put, step } = fixture(t);
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  const ts = now - 5_000;
  const route = { name: 'ag-malformed-entry', via: 'antigravity', conversation: 'conv-malformed-entry', agents: ['antigravity'], directOnly: true };
  put('wake.json', JSON.stringify({ targets: [route], options: { ...options, maxPerDay: 10 } }));
  put('mail.jsonl', JSON.stringify({ id: 'm1', to: 'antigravity', from: 'codex', kind: 'question', text: 'must not resend', at: ts }) + '\n');
  const ack = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-malformed-entry'], 'mail', 'm1', new Date(ts).toISOString(), 'codex', 'antigravity']))
    .digest('hex').slice(0, 16);
  const memPath = join(dir, 'wake/ag-malformed-entry.json');
  const walPath = memPath + '.wal';
  mkdirSync(join(dir, 'wake'), { recursive: true });

  // Case A: malformed entry value (`false`) must fail closed rather than triggering redelivery.
  writeFileSync(memPath, JSON.stringify({ day, sent: 1, items: { [ack]: false } }));
  assert.throws(() => readWakeMemory(memPath, {}), /invalid memory/);
  let sends = 0;
  await assert.rejects(() => step(async () => { sends++; return { queued: true }; }), /invalid memory/);
  assert.equal(sends, 0, 'false receipt entry must fail closed without resending');

  // Case B: invalid string walGen ("1") must fail closed instead of treating walGen as 0 and replaying old gen-1 WAL over confirmed state.
  writeFileSync(memPath, JSON.stringify({
    day, sent: 1, walGen: '1',
    items: { [ack]: { id: 'm1', from: 'codex', to: 'antigravity', created: ts, at: now - 4000, tries: 1, state: 'confirmed', confirmedAt: now - 3000, session: 'antigravity:conv-malformed-entry' } },
  }));
  writeFileSync(walPath, JSON.stringify({
    gen: 1, day, sent: 1,
    items: { [ack]: { id: 'm1', from: 'codex', to: 'antigravity', created: ts, at: now - 4500, tries: 1, state: 'failed', session: 'antigravity:conv-malformed-entry' } },
  }) + '\n');
  assert.throws(() => readWakeMemory(memPath, {}), /invalid memory/);
  await assert.rejects(() => step(async () => { sends++; return { queued: true }; }), /invalid memory/);
  assert.equal(sends, 0);
  assert.equal(existsSync(walPath), true, 'invalid walGen failure must leave WAL intact');

  // Case C: commitWakeMemory must reject malformed item values (including non-confirmed without finite `at`) and invalid walGen without unlinking WAL.
  assert.throws(() => commitWakeMemory(memPath, { day, sent: 1, items: { [ack]: false } }), /invalid memory/);
  assert.throws(() => commitWakeMemory(memPath, { day, sent: 1, items: { [ack]: { id: 'm1', state: 'queued', confirmedAt: now } } }), /invalid memory/);
  assert.throws(() => commitWakeMemory(memPath, { day, sent: 1, walGen: '1', items: {} }), /invalid memory/);
  assert.equal(existsSync(walPath), true);
});

test('regression: architect mode persists WAL sending intent before send so snapshot rename EIO does not log failure or duplicate delivery', async (t) => {
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const baseRoute = { name: 'ag-arch-eio', via: 'antigravity', conversation: 'conv-arch-eio', agents: ['antigravity'], directOnly: true };
  put('wake.json', JSON.stringify({ targets: [{ ...baseRoute, architect: true }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  put('mail.jsonl', JSON.stringify({ id: 'arch-eio-1', to: 'antigravity', from: 'codex', kind: 'question', text: 'do not duplicate', at: now - 5_000 }) + '\n');

  const memPath = join(dir, 'wake/ag-arch-eio.json');
  const walPath = memPath + '.wal';
  const origRename = fs.renameSync;
  let sends = 0;
  let walExistedDuringSend = false;
  fs.renameSync = (from, to) => {
    if (to === memPath) {
      const err = new Error('simulated snapshot rename EIO');
      err.code = 'EIO';
      throw err;
    }
    return origRename(from, to);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      () => wake.pass(dir, {}, {
        send: async () => {
          sends++;
          walExistedDuringSend = existsSync(walPath);
          return { queued: true };
        },
        listPrs: async () => [],
      }),
      /simulated snapshot rename EIO/,
    );
  } finally {
    fs.renameSync = origRename;
    syncBuiltinESMExports();
  }

  assert.equal(sends, 1, 'send() should have run once');
  assert.equal(walExistedDuringSend, true, 'durable WAL sending intent must be persisted BEFORE send() in architect mode');
  assert.equal(existsSync(walPath), true, 'WAL must remain on disk when snapshot rename fails');
  const logs = readFileSync(join(dir, 'wake/log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(logs.length, 1);
  assert.equal(logs[0].interrupted, true);
  assert.notEqual(logs[0].action, 'failed', 'accepted send followed by rename EIO must not log as failed');
  assert.deepEqual(logs[0].mail, ['arch-eio-1']);

  // Recovery in architect mode must NOT send a duplicate.
  const [afterArch] = (await wake.pass(dir, {}, {
    send: async () => { sends++; return { queued: true }; },
    listPrs: async () => [],
  })).report;
  assert.equal(sends, 1, 'recovery in architect mode must not duplicate accepted item');
  assert.equal(afterArch.action, 'none');

  // Switching back to receipt mode must ALSO not duplicate, and compacts WAL cleanly.
  put('wake.json', JSON.stringify({ targets: [baseRoute], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  const [afterReceipt] = (await wake.pass(dir, {}, {
    send: async () => { sends++; return { queued: true }; },
    listPrs: async () => [],
  })).report;
  assert.equal(sends, 1, 'recovery in receipt mode must not duplicate accepted item');
  assert.equal(afterReceipt.action, 'queued');
  assert.equal(existsSync(walPath), false, 'WAL must be compacted on receipt-mode recovery');
});

test('regression: architect mode notice supplies exact wake-ack IDs so receipts confirm cleanly after switching back to receipt mode', async (t) => {
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const baseRoute = { name: 'ag-arch-ack-ids', via: 'antigravity', conversation: 'conv-arch-ack-ids', agents: ['antigravity'], directOnly: true };
  put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [{ ...baseRoute, architect: true }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  put('handoffs/arch-task-1.json', { id: 'arch-task-1', fromAgent: 'codex', toAgent: 'antigravity', mode: 'handoff', createdAt: new Date(now - 20_000).toISOString(), goal: 'Architect task' });
  put('mail.jsonl', JSON.stringify({ id: 'arch-msg-1', to: 'antigravity', from: 'codex', kind: 'question', text: 'Architect mail', at: now - 10_000 }) + '\n');

  const sent = [];
  const [r1] = (await wake.pass(dir, {}, {
    send: async (_, text) => { sent.push(text); return { queued: true }; },
    listPrs: async () => [{ number: 301, headRefOid: 'a'.repeat(40), title: 'Global PR', isDraft: false }],
  })).report;
  assert.equal(r1.action, 'send');
  assert.deepEqual(r1.mail, ['arch-task-1', 'arch-msg-1']);
  assert.deepEqual(r1.prs, [301]);
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0], /If nothing is left to do, write a handoff with `--mode ack` to the sender and stop\./, 'architect receipt notice must not include conflicting generic ACK line');
  assert.match(sent[0], /You are the architect\./, 'architect PR notice must still be included');

  const ackMatches = [...sent[0].matchAll(/For (\S+) use --from (\S+) --to (\S+) --mode ack --id (wake-ack-[a-f0-9]{16})/g)];
  assert.equal(ackMatches.length, 2, 'architect notice must supply exact wake-ack IDs for every delivered item');
  for (const [, , fromAgent, toAgent, ackId] of ackMatches) {
    put(`handoffs/${ackId}.json`, {
      id: ackId, fromAgent, toAgent, mode: 'ack', createdAt: new Date(Date.now() + 1000).toISOString(), goal: 'Received',
    });
  }

  // Switch back to receipt mode: both items must confirm cleanly from the supplied wake-ack IDs.
  put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [baseRoute], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  const [r2] = (await wake.pass(dir, {}, {
    send: async (_, text) => { sent.push(text); return { queued: true }; },
    listPrs: async () => [],
  })).report;
  assert.equal(sent.length, 1, 'confirmed items must not resend after returning to receipt mode');
  assert.equal(r2.action, 'none', 'supplied wake-ack IDs must confirm all architect-delivered items');
  const mem = JSON.parse(readFileSync(join(dir, 'wake/ag-arch-ack-ids.json'), 'utf8'));
  assert.ok(Object.values(mem.items).every(i => i.state === 'confirmed'), 'every item must be confirmed in wake memory');
  assert.match(wakeHealth(dir, 'ag-arch-ack-ids', Date.now(), baseRoute).receipt, /Last receipt/);
});

test('regression: architect mode keeps PR work hash stable after filtering queued mail so maxTries=1 does not resend identical PR notice', async (t) => {
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const route = { name: 'ag-arch-pr-hash', via: 'antigravity', conversation: 'conv-arch-pr-hash', agents: ['antigravity'], directOnly: true, architect: true };
  put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 1, maxPerDay: 10 } }));
  put('mail.jsonl', JSON.stringify({ id: 'm1', to: 'antigravity', from: 'codex', kind: 'question', text: 'first mail', at: now - 10_000 }) + '\n');
  const prs = [{ number: 305, headRefOid: 'b'.repeat(40), title: 'Untested PR', isDraft: false }];

  const sent = [];
  // Pass 1: delivers m1 + PR #305.
  const [p1] = (await wake.pass(dir, {}, {
    send: async (_, text) => { sent.push(text); return { queued: true }; },
    listPrs: async () => prs,
  })).report;
  assert.equal(p1.action, 'send');
  assert.deepEqual(p1.mail, ['m1']);
  assert.deepEqual(p1.prs, [305]);
  assert.equal(sent.length, 1);

  // Pass 2 (immediately after, same PR #305, no new mail): m1 is filtered out, work hash must stay stable -> stuck, NOT a second PR notification!
  const [p2] = (await wake.pass(dir, {}, {
    send: async (_, text) => { sent.push(text); return { queued: true }; },
    listPrs: async () => prs,
  })).report;
  assert.equal(p2.action, 'stuck', 'identical PR notice must be throttled by maxTries=1 after queued mail is filtered out');
  assert.equal(sent.length, 1, 'PR #305 must not be notified a second time despite maxTries=1');

  // Pass 3: brand new mail m2 arrives while PR #305 is still throttled -> m2 is delivered WITHOUT repeating PR #305!
  put('mail.jsonl', [
    JSON.stringify({ id: 'm1', to: 'antigravity', from: 'codex', kind: 'question', text: 'first mail', at: now - 10_000 }),
    JSON.stringify({ id: 'm2', to: 'antigravity', from: 'codex', kind: 'question', text: 'second mail', at: now - 2_000 }),
  ].join('\n') + '\n');
  const [p3] = (await wake.pass(dir, {}, {
    send: async (_, text) => { sent.push(text); return { queued: true }; },
    listPrs: async () => prs,
  })).report;
  assert.equal(p3.action, 'send');
  assert.deepEqual(p3.mail, ['m2']);
  assert.deepEqual(p3.prs, [], 'throttled PR #305 must not repeat alongside new mail m2');
  assert.equal(sent.length, 2);
  assert.doesNotMatch(sent[1], /#305/);

  // Pass 4: no new mail -> PR #305 remains stuck without resending.
  const [p4] = (await wake.pass(dir, {}, {
    send: async (_, text) => { sent.push(text); return { queued: true }; },
    listPrs: async () => prs,
  })).report;
  assert.equal(p4.action, 'stuck');
  assert.equal(sent.length, 2);
});

test('regression: architect mode splits 400 receipt-tracked messages into bounded <=16000-char notices and attaches PR notice only once', async (t) => {
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const route = { name: 'ag-arch-400', via: 'antigravity', conversation: 'conv-arch-400', agents: ['antigravity'], directOnly: true, architect: true };
  put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 20 } }));
  const mailLines = [];
  for (let i = 0; i < 400; i++) {
    mailLines.push(JSON.stringify({ id: `arch-big-${i}`, to: 'antigravity', from: 'codex', kind: 'question', text: `item ${i}`, at: now - (400 - i) * 10 }));
  }
  put('mail.jsonl', mailLines.join('\n') + '\n');
  const prs = [{ number: 401, headRefOid: 'a'.repeat(40), title: 'Global PR 401', isDraft: false }];

  const notices = [];
  const [row] = (await wake.pass(dir, {}, {
    send: async (_, text) => { notices.push(text); return { queued: true }; },
    listPrs: async () => prs,
  })).report;
  assert.equal(row.action, 'send');
  assert.equal(row.mail.length, 400);
  assert.deepEqual(row.prs, [401]);
  assert.ok(notices.length >= 4, `expected 400 items to split across >=4 batches, got ${notices.length}`);
  for (let i = 0; i < notices.length; i++) {
    assert.ok(notices[i].length <= 16_000, `batch ${i} length ${notices[i].length} must not exceed 16000`);
  }
  const prNoticeCount = notices.filter(n => n.includes('#401')).length;
  assert.equal(prNoticeCount, 1, 'architect PR notice must be attached only to the first batch');
});

test('regression: architect mode deduplicates duplicate mail identities so one ENOENT counts as a single try under maxTries=2', async (t) => {
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const ts = now - 5_000;
  const route = { name: 'ag-arch-dup-id', via: 'antigravity', conversation: 'conv-arch-dup-id', agents: ['antigravity'], directOnly: true, architect: true };
  put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  // Duplicate identical mail record in mail.jsonl.
  const line = JSON.stringify({ id: 'dup-mail', to: 'antigravity', from: 'codex', kind: 'question', text: 'same', at: ts });
  put('mail.jsonl', line + '\n' + line + '\n');

  const [row] = (await wake.pass(dir, {}, {
    send: async () => { const e = new Error('enoent'); e.code = 'ENOENT'; throw e; },
    listPrs: async () => [],
  })).report;
  assert.equal(row.action, 'failed', 'single ENOENT under maxTries=2 must leave item failed, not stuck');
  const mem = JSON.parse(readFileSync(join(dir, 'wake/ag-arch-dup-id.json'), 'utf8'));
  const entries = Object.values(mem.items);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].tries, 1, 'duplicate identity must count as 1 try, not 2');
  assert.equal(entries[0].state, 'failed');
});

test('regression: architect mode WAL recovery preserves PR throttling after snapshot rename EIO so maxTries=1 does not resend PR', async (t) => {
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const route = { name: 'ag-arch-pr-wal', via: 'antigravity', conversation: 'conv-arch-pr-wal', agents: ['antigravity'], directOnly: true, architect: true };
  put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 1, maxPerDay: 10 } }));
  put('mail.jsonl', JSON.stringify({ id: 'm-pr-wal', to: 'antigravity', from: 'codex', kind: 'question', text: 'with pr', at: now - 5_000 }) + '\n');
  const prs = [{ number: 402, headRefOid: 'b'.repeat(40), title: 'PR 402', isDraft: false }];

  const memPath = join(dir, 'wake/ag-arch-pr-wal.json');
  const origRename = fs.renameSync;
  let sends = 0;
  fs.renameSync = (from, to) => {
    if (to === memPath) {
      const err = new Error('simulated rename EIO');
      err.code = 'EIO';
      throw err;
    }
    return origRename(from, to);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      () => wake.pass(dir, {}, {
        send: async () => { sends++; return { queued: true }; },
        listPrs: async () => prs,
      }),
      /simulated rename EIO/,
    );
  } finally {
    fs.renameSync = origRename;
    syncBuiltinESMExports();
  }
  assert.equal(sends, 1);

  // Recovery with healthy disk must recover PR work/tries/at from WAL and NOT resend PR #402 despite maxTries=1!
  const [after] = (await wake.pass(dir, {}, {
    send: async () => { sends++; return { queued: true }; },
    listPrs: async () => prs,
  })).report;
  assert.equal(sends, 1, 'WAL recovery must preserve PR throttling so PR #402 is not resent under maxTries=1');
  assert.equal(after.action, 'stuck');
});

test('regression: PR-only architect send does not misreport accepted send as failed on snapshot rename EIO and preserves PR throttle', async (t) => {
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const route = { name: 'ag-arch-pr-only-eio', via: 'antigravity', conversation: 'conv-arch-pr-only-eio', agents: ['antigravity'], directOnly: true, architect: true };
  put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 1, maxPerDay: 10 } }));
  const prs = [{ number: 403, headRefOid: 'c'.repeat(40), title: 'PR 403', isDraft: false }];

  const memPath = join(dir, 'wake/ag-arch-pr-only-eio.json');
  const origRename = fs.renameSync;
  let sends = 0;
  fs.renameSync = (from, to) => {
    if (to === memPath) {
      const err = new Error('simulated PR-only rename EIO');
      err.code = 'EIO';
      throw err;
    }
    return origRename(from, to);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      () => wake.pass(dir, {}, {
        send: async () => { sends++; return { queued: true }; },
        listPrs: async () => prs,
      }),
      /simulated PR-only rename EIO/,
    );
  } finally {
    fs.renameSync = origRename;
    syncBuiltinESMExports();
  }
  assert.equal(sends, 1);
  const logs = readFileSync(join(dir, 'wake/log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(logs.length, 1);
  assert.equal(logs[0].interrupted, true);
  assert.notEqual(logs[0].action, 'failed', 'accepted PR-only send followed by rename EIO must not log as failed');
  assert.deepEqual(logs[0].prs, [403]);

  // Recovery must not resend PR #403 under maxTries=1.
  const [after] = (await wake.pass(dir, {}, {
    send: async () => { sends++; return { queued: true }; },
    listPrs: async () => prs,
  })).report;
  assert.equal(sends, 1, 'PR-only WAL recovery must prevent duplicate PR send under maxTries=1');
  assert.equal(after.action, 'stuck');
});

test('regression: outgoing wake-ack in architect mode does not suppress unrelated incoming mail arriving before the ACK', async (t) => {
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const route = { name: 'ag-arch-ack-swallow', via: 'antigravity', conversation: 'conv-arch-ack-swallow', agents: ['antigravity'], directOnly: true, architect: true };
  put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  put('mail.jsonl', JSON.stringify({ id: 'm1', to: 'antigravity', from: 'codex', kind: 'question', text: 'first', at: now - 30_000 }) + '\n');

  const sent = [];
  const [p1] = (await wake.pass(dir, {}, {
    send: async (_, text) => { sent.push(text); return { queued: true }; },
    listPrs: async () => [],
  })).report;
  assert.equal(p1.action, 'send');
  assert.deepEqual(p1.mail, ['m1']);
  const ackMatch = sent[0].match(/--mode ack --id (wake-ack-[a-f0-9]{16})/);
  assert.ok(ackMatch);

  // Unrelated incoming mail m2 arrives at T-5s, THEN agent writes outgoing wake-ack for m1 at T-2s (logging event in events.jsonl).
  put('mail.jsonl', [
    JSON.stringify({ id: 'm1', to: 'antigravity', from: 'codex', kind: 'question', text: 'first', at: now - 30_000 }),
    JSON.stringify({ id: 'm2', to: 'antigravity', from: 'codex', kind: 'question', text: 'unrelated arriving before ACK', at: now - 5_000 }),
  ].join('\n') + '\n');
  put(`handoffs/${ackMatch[1]}.json`, {
    id: ackMatch[1], fromAgent: 'antigravity', toAgent: 'codex', mode: 'ack', createdAt: new Date(now - 2_000).toISOString(), goal: 'Received m1',
  });
  put('events.jsonl', JSON.stringify({
    ts: new Date(now - 2_000).toISOString(), type: 'handoff_written', fromAgent: 'antigravity', toAgent: 'codex', handoffId: ackMatch[1], mode: 'ack',
  }) + '\n');

  const [p2] = (await wake.pass(dir, {}, {
    send: async (_, text) => { sent.push(text); return { queued: true }; },
    listPrs: async () => [],
  })).report;
  assert.equal(p2.action, 'send', 'outgoing wake-ack must not suppress unrelated incoming mail m2 in architect mode');
  assert.deepEqual(p2.mail, ['m2']);
  assert.equal(sent.length, 2);
  assert.match(sent[1], /m2/);
});

test('regression: PR-only architect snapshot is not misclassified as legacy so subsequent mail-only EIO preserves PR throttle', async (t) => {
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const route = { name: 'ag-pr-not-legacy', via: 'antigravity', conversation: 'conv-pr-not-legacy', agents: ['antigravity'], directOnly: true, architect: true };
  put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 1, maxPerDay: 10 } }));
  const prs = [{ number: 501, headRefOid: 'a'.repeat(40), title: 'PR 501', isDraft: false }];

  const sent = [];
  // Pass 1: PR-only send (no mail yet).
  const [p1] = (await wake.pass(dir, {}, {
    send: async (_, text) => { sent.push(text); return { queued: true }; },
    listPrs: async () => prs,
  })).report;
  assert.equal(p1.action, 'send');
  assert.deepEqual(p1.prs, [501]);

  // Pass 2: new mail arrives while PR #501 is throttled; snapshot rename throws EIO after mail send.
  put('mail.jsonl', JSON.stringify({ id: 'm-after-pr', to: 'antigravity', from: 'codex', kind: 'question', text: 'mail only', at: now - 2_000 }) + '\n');
  const memPath = join(dir, 'wake/ag-pr-not-legacy.json');
  const origRename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (to === memPath) {
      const err = new Error('simulated mail-only rename EIO');
      err.code = 'EIO';
      throw err;
    }
    return origRename(from, to);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      () => wake.pass(dir, {}, {
        send: async (_, text) => { sent.push(text); return { queued: true }; },
        listPrs: async () => prs,
      }),
      /simulated mail-only rename EIO/,
    );
  } finally {
    fs.renameSync = origRename;
    syncBuiltinESMExports();
  }
  assert.equal(sent.length, 2);
  assert.doesNotMatch(sent[1], /#501/);

  // Pass 3: WAL recovery must NOT misclassify Pass 1's PR-only snapshot as legacy and drop PR throttling!
  const [p3] = (await wake.pass(dir, {}, {
    send: async (_, text) => { sent.push(text); return { queued: true }; },
    listPrs: async () => prs,
  })).report;
  assert.equal(sent.length, 2, 'PR #501 must not be resent after mail-only WAL recovery despite maxTries=1');
  assert.equal(p3.action, 'stuck');
});

test('regression: cloned fallback handoff preserves snapshot path identity so deleting review during batch 1 skips delivery in batch 2', async (t) => {
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const sha = 'b'.repeat(40);
  const route = {
    name: 'ag-fb-delete',
    via: 'antigravity',
    conversation: 'conv-fb-delete',
    agents: ['antigravity'],
    directOnly: true,
    architect: true,
    reviewPool: { reviewer: 'antigravity', maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
  };
  put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
  writeFileSync(join(dir, 'wake/reviews/ag-fb-delete.json'), JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} }));
  // Seed 130 earlier mail items so batch 1 fills up and the capped review fallback lands in batch 2.
  const mailLines = [];
  for (let i = 0; i < 130; i++) {
    mailLines.push(JSON.stringify({ id: `fill-${i}`, to: 'antigravity', from: 'codex', kind: 'question', text: `filler ${i}`, at: now - (200 - i) * 100 }));
  }
  put('mail.jsonl', mailLines.join('\n') + '\n');
  put('handoffs/rev-deleted-mid.json', {
    id: 'rev-deleted-mid', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha,
    createdAt: new Date(now - 1_000).toISOString(), goal: 'Deleted before batch 2',
  });

  const sent = [];
  let batchNum = 0;
  const [row] = (await wake.pass(dir, {}, {
    send: async (_, text) => {
      batchNum++;
      sent.push(text);
      if (batchNum === 1) rmSync(join(dir, 'handoffs/rev-deleted-mid.json'));
      return { queued: true };
    },
  })).report;
  assert.ok(sent.length >= 2);
  assert.equal(row.mail.includes('rev-deleted-mid'), false, 'fallback review deleted during batch 1 must not be delivered in batch 2');
  assert.equal(sent.some(n => n.includes('rev-deleted-mid')), false);
});

test('regression: architect mode detects lock and activity acquired during listPrs before first send', async (t) => {
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const prs = [{ number: 502, headRefOid: 'c'.repeat(40), title: 'PR 502', isDraft: false }];

  // Subcase A: lock acquired during listPrs blocks first send as busy.
  const f1 = fixture(t);
  mkdirSync(join(f1.dir, 'locks'), { recursive: true });
  f1.put('wake.json', JSON.stringify({
    repo: 'owner/test-repo',
    targets: [{ name: 'ag-lock-listprs', via: 'antigravity', conversation: 'conv-lock', agents: ['antigravity'], directOnly: true, architect: true }],
    options: { quietSec: 300, retryMin: 10, maxTries: 2, maxPerDay: 10 },
  }));
  f1.put('mail.jsonl', JSON.stringify({ id: 'm-lock', to: 'antigravity', from: 'codex', kind: 'question', text: 'hello', at: now - 5_000 }) + '\n');
  let sent1 = 0;
  const [r1] = (await wake.pass(f1.dir, {}, {
    send: async () => { sent1++; return { queued: true }; },
    listPrs: async () => {
      f1.put('locks/heavy.lock', { agent: 'antigravity', at: Date.now() });
      return prs;
    },
  })).report;
  assert.equal(r1.action, 'busy', 'lock acquired during listPrs must block first architect send');
  assert.equal(sent1, 0);

  // Subcase B: activity appended during listPrs within quietSec blocks first send as busy.
  const f2 = fixture(t);
  f2.put('wake.json', JSON.stringify({
    repo: 'owner/test-repo',
    targets: [{ name: 'ag-act-listprs', via: 'antigravity', conversation: 'conv-act', agents: ['antigravity'], directOnly: true, architect: true }],
    options: { quietSec: 300, retryMin: 10, maxTries: 2, maxPerDay: 10 },
  }));
  f2.put('mail.jsonl', JSON.stringify({ id: 'm-act', to: 'antigravity', from: 'codex', kind: 'question', text: 'hello', at: now - 5_000 }) + '\n');
  let sent2 = 0;
  const [r2] = (await wake.pass(f2.dir, {}, {
    send: async () => { sent2++; return { queued: true }; },
    listPrs: async () => {
      f2.put('events.jsonl', JSON.stringify({ ts: new Date().toISOString(), type: 'claim', agent: 'antigravity' }) + '\n');
      return prs;
    },
  })).report;
  assert.equal(r2.action, 'busy', 'activity appended during listPrs must block first architect send');
  assert.equal(sent2, 0);
});

test('regression: PR-only ENOENT in architect mode enforces retry backoff and maxTries instead of unlimited immediate retries', async (t) => {
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const route = { name: 'ag-pr-enoent', via: 'antigravity', conversation: 'conv-pr-enoent', agents: ['antigravity'], directOnly: true, architect: true };
  put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  const prs = [{ number: 503, headRefOid: 'd'.repeat(40), title: 'PR 503', isDraft: false }];
  let attempts = 0;
  const failEnoent = async () => { attempts++; const e = new Error('enoent'); e.code = 'ENOENT'; throw e; };

  const [p1] = (await wake.pass(dir, {}, { send: failEnoent, listPrs: async () => prs })).report;
  assert.equal(p1.action, 'failed');
  assert.equal(attempts, 1);

  // Immediately after (within retryMin): must wait instead of immediately retrying!
  const [p2] = (await wake.pass(dir, {}, { send: failEnoent, listPrs: async () => prs })).report;
  assert.equal(p2.action, 'waiting', 'PR-only ENOENT must enforce retryMin backoff');
  assert.equal(attempts, 1);

  // Age architectPrs[session].at past retryMin -> second ENOENT reaches maxTries=2 -> stuck.
  const memPath = join(dir, 'wake/ag-pr-enoent.json');
  const mem = JSON.parse(readFileSync(memPath, 'utf8'));
  const prKeyEntry = Object.values(mem.architectPrs)[0];
  prKeyEntry.at -= 15 * 60_000;
  writeFileSync(memPath, JSON.stringify(mem));
  const [p3] = (await wake.pass(dir, {}, { send: failEnoent, listPrs: async () => prs })).report;
  assert.equal(p3.action, 'stuck');
  assert.equal(attempts, 2);

  // Subsequent pass remains stuck with no further retries.
  const [p4] = (await wake.pass(dir, {}, { send: failEnoent, listPrs: async () => prs })).report;
  assert.equal(p4.action, 'stuck');
  assert.equal(attempts, 2);
});

test('regression: same-ID mailbox message consuming quota does not falsely mark unsent review handoff as limitFallbackAccepted', async (t) => {
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const sha = 'e'.repeat(40);
  const route = {
    name: 'ag-same-id-mail',
    via: 'antigravity',
    conversation: 'conv-same-id-mail',
    agents: ['antigravity'],
    directOnly: true,
    architect: true,
    reviewPool: { reviewer: 'antigravity', maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
  };
  // maxPerDay: 1 so batch 1 consumes the entire quota before batch 2 (which holds the review handoff).
  put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 1 } }));
  mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
  writeFileSync(join(dir, 'wake/reviews/ag-same-id-mail.json'), JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} }));
  const mailLines = [
    JSON.stringify({ id: 'shared-rev-id', to: 'antigravity', from: 'codex', kind: 'question', text: 'mailbox collision', at: now - 250_000 }),
  ];
  for (let i = 0; i < 130; i++) {
    mailLines.push(JSON.stringify({ id: `qfill-${i}`, to: 'antigravity', from: 'codex', kind: 'question', text: `fill ${i}`, at: now - (200 - i) * 1000 }));
  }
  put('mail.jsonl', mailLines.join('\n') + '\n');
  put('handoffs/shared-rev-id.json', {
    id: 'shared-rev-id', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha,
    createdAt: new Date(now - 1_000).toISOString(), goal: 'Unsent capped review sharing ID with mailbox item',
  });

  const sent = [];
  await wake.pass(dir, {}, {
    send: async (_, text) => { sent.push(text); return { queued: true }; },
  });
  assert.equal(sent.length, 1, 'maxPerDay=1 must stop after batch 1');
  assert.doesNotMatch(sent[0], /Unsent capped review sharing ID/, 'review handoff was not sent in batch 1');
  const reviewLedger = JSON.parse(readFileSync(join(dir, 'wake/reviews/ag-same-id-mail.json'), 'utf8'));
  assert.equal(Object.keys(reviewLedger.limitFallbackAccepted ?? {}).length, 0, 'same-ID mailbox message must not falsely mark unsent review handoff as limitFallbackAccepted');
});

test('regression: all-oversized mail plus failed PR-only architect send preserves failed action and writes audit log', async (t) => {
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const route = { name: 'ag-over-pr-fail', via: 'antigravity', conversation: 'conv-over-pr-fail', agents: ['antigravity'], directOnly: true, architect: true };
  put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  // Single mail whose ID itself exceeds MAX_RECEIPT_NOTICE_CHARS even in compact mode.
  put('mail.jsonl', JSON.stringify({ id: 'x'.repeat(17_000), to: 'antigravity', from: 'codex', kind: 'question', text: 'huge', at: now - 5_000 }) + '\n');
  const prs = [{ number: 504, headRefOid: 'f'.repeat(40), title: 'PR 504', isDraft: false }];

  const [row] = (await wake.pass(dir, {}, {
    send: async () => { const e = new Error('enoent'); e.code = 'ENOENT'; throw e; },
    listPrs: async () => prs,
  })).report;
  assert.equal(row.action, 'failed', 'PR-only fallback ENOENT under maxTries=2 must preserve failed action instead of overwriting with stuck');
  assert.deepEqual(row.prs, [504]);
  const logs = readFileSync(join(dir, 'wake/log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(logs.length, 1, 'failed PR-only fallback send must be recorded in wake/log.jsonl');
  assert.equal(logs[0].action, 'failed');
  assert.deepEqual(logs[0].prs, [504]);
});

test('regression: architect mode dry-run respects batch sizing and daily quota instead of reporting all 200 items', async (t) => {
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const route = { name: 'ag-arch-dry-quota', via: 'antigravity', conversation: 'conv-arch-dry-quota', agents: ['antigravity'], directOnly: true, architect: true };
  put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 1 } }));
  const mailLines = [];
  for (let i = 0; i < 200; i++) {
    mailLines.push(JSON.stringify({ id: `dry-${i}`, to: 'antigravity', from: 'codex', kind: 'question', text: `item ${i}`, at: now - (200 - i) * 10 }));
  }
  put('mail.jsonl', mailLines.join('\n') + '\n');
  const prs = [{ number: 505, headRefOid: '1'.repeat(40), title: 'PR 505', isDraft: false }];

  const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => prs })).report;
  assert.equal(dryRow.action, 'send');
  assert.ok(dryRow.mail.length > 0 && dryRow.mail.length < 200, `dry-run with maxPerDay=1 must report only batch 1 items, got ${dryRow.mail.length}`);
  assert.deepEqual(dryRow.prs, [505]);

  // Verify live run with maxPerDay=1 delivers the exact same count planned by dry-run!
  const [liveRow] = (await wake.pass(dir, {}, {
    send: async () => ({ queued: true }),
    listPrs: async () => prs,
  })).report;
  assert.equal(liveRow.mail.length, dryRow.mail.length, 'dry-run planned item count must exactly match live delivery under maxPerDay=1');
});

test('regression: untrusted originalCreatedAt field in board handoff is ignored for ACK identity and confirmation cutoff', async (t) => {
  const { dir, put } = fixture(t);
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const realCreated = new Date(now - 10_000).toISOString();
  const spoofedOrig = new Date(now - 300_000).toISOString();
  const route = { name: 'ag-spoof-orig', via: 'antigravity', conversation: 'conv-spoof-orig', agents: ['antigravity'], directOnly: true };
  put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  put('handoffs/spoof-orig.json', {
    id: 'spoof-orig', fromAgent: 'codex', toAgent: 'antigravity', mode: 'handoff',
    createdAt: realCreated, originalCreatedAt: spoofedOrig, goal: 'Untrusted originalCreatedAt must be ignored',
  });
  // Plant an ACK predating realCreated (dated now - 60s) hashed using the spoofed originalCreatedAt.
  const spoofAck = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-spoof-orig'], 'handoff', 'spoof-orig', spoofedOrig, 'codex', 'antigravity']))
    .digest('hex').slice(0, 16);
  const realAck = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-spoof-orig'], 'handoff', 'spoof-orig', realCreated, 'codex', 'antigravity']))
    .digest('hex').slice(0, 16);
  put(`handoffs/${spoofAck}.json`, {
    id: spoofAck, fromAgent: 'antigravity', toAgent: 'codex', mode: 'ack',
    createdAt: new Date(now - 60_000).toISOString(), goal: 'Predating spoofed ACK',
  });

  const sent = [];
  const [r1] = (await wake.pass(dir, {}, {
    send: async (_, text) => { sent.push(text); return { queued: true }; },
  })).report;
  assert.equal(r1.action, 'queued', 'spoofed originalCreatedAt must not allow predating ACK to suppress delivery');
  assert.deepEqual(r1.mail, ['spoof-orig']);
  assert.equal(sent.length, 1);
  assert.match(sent[0], new RegExp(realAck), 'notice must hash canonical createdAt, not untrusted originalCreatedAt');
  const mem = JSON.parse(readFileSync(join(dir, 'wake/ag-spoof-orig.json'), 'utf8'));
  assert.equal(mem.items[realAck]?.state, 'queued');
  assert.equal(mem.items[spoofAck], undefined);
});

test('regression: architect limitFallbackAccepted is persisted in settlement WAL so rename EIO does not allow duplicate pool launch for same-SHA sibling', async (t) => {
  const { dir, put } = fixture(t);
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const sha = 'a'.repeat(40);
  const created1 = new Date(now - 60_000).toISOString();
  const route = {
    name: 'ag-arch-limit-wal',
    via: 'antigravity',
    conversation: 'conv-arch-limit-wal',
    agents: ['antigravity'],
    directOnly: true,
    architect: true,
    reviewPool: { reviewer: 'antigravity', maxParallel: 2, base: 'origin/main', maxPerDay: 1 },
  };
  put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
  writeFileSync(join(dir, 'wake/reviews/ag-arch-limit-wal.json'), JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} }));
  put('handoffs/rev-wal-1.json', { id: 'rev-wal-1', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha, createdAt: created1, goal: 'Capped review 1' });

  const memPath = join(dir, 'wake/ag-arch-limit-wal.json');
  const origRename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (to === memPath) {
      const err = new Error('simulated rename EIO');
      err.code = 'EIO';
      throw err;
    }
    return origRename(from, to);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      () => wake.pass(dir, {}, { send: async () => ({ queued: true }) }),
      /simulated rename EIO/,
    );
  } finally {
    fs.renameSync = origRename;
    syncBuiltinESMExports();
  }

  // Confirm rev-wal-1 via board ACK, add newer same-SHA sibling rev-wal-2, and raise pool maxPerDay to 5.
  const ack1 = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-arch-limit-wal'], 'handoff', 'rev-wal-1', created1, 'codex', 'antigravity']))
    .digest('hex').slice(0, 16);
  put(`handoffs/${ack1}.json`, { id: ack1, fromAgent: 'antigravity', toAgent: 'codex', mode: 'ack', createdAt: new Date(now + 1000).toISOString(), goal: 'Received' });
  put('handoffs/rev-wal-2.json', { id: 'rev-wal-2', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha, createdAt: new Date(now + 2000).toISOString(), goal: 'Same-SHA sibling' });
  put('wake.json', JSON.stringify({
    targets: [{ ...route, reviewPool: { ...route.reviewPool, maxPerDay: 5 } }],
    options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 },
  }));

  let poolLaunches = 0;
  const [r2] = (await wake.pass(dir, {}, {
    send: async () => ({ queued: true }),
    session: async () => { poolLaunches++; return JSON.stringify({ sha, verdict: 'approve', summary: 'duplicate' }); },
  })).report;
  assert.equal(poolLaunches, 0, 'pendingLimitAccepted recovered from WAL must prevent duplicate pool launch for same-SHA sibling after rename EIO');
  assert.equal(r2.reviews?.[0]?.state, 'primary', 'recovered limitFallbackAccepted must keep review on primary instead of relaunching pool');
});

test('regression: architect and receipt routes honor global options.since and exclude pre-cutover work', async (t) => {
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const globalSince = new Date(now - 60_000).toISOString();

  for (const architect of [true, false]) {
    const { dir, put } = fixture(t);
    const route = { name: `ag-global-since-${architect}`, via: 'antigravity', conversation: `conv-since-${architect}`, agents: ['antigravity'], directOnly: true, ...(architect ? { architect: true } : {}) };
    put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, since: globalSince } }));
    put('handoffs/pre-ho.json', { id: 'pre-ho', fromAgent: 'codex', toAgent: 'antigravity', mode: 'handoff', createdAt: new Date(now - 90_000).toISOString(), goal: 'Pre-cutover' });
    put('mail.jsonl', [
      JSON.stringify({ id: 'pre-mail', to: 'antigravity', from: 'codex', kind: 'question', text: 'old', at: now - 90_000 }),
      JSON.stringify({ id: 'post-mail', to: 'antigravity', from: 'codex', kind: 'question', text: 'new', at: now - 10_000 }),
    ].join('\n') + '\n');
    const [row] = (await wake.pass(dir, {}, { send: async () => ({ queued: true }) })).report;
    assert.deepEqual(row.mail, ['post-mail'], `architect=${architect} must honor global options.since and exclude pre-cutover work`);
  }
});

test('regression: temporary switch to non-receipt route preserves receipt history so returning to original conversation does not duplicate delivery', async (t) => {
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const receiptRoute = { name: 'ag-keep-hist', via: 'antigravity', conversation: 'conv-keep-hist', agents: ['antigravity'], directOnly: true };
  const nonReceiptRoute = { name: 'ag-keep-hist', via: 'claude', url: 'http://127.0.0.1:9999/event', agents: ['antigravity'], directOnly: true };

  // Pass 1: receipt mode delivers m-keep-hist.
  put('wake.json', JSON.stringify({ targets: [receiptRoute], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  put('mail.jsonl', JSON.stringify({ id: 'm-keep-hist', to: 'antigravity', from: 'codex', kind: 'question', text: 'original', at: now - 20_000 }) + '\n');
  const [r1] = (await wake.pass(dir, {}, { send: async () => ({ queued: true }) })).report;
  assert.equal(r1.action, 'queued');
  assert.deepEqual(r1.mail, ['m-keep-hist']);

  // Pass 2: temporarily switch same route name to non-receipt (no conversation) and send a new message.
  put('wake.json', JSON.stringify({ targets: [nonReceiptRoute], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  put('mail.jsonl', [
    JSON.stringify({ id: 'm-keep-hist', to: 'antigravity', from: 'codex', kind: 'question', text: 'original', at: now - 20_000 }),
    JSON.stringify({ id: 'm-non-receipt', to: 'antigravity', from: 'codex', kind: 'question', text: 'temp', at: now - 5_000 }),
  ].join('\n') + '\n');
  const [r2] = (await wake.pass(dir, {}, { send: async () => ({ queued: true }) })).report;
  assert.equal(r2.action, 'send');

  // Pass 3: switch back to original conversation -> m-keep-hist must NOT be re-delivered!
  put('wake.json', JSON.stringify({ targets: [receiptRoute], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  const sent3 = [];
  const [r3] = (await wake.pass(dir, {}, { send: async (_, text) => { sent3.push(text); return { queued: true }; } })).report;
  assert.equal(sent3.some(n => n.includes('m-keep-hist')), false, 'returning to original conversation after non-receipt send must not duplicate m-keep-hist');
  assert.equal(r3.mail.includes('m-keep-hist'), false);
});

test('regression: clearing final pendingLimitAccepted clears pendingLimitAcceptedAt and preserves per-ID timestamps so later recovery is not pruned after 25h', async (t) => {
  const { dir, put } = fixture(t);
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const sha1 = '1'.repeat(40);
  const sha2 = '2'.repeat(40);
  const route = {
    name: 'ag-limit-ts',
    via: 'antigravity',
    conversation: 'conv-limit-ts',
    agents: ['antigravity'],
    directOnly: true,
    architect: true,
    reviewPool: { reviewer: 'antigravity', maxParallel: 2, base: 'origin/main', maxPerDay: 1 },
  };
  put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
  mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
  const reviewLedgerPath = join(dir, 'wake/reviews/ag-limit-ts.json');
  writeFileSync(reviewLedgerPath, JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} }));
  put('handoffs/rev-day1.json', { id: 'rev-day1', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha1, createdAt: new Date(now - 30_000).toISOString(), goal: 'Day 1 capped review' });

  // Pass 1: accepts rev-day1 and flushes to review ledger -> must clear pendingLimitAccepted AND pendingLimitAcceptedAt!
  await wake.pass(dir, {}, { send: async () => ({ queued: true }) });
  const memPath = join(dir, 'wake/ag-limit-ts.json');
  const mem1 = JSON.parse(readFileSync(memPath, 'utf8'));
  assert.equal(mem1.pendingLimitAccepted, undefined);
  assert.equal(mem1.pendingLimitAcceptedAt, undefined, 'clearing the final pendingLimitAccepted ID must also clear pendingLimitAcceptedAt');

  // Simulate 25h elapsed: if an older pendingLimitAcceptedAt existed from 25h ago on another still-pending ID,
  // a NEW acceptance rev-day2 accepted at `now` when the review ledger write fails must record its OWN fresh timestamp!
  mem1.pendingLimitAccepted = ['stale-job-from-25h-ago'];
  mem1.pendingLimitAcceptedAt = now - 25 * 3600_000;
  writeFileSync(memPath, JSON.stringify(mem1));
  const created2 = new Date(now - 10_000).toISOString();
  put('handoffs/rev-day2.json', { id: 'rev-day2', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha2, createdAt: created2, goal: 'Day 2 capped review' });

  // Force EIO on review-ledger limitFallbackAccepted writes during Pass 2 (both top-of-pass flush of
  // stale-job-from-25h-ago and post-send flush of rev-day2) while allowing scheduleReviews' limitFallbackAt write.
  const origOpenSync = fs.openSync;
  const origWriteSync = fs.writeSync;
  const ledgerTmpFds = new Set();
  let afterSend = false;
  fs.openSync = (file, flags, mode) => {
    const fd = origOpenSync(file, flags, mode);
    if (typeof file === 'string' && file.startsWith(reviewLedgerPath + '.tmp.')) ledgerTmpFds.add(fd);
    else ledgerTmpFds.delete(fd);
    return fd;
  };
  fs.writeSync = (fd, buf, ...rest) => {
    if (ledgerTmpFds.has(fd) && (afterSend || Buffer.from(buf).toString('utf8').includes('stale-job-from-25h-ago'))) {
      const err = new Error('simulated review ledger EIO');
      err.code = 'EIO';
      throw err;
    }
    return origWriteSync(fd, buf, ...rest);
  };
  syncBuiltinESMExports();
  try {
    await wake.pass(dir, {}, { send: async () => { afterSend = true; return { queued: true }; } });
  } finally {
    fs.openSync = origOpenSync;
    fs.writeSync = origWriteSync;
    syncBuiltinESMExports();
  }

  // ACK rev-day2, add same-SHA sibling rev-day2-sib, and raise pool maxPerDay to 5.
  const ack2 = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-limit-ts'], 'handoff', 'rev-day2', created2, 'codex', 'antigravity']))
    .digest('hex').slice(0, 16);
  put(`handoffs/${ack2}.json`, { id: ack2, fromAgent: 'antigravity', toAgent: 'codex', mode: 'ack', createdAt: new Date(now + 1000).toISOString(), goal: 'Received' });
  put('handoffs/rev-day2-sib.json', { id: 'rev-day2-sib', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha2, createdAt: new Date(now + 2000).toISOString(), goal: 'Day 2 sibling' });
  put('wake.json', JSON.stringify({
    targets: [{ ...route, reviewPool: { ...route.reviewPool, maxPerDay: 5 } }],
    options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 },
  }));

  let poolLaunches = 0;
  const [p3] = (await wake.pass(dir, {}, {
    send: async () => ({ queued: true }),
    session: async () => { poolLaunches++; return JSON.stringify({ sha: sha2, verdict: 'approve', summary: 'duplicate' }); },
  })).report;
  assert.equal(poolLaunches, 0, 'fresh rev-day2 acceptance must not be backdated 25h and pruned');
  const sibJob = (p3.reviews ?? []).find(r => r.sha === sha2);
  assert.equal(sibJob?.state, 'primary', 'rev-day2 acceptance must survive recovery and keep sibling on primary');
});

test('regression: architect limitFallbackAccepted is session-scoped so switching conversations and raising cap allows new session to use review pool', async (t) => {
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const sha = '3'.repeat(40);
  const baseRoute = {
    name: 'ag-arch-sess-limit',
    via: 'antigravity',
    conversation: 'conv-arch-1',
    agents: ['antigravity'],
    directOnly: true,
    architect: true,
    reviewPool: { reviewer: 'antigravity', maxParallel: 2, base: 'origin/main', maxPerDay: 1 },
  };
  put('wake.json', JSON.stringify({ targets: [baseRoute], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
  writeFileSync(join(dir, 'wake/reviews/ag-arch-sess-limit.json'), JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} }));
  put('handoffs/rev-sess.json', { id: 'rev-sess', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha, createdAt: new Date(now - 20_000).toISOString(), goal: 'Session scoped review' });

  // Pass 1 on conv-arch-1: hits pool cap and accepts fallback on conv-arch-1.
  const [p1] = (await wake.pass(dir, {}, { send: async () => ({ queued: true }) })).report;
  assert.equal(p1.action, 'send');
  assert.deepEqual(p1.mail, ['rev-sess']);

  // Switch conversation to conv-arch-2 (retaining memory + review ledger) and raise pool cap to 5.
  put('wake.json', JSON.stringify({
    targets: [{ ...baseRoute, conversation: 'conv-arch-2', reviewPool: { ...baseRoute.reviewPool, maxPerDay: 5 } }],
    options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 },
  }));
  const [p2] = (await wake.pass(dir, { 'dry-run': true }, {})).report;
  const job2 = (p2.reviews ?? []).find(r => r.sha === sha);
  assert.equal(job2?.state, 'ready', 'new conversation conv-arch-2 must be allowed to use its review pool instead of inheriting conv-arch-1 fallback acceptance');
});

test('regression: idle non-architect pass preserves architect PR throttle so toggling architect off and on does not resend PR under maxTries=1', async (t) => {
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const baseRoute = { name: 'ag-arch-toggle-pr', via: 'antigravity', conversation: 'conv-toggle-pr', agents: ['antigravity'], directOnly: true };
  const prs = [{ number: 601, headRefOid: '6'.repeat(40), title: 'PR 601', isDraft: false }];

  // Pass 1 (architect: true, maxTries: 1): delivers PR #601.
  put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [{ ...baseRoute, architect: true }], options: { quietSec: 0, retryMin: 10, maxTries: 1, maxPerDay: 10 } }));
  let sends = 0;
  const [p1] = (await wake.pass(dir, {}, { send: async () => { sends++; return { queued: true }; }, listPrs: async () => prs })).report;
  assert.equal(p1.action, 'send');
  assert.deepEqual(p1.prs, [601]);
  assert.equal(sends, 1);

  // Pass 2 (architect: false, idle pass): must NOT wipe architect PR throttle!
  put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [baseRoute], options: { quietSec: 0, retryMin: 10, maxTries: 1, maxPerDay: 10 } }));
  const [p2] = (await wake.pass(dir, {}, { send: async () => { sends++; return { queued: true }; }, listPrs: async () => [] })).report;
  assert.equal(p2.action, 'none');
  assert.equal(sends, 1);

  // Pass 3 (architect: true again, same PR #601): must stay stuck and NOT resend PR #601 despite maxTries=1!
  put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [{ ...baseRoute, architect: true }], options: { quietSec: 0, retryMin: 10, maxTries: 1, maxPerDay: 10 } }));
  const [p3] = (await wake.pass(dir, {}, { send: async () => { sends++; return { queued: true }; }, listPrs: async () => prs })).report;
  assert.equal(p3.action, 'stuck', 'toggling architect off and back on must preserve PR throttle under maxTries=1');
  assert.equal(sends, 1, 'PR #601 must not be sent twice after idle non-architect pass');
});

test('regression: crash after primary acceptance before WAL settlement preserves limitFallbackId in intent and recovers acceptance on ACK without duplicate pool review', async (t) => {
  const { createHash } = await import('node:crypto');
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const sha = '4'.repeat(40);
  const route = {
    name: 'ag-crash-ack',
    via: 'antigravity',
    conversation: 'conv-crash-ack',
    agents: ['antigravity'],
    directOnly: true,
    architect: true,
    reviewPool: { reviewer: 'antigravity', maxParallel: 2, base: 'origin/main', maxPerDay: 1 },
  };
  put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
  mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
  const reviewLedgerPath = join(dir, 'wake/reviews/ag-crash-ack.json');
  writeFileSync(reviewLedgerPath, JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} }));
  const created1 = new Date(now - 20_000).toISOString();
  put('handoffs/rev-crash-1.json', { id: 'rev-crash-1', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha, createdAt: created1, goal: 'Capped review before crash' });

  // Pass 1: capture exact on-disk intent WAL inside send() (simulating SIGKILL immediately after primary acceptance,
  // before settlement WAL or finally checkpoint can run).
  const memPath = join(dir, 'wake/ag-crash-ack.json');
  const walPath = memPath + '.wal';
  let capturedWal = null;
  await wake.pass(dir, {}, {
    send: async () => {
      capturedWal = readFileSync(walPath, 'utf8');
      return { queued: true };
    },
  });
  assert.ok(capturedWal, 'intent WAL must be durably written before send()');
  // Restore exact post-send / pre-settlement crash disk state (no snapshot, no review-ledger acceptance, only intent WAL).
  rmSync(memPath, { force: true });
  writeFileSync(walPath, capturedWal);
  writeFileSync(reviewLedgerPath, JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} }));

  // Agent sends valid ACK for rev-crash-1, a newer same-SHA sibling arrives, and pool cap rises to 5.
  const ack1 = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-crash-ack'], 'handoff', 'rev-crash-1', created1, 'codex', 'antigravity']))
    .digest('hex').slice(0, 16);
  put(`handoffs/${ack1}.json`, { id: ack1, fromAgent: 'antigravity', toAgent: 'codex', mode: 'ack', createdAt: new Date(now + 1000).toISOString(), goal: 'Received rev-crash-1' });
  put('handoffs/rev-crash-2.json', { id: 'rev-crash-2', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha, createdAt: new Date(now + 2000).toISOString(), goal: 'Same-SHA sibling after crash' });
  put('wake.json', JSON.stringify({
    targets: [{ ...route, reviewPool: { ...route.reviewPool, maxPerDay: 5 } }],
    options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 },
  }));

  // Dry-run must already see recovered acceptance on primary (never ready).
  const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {})).report;
  assert.equal((dryRow.reviews ?? []).find(r => r.sha === sha)?.state, 'primary', 'dry-run must recover acceptance from ACKed sending intent');

  // Real pass must flush recovered acceptance to review ledger and MUST NOT launch duplicate pool review.
  let poolLaunches = 0;
  const [p2] = (await wake.pass(dir, {}, {
    send: async () => ({ queued: true }),
    session: async () => { poolLaunches++; return JSON.stringify({ sha, verdict: 'approve', summary: 'duplicate' }); },
  })).report;
  assert.equal(poolLaunches, 0, 'valid ACK after pre-settlement crash must prevent duplicate pool review for same-SHA sibling');
  assert.equal((p2.reviews ?? []).find(r => r.sha === sha)?.state, 'primary');
  const ledger = JSON.parse(readFileSync(reviewLedgerPath, 'utf8'));
  const acceptedEntries = Object.values(ledger.limitFallbackAccepted ?? {});
  assert.equal(acceptedEntries.length, 1, 'recovered acceptance must be persisted in review ledger');
  assert.ok(Number.isFinite(acceptedEntries[0]?.sessions?.['antigravity:conv-crash-ack']));
  const mem = JSON.parse(readFileSync(join(dir, 'wake/ag-crash-ack.json'), 'utf8'));
  assert.equal(mem.items?.[ack1]?.limitFallbackId, undefined, 'recovered limitFallbackId must be cleared from item after ledger flush');
});

test('regression: array-valued limitFallbackAccepted in review ledger fails closed without clearing pendingLimitAccepted or launching duplicate review', async (t) => {
  const { createHash } = await import('node:crypto');
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const sha = '5'.repeat(40);
  const jobId = createHash('sha256').update(JSON.stringify(['codex', 'antigravity', sha]).toLowerCase()).digest('hex');
  const route = {
    name: 'ag-array-ledger',
    via: 'antigravity',
    conversation: 'conv-array-ledger',
    agents: ['antigravity'],
    directOnly: true,
    architect: true,
    reviewPool: { reviewer: 'antigravity', maxParallel: 2, base: 'origin/main', maxPerDay: 5 },
  };
  put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
  const reviewLedgerPath = join(dir, 'wake/reviews/ag-array-ledger.json');
  // Corrupted array-valued limitFallbackAccepted in review ledger!
  writeFileSync(reviewLedgerPath, JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 0, items: {}, limitFallbackAccepted: [] }));
  const memPath = join(dir, 'wake/ag-array-ledger.json');
  writeFileSync(memPath, JSON.stringify({
    day: new Date(now).toISOString().slice(0, 10),
    sent: 1,
    walGen: 1,
    items: {},
    pendingLimitAccepted: [jobId],
    pendingLimitAcceptedMeta: { [jobId]: { sessions: { 'antigravity:conv-array-ledger': now - 5000 } } },
  }));
  put('handoffs/rev-arr.json', { id: 'rev-arr', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha, createdAt: new Date(now - 2000).toISOString(), goal: 'Review with corrupted ledger' });

  let poolLaunches = 0;
  const [p1] = (await wake.pass(dir, {}, {
    send: async () => ({ queued: true }),
    session: async () => { poolLaunches++; return JSON.stringify({ sha, verdict: 'approve', summary: 'duplicate' }); },
  })).report;
  assert.equal(poolLaunches, 0, 'corrupted array-valued review ledger must fail closed and never launch duplicate review');
  assert.ok(p1.reviewError, 'corrupted array-valued review ledger must report reviewError');
  const memAfterFail = JSON.parse(readFileSync(memPath, 'utf8'));
  assert.deepEqual(memAfterFail.pendingLimitAccepted, [jobId], 'pendingLimitAccepted must NOT be cleared when review ledger has array-valued limitFallbackAccepted');
  assert.ok(memAfterFail.pendingLimitAcceptedMeta?.[jobId], 'pendingLimitAcceptedMeta must remain intact until valid flush succeeds');

  // Once the corrupted ledger is repaired, pendingLimitAccepted flushes cleanly and blocks duplicate pool runs.
  writeFileSync(reviewLedgerPath, JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 0, items: {} }));
  const [p2] = (await wake.pass(dir, {}, {
    send: async () => ({ queued: true }),
    session: async () => { poolLaunches++; return JSON.stringify({ sha, verdict: 'approve', summary: 'duplicate' }); },
  })).report;
  assert.equal(poolLaunches, 0);
  assert.equal((p2.reviews ?? []).find(r => r.sha === sha)?.state, 'primary');
  const memAfterRepair = JSON.parse(readFileSync(memPath, 'utf8'));
  assert.equal(memAfterRepair.pendingLimitAccepted, undefined);
  const ledgerAfterRepair = JSON.parse(readFileSync(reviewLedgerPath, 'utf8'));
  assert.ok(Number.isFinite(ledgerAfterRepair.limitFallbackAccepted?.[jobId]?.sessions?.['antigravity:conv-array-ledger']));
});

test('regression: confirm replacing items[id] during expiry with failed review ledger flush preserves limitFallbackId for post-repair sibling recovery', async (t) => {
  const { createHash } = await import('node:crypto');
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const sha = '7'.repeat(40);
  const jobId = createHash('sha256').update(JSON.stringify(['codex', 'antigravity', sha]).toLowerCase()).digest('hex');
  const route = {
    name: 'ag-exp-ack',
    via: 'antigravity',
    conversation: 'conv-exp-ack',
    agents: ['antigravity'],
    directOnly: true,
    architect: true,
    reviewPool: { reviewer: 'antigravity', maxParallel: 2, base: 'origin/main', maxPerDay: 5 },
  };
  put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
  mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
  const reviewLedgerPath = join(dir, 'wake/reviews/ag-exp-ack.json');
  // Corrupted array ledger blocks top-of-pass flush while first valid ACK arrives right as item.created expires (>24h).
  writeFileSync(reviewLedgerPath, JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {}, limitFallbackAccepted: [] }));
  const createdOld = now - 25 * 3600_000;
  const ackId = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-exp-ack'], 'handoff', 'rev-exp-1', new Date(createdOld).toISOString(), 'codex', 'antigravity']))
    .digest('hex').slice(0, 16);
  const memPath = join(dir, 'wake/ag-exp-ack.json');
  writeFileSync(memPath, JSON.stringify({
    day: new Date(now).toISOString().slice(0, 10),
    sent: 1,
    walGen: 1,
    items: {
      [ackId]: {
        id: 'rev-exp-1',
        from: 'codex',
        to: 'antigravity',
        created: createdOld,
        at: createdOld + 1000,
        tries: 1,
        state: 'sending',
        session: 'antigravity:conv-exp-ack',
        limitFallbackId: jobId,
      },
    },
  }));
  put(`handoffs/${ackId}.json`, { id: ackId, fromAgent: 'antigravity', toAgent: 'codex', mode: 'ack', createdAt: new Date(now - 5000).toISOString(), goal: 'Received rev-exp-1' });

  // Pass 1: top-of-pass flush fails (corrupted ledger), then receiptPass confirms and prunes expired items[ackId].
  const [p1] = (await wake.pass(dir, {}, { send: async () => ({ queued: true }) })).report;
  assert.ok(p1.reviewError);
  const memAfterPrune = JSON.parse(readFileSync(memPath, 'utf8'));
  assert.equal(memAfterPrune.items?.[ackId], undefined, 'expired item is pruned');
  assert.deepEqual(memAfterPrune.pendingLimitAccepted, [jobId], 'confirmed expired item must promote limitFallbackId to pendingLimitAccepted before pruning');
  assert.ok(Number.isFinite(memAfterPrune.pendingLimitAcceptedMeta?.[jobId]?.sessions?.['antigravity:conv-exp-ack']));

  // Repair ledger and add newer same-SHA sibling -> must stay on primary and never launch duplicate pool review.
  writeFileSync(reviewLedgerPath, JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 0, items: {} }));
  put('handoffs/rev-exp-2.json', { id: 'rev-exp-2', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha, createdAt: new Date(now - 1000).toISOString(), goal: 'Same-SHA sibling after expiry+repair' });
  let poolLaunches = 0;
  const [p2] = (await wake.pass(dir, {}, {
    send: async () => ({ queued: true }),
    session: async () => { poolLaunches++; return JSON.stringify({ sha, verdict: 'approve', summary: 'duplicate' }); },
  })).report;
  assert.equal(poolLaunches, 0, 'promoted acceptance must prevent duplicate pool review after ledger repair');
  assert.equal((p2.reviews ?? []).find(r => r.sha === sha)?.state, 'primary');
});

test('regression: ordinary non-architect Antigravity receipt route records session-scoped limitFallbackAccepted and blocks same-SHA sibling pool relaunch after ACK and cap raise', async (t) => {
  const { createHash } = await import('node:crypto');
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const sha = '8'.repeat(40);
  const baseRoute = {
    name: 'ag-non-arch-limit',
    via: 'antigravity',
    conversation: 'conv-na-1',
    agents: ['antigravity'],
    directOnly: true,
    reviewPool: { reviewer: 'antigravity', maxParallel: 2, base: 'origin/main', maxPerDay: 1 },
  };
  put('wake.json', JSON.stringify({ targets: [baseRoute], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
  mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
  writeFileSync(join(dir, 'wake/reviews/ag-non-arch-limit.json'), JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} }));
  const created1 = new Date(now - 20_000).toISOString();
  put('handoffs/rev-na-1.json', { id: 'rev-na-1', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha, createdAt: created1, goal: 'Ordinary route capped fallback' });

  // Pass 1: hits pool cap and delivers rev-na-1 to primary.
  const [p1] = (await wake.pass(dir, {}, { send: async () => ({ queued: true }) })).report;
  assert.equal(p1.action, 'queued');
  assert.deepEqual(p1.mail, ['rev-na-1']);

  // Agent ACKs rev-na-1, same-SHA sibling rev-na-2 arrives, and pool cap rises to 5.
  const ack1 = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-na-1'], 'handoff', 'rev-na-1', created1, 'codex', 'antigravity']))
    .digest('hex').slice(0, 16);
  put(`handoffs/${ack1}.json`, { id: ack1, fromAgent: 'antigravity', toAgent: 'codex', mode: 'ack', createdAt: new Date(now + 1000).toISOString(), goal: 'Received rev-na-1' });
  put('handoffs/rev-na-2.json', { id: 'rev-na-2', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha, createdAt: new Date(now + 2000).toISOString(), goal: 'Same-SHA sibling' });
  put('wake.json', JSON.stringify({
    targets: [{ ...baseRoute, reviewPool: { ...baseRoute.reviewPool, maxPerDay: 5 } }],
    options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 },
  }));

  // Same session conv-na-1 must keep same-SHA sibling on primary (no duplicate pool launch).
  let poolLaunches = 0;
  const [p2] = (await wake.pass(dir, {}, {
    send: async () => ({ queued: true }),
    session: async () => { poolLaunches++; return JSON.stringify({ sha, verdict: 'approve', summary: 'duplicate' }); },
  })).report;
  assert.equal(poolLaunches, 0, 'ordinary Antigravity receipt route must not relaunch same-SHA sibling in pool on same session');
  assert.equal((p2.reviews ?? []).find(r => r.sha === sha)?.state, 'primary');

  // Switching conversation to conv-na-2 must still allow the new session to use its review pool.
  put('wake.json', JSON.stringify({
    targets: [{ ...baseRoute, conversation: 'conv-na-2', reviewPool: { ...baseRoute.reviewPool, maxPerDay: 5 } }],
    options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 },
  }));
  const [p3] = (await wake.pass(dir, { 'dry-run': true }, {})).report;
  assert.equal((p3.reviews ?? []).find(r => r.sha === sha)?.state, 'ready', 'new conversation conv-na-2 must not inherit conv-na-1 fallback acceptance');
});

test('regression: unresolved sending/unknown fallback intent blocks same-SHA sibling pool launch when original handoff disappears on Antigravity and Codex', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const cases = [
    {
      label: 'antigravity-sending',
      state: 'sending',
      route: { name: 'ag-gone', via: 'antigravity', conversation: 'conv-gone-1', agents: ['antigravity'], directOnly: true },
      switched: { conversation: 'conv-gone-2' },
      sessionId: 'antigravity:conv-gone-1',
      ns: ['antigravity', 'conv-gone-1'],
      reviewer: 'antigravity',
      fromAgent: 'codex',
    },
    {
      label: 'codex-unknown',
      state: 'unknown',
      route: { name: 'cx-gone', via: 'codex', thread: 'thread-gone-1', agents: ['codex'], directOnly: true },
      switched: { thread: 'thread-gone-2' },
      sessionId: 'codex:thread-gone-1',
      ns: 'thread-gone-1',
      reviewer: 'codex',
      fromAgent: 'antigravity',
    },
  ];

  for (const c of cases) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const sha = '9'.repeat(40);
    const jobId = createHash('sha256').update(JSON.stringify([c.fromAgent, c.reviewer, sha]).toLowerCase()).digest('hex');
    const fullRoute = {
      ...c.route,
      reviewPool: { reviewer: c.reviewer, maxParallel: 2, base: 'origin/main', maxPerDay: 5 },
    };
    put('wake.json', JSON.stringify({ targets: [fullRoute], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    writeFileSync(join(dir, `wake/reviews/${c.route.name}.json`), JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} }));
    const created1 = new Date(now - 20_000).toISOString();
    const ack1 = 'wake-ack-' + createHash('sha256')
      .update(JSON.stringify([c.ns, 'handoff', 'rev-gone-1', created1, c.fromAgent, c.reviewer]))
      .digest('hex').slice(0, 16);
    writeFileSync(join(dir, `wake/${c.route.name}.json`), JSON.stringify({
      day: new Date(now).toISOString().slice(0, 10),
      sent: 1,
      walGen: 1,
      items: {
        [ack1]: {
          id: 'rev-gone-1',
          from: c.fromAgent,
          to: c.reviewer,
          created: Date.parse(created1),
          at: now - 10_000,
          tries: 1,
          state: c.state,
          session: c.sessionId,
          limitFallbackId: jobId,
        },
      },
    }));
    // Original rev-gone-1 disappeared; newer same-SHA sibling rev-gone-2 is present with cap raised to 5.
    put('handoffs/rev-gone-2.json', { id: 'rev-gone-2', fromAgent: c.fromAgent, toAgent: c.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 5000).toISOString(), goal: 'Same-SHA sibling after original disappeared' });

    const [drySame] = (await wake.pass(dir, { 'dry-run': true }, {})).report;
    assert.equal((drySame.reviews ?? []).find(r => r.sha === sha)?.state, 'primary', `${c.label}: unresolved ${c.state} intent must hold same-SHA sibling on primary when original handoff disappears`);

    // Switching session must still allow the new conversation/thread to use its review pool.
    put('wake.json', JSON.stringify({ targets: [{ ...fullRoute, ...c.switched }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    const [drySwitched] = (await wake.pass(dir, { 'dry-run': true }, {})).report;
    assert.equal((drySwitched.reviews ?? []).find(r => r.sha === sha)?.state, 'ready', `${c.label}: switching session must not inherit old-session unresolved intent`);
  }
});

test('regression: ACK arriving between top-of-pass recovery and splitForDelivery cannot make same-SHA sibling pool-ready on Antigravity or Codex', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const cases = [
    {
      label: 'antigravity-toctou',
      route: { name: 'ag-toctou', via: 'antigravity', conversation: 'conv-toctou-1', agents: ['antigravity'], directOnly: true },
      sessionId: 'antigravity:conv-toctou-1',
      ns: ['antigravity', 'conv-toctou-1'],
      reviewer: 'antigravity',
      fromAgent: 'codex',
    },
    {
      label: 'codex-toctou',
      route: { name: 'cx-toctou', via: 'codex', thread: 'thread-toctou-1', agents: ['codex'], directOnly: true },
      sessionId: 'codex:thread-toctou-1',
      ns: 'thread-toctou-1',
      reviewer: 'codex',
      fromAgent: 'antigravity',
    },
  ];

  for (const c of cases) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const sha = 'a'.repeat(40);
    const jobId = createHash('sha256').update(JSON.stringify([c.fromAgent, c.reviewer, sha]).toLowerCase()).digest('hex');
    const fullRoute = {
      ...c.route,
      reviewPool: { reviewer: c.reviewer, maxParallel: 2, base: 'origin/main', maxPerDay: 5 },
    };
    put('wake.json', JSON.stringify({ targets: [fullRoute], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    writeFileSync(join(dir, `wake/reviews/${c.route.name}.json`), JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} }));
    const created1 = new Date(now - 20_000).toISOString();
    put('handoffs/rev-race-1.json', { id: 'rev-race-1', fromAgent: c.fromAgent, toAgent: c.reviewer, mode: 'review', commitSha: sha, createdAt: created1, goal: 'Original capped fallback' });
    put('handoffs/rev-race-2.json', { id: 'rev-race-2', fromAgent: c.fromAgent, toAgent: c.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 5000).toISOString(), goal: 'Same-SHA sibling' });
    const ack1 = 'wake-ack-' + createHash('sha256')
      .update(JSON.stringify([c.ns, 'handoff', 'rev-race-1', created1, c.fromAgent, c.reviewer]))
      .digest('hex').slice(0, 16);
    writeFileSync(join(dir, `wake/${c.route.name}.json`), JSON.stringify({
      day: new Date(now).toISOString().slice(0, 10),
      sent: 1,
      walGen: 1,
      items: {
        [ack1]: {
          id: 'rev-race-1',
          from: c.fromAgent,
          to: c.reviewer,
          created: Date.parse(created1),
          at: now - 10_000,
          tries: 1,
          state: 'sending',
          session: c.sessionId,
          limitFallbackId: jobId,
        },
      },
    }));

    // Simulate ACK arriving immediately AFTER top-of-pass resolveLiveAck misses it, right BEFORE splitForDelivery checks live ACK!
    const ackPath = join(dir, 'handoffs', ack1 + '.json');
    const origReadFileSync = fs.readFileSync;
    let ackLookups = 0;
    fs.readFileSync = (file, ...rest) => {
      if (file === ackPath) {
        ackLookups++;
        if (ackLookups === 1) {
          // Top-of-pass recovery sees ENOENT, then ACK lands on disk right before splitForDelivery reads it!
          writeFileSync(ackPath, JSON.stringify({
            id: ack1,
            fromAgent: c.reviewer,
            toAgent: c.fromAgent,
            mode: 'ack',
            createdAt: new Date(now - 1000).toISOString(),
            goal: 'Late TOCTOU ACK',
          }));
          const err = new Error('ENOENT');
          err.code = 'ENOENT';
          throw err;
        }
      }
      return origReadFileSync(file, ...rest);
    };
    syncBuiltinESMExports();
    let dryRow;
    try {
      [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {})).report;
    } finally {
      fs.readFileSync = origReadFileSync;
      syncBuiltinESMExports();
    }
    assert.ok(ackLookups >= 2, `${c.label}: test must exercise both top-of-pass miss and splitForDelivery hit`);
    assert.equal((dryRow.reviews ?? []).find(r => r.sha === sha)?.state, 'primary', `${c.label}: ACK arriving between recovery and splitForDelivery must still keep same-SHA sibling on primary`);
  }
});

test('regression: recently attempted unknown fallback whose handoff createdAt aged past maxAgeHours is retained so late ACK prevents duplicate pool review on Antigravity and Codex', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const cases = [
    {
      label: 'antigravity-recent-unknown',
      route: { name: 'ag-age-unk', via: 'antigravity', conversation: 'conv-age-1', agents: ['antigravity'], directOnly: true },
      sessionId: 'antigravity:conv-age-1',
      ns: ['antigravity', 'conv-age-1'],
      reviewer: 'antigravity',
      fromAgent: 'codex',
    },
    {
      label: 'codex-recent-unknown',
      route: { name: 'cx-age-unk', via: 'codex', thread: 'thread-age-1', agents: ['codex'], directOnly: true },
      sessionId: 'codex:thread-age-1',
      ns: 'thread-age-1',
      reviewer: 'codex',
      fromAgent: 'antigravity',
    },
  ];

  for (const c of cases) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const sha = 'b'.repeat(40);
    const jobId = createHash('sha256').update(JSON.stringify([c.fromAgent, c.reviewer, sha]).toLowerCase()).digest('hex');
    const fullRoute = {
      ...c.route,
      reviewPool: { reviewer: c.reviewer, maxParallel: 2, base: 'origin/main', maxPerDay: 5 },
    };
    put('wake.json', JSON.stringify({ targets: [fullRoute], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    const reviewLedgerPath = join(dir, `wake/reviews/${c.route.name}.json`);
    writeFileSync(reviewLedgerPath, JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 0, items: {} }));
    const createdOld = now - 25 * 3600_000;
    const recentAttemptAt = now - 5 * 60_000;
    const ack1 = 'wake-ack-' + createHash('sha256')
      .update(JSON.stringify([c.ns, 'handoff', 'rev-age-1', new Date(createdOld).toISOString(), c.fromAgent, c.reviewer]))
      .digest('hex').slice(0, 16);
    const memPath = join(dir, `wake/${c.route.name}.json`);
    writeFileSync(memPath, JSON.stringify({
      day: new Date(now).toISOString().slice(0, 10),
      sent: 1,
      walGen: 1,
      items: {
        [ack1]: {
          id: 'rev-age-1',
          from: c.fromAgent,
          to: c.reviewer,
          created: createdOld,
          at: recentAttemptAt,
          tries: 1,
          state: 'unknown',
          session: c.sessionId,
          limitFallbackId: jobId,
        },
      },
    }));

    // Pass 1 (before ACK arrives): handoff createdAt is >24h old, but attempt `at` is only 5m old -> must NOT be pruned!
    await wake.pass(dir, {}, { send: async () => ({ queued: true }) });
    const memAfterPass1 = JSON.parse(readFileSync(memPath, 'utf8'));
    assert.ok(memAfterPass1.items?.[ack1], `${c.label}: recently attempted unknown fallback must not be pruned just because original handoff createdAt aged past maxAgeHours`);

    // Pass 2: late valid ACK arrives together with a newer same-SHA sibling -> must recover acceptance and NEVER become pool-ready.
    put(`handoffs/${ack1}.json`, { id: ack1, fromAgent: c.reviewer, toAgent: c.fromAgent, mode: 'ack', createdAt: new Date(now + 1000).toISOString(), goal: 'Late ACK for aged unknown fallback' });
    put('handoffs/rev-age-2.json', { id: 'rev-age-2', fromAgent: c.fromAgent, toAgent: c.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now + 2000).toISOString(), goal: 'Same-SHA sibling after late ACK' });
    let poolLaunches = 0;
    const [p2] = (await wake.pass(dir, {}, {
      send: async () => ({ queued: true }),
      session: async () => { poolLaunches++; return JSON.stringify({ sha, verdict: 'approve', summary: 'duplicate' }); },
    })).report;
    assert.equal(poolLaunches, 0, `${c.label}: late ACK for retained unknown fallback must block duplicate pool launch`);
    assert.equal((p2.reviews ?? []).find(r => r.sha === sha)?.state, 'primary');
    const ledger = JSON.parse(readFileSync(reviewLedgerPath, 'utf8'));
    assert.ok(Number.isFinite(ledger.limitFallbackAccepted?.[jobId]?.sessions?.[c.sessionId]), `${c.label}: recovered acceptance must be recorded in review ledger`);
  }
});

test('regression: removing an acknowledged fallback original does not requeue a pre-dispatch same-SHA sibling or burn extra quota on Antigravity or Codex', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const cases = [
    {
      label: 'antigravity-pre-sibling',
      route: { name: 'ag-pre-sib', via: 'antigravity', conversation: 'conv-pre-1', agents: ['antigravity'], directOnly: true },
      ns: ['antigravity', 'conv-pre-1'],
      reviewer: 'antigravity',
      fromAgent: 'codex',
    },
    {
      label: 'codex-pre-sibling',
      route: { name: 'cx-pre-sib', via: 'codex', thread: 'thread-pre-1', agents: ['codex'], directOnly: true },
      ns: 'thread-pre-1',
      reviewer: 'codex',
      fromAgent: 'antigravity',
    },
  ];

  for (const c of cases) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const sha = 'c'.repeat(40);
    const baseRoute = {
      ...c.route,
      reviewPool: { reviewer: c.reviewer, maxParallel: 2, base: 'origin/main', maxPerDay: 1 },
    };
    put('wake.json', JSON.stringify({ targets: [baseRoute], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    writeFileSync(join(dir, `wake/reviews/${c.route.name}.json`), JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} }));
    const created1 = new Date(now - 30_000).toISOString();
    const created2 = new Date(now - 20_000).toISOString();
    put('handoffs/rev-pre-1.json', { id: 'rev-pre-1', fromAgent: c.fromAgent, toAgent: c.reviewer, mode: 'review', commitSha: sha, createdAt: created1, goal: 'Pre-dispatch original' });
    put('handoffs/rev-pre-2.json', { id: 'rev-pre-2', fromAgent: c.fromAgent, toAgent: c.reviewer, mode: 'review', commitSha: sha, createdAt: created2, goal: 'Pre-dispatch sibling' });

    // Pass 1: hits pool cap and delivers rev-pre-1 to primary (recording session acceptance at dispatch time).
    let primarySends = 0;
    const [p1] = (await wake.pass(dir, {}, { send: async () => { primarySends++; return { queued: true }; } })).report;
    assert.equal(p1.action, 'queued');
    assert.deepEqual(p1.mail, ['rev-pre-1']);
    assert.equal(primarySends, 1);

    // Agent ACKs rev-pre-1, rev-pre-1 is removed from handoffs/ (leaving pre-dispatch sibling rev-pre-2), and pool cap rises.
    const ack1 = 'wake-ack-' + createHash('sha256')
      .update(JSON.stringify([c.ns, 'handoff', 'rev-pre-1', created1, c.fromAgent, c.reviewer]))
      .digest('hex').slice(0, 16);
    put(`handoffs/${ack1}.json`, { id: ack1, fromAgent: c.reviewer, toAgent: c.fromAgent, mode: 'ack', createdAt: new Date(Date.now() + 1000).toISOString(), goal: 'Received rev-pre-1' });
    rmSync(join(dir, 'handoffs/rev-pre-1.json'));
    put('wake.json', JSON.stringify({
      targets: [{ ...baseRoute, reviewPool: { ...baseRoute.reviewPool, maxPerDay: 5 } }],
      options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 },
    }));

    // Pass 2: pre-dispatch sibling rev-pre-2 was already covered by dispatch -> MUST NOT be requeued to primary or launched in pool!
    let poolLaunches = 0;
    const [p2] = (await wake.pass(dir, {}, {
      send: async () => { primarySends++; return { queued: true }; },
      session: async () => { poolLaunches++; return JSON.stringify({ sha, verdict: 'approve', summary: 'duplicate' }); },
    })).report;
    assert.equal(poolLaunches, 0, `${c.label}: pre-dispatch sibling must not launch in pool`);
    assert.equal(primarySends, 1, `${c.label}: pre-dispatch sibling must not be requeued to primary or consume extra quota after ACKed original disappears`);
    assert.equal(p2.action, 'none');
    assert.equal((p2.reviews ?? []).find(r => r.sha === sha)?.state, 'primary');

    // Pass 3: a genuinely NEW post-dispatch follow-up IS still delivered once to primary (without pool relaunch).
    put('handoffs/rev-post-3.json', { id: 'rev-post-3', fromAgent: c.fromAgent, toAgent: c.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(Date.now() + 5000).toISOString(), goal: 'Post-dispatch follow-up' });
    const [p3] = (await wake.pass(dir, {}, {
      send: async () => { primarySends++; return { queued: true }; },
      session: async () => { poolLaunches++; return JSON.stringify({ sha, verdict: 'approve', summary: 'duplicate' }); },
    })).report;
    assert.equal(poolLaunches, 0);
    assert.equal(primarySends, 2, `${c.label}: post-dispatch follow-up must still deliver once to primary`);
    assert.deepEqual(p3.mail, ['rev-post-3']);
  }
});

test('regression: follow-up fallback delivery advances session acceptance cutoff so removing ACKed follow-up does not requeue covered sibling on Antigravity or Codex', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const cases = [
    {
      label: 'antigravity-followup-advance',
      route: { name: 'ag-fup-adv', via: 'antigravity', conversation: 'conv-fup-1', agents: ['antigravity'], directOnly: true },
      sessionId: 'antigravity:conv-fup-1',
      ns: ['antigravity', 'conv-fup-1'],
      reviewer: 'antigravity',
      fromAgent: 'codex',
    },
    {
      label: 'codex-followup-advance',
      route: { name: 'cx-fup-adv', via: 'codex', thread: 'thread-fup-1', agents: ['codex'], directOnly: true },
      sessionId: 'codex:thread-fup-1',
      ns: 'thread-fup-1',
      reviewer: 'codex',
      fromAgent: 'antigravity',
    },
  ];

  for (const c of cases) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const sha = 'd'.repeat(40);
    const jobId = createHash('sha256').update(JSON.stringify([c.fromAgent, c.reviewer, sha]).toLowerCase()).digest('hex');
    const route = {
      ...c.route,
      reviewPool: { reviewer: c.reviewer, maxParallel: 2, base: 'origin/main', maxPerDay: 5 },
    };
    put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    // Prior capped fallback was accepted at now - 20s; original is already ACKed & removed.
    const initialAcceptAt = now - 20_000;
    const ledgerPath = join(dir, `wake/reviews/${c.route.name}.json`);
    writeFileSync(ledgerPath, JSON.stringify({
      day: new Date(now).toISOString().slice(0, 10),
      sent: 1,
      items: {},
      limitFallbackAccepted: { [jobId]: { sessions: { [c.sessionId]: initialAcceptAt } } },
    }));
    // Two strictly newer follow-ups arrive before Pass 1 dispatch (at now - 5s and now - 3s).
    const fup1Created = new Date(now - 5000).toISOString();
    const fup2Created = new Date(now - 3000).toISOString();
    put('handoffs/rev-fup-1.json', { id: 'rev-fup-1', fromAgent: c.fromAgent, toAgent: c.reviewer, mode: 'review', commitSha: sha, createdAt: fup1Created, goal: 'Follow-up 1' });
    put('handoffs/rev-fup-2.json', { id: 'rev-fup-2', fromAgent: c.fromAgent, toAgent: c.reviewer, mode: 'review', commitSha: sha, createdAt: fup2Created, goal: 'Follow-up 2' });

    // Pass 1: delivers rev-fup-1 to primary at `now` and must advance session acceptance cutoff past rev-fup-2!
    let primarySends = 0;
    let poolLaunches = 0;
    const [p1] = (await wake.pass(dir, {}, {
      send: async () => { primarySends++; return { queued: true }; },
      session: async () => { poolLaunches++; return JSON.stringify({ sha, verdict: 'approve', summary: 'duplicate' }); },
    })).report;
    assert.equal(p1.action, 'queued');
    assert.deepEqual(p1.mail, ['rev-fup-1']);
    assert.equal(primarySends, 1);
    assert.equal(poolLaunches, 0);

    // Agent ACKs rev-fup-1 and rev-fup-1 is removed from handoffs/ (leaving rev-fup-2 created before Pass 1 dispatch).
    const ackFup1 = 'wake-ack-' + createHash('sha256')
      .update(JSON.stringify([c.ns, 'handoff', 'rev-fup-1', fup1Created, c.fromAgent, c.reviewer]))
      .digest('hex').slice(0, 16);
    put(`handoffs/${ackFup1}.json`, { id: ackFup1, fromAgent: c.reviewer, toAgent: c.fromAgent, mode: 'ack', createdAt: new Date(Date.now() + 1000).toISOString(), goal: 'Received rev-fup-1' });
    rmSync(join(dir, 'handoffs/rev-fup-1.json'));

    // Pass 2: rev-fup-2 was already covered by Pass 1's follow-up dispatch -> MUST NOT be requeued!
    const [p2] = (await wake.pass(dir, {}, {
      send: async () => { primarySends++; return { queued: true }; },
      session: async () => { poolLaunches++; return JSON.stringify({ sha, verdict: 'approve', summary: 'duplicate' }); },
    })).report;
    assert.equal(poolLaunches, 0);
    assert.equal(primarySends, 1, `${c.label}: follow-up dispatch must advance session cutoff so covered sibling rev-fup-2 is not requeued`);
    assert.equal(p2.action, 'none');
  }
});

test('regression: moving reviewPool.since forward and equal-timestamp siblings respect session acceptance cutoff without requeuing on Antigravity or Codex', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const cases = [
    {
      label: 'antigravity-since-eq',
      route: { name: 'ag-since-eq', via: 'antigravity', conversation: 'conv-since-1', agents: ['antigravity'], directOnly: true },
      sessionId: 'antigravity:conv-since-1',
      reviewer: 'antigravity',
      fromAgent: 'codex',
    },
    {
      label: 'codex-since-eq',
      route: { name: 'cx-since-eq', via: 'codex', thread: 'thread-since-1', agents: ['codex'], directOnly: true },
      sessionId: 'codex:thread-since-1',
      reviewer: 'codex',
      fromAgent: 'antigravity',
    },
  ];

  for (const c of cases) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const sha = 'e'.repeat(40);
    const jobId = createHash('sha256').update(JSON.stringify([c.fromAgent, c.reviewer, sha]).toLowerCase()).digest('hex');
    const acceptAt = now - 5000;
    const baseRoute = {
      ...c.route,
      reviewPool: { reviewer: c.reviewer, maxParallel: 2, base: 'origin/main', maxPerDay: 5, since: new Date(now - 60_000).toISOString() },
    };
    put('wake.json', JSON.stringify({ targets: [baseRoute], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    writeFileSync(join(dir, `wake/reviews/${c.route.name}.json`), JSON.stringify({
      day: new Date(now).toISOString().slice(0, 10),
      sent: 1,
      items: {},
      limitFallbackAccepted: { [jobId]: { sessions: { [c.sessionId]: acceptAt } } },
    }));
    // Sibling created at the EXACT same millisecond as acceptAt!
    put('handoffs/rev-eq.json', { id: 'rev-eq', fromAgent: c.fromAgent, toAgent: c.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(acceptAt).toISOString(), goal: 'Equal-timestamp sibling' });

    let primarySends = 0;
    let poolLaunches = 0;
    const [p1] = (await wake.pass(dir, {}, {
      send: async () => { primarySends++; return { queued: true }; },
      session: async () => { poolLaunches++; return JSON.stringify({ sha, verdict: 'approve', summary: 'duplicate' }); },
    })).report;
    assert.equal(poolLaunches, 0);
    assert.equal(primarySends, 0, `${c.label}: sibling created at exact dispatch timestamp (=== acceptAt) must not be requeued`);
    assert.equal(p1.action, 'none');

    // Move reviewPool.since forward past acceptAt (triggering job.prePool = true) -> MUST STILL suppress covered sibling!
    put('wake.json', JSON.stringify({
      targets: [{ ...baseRoute, reviewPool: { ...baseRoute.reviewPool, since: new Date(now - 1000).toISOString() } }],
      options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 },
    }));
    const [p2] = (await wake.pass(dir, {}, {
      send: async () => { primarySends++; return { queued: true }; },
      session: async () => { poolLaunches++; return JSON.stringify({ sha, verdict: 'approve', summary: 'duplicate' }); },
    })).report;
    assert.equal(poolLaunches, 0);
    assert.equal(primarySends, 0, `${c.label}: advancing reviewPool.since past acceptAt must not bypass session fallback coverage`);
    assert.equal(p2.action, 'none');
  }
});

test('regression: WAL sending item with malformed non-string session fails validation fail-closed and never makes same-SHA sibling pool-ready', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const cases = [
    {
      label: 'antigravity-bad-session',
      route: { name: 'ag-bad-sess', via: 'antigravity', conversation: 'conv-bad-sess', agents: ['antigravity'], directOnly: true },
      ns: ['antigravity', 'conv-bad-sess'],
      reviewer: 'antigravity',
      fromAgent: 'codex',
    },
    {
      label: 'codex-bad-session',
      route: { name: 'cx-bad-sess', via: 'codex', thread: 'thread-bad-sess', agents: ['codex'], directOnly: true },
      ns: 'thread-bad-sess',
      reviewer: 'codex',
      fromAgent: 'antigravity',
    },
  ];

  for (const c of cases) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const sha = 'f'.repeat(40);
    const jobId = createHash('sha256').update(JSON.stringify([c.fromAgent, c.reviewer, sha]).toLowerCase()).digest('hex');
    const route = {
      ...c.route,
      reviewPool: { reviewer: c.reviewer, maxParallel: 2, base: 'origin/main', maxPerDay: 5 },
    };
    put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    writeFileSync(join(dir, `wake/reviews/${c.route.name}.json`), JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 0, items: {} }));
    const created1 = now - 60_000;
    const ack1 = 'wake-ack-' + createHash('sha256')
      .update(JSON.stringify([c.ns, 'handoff', 'rev-bad-1', new Date(created1).toISOString(), c.fromAgent, c.reviewer]))
      .digest('hex').slice(0, 16);
    put('handoffs/rev-bad-2.json', { id: 'rev-bad-2', fromAgent: c.fromAgent, toAgent: c.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 30_000).toISOString(), goal: 'Same-SHA sibling' });
    const walPath = join(dir, `wake/${c.route.name}.json.wal`);
    writeFileSync(walPath, JSON.stringify({
      gen: 1,
      day: new Date(now).toISOString().slice(0, 10),
      sent: 1,
      items: {
        [ack1]: {
          id: 'rev-bad-1',
          from: c.fromAgent,
          to: c.reviewer,
          created: created1,
          at: now - 20_000,
          tries: 1,
          state: 'sending',
          session: {},
          limitFallbackId: jobId,
        },
      },
    }) + '\n');

    await assert.rejects(
      () => wake.pass(dir, { 'dry-run': true }, {}),
      /invalid record/,
      `${c.label}: WAL item with session={} must fail validation fail-closed instead of letting sibling become pool-ready`,
    );
  }
});

test('regression: review-ledger save failure in scheduleJobs rolls back pushed fallbacks so no untracked primary delivery causes duplicate pool launch on Antigravity or Codex', async (t) => {
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const cases = [
    {
      label: 'antigravity-save-eio',
      route: { name: 'ag-save-eio', via: 'antigravity', conversation: 'conv-save-eio', agents: ['antigravity'], directOnly: true },
      reviewer: 'antigravity',
      fromAgent: 'codex',
    },
    {
      label: 'codex-save-eio',
      route: { name: 'cx-save-eio', via: 'codex', thread: 'thread-save-eio', agents: ['codex'], directOnly: true },
      reviewer: 'codex',
      fromAgent: 'antigravity',
    },
  ];

  for (const c of cases) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const sha = '1'.repeat(40);
    const baseRoute = {
      ...c.route,
      reviewPool: { reviewer: c.reviewer, maxParallel: 2, base: 'origin/main', maxPerDay: 1 },
    };
    put('wake.json', JSON.stringify({ targets: [baseRoute], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    const ledgerPath = join(dir, `wake/reviews/${c.route.name}.json`);
    writeFileSync(ledgerPath, JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} }));
    put('handoffs/rev-save-1.json', { id: 'rev-save-1', fromAgent: c.fromAgent, toAgent: c.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 20_000).toISOString(), goal: 'Capped fallback hitting ledger save EIO' });

    const origOpenSync = fs.openSync;
    fs.openSync = (file, ...rest) => {
      if (typeof file === 'string' && file.startsWith(ledgerPath + '.tmp.')) {
        const err = new Error('simulated review ledger save EIO');
        err.code = 'EIO';
        throw err;
      }
      return origOpenSync(file, ...rest);
    };
    syncBuiltinESMExports();
    let primarySends = 0;
    let p1;
    try {
      [p1] = (await wake.pass(dir, {}, {
        send: async () => { primarySends++; return { queued: true }; },
      })).report;
    } finally {
      fs.openSync = origOpenSync;
      syncBuiltinESMExports();
    }
    assert.ok(p1.reviewError, `${c.label}: ledger save failure must report reviewError`);
    assert.equal(primarySends, 0, `${c.label}: ledger save failure must roll back pushed fallback instead of delivering untracked to primary`);
    assert.equal(p1.action, 'none');
  }
});

test('regression: legacy numeric limitFallbackAccepted gains session coverage on receipt delivery so removing ACKed original does not requeue covered sibling on Antigravity or Codex', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const cases = [
    {
      label: 'antigravity-legacy-upgrade-cov',
      route: { name: 'ag-leg-cov', via: 'antigravity', conversation: 'conv-leg-1', agents: ['antigravity'], directOnly: true },
      sessionId: 'antigravity:conv-leg-1',
      ns: ['antigravity', 'conv-leg-1'],
      reviewer: 'antigravity',
      fromAgent: 'codex',
    },
    {
      label: 'codex-legacy-upgrade-cov',
      route: { name: 'cx-leg-cov', via: 'codex', thread: 'thread-leg-1', agents: ['codex'], directOnly: true },
      sessionId: 'codex:thread-leg-1',
      ns: 'thread-leg-1',
      reviewer: 'codex',
      fromAgent: 'antigravity',
    },
  ];

  for (const c of cases) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const sha = '2'.repeat(40);
    const jobId = createHash('sha256').update(JSON.stringify([c.fromAgent, c.reviewer, sha]).toLowerCase()).digest('hex');
    const legacyAt = now - 60_000;
    const route = {
      ...c.route,
      reviewPool: { reviewer: c.reviewer, maxParallel: 2, base: 'origin/main', maxPerDay: 5 },
    };
    put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    const ledgerPath = join(dir, `wake/reviews/${c.route.name}.json`);
    // Legacy numeric acceptance (no sessions map yet).
    writeFileSync(ledgerPath, JSON.stringify({
      day: new Date(now).toISOString().slice(0, 10),
      sent: 1,
      items: {},
      limitFallbackAccepted: { [jobId]: legacyAt },
    }));
    const created1 = new Date(now - 30_000).toISOString();
    const created2 = new Date(now - 20_000).toISOString();
    put('handoffs/rev-leg-1.json', { id: 'rev-leg-1', fromAgent: c.fromAgent, toAgent: c.reviewer, mode: 'review', commitSha: sha, createdAt: created1, goal: 'Legacy original' });
    put('handoffs/rev-leg-2.json', { id: 'rev-leg-2', fromAgent: c.fromAgent, toAgent: c.reviewer, mode: 'review', commitSha: sha, createdAt: created2, goal: 'Covered sibling' });

    // Pass 1: delivers rev-leg-1 on receipt route and upgrades ledger entry to include session coverage while preserving legacyAt.
    let primarySends = 0;
    let poolLaunches = 0;
    const [p1] = (await wake.pass(dir, {}, {
      send: async () => { primarySends++; return { queued: true }; },
      session: async () => { poolLaunches++; return JSON.stringify({ sha, verdict: 'approve', summary: 'duplicate' }); },
    })).report;
    assert.equal(p1.action, 'queued');
    assert.deepEqual(p1.mail, ['rev-leg-1']);
    assert.equal(primarySends, 1);
    assert.equal(poolLaunches, 0);
    const ledger1 = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    assert.equal(ledger1.limitFallbackAccepted?.[jobId]?.at, legacyAt, `${c.label}: legacyAt must be preserved`);
    assert.ok(Number.isFinite(ledger1.limitFallbackAccepted?.[jobId]?.sessions?.[c.sessionId]), `${c.label}: receipt delivery must add session coverage to legacy numeric acceptance`);

    // Agent ACKs rev-leg-1 and rev-leg-1 disappears -> covered sibling rev-leg-2 MUST NOT be requeued!
    const ack1 = 'wake-ack-' + createHash('sha256')
      .update(JSON.stringify([c.ns, 'handoff', 'rev-leg-1', created1, c.fromAgent, c.reviewer]))
      .digest('hex').slice(0, 16);
    put(`handoffs/${ack1}.json`, { id: ack1, fromAgent: c.reviewer, toAgent: c.fromAgent, mode: 'ack', createdAt: new Date(Date.now() + 1000).toISOString(), goal: 'Received rev-leg-1' });
    rmSync(join(dir, 'handoffs/rev-leg-1.json'));

    const [p2] = (await wake.pass(dir, {}, {
      send: async () => { primarySends++; return { queued: true }; },
      session: async () => { poolLaunches++; return JSON.stringify({ sha, verdict: 'approve', summary: 'duplicate' }); },
    })).report;
    assert.equal(poolLaunches, 0);
    assert.equal(primarySends, 1, `${c.label}: covered sibling rev-leg-2 must not be requeued after ACKed legacy original disappears`);
    assert.equal(p2.action, 'none');
  }
});

test('regression: WAL sending item with whitespace-only or empty adapter session fails validation fail-closed on Antigravity and Codex', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  for (const badSession of ['   ', 'codex:', 'codex:   ', 'antigravity:', 'antigravity:  ', 'other:abc']) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const sha = '3'.repeat(40);
    const jobId = createHash('sha256').update(JSON.stringify(['codex', 'antigravity', sha]).toLowerCase()).digest('hex');
    const route = {
      name: 'ag-bad-sess-str',
      via: 'antigravity',
      conversation: 'conv-bad-sess-str',
      agents: ['antigravity'],
      directOnly: true,
      reviewPool: { reviewer: 'antigravity', maxParallel: 2, base: 'origin/main', maxPerDay: 5 },
    };
    put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    writeFileSync(join(dir, 'wake/reviews/ag-bad-sess-str.json'), JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 0, items: {} }));
    const created1 = now - 60_000;
    const ack1 = 'wake-ack-' + createHash('sha256')
      .update(JSON.stringify([['antigravity', 'conv-bad-sess-str'], 'handoff', 'rev-ws-1', new Date(created1).toISOString(), 'codex', 'antigravity']))
      .digest('hex').slice(0, 16);
    put('handoffs/rev-ws-2.json', { id: 'rev-ws-2', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha, createdAt: new Date(now - 30_000).toISOString(), goal: 'Same-SHA sibling' });
    writeFileSync(join(dir, 'wake/ag-bad-sess-str.json.wal'), JSON.stringify({
      gen: 1,
      day: new Date(now).toISOString().slice(0, 10),
      sent: 1,
      items: {
        [ack1]: {
          id: 'rev-ws-1',
          from: 'codex',
          to: 'antigravity',
          created: created1,
          at: now - 20_000,
          tries: 1,
          state: 'sending',
          session: badSession,
          limitFallbackId: jobId,
        },
      },
    }) + '\n');

    await assert.rejects(
      () => wake.pass(dir, { 'dry-run': true }, {}),
      /invalid record/,
      `WAL item with malformed session ${JSON.stringify(badSession)} must fail validation fail-closed`,
    );
  }
});

test('regression: prePool legacy numeric acceptance upgrades with session coverage on receipt delivery so removing ACKed original does not requeue covered sibling on Antigravity or Codex', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const cases = [
    {
      label: 'antigravity-prepool-legacy',
      route: { name: 'ag-pp-leg', via: 'antigravity', conversation: 'conv-pp-leg-1', agents: ['antigravity'], directOnly: true },
      sessionId: 'antigravity:conv-pp-leg-1',
      ns: ['antigravity', 'conv-pp-leg-1'],
      reviewer: 'antigravity',
      fromAgent: 'codex',
    },
    {
      label: 'codex-prepool-legacy',
      route: { name: 'cx-pp-leg', via: 'codex', thread: 'thread-pp-leg-1', agents: ['codex'], directOnly: true },
      sessionId: 'codex:thread-pp-leg-1',
      ns: 'thread-pp-leg-1',
      reviewer: 'codex',
      fromAgent: 'antigravity',
    },
  ];

  for (const c of cases) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const sha = '4'.repeat(40);
    const jobId = createHash('sha256').update(JSON.stringify([c.fromAgent, c.reviewer, sha]).toLowerCase()).digest('hex');
    const legacyAt = now - 60_000;
    const route = {
      ...c.route,
      // reviewPool.since is AFTER created1/created2 -> enters job.prePool!
      reviewPool: { reviewer: c.reviewer, maxParallel: 2, base: 'origin/main', maxPerDay: 5, since: new Date(now - 5000).toISOString() },
    };
    put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    const ledgerPath = join(dir, `wake/reviews/${c.route.name}.json`);
    writeFileSync(ledgerPath, JSON.stringify({
      day: new Date(now).toISOString().slice(0, 10),
      sent: 1,
      items: {},
      limitFallbackAccepted: { [jobId]: legacyAt },
    }));
    const created1 = new Date(now - 30_000).toISOString();
    const created2 = new Date(now - 20_000).toISOString();
    put('handoffs/rev-pp-1.json', { id: 'rev-pp-1', fromAgent: c.fromAgent, toAgent: c.reviewer, mode: 'review', commitSha: sha, createdAt: created1, goal: 'PrePool legacy original' });
    put('handoffs/rev-pp-2.json', { id: 'rev-pp-2', fromAgent: c.fromAgent, toAgent: c.reviewer, mode: 'review', commitSha: sha, createdAt: created2, goal: 'PrePool covered sibling' });

    let primarySends = 0;
    const [p1] = (await wake.pass(dir, {}, { send: async () => { primarySends++; return { queued: true }; } })).report;
    assert.equal(p1.action, 'queued');
    assert.deepEqual(p1.mail, ['rev-pp-1']);
    assert.equal(primarySends, 1);

    const ack1 = 'wake-ack-' + createHash('sha256')
      .update(JSON.stringify([c.ns, 'handoff', 'rev-pp-1', created1, c.fromAgent, c.reviewer]))
      .digest('hex').slice(0, 16);
    put(`handoffs/${ack1}.json`, { id: ack1, fromAgent: c.reviewer, toAgent: c.fromAgent, mode: 'ack', createdAt: new Date(Date.now() + 1000).toISOString(), goal: 'Received rev-pp-1' });
    rmSync(join(dir, 'handoffs/rev-pp-1.json'));

    const [p2] = (await wake.pass(dir, {}, { send: async () => { primarySends++; return { queued: true }; } })).report;
    assert.equal(primarySends, 1, `${c.label}: prePool legacy delivery must gain session coverage so removing ACKed original does not requeue covered sibling`);
    assert.equal(p2.action, 'none');
  }
});

test('regression: failed initial pendingLimitAccepted flush followed by receipt delivery preserves legacy unscoped at across session switch on Antigravity and Codex', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const cases = [
    {
      label: 'antigravity-legacy-flush-fail',
      route: { name: 'ag-leg-eio', via: 'antigravity', conversation: 'conv-leg-eio-1', agents: ['antigravity'], directOnly: true },
      switched: { conversation: 'conv-leg-eio-2' },
      sessionId: 'antigravity:conv-leg-eio-1',
      reviewer: 'antigravity',
      fromAgent: 'codex',
    },
    {
      label: 'codex-legacy-flush-fail',
      route: { name: 'cx-leg-eio', via: 'codex', thread: 'thread-leg-eio-1', agents: ['codex'], directOnly: true },
      switched: { thread: 'thread-leg-eio-2' },
      sessionId: 'codex:thread-leg-eio-1',
      reviewer: 'codex',
      fromAgent: 'antigravity',
    },
  ];

  for (const c of cases) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const sha = '5'.repeat(40);
    const jobId = createHash('sha256').update(JSON.stringify([c.fromAgent, c.reviewer, sha]).toLowerCase()).digest('hex');
    const legacyAt = now - 60_000;
    const baseRoute = {
      ...c.route,
      reviewPool: { reviewer: c.reviewer, maxParallel: 2, base: 'origin/main', maxPerDay: 5 },
    };
    put('wake.json', JSON.stringify({ targets: [baseRoute], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    const ledgerPath = join(dir, `wake/reviews/${c.route.name}.json`);
    writeFileSync(ledgerPath, JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 0, items: {} }));
    writeFileSync(join(dir, `wake/${c.route.name}.json`), JSON.stringify({
      work: 'legacywork123456',
      tries: 1,
      at: legacyAt,
      day: new Date(now).toISOString().slice(0, 10),
      sent: 1,
      pendingLimitAccepted: [jobId],
    }));
    put('handoffs/rev-leio-1.json', { id: 'rev-leio-1', fromAgent: c.fromAgent, toAgent: c.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 30_000).toISOString(), goal: 'Legacy pending fallback' });

    // Fail ONLY the initial top-of-pass review-ledger write; allow post-receiptPass flush to succeed.
    const origOpenSync = fs.openSync;
    let ledgerWrites = 0;
    fs.openSync = (file, ...rest) => {
      if (typeof file === 'string' && file.startsWith(ledgerPath + '.tmp.')) {
        ledgerWrites++;
        if (ledgerWrites === 1) {
          const err = new Error('transient top-of-pass EIO');
          err.code = 'EIO';
          throw err;
        }
      }
      return origOpenSync(file, ...rest);
    };
    syncBuiltinESMExports();
    try {
      const [p1] = (await wake.pass(dir, {}, { send: async () => ({ queued: true }) })).report;
      assert.equal(p1.action, 'queued');
    } finally {
      fs.openSync = origOpenSync;
      syncBuiltinESMExports();
    }

    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    assert.equal(ledger.limitFallbackAccepted?.[jobId]?.at, legacyAt, `${c.label}: legacy unscoped at must survive top-of-pass flush failure followed by receipt delivery`);
    assert.ok(Number.isFinite(ledger.limitFallbackAccepted?.[jobId]?.sessions?.[c.sessionId]));

    // Switching conversation/thread must STILL keep this legacy SHA on primary (NOT pool-ready!).
    put('wake.json', JSON.stringify({ targets: [{ ...baseRoute, ...c.switched }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    const [drySwitched] = (await wake.pass(dir, { 'dry-run': true }, {})).report;
    assert.equal((drySwitched.reviews ?? []).find(r => r.sha === sha)?.state, 'primary', `${c.label}: switching session after legacy fallback upgrade must not make SHA pool-ready`);
  }
});

test('regression: WAL validation rejects malformed ACK keys and whitespace-padded or internal-whitespace session IDs fail-closed on Antigravity and Codex', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const now = Date.now();
  const sha = '6'.repeat(40);
  const jobId = createHash('sha256').update(JSON.stringify(['codex', 'antigravity', sha]).toLowerCase()).digest('hex');
  const validAck = 'wake-ack-' + 'a'.repeat(16);

  const badEntries = [
    { label: 'non-canonical-ack-key', ack: 'bad-ack', session: 'antigravity:test' },
    { label: 'short-ack-key', ack: 'wake-ack-1234', session: 'antigravity:test' },
    { label: 'trailing-space-ag-session', ack: validAck, session: 'antigravity:test ' },
    { label: 'internal-space-ag-session', ack: validAck, session: 'antigravity:te st' },
    { label: 'trailing-space-codex-session', ack: validAck, session: 'codex:test ' },
    { label: 'internal-space-codex-session', ack: validAck, session: 'codex:te st' },
  ];

  for (const b of badEntries) {
    const { dir, put } = fixture(t);
    const route = {
      name: 'ag-wal-strict',
      via: 'antigravity',
      conversation: 'test',
      agents: ['antigravity'],
      directOnly: true,
      reviewPool: { reviewer: 'antigravity', maxParallel: 2, base: 'origin/main', maxPerDay: 5 },
    };
    put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    writeFileSync(join(dir, 'wake/reviews/ag-wal-strict.json'), JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 0, items: {} }));
    put('handoffs/rev-strict-2.json', { id: 'rev-strict-2', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha, createdAt: new Date(now - 20_000).toISOString(), goal: 'Sibling' });
    writeFileSync(join(dir, 'wake/ag-wal-strict.json.wal'), JSON.stringify({
      gen: 1,
      day: new Date(now).toISOString().slice(0, 10),
      sent: 1,
      items: {
        [b.ack]: {
          id: 'rev-strict-1',
          from: 'codex',
          to: 'antigravity',
          created: now - 30_000,
          at: now - 5000,
          tries: 1,
          state: 'sending',
          session: b.session,
          limitFallbackId: jobId,
        },
      },
    }) + '\n');

    await assert.rejects(
      () => wake.pass(dir, { 'dry-run': true }, {}),
      /invalid record/,
      `${b.label}: WAL entry must fail validation fail-closed`,
    );
  }
});

test('regression: damaged reviews.jsonl still enforces session fallback coverage and does not resend covered sibling on Antigravity or Codex', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const cases = [
    {
      label: 'antigravity-damaged-reviews',
      route: { name: 'ag-dmg-rev', via: 'antigravity', conversation: 'conv-dmg-1', agents: ['antigravity'], directOnly: true },
      ns: ['antigravity', 'conv-dmg-1'],
      reviewer: 'antigravity',
      fromAgent: 'codex',
    },
    {
      label: 'codex-damaged-reviews',
      route: { name: 'cx-dmg-rev', via: 'codex', thread: 'thread-dmg-1', agents: ['codex'], directOnly: true },
      ns: 'thread-dmg-1',
      reviewer: 'codex',
      fromAgent: 'antigravity',
    },
  ];

  for (const c of cases) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const sha = '7'.repeat(40);
    const route = {
      ...c.route,
      reviewPool: { reviewer: c.reviewer, maxParallel: 2, base: 'origin/main', maxPerDay: 1 },
    };
    put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    writeFileSync(join(dir, `wake/reviews/${c.route.name}.json`), JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} }));
    const created1 = new Date(now - 30_000).toISOString();
    const created2 = new Date(now - 20_000).toISOString();
    put('handoffs/rev-dmg-1.json', { id: 'rev-dmg-1', fromAgent: c.fromAgent, toAgent: c.reviewer, mode: 'review', commitSha: sha, createdAt: created1, goal: 'Original capped fallback' });
    put('handoffs/rev-dmg-2.json', { id: 'rev-dmg-2', fromAgent: c.fromAgent, toAgent: c.reviewer, mode: 'review', commitSha: sha, createdAt: created2, goal: 'Covered pre-dispatch sibling' });

    let primarySends = 0;
    const [p1] = (await wake.pass(dir, {}, { send: async () => { primarySends++; return { queued: true }; } })).report;
    assert.equal(p1.action, 'queued');
    assert.equal(primarySends, 1);

    // Agent ACKs rev-dmg-1, original disappears, and reviews.jsonl becomes unreadable/corrupted!
    const ack1 = 'wake-ack-' + createHash('sha256')
      .update(JSON.stringify([c.ns, 'handoff', 'rev-dmg-1', created1, c.fromAgent, c.reviewer]))
      .digest('hex').slice(0, 16);
    put(`handoffs/${ack1}.json`, { id: ack1, fromAgent: c.reviewer, toAgent: c.fromAgent, mode: 'ack', createdAt: new Date(Date.now() + 1000).toISOString(), goal: 'Received rev-dmg-1' });
    rmSync(join(dir, 'handoffs/rev-dmg-1.json'));
    writeFileSync(join(dir, 'reviews.jsonl'), '{corrupted json\n');

    const [p2] = (await wake.pass(dir, {}, { send: async () => { primarySends++; return { queued: true }; } })).report;
    assert.ok(p2.reviewError, `${c.label}: damaged reviews.jsonl must report reviewError`);
    assert.equal(p2.reviews, undefined);
    assert.equal(primarySends, 1, `${c.label}: damaged reviews.jsonl must NOT drop session fallback coverage or resend covered sibling`);
    assert.equal(p2.action, 'none');
  }
});

test('regression: WAL limitFallbackId intent without session fails validation fail-closed and cannot credit old ACK to new session on Antigravity or Codex', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const cases = [
    {
      label: 'antigravity-missing-session',
      route: { name: 'ag-nosess', via: 'antigravity', conversation: 'conv-new', agents: ['antigravity'], directOnly: true },
      oldNs: ['antigravity', 'conv-old'],
      reviewer: 'antigravity',
      fromAgent: 'codex',
    },
    {
      label: 'codex-missing-session',
      route: { name: 'cx-nosess', via: 'codex', thread: 'thread-new', agents: ['codex'], directOnly: true },
      oldNs: 'thread-old',
      reviewer: 'codex',
      fromAgent: 'antigravity',
    },
  ];

  for (const c of cases) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const sha = '8'.repeat(40);
    const jobId = createHash('sha256').update(JSON.stringify([c.fromAgent, c.reviewer, sha]).toLowerCase()).digest('hex');
    const route = {
      ...c.route,
      reviewPool: { reviewer: c.reviewer, maxParallel: 2, base: 'origin/main', maxPerDay: 5 },
    };
    put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    writeFileSync(join(dir, `wake/reviews/${c.route.name}.json`), JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 0, items: {} }));
    const created1 = now - 30_000;
    const oldAck = 'wake-ack-' + createHash('sha256')
      .update(JSON.stringify([c.oldNs, 'handoff', 'rev-old-1', new Date(created1).toISOString(), c.fromAgent, c.reviewer]))
      .digest('hex').slice(0, 16);
    put(`handoffs/${oldAck}.json`, { id: oldAck, fromAgent: c.reviewer, toAgent: c.fromAgent, mode: 'ack', createdAt: new Date(now - 1000).toISOString(), goal: 'Old session ACK' });
    put('handoffs/rev-new-2.json', { id: 'rev-new-2', fromAgent: c.fromAgent, toAgent: c.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 5000).toISOString(), goal: 'New session request' });
    writeFileSync(join(dir, `wake/${c.route.name}.json.wal`), JSON.stringify({
      gen: 1,
      day: new Date(now).toISOString().slice(0, 10),
      sent: 1,
      items: {
        [oldAck]: {
          id: 'rev-old-1',
          from: c.fromAgent,
          to: c.reviewer,
          created: created1,
          at: now - 10_000,
          tries: 1,
          state: 'sending',
          limitFallbackId: jobId,
        },
      },
    }) + '\n');

    await assert.rejects(
      () => wake.pass(dir, {}, { send: async () => ({ queued: true }) }),
      /invalid record/,
      `${c.label}: WAL item with limitFallbackId and missing session must fail validation fail-closed`,
    );
  }
});

test('regression: recordLimitFallbackAccepted fsyncs review ledger tmp file before rename and before commitWakeMemory clears pendingLimitAccepted', async (t) => {
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const cases = [
    {
      label: 'antigravity-ledger-fsync',
      route: { name: 'ag-fsync', via: 'antigravity', conversation: 'conv-fsync-1', agents: ['antigravity'], directOnly: true },
      reviewer: 'antigravity',
      fromAgent: 'codex',
    },
    {
      label: 'codex-ledger-fsync',
      route: { name: 'cx-fsync', via: 'codex', thread: 'thread-fsync-1', agents: ['codex'], directOnly: true },
      reviewer: 'codex',
      fromAgent: 'antigravity',
    },
  ];

  for (const c of cases) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const sha = '9'.repeat(40);
    const route = {
      ...c.route,
      reviewPool: { reviewer: c.reviewer, maxParallel: 2, base: 'origin/main', maxPerDay: 1 },
    };
    put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    const ledgerPath = join(dir, `wake/reviews/${c.route.name}.json`);
    const memPath = join(dir, `wake/${c.route.name}.json`);
    writeFileSync(ledgerPath, JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} }));
    put('handoffs/rev-fsync-1.json', { id: 'rev-fsync-1', fromAgent: c.fromAgent, toAgent: c.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 20_000).toISOString(), goal: 'Capped fallback requiring fsync durability' });

    const events = [];
    const fdKind = new Map();
    const origOpen = fs.openSync;
    const origFsync = fs.fsyncSync;
    const origRename = fs.renameSync;
    let afterSend = false;
    fs.openSync = (file, flags, mode) => {
      const fd = origOpen(file, flags, mode);
      if (afterSend && typeof file === 'string') {
        if (file.startsWith(ledgerPath + '.tmp.')) { fdKind.set(fd, 'ledger'); events.push('ledger:open'); }
        else if (file.startsWith(memPath + '.tmp.')) { fdKind.set(fd, 'mem'); events.push('mem:open'); }
      }
      return fd;
    };
    fs.fsyncSync = (fd) => {
      const kind = fdKind.get(fd);
      if (kind) events.push(kind + ':fsync');
      return origFsync(fd);
    };
    fs.renameSync = (from, to) => {
      if (afterSend && to === ledgerPath) events.push('ledger:rename');
      else if (afterSend && to === memPath) events.push('mem:rename');
      return origRename(from, to);
    };
    syncBuiltinESMExports();
    try {
      await wake.pass(dir, {}, { send: async () => { afterSend = true; return { queued: true }; } });
    } finally {
      fs.openSync = origOpen;
      fs.fsyncSync = origFsync;
      fs.renameSync = origRename;
      syncBuiltinESMExports();
    }

    const ledgerFsyncIdx = events.indexOf('ledger:fsync');
    const ledgerRenameIdx = events.indexOf('ledger:rename');
    const lastMemRenameIdx = events.lastIndexOf('mem:rename');
    assert.ok(ledgerFsyncIdx >= 0, `${c.label}: review ledger acceptance write must call fsyncSync before rename (events=${JSON.stringify(events)})`);
    assert.ok(ledgerRenameIdx > ledgerFsyncIdx, `${c.label}: review ledger tmp must fsync before rename`);
    assert.ok(lastMemRenameIdx > ledgerRenameIdx, `${c.label}: durable review-ledger rename must complete before final wake-memory commit clears pendingLimitAccepted`);
  }
});

test('regression: damaged reviews.jsonl preserves reviewPool.authorAliases so covered canonical-author siblings are not resent on Antigravity or Codex', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const cases = [
    {
      label: 'antigravity-alias-damaged',
      route: { name: 'ag-alias-dmg', via: 'antigravity', conversation: 'conv-alias-dmg', agents: ['antigravity'], directOnly: true },
      ns: ['antigravity', 'conv-alias-dmg'],
      reviewer: 'antigravity',
    },
    {
      label: 'codex-alias-damaged',
      route: { name: 'cx-alias-dmg', via: 'codex', thread: 'thread-alias-dmg', agents: ['codex'], directOnly: true },
      ns: 'thread-alias-dmg',
      reviewer: 'codex',
    },
  ];

  for (const c of cases) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const sha = 'a'.repeat(40);
    const route = {
      ...c.route,
      reviewPool: { reviewer: c.reviewer, maxParallel: 2, base: 'origin/main', maxPerDay: 1, authorAliases: { 'alice-api': 'alice' } },
    };
    put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    writeFileSync(join(dir, `wake/reviews/${c.route.name}.json`), JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} }));
    const created1 = new Date(now - 30_000).toISOString();
    const created2 = new Date(now - 20_000).toISOString();
    put('handoffs/rev-al-1.json', { id: 'rev-al-1', fromAgent: 'alice-api', toAgent: c.reviewer, mode: 'review', commitSha: sha, createdAt: created1, goal: 'Aliased original' });
    put('handoffs/rev-al-2.json', { id: 'rev-al-2', fromAgent: 'alice-api', toAgent: c.reviewer, mode: 'review', commitSha: sha, createdAt: created2, goal: 'Aliased covered sibling' });

    let primarySends = 0;
    const [p1] = (await wake.pass(dir, {}, { send: async () => { primarySends++; return { queued: true }; } })).report;
    assert.equal(p1.action, 'queued');
    assert.equal(primarySends, 1);

    const ack1 = 'wake-ack-' + createHash('sha256')
      .update(JSON.stringify([c.ns, 'handoff', 'rev-al-1', created1, 'alice-api', c.reviewer]))
      .digest('hex').slice(0, 16);
    put(`handoffs/${ack1}.json`, { id: ack1, fromAgent: c.reviewer, toAgent: 'alice-api', mode: 'ack', createdAt: new Date(Date.now() + 1000).toISOString(), goal: 'Received rev-al-1' });
    rmSync(join(dir, 'handoffs/rev-al-1.json'));
    writeFileSync(join(dir, 'reviews.jsonl'), '{broken\n');

    const [p2] = (await wake.pass(dir, {}, { send: async () => { primarySends++; return { queued: true }; } })).report;
    assert.ok(p2.reviewError);
    assert.equal(p2.reviews, undefined);
    assert.equal(primarySends, 1, `${c.label}: damaged reviews.jsonl must preserve authorAliases and not resend canonical-author covered sibling`);
    assert.equal(p2.action, 'none');
  }
});

test('regression: follow-up forwarded while reviews.jsonl is damaged advances session coverage so repairing log after ACK/removal does not resend covered sibling on Antigravity or Codex', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const cases = [
    {
      label: 'antigravity-dmg-followup',
      route: { name: 'ag-dmg-fup', via: 'antigravity', conversation: 'conv-dmg-fup', agents: ['antigravity'], directOnly: true },
      sessionId: 'antigravity:conv-dmg-fup',
      ns: ['antigravity', 'conv-dmg-fup'],
      reviewer: 'antigravity',
      fromAgent: 'codex',
    },
    {
      label: 'codex-dmg-followup',
      route: { name: 'cx-dmg-fup', via: 'codex', thread: 'thread-dmg-fup', agents: ['codex'], directOnly: true },
      sessionId: 'codex:thread-dmg-fup',
      ns: 'thread-dmg-fup',
      reviewer: 'codex',
      fromAgent: 'antigravity',
    },
  ];

  for (const c of cases) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const sha = 'b'.repeat(40);
    const jobId = createHash('sha256').update(JSON.stringify([c.fromAgent, c.reviewer, sha]).toLowerCase()).digest('hex');
    const route = {
      ...c.route,
      reviewPool: { reviewer: c.reviewer, maxParallel: 2, base: 'origin/main', maxPerDay: 5 },
    };
    put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    writeFileSync(join(dir, `wake/reviews/${c.route.name}.json`), JSON.stringify({
      day: new Date(now).toISOString().slice(0, 10),
      sent: 1,
      items: {},
      limitFallbackAccepted: { [jobId]: { sessions: { [c.sessionId]: now - 20_000 } } },
    }));
    // reviews.jsonl is damaged while two newer follow-ups arrive.
    writeFileSync(join(dir, 'reviews.jsonl'), '{broken\n');
    const fup1Created = new Date(now - 5000).toISOString();
    const fup2Created = new Date(now - 3000).toISOString();
    put('handoffs/rev-df-1.json', { id: 'rev-df-1', fromAgent: c.fromAgent, toAgent: c.reviewer, mode: 'review', commitSha: sha, createdAt: fup1Created, goal: 'Follow-up 1 during damaged log' });
    put('handoffs/rev-df-2.json', { id: 'rev-df-2', fromAgent: c.fromAgent, toAgent: c.reviewer, mode: 'review', commitSha: sha, createdAt: fup2Created, goal: 'Follow-up 2 covered by follow-up 1' });

    let primarySends = 0;
    const [p1] = (await wake.pass(dir, {}, { send: async () => { primarySends++; return { queued: true }; } })).report;
    assert.ok(p1.reviewError);
    assert.equal(p1.reviews, undefined);
    assert.equal(p1.action, 'queued');
    assert.deepEqual(p1.mail, ['rev-df-1']);
    assert.equal(primarySends, 1);

    // Agent ACKs rev-df-1, rev-df-1 disappears, and reviews.jsonl is repaired.
    const ack1 = 'wake-ack-' + createHash('sha256')
      .update(JSON.stringify([c.ns, 'handoff', 'rev-df-1', fup1Created, c.fromAgent, c.reviewer]))
      .digest('hex').slice(0, 16);
    put(`handoffs/${ack1}.json`, { id: ack1, fromAgent: c.reviewer, toAgent: c.fromAgent, mode: 'ack', createdAt: new Date(Date.now() + 1000).toISOString(), goal: 'Received rev-df-1' });
    rmSync(join(dir, 'handoffs/rev-df-1.json'));
    rmSync(join(dir, 'reviews.jsonl'));

    let poolLaunches = 0;
    const [p2] = (await wake.pass(dir, {}, {
      send: async () => { primarySends++; return { queued: true }; },
      session: async () => { poolLaunches++; return JSON.stringify({ sha, verdict: 'approve', summary: 'duplicate' }); },
    })).report;
    assert.equal(poolLaunches, 0);
    assert.equal(primarySends, 1, `${c.label}: follow-up delivered during damaged reviews.jsonl must advance session coverage so covered sibling rev-df-2 is not resent after log repair`);
    assert.equal(p2.action, 'none');
  }
});

test('regression: huge architect PR list does not mark ordinary deliverable mail oversized and bounds PR-only notice within 16000 chars', async (t) => {
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const route = {
    name: 'ag-huge-prs',
    via: 'antigravity',
    conversation: 'conv-huge-prs',
    agents: ['antigravity'],
    directOnly: true,
    architect: true,
  };
  put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  put('handoffs/ordinary-msg.json', { id: 'ordinary-msg', fromAgent: 'codex', toAgent: 'antigravity', mode: 'handoff', createdAt: new Date(now - 5000).toISOString(), goal: 'Small deliverable ordinary handoff' });
  // 1,200 open untested PRs (~20,000+ chars even in compact format, exceeding MAX_RECEIPT_NOTICE_CHARS = 16,000).
  const hugePrs = Array.from({ length: 1200 }, (_, i) => ({
    number: 1000 + i,
    headRefOid: String(i).padStart(40, 'a'),
    title: `Open PR #${1000 + i} with a descriptive title`,
    isDraft: false,
  }));

  const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => hugePrs })).report;
  assert.equal(dryRow.action, 'send');
  assert.deepEqual(dryRow.mail, ['ordinary-msg'], 'dry-run must plan ordinary deliverable mail instead of marking it stuck/oversized');
  assert.equal(dryRow.prs.length, hugePrs.length);

  const notices = [];
  const [p1] = (await wake.pass(dir, {}, {
    listPrs: async () => hugePrs,
    send: async (_, text) => { notices.push(text); return { queued: true }; },
  })).report;
  assert.equal(p1.action, 'send');
  assert.deepEqual(p1.mail, ['ordinary-msg'], 'ordinary deliverable mail must not be marked stuck as oversized by a huge PR list');
  assert.equal(p1.prs.length, hugePrs.length);
  assert.equal(notices.length, 2, 'mail and bounded PR-only notice should be delivered as two separate bounded notices');
  for (const n of notices) {
    assert.ok(n.length <= 16_000, `every delivered notice must stay <= 16000 chars (got ${n.length})`);
  }
  assert.match(notices[0], /ordinary-msg/);
  assert.match(notices[1], /open PRs have no global test/);
});

test('regression: without review pool a terminal stuck original handoff does not starve a later deliverable same-SHA sibling while retryable failed handoff keeps backoff', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  for (const reason of ['oversized', 'launch-failed']) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const sha = 'c'.repeat(40);
    // No reviewPool configured!
    const route = { name: 'ag-nopool-stuck', via: 'antigravity', conversation: 'conv-nopool', agents: ['antigravity'], directOnly: true };
    put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
    const created1 = new Date(now - 20_000).toISOString();
    const created2 = new Date(now - 5_000).toISOString();
    put('handoffs/rev-stuck-1.json', { id: 'rev-stuck-1', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha, createdAt: created1, goal: 'Terminal stuck original' });
    put('handoffs/rev-ok-2.json', { id: 'rev-ok-2', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha, createdAt: created2, goal: 'Deliverable later sibling' });
    const ack1 = 'wake-ack-' + createHash('sha256')
      .update(JSON.stringify([['antigravity', 'conv-nopool'], 'handoff', 'rev-stuck-1', created1, 'codex', 'antigravity']))
      .digest('hex').slice(0, 16);
    mkdirSync(join(dir, 'wake'), { recursive: true });
    writeFileSync(join(dir, 'wake/ag-nopool-stuck.json'), JSON.stringify({
      day: new Date(now).toISOString().slice(0, 10),
      sent: 1,
      walGen: 1,
      items: {
        [ack1]: {
          id: 'rev-stuck-1',
          from: 'codex',
          to: 'antigravity',
          created: Date.parse(created1),
          at: now - 10_000,
          tries: 2,
          state: 'stuck',
          reason,
          session: 'antigravity:conv-nopool',
        },
      },
    }));

    let sends = 0;
    const [p1] = (await wake.pass(dir, {}, { send: async () => { sends++; return { queued: true }; } })).report;
    assert.equal(p1.action, 'queued', `terminal stuck (${reason}) original must not starve deliverable sibling rev-ok-2`);
    assert.deepEqual(p1.mail, ['rev-ok-2']);
    assert.equal(sends, 1);
  }

  // Control: retryable failed original (within backoff) MUST still be preferred so retry backoff is preserved!
  const { dir, put } = fixture(t);
  const now = Date.now();
  const sha = 'd'.repeat(40);
  const route = { name: 'ag-nopool-fail', via: 'antigravity', conversation: 'conv-nopool-fail', agents: ['antigravity'], directOnly: true };
  put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 3, maxPerDay: 10 } }));
  const created1 = new Date(now - 20_000).toISOString();
  const created2 = new Date(now - 5_000).toISOString();
  put('handoffs/rev-fail-1.json', { id: 'rev-fail-1', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha, createdAt: created1, goal: 'Retryable failed original' });
  put('handoffs/rev-sib-2.json', { id: 'rev-sib-2', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: sha, createdAt: created2, goal: 'Later sibling during backoff' });
  const ack1 = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-nopool-fail'], 'handoff', 'rev-fail-1', created1, 'codex', 'antigravity']))
    .digest('hex').slice(0, 16);
  mkdirSync(join(dir, 'wake'), { recursive: true });
  writeFileSync(join(dir, 'wake/ag-nopool-fail.json'), JSON.stringify({
    day: new Date(now).toISOString().slice(0, 10),
    sent: 1,
    walGen: 1,
    items: {
      [ack1]: {
        id: 'rev-fail-1',
        from: 'codex',
        to: 'antigravity',
        created: Date.parse(created1),
        at: now - 10_000,
        tries: 1,
        state: 'failed',
        reason: 'launch-failed',
        session: 'antigravity:conv-nopool-fail',
      },
    },
  }));
  let sends = 0;
  const [pBackoff] = (await wake.pass(dir, {}, { send: async () => { sends++; return { queued: true }; } })).report;
  assert.equal(sends, 0, 'retryable failed original within backoff must still preserve backoff rather than immediately delivering sibling');
  assert.equal(pBackoff.action, 'failed');
});

test('regression: damaged reviews.jsonl holds running, unknown, and reviewed pool jobs instead of forwarding them to primary on Antigravity and Codex', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-held', via: 'antigravity', conversation: 'conv-held', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-held', via: 'codex', thread: 'thread-held', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const poolState of ['running', 'unknown', 'reviewed']) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const sha = 'e'.repeat(40);
      const jobId = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, sha]).toLowerCase()).digest('hex');
      const route = { ...a.route, reviewPool: { reviewer: a.reviewer, maxParallel: 2, base: 'origin/main', maxPerDay: 5 } };
      put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      writeFileSync(join(dir, `wake/reviews/${a.route.name}.json`), JSON.stringify({
        day: new Date(now).toISOString().slice(0, 10),
        sent: 1,
        items: { [jobId]: { state: poolState, at: now - 5000 } },
      }));
      writeFileSync(join(dir, 'reviews.jsonl'), '{broken\n');
      put('handoffs/rev-held.json', { id: 'rev-held', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 10_000).toISOString(), goal: `Pool job in ${poolState} state` });

      let sends = 0;
      const [p] = (await wake.pass(dir, {}, { send: async () => { sends++; return { queued: true }; } })).report;
      assert.ok(p.reviewError);
      assert.equal(sends, 0, `${a.label}/${poolState}: damaged reviews.jsonl must NOT forward ${poolState} pool job to primary`);
      assert.equal(p.action, 'none');
    }
  }
});

test('regression: terminal pool failure fallbacks honor stored session coverage and record session acceptance so removed ACKed original does not resend covered sibling on Antigravity or Codex', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-term-fail', via: 'antigravity', conversation: 'conv-term-1', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-term-1'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-term-fail', via: 'codex', thread: 'thread-term-1', agents: ['codex'], directOnly: true }, ns: 'thread-term-1', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const termState of ['failed', 'needs-review', 'diff-unavailable']) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const sha = 'f'.repeat(40);
      const jobId = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, sha]).toLowerCase()).digest('hex');
      const route = { ...a.route, reviewPool: { reviewer: a.reviewer, maxParallel: 2, base: 'origin/main', maxPerDay: 5 } };
      put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      writeFileSync(join(dir, `wake/reviews/${a.route.name}.json`), JSON.stringify({
        day: new Date(now).toISOString().slice(0, 10),
        sent: 1,
        items: { [jobId]: { state: termState, at: now - 40_000 } },
      }));
      const created1 = new Date(now - 30_000).toISOString();
      const created2 = new Date(now - 20_000).toISOString();
      put('handoffs/rev-tf-1.json', { id: 'rev-tf-1', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: created1, goal: 'Terminal failure original' });
      put('handoffs/rev-tf-2.json', { id: 'rev-tf-2', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: created2, goal: 'Covered sibling' });

      let sends = 0;
      const [p1] = (await wake.pass(dir, {}, { send: async () => { sends++; return { queued: true }; } })).report;
      assert.equal(p1.action, 'queued');
      assert.deepEqual(p1.mail, ['rev-tf-1']);
      assert.equal(sends, 1);

      // ACK rev-tf-1 and remove rev-tf-1 -> rev-tf-2 was created before dispatch and MUST NOT be resent!
      const ack1 = 'wake-ack-' + createHash('sha256')
        .update(JSON.stringify([a.ns, 'handoff', 'rev-tf-1', created1, a.fromAgent, a.reviewer]))
        .digest('hex').slice(0, 16);
      put(`handoffs/${ack1}.json`, { id: ack1, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(Date.now() + 1000).toISOString(), goal: 'Received rev-tf-1' });
      rmSync(join(dir, 'handoffs/rev-tf-1.json'));

      const [p2] = (await wake.pass(dir, {}, { send: async () => { sends++; return { queued: true }; } })).report;
      assert.equal(sends, 1, `${a.label}/${termState}: terminal pool failure fallback must honor stored session coverage and not resend covered sibling rev-tf-2`);
      assert.equal(p2.action, 'none');
    }
  }
});

test('regression: mid-batch repair of damaged reviews.jsonl refreshes liveReviewed and suppresses already-reviewed handoff in later batch', async (t) => {
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const sha = '1'.repeat(40);
  const route = {
    name: 'ag-mid-repair',
    via: 'antigravity',
    conversation: 'conv-mid-repair',
    agents: ['antigravity'],
    directOnly: true,
    reviewPool: { reviewer: 'antigravity', maxParallel: 2, base: 'origin/main', maxPerDay: 5 },
  };
  put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 20 } }));
  writeFileSync(join(dir, 'reviews.jsonl'), '{broken\n');
  // Seed enough ordinary handoffs to fill Batch 1 (>16KB total), placing rev-mid-late into Batch 2.
  for (let i = 0; i < 140; i++) {
    put(`handoffs/h-${String(i).padStart(3, '0')}.json`, {
      id: `h-${String(i).padStart(3, '0')}`,
      fromAgent: 'codex',
      toAgent: 'antigravity',
      mode: 'handoff',
      createdAt: new Date(now - 90_000 + i * 10).toISOString(),
      goal: 'Ordinary filler task ' + 'x'.repeat(240),
    });
  }
  put('handoffs/rev-mid-late.json', {
    id: 'rev-mid-late',
    fromAgent: 'codex',
    toAgent: 'antigravity',
    mode: 'review',
    commitSha: sha,
    createdAt: new Date(now - 10_000).toISOString(),
    goal: 'Review handoff deferred to Batch 2',
  });

  const notices = [];
  const [row] = (await wake.pass(dir, {}, {
    send: async (_, text) => {
      notices.push(text);
      if (notices.length === 1) {
        // Repair reviews.jsonl during Batch 1 with a valid verdict for rev-mid-late!
        writeFileSync(join(dir, 'reviews.jsonl'), JSON.stringify({
          schemaVersion: 1,
          reviewId: 'r-repaired',
          ts: new Date(now).toISOString(),
          author: 'codex',
          reviewer: 'antigravity',
          commitSha: sha,
          verdict: 'approve',
          summary: 'Repaired verdict',
        }) + '\n');
      }
      return { queued: true };
    },
  })).report;
  assert.ok(notices.length >= 2, 'must span multiple batches');
  assert.equal(row.mail.includes('rev-mid-late'), false, 'verdict restored during Batch 1 must suppress rev-mid-late in Batch 2');
});

test('regression: removing a verdict from reviews.jsonl between batches rebuilds liveReviewed so pending handoff in later batch is not falsely suppressed', async (t) => {
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const sha = '2'.repeat(40);
  const route = {
    name: 'ag-verdict-rm',
    via: 'antigravity',
    conversation: 'conv-verdict-rm',
    agents: ['antigravity'],
    directOnly: true,
  };
  put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 20 } }));
  writeFileSync(join(dir, 'reviews.jsonl'), '');
  // Seed enough ordinary handoffs to span 3 batches, placing rev-retracted in Batch 3.
  for (let i = 0; i < 280; i++) {
    put(`handoffs/b-${String(i).padStart(3, '0')}.json`, {
      id: `b-${String(i).padStart(3, '0')}`,
      fromAgent: 'codex',
      toAgent: 'antigravity',
      mode: 'handoff',
      createdAt: new Date(now - 90_000 + i * 10).toISOString(),
      goal: 'Batch filler ' + 'y'.repeat(240),
    });
  }
  put('handoffs/rev-retracted.json', {
    id: 'rev-retracted',
    fromAgent: 'codex',
    toAgent: 'antigravity',
    mode: 'review',
    commitSha: sha,
    createdAt: new Date(now - 5000).toISOString(),
    goal: 'Review whose verdict is temporarily written then removed',
  });

  const notices = [];
  const [row] = (await wake.pass(dir, {}, {
    send: async (_, text) => {
      notices.push(text);
      if (notices.length === 1) {
        // Append verdict during Batch 1 so refreshLogs adds it to liveReviewed before Batch 2.
        writeFileSync(join(dir, 'reviews.jsonl'), JSON.stringify({
          schemaVersion: 1,
          reviewId: 'r-temp',
          ts: new Date(now).toISOString(),
          author: 'codex',
          reviewer: 'antigravity',
          commitSha: sha,
          verdict: 'approve',
          summary: 'Temporary verdict',
        }) + '\n');
      } else if (notices.length === 2) {
        // Remove verdict during Batch 2 (truncate reviews.jsonl) before Batch 3!
        writeFileSync(join(dir, 'reviews.jsonl'), '');
      }
      return { queued: true };
    },
  })).report;
  assert.ok(notices.length >= 3, 'must span at least 3 batches');
  assert.equal(row.mail.includes('rev-retracted'), true, 'removing a verdict from reviews.jsonl between batches must rebuild liveReviewed and deliver rev-retracted');
});

test('regression: architectPr throttling is scoped to underlying receipt session so switching conversations or threads delivers PRs while preserving same-session toggle protection', async (t) => {
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', base: { name: 'ag-pr-sess', via: 'antigravity', conversation: 'conv-pr-1', agents: ['antigravity'], directOnly: true }, switched: { conversation: 'conv-pr-2' } },
    { label: 'codex', base: { name: 'cx-pr-sess', via: 'codex', thread: 'thread-pr-1', agents: ['codex'], directOnly: true }, switched: { thread: 'thread-pr-2' } },
  ];

  for (const a of adapters) {
    const { dir, put } = fixture(t);
    const prs = [{ number: 701, headRefOid: '7'.repeat(40), title: 'PR 701', isDraft: false }];
    let sends = 0;

    // Pass 1 on session 1 with maxTries=1: delivers PR #701.
    put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [{ ...a.base, architect: true }], options: { quietSec: 0, retryMin: 10, maxTries: 1, maxPerDay: 10 } }));
    const [p1] = (await wake.pass(dir, {}, { send: async () => { sends++; return { queued: true }; }, listPrs: async () => prs })).report;
    assert.equal(p1.action, 'send');
    assert.deepEqual(p1.prs, [701]);
    assert.equal(sends, 1);

    // Same-session architect toggle off and back on: must stay stuck!
    put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [a.base], options: { quietSec: 0, retryMin: 10, maxTries: 1, maxPerDay: 10 } }));
    await wake.pass(dir, {}, { send: async () => { sends++; return { queued: true }; }, listPrs: async () => [] });
    put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [{ ...a.base, architect: true }], options: { quietSec: 0, retryMin: 10, maxTries: 1, maxPerDay: 10 } }));
    const [pSame] = (await wake.pass(dir, {}, { send: async () => { sends++; return { queued: true }; }, listPrs: async () => prs })).report;
    assert.equal(pSame.action, 'stuck', `${a.label}: same-session architect toggle must stay stuck`);
    assert.equal(sends, 1);

    // Switch conversation/thread to session 2 under the same route name -> MUST deliver PR #701!
    put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [{ ...a.base, ...a.switched, architect: true }], options: { quietSec: 0, retryMin: 10, maxTries: 1, maxPerDay: 10 } }));
    const [pSwitch] = (await wake.pass(dir, {}, { send: async () => { sends++; return { queued: true }; }, listPrs: async () => prs })).report;
    assert.equal(pSwitch.action, 'send', `${a.label}: switching architect conversation/thread must deliver PRs not yet sent to new session`);
    assert.deepEqual(pSwitch.prs, [701]);
    assert.equal(sends, 2);
  }
});

test('regression: fresh prePool delivery records session coverage so removing ACKed original prevents same-SHA sibling from requeuing or becoming pool-ready across reviewPool.since on Antigravity and Codex', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-fresh-pp', via: 'antigravity', conversation: 'conv-fresh-pp', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-fresh-pp'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-fresh-pp', via: 'codex', thread: 'thread-fresh-pp', agents: ['codex'], directOnly: true }, ns: 'thread-fresh-pp', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const sha = 'a'.repeat(40);
    const route = {
      ...a.route,
      // Cutoff sits between `one` (-30s, prePool) and `two` (-2s, post-since)!
      reviewPool: { reviewer: a.reviewer, maxParallel: 2, base: 'origin/main', maxPerDay: 5, since: new Date(now - 10_000).toISOString() },
    };
    put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
    const created1 = new Date(now - 30_000).toISOString();
    const created2 = new Date(now - 2000).toISOString();
    put('handoffs/one.json', { id: 'one', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: created1, goal: 'Pre-pool original' });
    put('handoffs/two.json', { id: 'two', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: created2, goal: 'Same-SHA sibling across since cutoff' });

    let primarySends = 0;
    const [p1] = (await wake.pass(dir, {}, { send: async () => { primarySends++; return { queued: true }; } })).report;
    assert.equal(p1.action, 'queued');
    assert.deepEqual(p1.mail, ['one']);
    assert.equal(primarySends, 1);

    // Agent ACKs `one` and `one` disappears from handoffs/ -> `two` was created BEFORE Pass 1 dispatch!
    const ack1 = 'wake-ack-' + createHash('sha256')
      .update(JSON.stringify([a.ns, 'handoff', 'one', created1, a.fromAgent, a.reviewer]))
      .digest('hex').slice(0, 16);
    put(`handoffs/${ack1}.json`, { id: ack1, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(Date.now() + 1000).toISOString(), goal: 'Received one' });
    rmSync(join(dir, 'handoffs/one.json'));

    const [dryAfter] = (await wake.pass(dir, { 'dry-run': true }, {})).report;
    assert.equal((dryAfter.reviews ?? []).find(r => r.sha === sha)?.state, 'primary', `${a.label}: covered sibling two across reviewPool.since must NOT become pool-ready after fresh prePool ACK/removal`);
    let poolLaunches = 0;
    const [p2] = (await wake.pass(dir, {}, {
      send: async () => { primarySends++; return { queued: true }; },
      session: async () => { poolLaunches++; return JSON.stringify({ sha, verdict: 'approve', summary: 'duplicate' }); },
    })).report;
    assert.equal(poolLaunches, 0);
    assert.equal(primarySends, 1, `${a.label}: covered sibling two must NOT requeue on primary`);
    assert.equal(p2.action, 'none');
  }
});

test('regression: malformed rewrite of reviews.jsonl followed by same-inode in-place repair still resets liveReviewed and delivers pending handoff', async (t) => {
  const { dir, put } = fixture(t);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const now = Date.now();
  const sha = '3'.repeat(40);
  const otherSha = '4'.repeat(40);
  const route = {
    name: 'ag-malformed-repair',
    via: 'antigravity',
    conversation: 'conv-mal-rep',
    agents: ['antigravity'],
    directOnly: true,
  };
  put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 20 } }));
  const revPath = join(dir, 'reviews.jsonl');
  writeFileSync(revPath, '');
  // Span 4 batches so Batch 1 adds verdict, Batch 2 corrupts reviews.jsonl in place, Batch 3 repairs in place without verdict, Batch 4 evaluates rev-after-repair.
  for (let i = 0; i < 400; i++) {
    put(`handoffs/m-${String(i).padStart(3, '0')}.json`, {
      id: `m-${String(i).padStart(3, '0')}`,
      fromAgent: 'codex',
      toAgent: 'antigravity',
      mode: 'handoff',
      createdAt: new Date(now - 90_000 + i * 10).toISOString(),
      goal: 'Batch filler ' + 'z'.repeat(240),
    });
  }
  put('handoffs/rev-after-repair.json', {
    id: 'rev-after-repair',
    fromAgent: 'codex',
    toAgent: 'antigravity',
    mode: 'review',
    commitSha: sha,
    createdAt: new Date(now - 5000).toISOString(),
    goal: 'Review pending after malformed rewrite + in-place repair',
  });

  const notices = [];
  const [row] = (await wake.pass(dir, {}, {
    send: async (_, text) => {
      notices.push(text);
      if (notices.length === 1) {
        // Batch 1: write verdict for sha -> loaded into liveReviewed before Batch 2.
        writeFileSync(revPath, JSON.stringify({
          schemaVersion: 1, reviewId: 'r-removed', ts: new Date(now).toISOString(),
          author: 'codex', reviewer: 'antigravity', commitSha: sha, verdict: 'approve', summary: 'Temporary',
        }) + '\n');
      } else if (notices.length === 2) {
        // Batch 2: overwrite same inode with malformed JSON -> triggers rewritten + invalid!
        writeFileSync(revPath, '{broken\n');
      } else if (notices.length === 3) {
        // Batch 3: repair same inode with a DIFFERENT verdict (removing sha's verdict!).
        writeFileSync(revPath, JSON.stringify({
          schemaVersion: 1, reviewId: 'r-other', ts: new Date(now).toISOString(),
          author: 'codex', reviewer: 'antigravity', commitSha: otherSha, verdict: 'approve', summary: 'Other SHA',
        }) + '\n');
      }
      return { queued: true };
    },
  })).report;
  assert.ok(notices.length >= 4, `must span at least 4 batches (got ${notices.length})`);
  assert.equal(row.mail.includes('rev-after-repair'), true, 'in-place repair after malformed rewrite must still reset liveReviewed and deliver rev-after-repair');
});

test('regression: architectPrs tracks throttling per receipt session so switching A to B to A preserves session A maxTries=1 without resending PRs on Antigravity and Codex', async (t) => {
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', base: { name: 'ag-pr-aba', via: 'antigravity', conversation: 'conv-aba-A', agents: ['antigravity'], directOnly: true }, sessB: { conversation: 'conv-aba-B' } },
    { label: 'codex', base: { name: 'cx-pr-aba', via: 'codex', thread: 'thread-aba-A', agents: ['codex'], directOnly: true }, sessB: { thread: 'thread-aba-B' } },
  ];

  for (const a of adapters) {
    const { dir, put } = fixture(t);
    const prs = [{ number: 801, headRefOid: '8'.repeat(40), title: 'PR 801', isDraft: false }];
    let sends = 0;

    // Session A: delivers PR #801 and reaches maxTries=1.
    put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [{ ...a.base, architect: true }], options: { quietSec: 0, retryMin: 10, maxTries: 1, maxPerDay: 10 } }));
    const [pA1] = (await wake.pass(dir, {}, { send: async () => { sends++; return { queued: true }; }, listPrs: async () => prs })).report;
    assert.equal(pA1.action, 'send');
    assert.equal(sends, 1);

    // Session B: receives PR #801 once.
    put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [{ ...a.base, ...a.sessB, architect: true }], options: { quietSec: 0, retryMin: 10, maxTries: 1, maxPerDay: 10 } }));
    const [pB] = (await wake.pass(dir, {}, { send: async () => { sends++; return { queued: true }; }, listPrs: async () => prs })).report;
    assert.equal(pB.action, 'send');
    assert.equal(sends, 2);

    // Back to Session A (A -> B -> A): MUST stay stuck at maxTries=1 and NOT resend PR #801!
    put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [{ ...a.base, architect: true }], options: { quietSec: 0, retryMin: 10, maxTries: 1, maxPerDay: 10 } }));
    const [pA2] = (await wake.pass(dir, {}, { send: async () => { sends++; return { queued: true }; }, listPrs: async () => prs })).report;
    assert.equal(pA2.action, 'stuck', `${a.label}: switching A -> B -> A must retain Session A PR throttling under maxTries=1`);
    assert.equal(sends, 2, `${a.label}: Session A must not resend identical PR #801 after returning from Session B`);
  }
});

test('regression: prePool queued handoff remains visible to manual wait before ACK on Antigravity and Codex', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-pp-wait', via: 'antigravity', conversation: 'conv-pp-wait', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-pp-wait'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-pp-wait', via: 'codex', thread: 'thread-pp-wait', agents: ['codex'], directOnly: true }, ns: 'thread-pp-wait', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    const { dir, put, cli } = fixture(t);
    const now = Date.now();
    const sha = 'b'.repeat(40);
    const route = {
      ...a.route,
      reviewPool: { reviewer: a.reviewer, maxParallel: 2, base: 'origin/main', maxPerDay: 5, since: new Date(now - 10_000).toISOString() },
    };
    put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
    const created1 = new Date(now - 30_000).toISOString();
    put('handoffs/pre-orig.json', { id: 'pre-orig', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: created1, goal: 'Pre-pool review awaiting ACK' });

    const [p1] = (await wake.pass(dir, {}, { send: async () => ({ queued: true }) })).report;
    assert.equal(p1.action, 'queued');
    assert.deepEqual(p1.mail, ['pre-orig']);

    // Even after unrelated agent activity, manual wait MUST still surface the unacknowledged prePool handoff.
    put('events.jsonl', JSON.stringify({ type: 'claim_acquired', agent: a.reviewer, ts: new Date(now - 1000).toISOString() }) + '\n');
    const outBeforeAck = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
    assert.match(outBeforeAck, /pre-orig/, `${a.label}: manual wait must surface queued pre-pool delivery before its ACK arrives`);

    // Once valid ACK arrives, manual wait must no longer report pre-orig.
    const ack1 = 'wake-ack-' + createHash('sha256')
      .update(JSON.stringify([a.ns, 'handoff', 'pre-orig', created1, a.fromAgent, a.reviewer]))
      .digest('hex').slice(0, 16);
    put(`handoffs/${ack1}.json`, { id: ack1, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(Date.now() + 1000).toISOString(), goal: 'Received pre-orig' });
    const outAfterAck = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
    assert.doesNotMatch(outAfterAck, /pre-orig/, `${a.label}: manual wait must stop surfacing pre-orig once its ACK arrives`);
  }
});

test('regression: newer same-SHA sibling is held while original prePool delivery remains queued and unacknowledged on Antigravity and Codex', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-pp-hold', via: 'antigravity', conversation: 'conv-pp-hold', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-pp-hold'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-pp-hold', via: 'codex', thread: 'thread-pp-hold', agents: ['codex'], directOnly: true }, ns: 'thread-pp-hold', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const sha = 'c'.repeat(40);
    const route = {
      ...a.route,
      reviewPool: { reviewer: a.reviewer, maxParallel: 2, base: 'origin/main', maxPerDay: 5, since: new Date(now - 10_000).toISOString() },
    };
    put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
    const created1 = new Date(now - 30_000).toISOString();
    put('handoffs/pre-1.json', { id: 'pre-1', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: created1, goal: 'Original pre-pool review' });

    let primarySends = 0;
    const [p1] = (await wake.pass(dir, {}, { send: async () => { primarySends++; return { queued: true }; } })).report;
    assert.equal(p1.action, 'queued');
    assert.deepEqual(p1.mail, ['pre-1']);
    assert.equal(primarySends, 1);

    // Newer same-SHA sibling arrives AFTER Pass 1 dispatch while pre-1 is STILL queued and unacknowledged!
    put('handoffs/pre-2.json', { id: 'pre-2', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(Date.now() + 5000).toISOString(), goal: 'Newer same-SHA follow-up before ACK' });

    const [dryHold] = (await wake.pass(dir, { 'dry-run': true }, {})).report;
    assert.equal(dryHold.action, 'queued', `${a.label}: dry-run must hold pre-2 while pre-1 is queued`);
    assert.deepEqual(dryHold.mail, ['pre-1']);

    let poolLaunches = 0;
    const [p2] = (await wake.pass(dir, {}, {
      send: async () => { primarySends++; return { queued: true }; },
      session: async () => { poolLaunches++; return JSON.stringify({ sha, verdict: 'approve', summary: 'duplicate' }); },
    })).report;
    assert.equal(primarySends, 1, `${a.label}: live pass must NOT dispatch newer same-SHA sibling while original pre-pool delivery is queued`);
    assert.equal(poolLaunches, 0);
    assert.equal(p2.action, 'queued');
    assert.deepEqual(p2.mail, ['pre-1']);

    // Even with damaged reviews.jsonl, fallbackCoverage must also hold pre-2 while pre-1 is still queued.
    put('reviews.jsonl', '{broken\n');
    const [pDamaged] = (await wake.pass(dir, {}, { send: async () => { primarySends++; return { queued: true }; } })).report;
    assert.equal(primarySends, 1, `${a.label}: damaged reviews.jsonl fallbackCoverage must not dispatch pre-2 while pre-1 is queued`);
    assert.equal(pDamaged.action, 'queued');
    put('reviews.jsonl', '');

    // Once pre-1's valid ACK arrives, the strictly newer follow-up pre-2 MUST be delivered on primary (never pool).
    const ack1 = 'wake-ack-' + createHash('sha256')
      .update(JSON.stringify([a.ns, 'handoff', 'pre-1', created1, a.fromAgent, a.reviewer]))
      .digest('hex').slice(0, 16);
    put(`handoffs/${ack1}.json`, { id: ack1, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(Date.now() + 1000).toISOString(), goal: 'Received pre-1' });

    const [p3] = (await wake.pass(dir, {}, {
      send: async () => { primarySends++; return { queued: true }; },
      session: async () => { poolLaunches++; return JSON.stringify({ sha, verdict: 'approve', summary: 'duplicate' }); },
    })).report;
    assert.equal(poolLaunches, 0);
    assert.equal(primarySends, 2, `${a.label}: pre-2 must be delivered on primary once pre-1 ACK arrives`);
    assert.equal(p3.action, 'queued');
    assert.deepEqual(p3.mail, ['pre-2']);
  }
});

test('regression: dry-run excludes recovered ACKs from unresolved fallback tracking and matches live delivery for same-SHA follow-up', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-dry-rec', via: 'antigravity', conversation: 'conv-dry-rec', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-dry-rec'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-dry-rec', via: 'codex', thread: 'thread-dry-rec', agents: ['codex'], directOnly: true }, ns: 'thread-dry-rec', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const mode of ['pooled', 'prePool']) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const sha = mode === 'pooled' ? 'd'.repeat(40) : 'e'.repeat(40);
      const since = mode === 'prePool' ? new Date(now - 10_000).toISOString() : undefined;
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 2, base: 'origin/main', maxPerDay: 1, ...(since ? { since } : {}) },
      };
      put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
      if (mode === 'pooled') {
        mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
        writeFileSync(join(dir, 'wake/reviews/' + a.route.name + '.json'), JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} }));
      }
      const created1 = new Date(now - 30_000).toISOString();
      put('handoffs/unk-1.json', { id: 'unk-1', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: created1, goal: 'Ambiguous unknown fallback' });

      // Pass 1: send() throws non-launch error -> item settles as state:'unknown' retaining limitFallbackId!
      const [p1] = (await wake.pass(dir, {}, { send: async () => { throw new Error('ambiguous timeout'); } })).report;
      assert.equal(p1.action, 'unknown');

      // Agent sends valid ACK for unk-1, a newer same-SHA follow-up unk-2 arrives, and pool cap rises to 5.
      const ack1 = 'wake-ack-' + createHash('sha256')
        .update(JSON.stringify([a.ns, 'handoff', 'unk-1', created1, a.fromAgent, a.reviewer]))
        .digest('hex').slice(0, 16);
      put(`handoffs/${ack1}.json`, { id: ack1, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(Date.now() + 1000).toISOString(), goal: 'Received unk-1' });
      put('handoffs/unk-2.json', { id: 'unk-2', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(Date.now() + 5000).toISOString(), goal: 'Same-SHA follow-up after ACK' });
      put('wake.json', JSON.stringify({
        targets: [{ ...route, reviewPool: { ...route.reviewPool, maxPerDay: 5 } }],
        options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 },
      }));

      // Dry-run MUST exclude the recovered ACK from unresolvedLimitFallbacks and plan delivery of unk-2!
      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {})).report;
      assert.equal(dryRow.action, 'send', `${a.label}/${mode}: dry-run must plan delivery of unk-2 after recovered ACK instead of reporting no work`);
      assert.deepEqual(dryRow.mail, ['unk-2'], `${a.label}/${mode}: dry-run must match live pass mail list`);
      assert.equal((dryRow.reviews ?? []).find(r => r.sha === sha)?.state, 'primary');

      // Also verify damaged reviews.jsonl dry-run parity!
      put('reviews.jsonl', '{broken\n');
      const [dryDamaged] = (await wake.pass(dir, { 'dry-run': true }, {})).report;
      assert.equal(dryDamaged.action, 'send', `${a.label}/${mode}: damaged reviews.jsonl dry-run must also exclude recovered ACK from unresolvedFallbacks`);
      assert.deepEqual(dryDamaged.mail, ['unk-2']);
      put('reviews.jsonl', '');

      // Live pass MUST agree with dry-run: deliver unk-2 on primary with zero pool launches.
      let poolLaunches = 0;
      const [liveRow] = (await wake.pass(dir, {}, {
        send: async () => ({ queued: true }),
        session: async () => { poolLaunches++; return JSON.stringify({ sha, verdict: 'approve', summary: 'duplicate' }); },
      })).report;
      assert.equal(poolLaunches, 0);
      assert.equal(liveRow.action, 'queued');
      assert.deepEqual(liveRow.mail, ['unk-2']);
    }
  }
});

test('regression: queued settlement retains limitFallbackId until ACK so disappearing or expired original holds newer same-SHA sibling on healthy and damaged logs', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-keep-lfi', via: 'antigravity', conversation: 'conv-keep-lfi', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-keep-lfi'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-keep-lfi', via: 'codex', thread: 'thread-keep-lfi', agents: ['codex'], directOnly: true }, ns: 'thread-keep-lfi', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const reason of ['disappeared', 'expired']) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const sha = reason === 'disappeared' ? '1'.repeat(40) : '2'.repeat(40);
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 2, base: 'origin/main', maxPerDay: 5, since: new Date(now - 10_000).toISOString() },
      };
      put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      const created1 = new Date(now - 2 * 3600_000).toISOString();
      put('handoffs/orig-q.json', { id: 'orig-q', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: created1, goal: 'Original queued pre-pool review' });

      let sends = 0;
      const [p1] = (await wake.pass(dir, {}, { send: async () => { sends++; return { queued: true }; } })).report;
      assert.equal(p1.action, 'queued');
      assert.deepEqual(p1.mail, ['orig-q']);
      assert.equal(sends, 1);

      // Original either disappears from handoffs/ OR crosses maxAgeHours while its receipt remains queued!
      if (reason === 'disappeared') {
        rmSync(join(dir, 'handoffs/orig-q.json'));
      } else {
        // Reduce maxAgeHours to 1h so orig-q (-2h) crosses maxAgeHours while its queued receipt (at: now) is still fresh.
        put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 1 } }));
      }
      put('handoffs/sib-q.json', { id: 'sib-q', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(Date.now() + 5000).toISOString(), goal: 'Newer same-SHA sibling before ACK' });

      // Healthy reviews.jsonl: MUST hold sib-q (both dry-run and live) while orig-q receipt is still queued!
      const [dryHealthy] = (await wake.pass(dir, { 'dry-run': true }, {})).report;
      assert.equal(dryHealthy.action, 'queued', `${a.label}/${reason}: dry-run healthy must hold sib-q before ACK`);
      assert.deepEqual(dryHealthy.mail, ['orig-q']);
      let poolLaunches = 0;
      const [liveHealthy] = (await wake.pass(dir, {}, {
        send: async () => { sends++; return { queued: true }; },
        session: async () => { poolLaunches++; return JSON.stringify({ sha, verdict: 'approve', summary: 'dup' }); },
      })).report;
      assert.equal(sends, 1, `${a.label}/${reason}: healthy pass must NOT send sib-q while orig-q is still queued`);
      assert.equal(poolLaunches, 0);
      assert.equal(liveHealthy.action, 'queued');

      // Damaged reviews.jsonl: MUST ALSO hold sib-q while orig-q receipt is still queued!
      put('reviews.jsonl', '{broken\n');
      const [liveDamaged] = (await wake.pass(dir, {}, { send: async () => { sends++; return { queued: true }; } })).report;
      assert.equal(sends, 1, `${a.label}/${reason}: damaged reviews.jsonl must NOT send sib-q while orig-q is still queued`);
      assert.equal(liveDamaged.action, 'queued');
      put('reviews.jsonl', '');

      // Once orig-q receives a valid ACK, sib-q MUST be delivered on primary (dry-run and live agree) and limitFallbackId cleared!
      const ack1 = 'wake-ack-' + createHash('sha256')
        .update(JSON.stringify([a.ns, 'handoff', 'orig-q', created1, a.fromAgent, a.reviewer]))
        .digest('hex').slice(0, 16);
      put(`handoffs/${ack1}.json`, { id: ack1, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(Date.now() + 1000).toISOString(), goal: 'Received orig-q' });

      const [dryAfterAck] = (await wake.pass(dir, { 'dry-run': true }, {})).report;
      assert.equal(dryAfterAck.action, 'send', `${a.label}/${reason}: dry-run after ACK must plan sib-q`);
      assert.deepEqual(dryAfterAck.mail, ['sib-q']);
      const [liveAfterAck] = (await wake.pass(dir, {}, {
        send: async () => { sends++; return { queued: true }; },
        session: async () => { poolLaunches++; return JSON.stringify({ sha, verdict: 'approve', summary: 'dup' }); },
      })).report;
      assert.equal(poolLaunches, 0);
      assert.equal(sends, 2);
      assert.equal(liveAfterAck.action, 'queued');
      assert.deepEqual(liveAfterAck.mail, ['sib-q']);
      const mem = JSON.parse(readFileSync(join(dir, 'wake/' + a.route.name + '.json'), 'utf8'));
      assert.equal(mem.items?.[ack1]?.limitFallbackId, undefined, `${a.label}/${reason}: ACK flush must clear limitFallbackId on orig-q`);
    }
  }
});

test('regression: manual wait with damaged reviews.jsonl applies receipt ACK recovery and returns newer same-SHA follow-up instead of acknowledged original on Antigravity and Codex', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-wait-dmg', via: 'antigravity', conversation: 'conv-wait-dmg', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-wait-dmg'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-wait-dmg', via: 'codex', thread: 'thread-wait-dmg', agents: ['codex'], directOnly: true }, ns: 'thread-wait-dmg', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    const { dir, put, cli } = fixture(t);
    const now = Date.now();
    const sha = 'f'.repeat(40);
    const route = {
      ...a.route,
      reviewPool: { reviewer: a.reviewer, maxParallel: 2, base: 'origin/main', maxPerDay: 1 },
    };
    put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    writeFileSync(join(dir, 'wake/reviews/' + a.route.name + '.json'), JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} }));
    const created1 = new Date(now - 30_000).toISOString();
    put('handoffs/dmg-orig.json', { id: 'dmg-orig', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: created1, goal: 'Ambiguous original delivery' });

    // Pass 1: ambiguous error -> state:'unknown' retaining limitFallbackId.
    const [p1] = (await wake.pass(dir, {}, { send: async () => { throw new Error('ambiguous timeout'); } })).report;
    assert.equal(p1.action, 'unknown');
    const afterP1 = Date.now();
    await new Promise(r => setTimeout(r, 25));

    // Damage reviews.jsonl, add newer same-SHA follow-up dmg-followup, then write valid ACK for dmg-orig (with a later agent event, all <= Date.now()!).
    put('reviews.jsonl', '{broken\n');
    const ack1 = 'wake-ack-' + createHash('sha256')
      .update(JSON.stringify([a.ns, 'handoff', 'dmg-orig', created1, a.fromAgent, a.reviewer]))
      .digest('hex').slice(0, 16);
    const followupTs = new Date(afterP1 + 5).toISOString();
    const ackTs = new Date(Date.now()).toISOString();
    put('handoffs/dmg-followup.json', { id: 'dmg-followup', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: followupTs, goal: 'Newer same-SHA follow-up' });
    put(`handoffs/${ack1}.json`, { id: ack1, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: ackTs, goal: 'Received dmg-orig' });
    await new Promise(r => setTimeout(r, 10));

    // Dry-run and manual wait (both before and after later agent events) MUST select dmg-followup and NOT dmg-orig!
    const [dryDamaged] = (await wake.pass(dir, { 'dry-run': true }, {})).report;
    assert.equal(dryDamaged.action, 'send');
    assert.deepEqual(dryDamaged.mail, ['dmg-followup']);

    const waitOutNoEvents = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
    assert.match(waitOutNoEvents, /dmg-followup/, `${a.label}: manual wait with damaged reviews.jsonl must return dmg-followup without events`);
    assert.doesNotMatch(waitOutNoEvents, /dmg-orig/, `${a.label}: manual wait with damaged reviews.jsonl must NOT return acknowledged dmg-orig`);

    put('events.jsonl', JSON.stringify({ type: 'handoff_written', fromAgent: a.reviewer, ts: ackTs }) + '\n');
    const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
    assert.match(waitOut, /dmg-followup/, `${a.label}: manual wait with damaged reviews.jsonl must return newer follow-up dmg-followup even after ACK event`);
    assert.doesNotMatch(waitOut, /dmg-orig/, `${a.label}: manual wait with damaged reviews.jsonl must NOT return already-ACKed dmg-orig`);
  }
});

test('regression: expiry does not delete unresolved limitFallbackId receipt while an active same-SHA sibling exists on healthy or damaged logs', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-exp-hold', via: 'antigravity', conversation: 'conv-exp-hold', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-exp-hold'], session: 'antigravity:conv-exp-hold', reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-exp-hold', via: 'codex', thread: 'thread-exp-hold', agents: ['codex'], directOnly: true }, ns: 'thread-exp-hold', session: 'codex:thread-exp-hold', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const sha = damaged ? '3'.repeat(40) : '4'.repeat(40);
      const jobId = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, sha]).toLowerCase()).digest('hex');
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 2, base: 'origin/main', maxPerDay: 5 },
      };
      put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      if (damaged) put('reviews.jsonl', '{broken\n');

      // Seed an unresolved receipt whose BOTH created and at exceed maxAgeHours (26h ago), with limitFallbackId!
      const oldTs = now - 26 * 3600_000;
      const oldCreatedIso = new Date(oldTs - 10_000).toISOString();
      const ackOld = 'wake-ack-' + createHash('sha256')
        .update(JSON.stringify([a.ns, 'handoff', 'orig-old', oldCreatedIso, a.fromAgent, a.reviewer]))
        .digest('hex').slice(0, 16);
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      writeFileSync(join(dir, 'wake/' + a.route.name + '.json'), JSON.stringify({
        day: new Date(now).toISOString().slice(0, 10),
        sent: 0,
        walGen: 1,
        items: {
          [ackOld]: {
            id: 'orig-old', from: a.fromAgent, to: a.reviewer,
            created: oldTs - 10_000, at: oldTs, tries: 1,
            state: 'unconfirmed', session: a.session, limitFallbackId: jobId,
          },
        },
      }));
      writeFileSync(join(dir, 'wake/reviews/' + a.route.name + '.json'), JSON.stringify({
        day: new Date(now).toISOString().slice(0, 10),
        sent: 0,
        items: {},
        limitFallbackAccepted: { [jobId]: { sessions: { [a.session]: oldTs } } },
      }));

      // Active newer same-SHA sibling arrives while orig-old has neither ACK nor review!
      put('handoffs/sib-active.json', { id: 'sib-active', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 5000).toISOString(), goal: 'Active same-SHA sibling' });

      let sends = 0;
      let poolLaunches = 0;
      // Pass 1 must NOT prune orig-old while sib-active is active, and Pass 2 must STILL hold sib-active!
      for (const passNum of [1, 2]) {
        const [row] = (await wake.pass(dir, {}, {
          send: async () => { sends++; return { queued: true }; },
          session: async () => { poolLaunches++; return JSON.stringify({ sha, verdict: 'approve', summary: 'dup' }); },
        })).report;
        assert.equal(sends, 0, `${a.label}/damaged=${damaged}/pass${passNum}: unresolved limitFallbackId must not expire and release sib-active before ACK or review`);
        assert.equal(poolLaunches, 0);
        assert.equal(row.action, 'unconfirmed');
      }
      const mem = JSON.parse(readFileSync(join(dir, 'wake/' + a.route.name + '.json'), 'utf8'));
      assert.ok(mem.items?.[ackOld]?.limitFallbackId === jobId, `${a.label}/damaged=${damaged}: unresolved receipt must remain in memory while same-SHA sibling is active`);

      // Once orig-old receives a valid ACK, orig-old is confirmed/pruned and sib-active IS delivered!
      put(`handoffs/${ackOld}.json`, { id: ackOld, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(now).toISOString(), goal: 'Received orig-old' });
      const [afterAck] = (await wake.pass(dir, {}, {
        send: async () => { sends++; return { queued: true }; },
        session: async () => { poolLaunches++; return JSON.stringify({ sha, verdict: 'approve', summary: 'dup' }); },
      })).report;
      assert.equal(poolLaunches, 0);
      assert.equal(sends, 1, `${a.label}/damaged=${damaged}: sib-active must deliver once orig-old ACK arrives`);
      assert.deepEqual(afterAck.mail, ['sib-active']);
    }
  }
});

test('regression: manual wait agrees with dry-run and live delivery by selecting earliest same-SHA follow-up on damaged and healthy logs', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-two-fu', via: 'antigravity', conversation: 'conv-two-fu', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-two-fu'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-two-fu', via: 'codex', thread: 'thread-two-fu', agents: ['codex'], directOnly: true }, ns: 'thread-two-fu', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const mode of ['damaged', 'healthy-pooled', 'healthy-prePool']) {
      const { dir, put, cli } = fixture(t);
      const now = Date.now();
      const sha = mode === 'damaged' ? '5'.repeat(40) : (mode === 'healthy-pooled' ? '6'.repeat(40) : '7'.repeat(40));
      // Keep reviewPool.since strictly after both follow-ups so healthy-prePool truly executes with job.prePool=true after ACK.
      const since = mode === 'healthy-prePool' ? new Date(now + 60_000).toISOString() : undefined;
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 2, base: 'origin/main', maxPerDay: 1, ...(since ? { since } : {}) },
      };
      put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
      if (mode !== 'healthy-prePool') {
        mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
        writeFileSync(join(dir, 'wake/reviews/' + a.route.name + '.json'), JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} }));
      }
      const createdOrig = new Date(now - 30_000).toISOString();
      put('handoffs/fu-orig.json', { id: 'fu-orig', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: createdOrig, goal: 'Original delivery' });

      const [p1] = (await wake.pass(dir, {}, { send: async () => ({ queued: true }) })).report;
      assert.equal(p1.action, 'queued');
      const afterP1 = Date.now();
      await new Promise(r => setTimeout(r, 25));

      if (mode === 'damaged') put('reviews.jsonl', '{broken\n');
      const ackOrig = 'wake-ack-' + createHash('sha256')
        .update(JSON.stringify([a.ns, 'handoff', 'fu-orig', createdOrig, a.fromAgent, a.reviewer]))
        .digest('hex').slice(0, 16);
      put(`handoffs/${ackOrig}.json`, { id: ackOrig, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(Date.now()).toISOString(), goal: 'Received fu-orig' });
      // Add TWO same-SHA follow-ups after dispatch: fu-first (earlier) and fu-second (later)!
      put('handoffs/fu-first.json', { id: 'fu-first', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(afterP1 + 5).toISOString(), goal: 'Earlier follow-up' });
      put('handoffs/fu-second.json', { id: 'fu-second', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(afterP1 + 15).toISOString(), goal: 'Newer follow-up' });
      await new Promise(r => setTimeout(r, 10));

      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {})).report;
      assert.equal(dryRow.action, 'send');
      assert.deepEqual(dryRow.mail, ['fu-first']);

      const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
      assert.match(waitOut, /fu-first/, `${a.label}/${mode}: manual wait must select earliest follow-up fu-first matching dry-run and live`);
      assert.doesNotMatch(waitOut, /fu-second/, `${a.label}/${mode}: manual wait must NOT skip ahead to fu-second`);

      const [liveRow] = (await wake.pass(dir, {}, { send: async () => ({ queued: true }) })).report;
      assert.equal(liveRow.action, 'queued');
      assert.deepEqual(liveRow.mail, ['fu-first']);
    }
  }
});

test('regression: manual wait holds unsent same-SHA siblings when unresolved fallback original disappeared on healthy and damaged logs', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-wait-gone', via: 'antigravity', conversation: 'conv-wait-gone', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-wait-gone'], session: 'antigravity:conv-wait-gone', reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-wait-gone', via: 'codex', thread: 'thread-wait-gone', agents: ['codex'], directOnly: true }, ns: 'thread-wait-gone', session: 'codex:thread-wait-gone', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const mode of ['healthy-pooled', 'healthy-prePool', 'damaged']) {
      const { dir, put, cli } = fixture(t);
      const now = Date.now();
      const sha = mode === 'damaged' ? '8'.repeat(40) : (mode === 'healthy-pooled' ? '9'.repeat(40) : 'a'.repeat(40));
      const jobId = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, sha]).toLowerCase()).digest('hex');
      const since = mode === 'healthy-prePool' ? new Date(now + 60_000).toISOString() : undefined;
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 2, base: 'origin/main', maxPerDay: 1, ...(since ? { since } : {}) },
      };
      put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      if (mode === 'damaged') put('reviews.jsonl', '{broken\n');

      const origAt = now - 60_000;
      const origCreatedIso = new Date(origAt - 5000).toISOString();
      const ackGone = 'wake-ack-' + createHash('sha256')
        .update(JSON.stringify([a.ns, 'handoff', 'gone', origCreatedIso, a.fromAgent, a.reviewer]))
        .digest('hex').slice(0, 16);
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      writeFileSync(join(dir, 'wake/' + a.route.name + '.json'), JSON.stringify({
        day: new Date(now).toISOString().slice(0, 10),
        sent: 1,
        walGen: 1,
        items: {
          [ackGone]: {
            id: 'gone', from: a.fromAgent, to: a.reviewer,
            created: origAt - 5000, at: origAt, tries: 1,
            state: 'unconfirmed', session: a.session, limitFallbackId: jobId,
          },
        },
      }));
      writeFileSync(join(dir, 'wake/reviews/' + a.route.name + '.json'), JSON.stringify({
        day: new Date(now).toISOString().slice(0, 10),
        sent: 1,
        items: {},
        limitFallbackAccepted: { [jobId]: { sessions: { [a.session]: origAt } } },
      }));
      writeFileSync(join(dir, 'wake/' + a.route.name + '.service.json'), JSON.stringify({ pid: process.pid, intervalSec: 60, at: now }));

      // Original 'gone' disappeared; two newer unsent siblings exist on board.
      put('handoffs/first.json', { id: 'first', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 5000).toISOString(), goal: 'Unsent sibling 1' });
      put('handoffs/second.json', { id: 'second', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 4000).toISOString(), goal: 'Unsent sibling 2' });

      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {})).report;
      assert.equal(dryRow.action, 'unconfirmed');
      assert.deepEqual(dryRow.mail, ['gone']);

      const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
      assert.doesNotMatch(waitOut, /first|second/, `${a.label}/${mode}: manual wait must hold unsent siblings while disappeared original remains unacknowledged`);
    }
  }
});

test('regression: damaged reviews.jsonl honors persisted supersession in dry-run, live delivery, and manual wait while allowing revert or newer re-review', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-dmg-sup', via: 'antigravity', conversation: 'conv-dmg-sup', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-dmg-sup', via: 'codex', thread: 'thread-dmg-sup', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    const { dir, put, cli } = fixture(t);
    const now = Date.now();
    const sha = 'b'.repeat(40);
    const curSha = 'c'.repeat(40);
    const jobId = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, sha]).toLowerCase()).digest('hex');
    const route = {
      ...a.route,
      reviewPool: { reviewer: a.reviewer, maxParallel: 2, base: 'origin/main', maxPerDay: 5 },
    };
    put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    writeFileSync(join(dir, 'wake/reviews/' + a.route.name + '.json'), JSON.stringify({
      day: new Date(now).toISOString().slice(0, 10),
      sent: 0,
      items: {},
      superseded: { [jobId]: { pr: 18, currentSha: curSha, at: now - 1000, supersededByAt: now - 1500 } },
    }));
    writeFileSync(join(dir, 'wake/' + a.route.name + '.service.json'), JSON.stringify({ pid: process.pid, intervalSec: 60, at: now }));
    put('handoffs/pr18-old.json', { id: 'pr18-old', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, prNumber: 18, createdAt: new Date(now - 5000).toISOString(), goal: 'Superseded PR 18 review' });

    // Healthy log suppresses superseded SHA.
    const [healthyDry] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => [] })).report;
    assert.equal(healthyDry.action, 'none');
    assert.deepEqual(healthyDry.mail, []);

    // Damaged reviews.jsonl MUST ALSO suppress superseded SHA across dry-run, live pass, and manual wait!
    put('reviews.jsonl', '{broken\n');
    const [dmgDry] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => [] })).report;
    assert.equal(dmgDry.action, 'none', `${a.label}: damaged reviews.jsonl dry-run must suppress persisted superseded SHA`);
    assert.deepEqual(dmgDry.mail, []);

    let sends = 0;
    const [dmgLive] = (await wake.pass(dir, {}, {
      send: async () => { sends++; return { queued: true }; },
      listPrs: async () => [],
    })).report;
    assert.equal(sends, 0, `${a.label}: damaged reviews.jsonl live pass must NOT deliver persisted superseded SHA`);
    assert.equal(dmgLive.action, 'none');

    const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
    assert.doesNotMatch(waitOut, /pr18-old/, `${a.label}: manual wait on damaged reviews.jsonl must NOT surface persisted superseded SHA`);

    // Control: authoritative PR head revert back to sha (isCurrentHead=true) un-suppresses even on damaged log!
    const [revertDry] = (await wake.pass(dir, { 'dry-run': true }, {
      listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: sha }],
    })).report;
    assert.equal(revertDry.action, 'send', `${a.label}: force-push revert back to sha must clear persisted supersession on damaged log`);
    assert.deepEqual(revertDry.mail, ['pr18-old']);
  }
});

test('regression: live supersession during damaged reviews.jsonl persists to review ledger so subsequent listPrs failure still suppresses stale SHA across dry-run, live, and manual wait', async (t) => {
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-dmg-pers-sup', via: 'antigravity', conversation: 'conv-dmg-pers-sup', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-dmg-pers-sup', via: 'codex', thread: 'thread-dmg-pers-sup', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    const { dir, put, cli } = fixture(t);
    const now = Date.now();
    const oldSha = 'a'.repeat(40);
    const newSha = 'b'.repeat(40);
    const route = {
      ...a.route,
      reviewPool: { reviewer: a.reviewer, maxParallel: 2, base: 'origin/main', maxPerDay: 5 },
    };
    put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    put('reviews.jsonl', '{broken\n');
    put('handoffs/pr18-old.json', { id: 'pr18-old', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: oldSha, prNumber: 18, createdAt: new Date(now - 5000).toISOString(), goal: 'Old PR 18 review' });
    put('handoffs/pr18-new.json', { id: 'pr18-new', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: newSha, prNumber: 18, createdAt: new Date(now - 1000).toISOString(), goal: 'New PR 18 review' });

    // Pass 1 (live, damaged reviews.jsonl, PR lookup returns newSha): delivers pr18-new and MUST persist supersession of pr18-old!
    const [p1] = (await wake.pass(dir, {}, {
      send: async () => ({ queued: true }),
      listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: newSha }],
    })).report;
    assert.equal(p1.action, 'queued');
    assert.deepEqual(p1.mail, ['pr18-new']);

    // Pass 2: PR lookup now FAILS (offline / empty) — dry-run, live delivery, and manual wait MUST STILL suppress pr18-old!
    const [dryOffline] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => { throw new Error('offline'); } })).report;
    assert.equal(dryOffline.action, 'queued', `${a.label}: dry-run after offline PR lookup must not expose superseded pr18-old`);
    assert.deepEqual(dryOffline.mail, ['pr18-new']);

    let sends2 = 0;
    const [liveOffline] = (await wake.pass(dir, {}, {
      send: async () => { sends2++; return { queued: true }; },
      listPrs: async () => { throw new Error('offline'); },
    })).report;
    assert.equal(sends2, 0, `${a.label}: live pass after offline PR lookup must not deliver superseded pr18-old`);
    assert.deepEqual(liveOffline.mail, ['pr18-new']);

    const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
    assert.doesNotMatch(waitOut, /pr18-old/, `${a.label}: manual wait after offline PR lookup must suppress persisted superseded pr18-old`);
    assert.match(waitOut, /pr18-new/);
  }
});

test('regression: healthy pooled scheduling suppresses unacknowledged dispatched review in manual wait once superseded on Antigravity and Codex', async (t) => {
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-sup-wait', via: 'antigravity', conversation: 'conv-sup-wait', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-sup-wait', via: 'codex', thread: 'thread-sup-wait', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    const { dir, put, cli } = fixture(t);
    const now = Date.now();
    const oldSha = 'a'.repeat(40);
    const newSha = 'b'.repeat(40);
    const route = {
      ...a.route,
      reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
    };
    put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    writeFileSync(join(dir, 'wake/reviews/' + a.route.name + '.json'), JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} }));
    put('handoffs/pr18-old.json', { id: 'pr18-old', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: oldSha, prNumber: 18, createdAt: new Date(now - 5000).toISOString(), goal: 'Old PR 18 review' });

    // Pass 1: pr18-old falls back to primary and is queued (unacknowledged).
    const [p1] = (await wake.pass(dir, {}, {
      send: async () => ({ queued: true }),
      listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: oldSha }],
    })).report;
    assert.equal(p1.action, 'queued');
    assert.deepEqual(p1.mail, ['pr18-old']);

    // Pass 2: pr18-new supersedes pr18-old and persists supersession to wake/reviews/<target>.json.
    put('handoffs/pr18-new.json', { id: 'pr18-new', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: newSha, prNumber: 18, createdAt: new Date(now - 1000).toISOString(), goal: 'New PR 18 review' });
    const [p2] = (await wake.pass(dir, {}, {
      send: async () => ({ queued: true }),
      listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: newSha }],
    })).report;
    assert.equal(p2.action, 'queued');
    assert.deepEqual(p2.mail, ['pr18-new']);
    assert.equal((p2.reviews ?? []).find(r => r.sha === oldSha)?.state, 'superseded');

    // Manual wait on healthy log MUST suppress superseded pr18-old and return ONLY pr18-new!
    const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
    assert.match(waitOut, /pr18-new/, `${a.label}: manual wait must surface current unacknowledged pr18-new`);
    assert.doesNotMatch(waitOut, /pr18-old/, `${a.label}: manual wait must suppress superseded unacknowledged pr18-old`);
  }
});

test('regression: damaged reviews.jsonl enforces same-provider self-review guard on Antigravity and Codex', async (t) => {
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-dmg-self', via: 'antigravity', conversation: 'conv-dmg-self', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', sameProviderFrom: 'antigravity-audit' },
    { label: 'codex', route: { name: 'cx-dmg-self', via: 'codex', thread: 'thread-dmg-self', agents: ['codex'], directOnly: true }, reviewer: 'codex', sameProviderFrom: 'codex-audit' },
  ];

  for (const a of adapters) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const sha = 'a'.repeat(40);
    const route = {
      ...a.route,
      reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
    };
    put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
    put('reviews.jsonl', '{broken\n');
    put('handoffs/pr18-self.json', { id: 'pr18-self', fromAgent: a.sameProviderFrom, toAgent: a.reviewer, mode: 'review', commitSha: sha, prNumber: 18, createdAt: new Date(now - 5000).toISOString(), goal: 'Same-provider self review' });

    let sends = 0;
    const [row] = (await wake.pass(dir, {}, {
      send: async () => { sends++; return { queued: true }; },
      listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: sha }],
    })).report;
    assert.equal(sends, 0, `${a.label}: damaged reviews.jsonl must block same-provider self-review from ${a.sameProviderFrom}`);
    assert.deepEqual(row.mail, []);
    assert.match(row.reviewAttention ?? '', /independent reviewer/i);
  }
});

test('regression: healthy manual wait honors persisted supersession even when worker is stopped on Antigravity and Codex', async (t) => {
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-stop-sup', via: 'antigravity', conversation: 'conv-stop-sup', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-stop-sup', via: 'codex', thread: 'thread-stop-sup', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    const { dir, put, cli } = fixture(t);
    const now = Date.now();
    const oldSha = 'a'.repeat(40);
    const newSha = 'b'.repeat(40);
    const route = {
      ...a.route,
      reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
    };
    put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
    put('reviews.jsonl', '{broken\n');
    put('handoffs/pr18-old.json', { id: 'pr18-old', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: oldSha, prNumber: 18, createdAt: new Date(now - 5000).toISOString(), goal: 'Old PR 18 review' });
    put('handoffs/pr18-new.json', { id: 'pr18-new', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: newSha, prNumber: 18, createdAt: new Date(now - 1000).toISOString(), goal: 'New PR 18 review' });

    await wake.pass(dir, {}, {
      send: async () => ({ queued: true }),
      listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: newSha }],
    });

    // Stop worker (remove heartbeat), disable live PR lookup (no repo), and repair reviews.jsonl!
    rmSync(join(dir, 'wake/' + a.route.name + '.service.json'), { force: true });
    put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
    const waitDamaged = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
    assert.doesNotMatch(waitDamaged, /pr18-old/);
    assert.match(waitDamaged, /pr18-new/);

    put('reviews.jsonl', '');
    const waitRepaired = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
    assert.doesNotMatch(waitRepaired, /pr18-old/, `${a.label}: repairing reviews.jsonl while worker is stopped must still suppress persisted superseded pr18-old`);
    assert.match(waitRepaired, /pr18-new/);
  }
});

test('regression: acknowledged review still participates in supersession persistence and authoritative revert clearing on Antigravity and Codex', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-ack-sup', via: 'antigravity', conversation: 'conv-ack-sup', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-ack-sup'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-ack-sup', via: 'codex', thread: 'thread-ack-sup', agents: ['codex'], directOnly: true }, ns: 'thread-ack-sup', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const shaA = 'a'.repeat(40);
    const shaB = 'b'.repeat(40);
    const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
    const route = {
      ...a.route,
      reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
    };
    put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    writeFileSync(join(dir, 'wake/reviews/' + a.route.name + '.json'), JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} }));
    const createdA1 = new Date(now - 20_000).toISOString();
    put('handoffs/pr18-a1.json', { id: 'pr18-a1', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: createdA1, goal: 'PR 18 SHA A' });

    // Pass 1: deliver pr18-a1 and immediately ACK it before B becomes HEAD.
    await wake.pass(dir, {}, {
      send: async () => ({ queued: true }),
      listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaA }],
    });
    const afterP1 = Date.now();
    await new Promise(r => setTimeout(r, 20));
    const ackA1 = 'wake-ack-' + createHash('sha256')
      .update(JSON.stringify([a.ns, 'handoff', 'pr18-a1', createdA1, a.fromAgent, a.reviewer]))
      .digest('hex').slice(0, 16);
    put(`handoffs/${ackA1}.json`, { id: ackA1, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(Date.now()).toISOString(), goal: 'Received pr18-a1' });

    // Pass 2: B becomes HEAD with pr18-b created at tB -> MUST persist supersession of A even though pr18-a1 is already ACKed!
    const tB = Date.now() + 200;
    put('handoffs/pr18-b.json', { id: 'pr18-b', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaB, prNumber: 18, createdAt: new Date(tB).toISOString(), goal: 'PR 18 SHA B' });
    await wake.pass(dir, {}, {
      send: async () => ({ queued: true }),
      listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaB }],
    });
    const ledgerAfterB = JSON.parse(readFileSync(join(dir, 'wake/reviews/' + a.route.name + '.json'), 'utf8'));
    assert.equal(ledgerAfterB.superseded?.[jobA]?.currentSha, shaB, `${a.label}: acknowledged A must still persist supersession when B becomes HEAD`);

    // Pass 3 (offline): late-synced A sibling created AFTER pr18-a1 dispatch but BEFORE pr18-b MUST be suppressed offline!
    put('handoffs/pr18-a-late.json', { id: 'pr18-a-late', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(afterP1 + 10).toISOString(), goal: 'Late-synced stale A before B' });
    let offlineSends = 0;
    const [pOffline] = (await wake.pass(dir, {}, {
      send: async () => { offlineSends++; return { queued: true }; },
      listPrs: async () => { throw new Error('offline'); },
    })).report;
    assert.equal(offlineSends, 0, `${a.label}: late-synced stale A created before B must NOT deliver offline`);
    assert.equal((pOffline.reviews ?? []).find(r => r.sha === shaA)?.state, 'superseded');

    // Pass 4 (authoritative revert A -> B -> A while only acknowledged pr18-a1 remains): MUST clear saved supersession of A!
    rmSync(join(dir, 'handoffs/pr18-a-late.json'));
    await wake.pass(dir, {}, {
      send: async () => ({ queued: true }),
      listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaA }],
    });
    const ledgerAfterRevert = JSON.parse(readFileSync(join(dir, 'wake/reviews/' + a.route.name + '.json'), 'utf8'));
    assert.equal(ledgerAfterRevert.superseded?.[jobA], undefined, `${a.label}: authoritative revert back to A must clear saved supersession even when A only has acknowledged handoffs`);
  }
});

test('regression: acknowledged handoff on one alias does not let newer HEAD request on that alias supersede active handoff on another alias', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-alias-iso', via: 'antigravity', conversation: 'conv-alias-iso', agents: ['antigravity', 'desk'], directOnly: true }, ns: ['antigravity', 'conv-alias-iso'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-alias-iso', via: 'codex', thread: 'thread-alias-iso', agents: ['codex', 'desk'], directOnly: true }, ns: 'thread-alias-iso', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = 'a'.repeat(40);
      const shaB = 'b'.repeat(40);
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
      };
      put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      writeFileSync(join(dir, 'wake/reviews/' + a.route.name + '.json'), JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} }));
      const createdPrimary = new Date(now - 20_000).toISOString();
      put('handoffs/pr18-primary.json', { id: 'pr18-primary', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: createdPrimary, goal: 'PR 18 on primary alias' });

      // Pass 1: deliver pr18-primary and ACK it.
      await wake.pass(dir, {}, {
        send: async () => ({ queued: true }),
        listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaA }],
      });
      const afterP1 = Date.now();
      await new Promise(r => setTimeout(r, 20));
      const ackPrimary = 'wake-ack-' + createHash('sha256')
        .update(JSON.stringify([a.ns, 'handoff', 'pr18-primary', createdPrimary, a.fromAgent, a.reviewer]))
        .digest('hex').slice(0, 16);
      put(`handoffs/${ackPrimary}.json`, { id: ackPrimary, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(Date.now()).toISOString(), goal: 'Received pr18-primary' });

      // Active request on 'desk' alias for shaA (strictly after dispatch), plus newer HEAD shaB request on primary alias only!
      if (damaged) put('reviews.jsonl', '{broken\n');
      put('handoffs/pr18-desk.json', { id: 'pr18-desk', fromAgent: a.fromAgent, toAgent: 'desk', mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(afterP1 + 5).toISOString(), goal: 'PR 18 on desk alias' });
      put('handoffs/pr18-head-primary.json', { id: 'pr18-head-primary', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaB, prNumber: 18, createdAt: new Date(afterP1 + 15).toISOString(), goal: 'PR 18 HEAD B on primary alias' });
      await new Promise(r => setTimeout(r, 10));

      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {
        listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaB }],
      })).report;
      assert.equal(dryRow.mail.includes('pr18-desk'), true, `${a.label}/damaged=${damaged}: acknowledged primary alias must NOT let primary HEAD request supersede active desk alias request`);
      if (!damaged) {
        assert.notEqual((dryRow.reviews ?? []).find(r => r.sha === shaA)?.state, 'superseded');
      }
    }
  }
});

test('regression: damaged reviews.jsonl enforces same-provider self-review guard for non-receipt Claude pool in dry-run, live pass, and manual wait', async (t) => {
  const { dir, put, cli } = fixture(t);
  const now = Date.now();
  const sha = 'c'.repeat(40);
  const route = {
    name: 'claude-pool-dmg',
    via: 'claude',
    url: 'http://127.0.0.1:9999/event',
    agents: ['claude'],
    reviewPool: { reviewer: 'claude', maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
  };
  put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  put('reviews.jsonl', '{broken\n');
  put('handoffs/pr18-self-claude.json', { id: 'pr18-self-claude', fromAgent: 'claude-audit', toAgent: 'claude', mode: 'review', commitSha: sha, prNumber: 18, createdAt: new Date(now - 5000).toISOString(), goal: 'Same-provider Claude self review' });

  const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => [] })).report;
  assert.deepEqual(dryRow.mail, [], 'damaged reviews.jsonl dry-run must reject claude-audit -> claude self-review');
  assert.match(dryRow.reviewAttention ?? '', /independent reviewer/i);

  let sends = 0;
  const [liveRow] = (await wake.pass(dir, {}, {
    send: async () => { sends++; return { ok: true }; },
    listPrs: async () => [],
  })).report;
  assert.equal(sends, 0, 'damaged reviews.jsonl live pass must reject claude-audit -> claude self-review');
  assert.deepEqual(liveRow.mail, []);

  const waitOut = cli(script, 'wait', '--agent', 'claude', '--max-min', '0.001');
  assert.doesNotMatch(waitOut, /pr18-self-claude/, 'manual wait on damaged reviews.jsonl must reject claude-audit -> claude self-review');
});

test('regression: manual wait with both damaged reviews.jsonl and unreadable receipt memory still enforces same-provider self-review guard', async (t) => {
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-double-corrupt', via: 'antigravity', conversation: 'conv-dbl', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', sameProviderFrom: 'antigravity-audit', otherFrom: 'codex' },
    { label: 'codex', route: { name: 'cx-double-corrupt', via: 'codex', thread: 'thread-dbl', agents: ['codex'], directOnly: true }, reviewer: 'codex', sameProviderFrom: 'codex-audit', otherFrom: 'antigravity' },
  ];

  for (const a of adapters) {
    const { dir, put, cli } = fixture(t);
    const now = Date.now();
    const sha = 'd'.repeat(40);
    const route = {
      ...a.route,
      reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
    };
    put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
    mkdirSync(join(dir, 'wake'), { recursive: true });
    put('reviews.jsonl', '{broken\n');
    put('wake/' + a.route.name + '.json', '{broken\n');
    put('handoffs/pr18-self.json', { id: 'pr18-self', fromAgent: a.sameProviderFrom, toAgent: a.reviewer, mode: 'review', commitSha: sha, prNumber: 18, createdAt: new Date(now - 5000).toISOString(), goal: 'Same-provider self review' });
    put('handoffs/ordinary.json', { id: 'ordinary', fromAgent: a.otherFrom, toAgent: a.reviewer, mode: 'handoff', createdAt: new Date(now - 4000).toISOString(), goal: 'Ordinary work' });

    const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
    assert.match(waitOut, /ordinary/, `${a.label}: ordinary non-review handoff must still reach manual wait`);
    assert.doesNotMatch(waitOut, /pr18-self/, `${a.label}: manual wait with unreadable reviews.jsonl AND receipt memory must still block same-provider self-review`);
  }
});

test('regression: persisted supersession is alias-scoped so acknowledged primary A superseded by primary B does not suppress late-synced desk A offline on healthy or damaged logs', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-sup-alias', via: 'antigravity', conversation: 'conv-sup-alias', agents: ['antigravity', 'desk'], directOnly: true }, ns: ['antigravity', 'conv-sup-alias'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-sup-alias', via: 'codex', thread: 'thread-sup-alias', agents: ['codex', 'desk'], directOnly: true }, ns: 'thread-sup-alias', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = 'a'.repeat(40);
      const shaB = 'b'.repeat(40);
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
      };
      put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      writeFileSync(join(dir, 'wake/reviews/' + a.route.name + '.json'), JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} }));
      const createdPrimary = new Date(now - 20_000).toISOString();
      put('handoffs/pr18-primary-a.json', { id: 'pr18-primary-a', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: createdPrimary, goal: 'PR 18 A on primary' });

      // Pass 1: deliver pr18-primary-a and ACK it.
      await wake.pass(dir, {}, {
        send: async () => ({ queued: true }),
        listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaA }],
      });
      const afterP1 = Date.now();
      await new Promise(r => setTimeout(r, 20));
      const ackPrimary = 'wake-ack-' + createHash('sha256')
        .update(JSON.stringify([a.ns, 'handoff', 'pr18-primary-a', createdPrimary, a.fromAgent, a.reviewer]))
        .digest('hex').slice(0, 16);
      put(`handoffs/${ackPrimary}.json`, { id: ackPrimary, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(Date.now()).toISOString(), goal: 'Received pr18-primary-a' });

      // Pass 2: primary B supersedes primary A (persisting alias-scoped supersession!).
      if (damaged) put('reviews.jsonl', '{broken\n');
      const tB = Date.now() + 200;
      put('handoffs/pr18-primary-b.json', { id: 'pr18-primary-b', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaB, prNumber: 18, createdAt: new Date(tB).toISOString(), goal: 'PR 18 B on primary' });
      await wake.pass(dir, {}, {
        send: async () => ({ queued: true }),
        listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaB }],
      });

      // Pass 3 (offline): late-synced desk A (created between dispatch and B) MUST NOT be suppressed,
      // while late-synced primary A (same alias!) MUST still be suppressed!
      put('handoffs/pr18-desk-late.json', { id: 'pr18-desk-late', fromAgent: a.fromAgent, toAgent: 'desk', mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(afterP1 + 10).toISOString(), goal: 'Late-synced desk A' });
      const [dryDesk] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => { throw new Error('offline'); } })).report;
      assert.equal(dryDesk.mail.includes('pr18-desk-late'), true, `${a.label}/damaged=${damaged}: alias-scoped persisted supersession on primary must NOT suppress late-synced desk A offline`);

      // Control: primary alias late-synced A IS suppressed offline!
      rmSync(join(dir, 'handoffs/pr18-desk-late.json'));
      put('handoffs/pr18-primary-late.json', { id: 'pr18-primary-late', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(afterP1 + 10).toISOString(), goal: 'Late-synced primary A' });
      const [dryPrimary] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => { throw new Error('offline'); } })).report;
      assert.equal(dryPrimary.mail.includes('pr18-primary-late'), false, `${a.label}/damaged=${damaged}: late-synced primary A MUST still be suppressed offline`);
    }
  }
});

test('regression: stopped-worker manual wait keeps active desk A visible when acknowledged primary A is superseded by primary B', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const { dir, put, cli } = fixture(t);
  const now = Date.now();
  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);
  const route = {
    name: 'ag-stop-alias',
    via: 'antigravity',
    conversation: 'conv-stop-alias',
    agents: ['antigravity', 'desk'],
    directOnly: true,
    reviewPool: { reviewer: 'antigravity', maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
  };
  // Use saved supersession on primary (or live) with stopped worker (no heartbeat file!).
  put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  const createdPrimary = new Date(now - 10_000).toISOString();
  const ackPrimary = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([['antigravity', 'conv-stop-alias'], 'handoff', 'pr18-primary-a', createdPrimary, 'codex', 'antigravity']))
    .digest('hex').slice(0, 16);
  mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
  writeFileSync(join(dir, 'wake/ag-stop-alias.json'), JSON.stringify({
    day: new Date(now).toISOString().slice(0, 10),
    sent: 1,
    walGen: 1,
    items: {
      [ackPrimary]: {
        id: 'pr18-primary-a', from: 'codex', to: 'antigravity',
        created: now - 10_000, at: now - 5000, confirmedAt: now - 4500,
        tries: 1, state: 'confirmed', session: 'antigravity:conv-stop-alias',
      },
    },
  }));
  put('handoffs/pr18-primary-a.json', { id: 'pr18-primary-a', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: shaA, prNumber: 18, createdAt: createdPrimary, goal: 'PR 18 A primary' });
  put(`handoffs/${ackPrimary}.json`, { id: ackPrimary, fromAgent: 'antigravity', toAgent: 'codex', mode: 'ack', createdAt: new Date(now - 4500).toISOString(), goal: 'ACK primary' });
  put('handoffs/pr18-desk-a.json', { id: 'pr18-desk-a', fromAgent: 'codex', toAgent: 'desk', mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 3000).toISOString(), goal: 'PR 18 A desk' });
  put('handoffs/pr18-primary-b.json', { id: 'pr18-primary-b', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: shaB, prNumber: 18, createdAt: new Date(now - 1000).toISOString(), goal: 'PR 18 B primary' });

  // Also test directly via splitReviews(onlyVerdicts: true) with live openPrHeads = shaB (stopped worker path!).
  const { splitReviews } = await import('../skills/agent-coop/scripts/wake-reviews.mjs');
  const board = wake.readBoard(dir);
  const res = splitReviews({ ...board, reviewed: new Set() }, route, now, { quietSec: 0, maxAgeHours: 24 }, {
    onlyVerdicts: true,
    openPrHeads: new Map([[18, shaB]]),
    repo: 'owner/test-repo',
  });
  const ids = res.handoffs.filter(h => h.mode === 'review').map(h => h.id);
  assert.equal(ids.includes('pr18-desk-a'), true, 'stopped-worker onlyVerdicts must NOT let primary B supersede active desk A via primary A');
  assert.equal(ids.includes('pr18-primary-a'), false, 'stopped-worker onlyVerdicts MUST still suppress superseded primary A');
  assert.equal(ids.includes('pr18-primary-b'), true);

  // End-to-end wait CLI check when worker is stopped.
  const waitOut = cli(script, 'wait', '--agent', 'desk', '--max-min', '0.001');
  assert.match(waitOut, /pr18-desk-a/);
});

test('regression: manual wait with unreadable reviews.jsonl and receipt memory still honors heldJobs from readable review ledger', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-held-dbl', via: 'antigravity', conversation: 'conv-held-dbl', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-held-dbl', via: 'codex', thread: 'thread-held-dbl', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    const { dir, put, cli } = fixture(t);
    const now = Date.now();
    const sha = 'e'.repeat(40);
    const jobId = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, sha]).toLowerCase()).digest('hex');
    const route = {
      ...a.route,
      reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
    };
    put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    put('reviews.jsonl', '{broken\n');
    put('wake/' + a.route.name + '.json', '{broken\n');
    // Review ledger IS readable and shows the review job is actively 'running'!
    writeFileSync(join(dir, 'wake/reviews/' + a.route.name + '.json'), JSON.stringify({
      day: new Date(now).toISOString().slice(0, 10),
      sent: 1,
      items: { [jobId]: { state: 'running', at: now - 1000 } },
    }));
    put('handoffs/running-rev.json', { id: 'running-rev', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 5000).toISOString(), goal: 'Already running review' });
    put('handoffs/ordinary.json', { id: 'ordinary', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'handoff', createdAt: new Date(now - 4000).toISOString(), goal: 'Ordinary handoff' });

    const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
    assert.match(waitOut, /ordinary/, `${a.label}: ordinary work must still reach manual wait`);
    assert.doesNotMatch(waitOut, /running-rev/, `${a.label}: manual wait must honor heldJobs from readable review ledger even when reviews.jsonl and receipt memory are both unreadable`);
  }
});

test('regression: EACCES reading reviews.jsonl inside refreshLogs does not abort ordinary receipt delivery in degraded mode', async (t) => {
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const { dir, put } = fixture(t);
  const now = Date.now();
  const route = {
    name: 'ag-eacces',
    via: 'antigravity',
    conversation: 'conv-eacces',
    agents: ['antigravity'],
    directOnly: true,
    reviewPool: { reviewer: 'antigravity', maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
  };
  put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  const revPath = join(dir, 'reviews.jsonl');
  put('reviews.jsonl', '');
  put('handoffs/ordinary-eacces.json', { id: 'ordinary-eacces', fromAgent: 'codex', toAgent: 'antigravity', mode: 'handoff', createdAt: new Date(now - 5000).toISOString(), goal: 'Ordinary handoff during EACCES' });

  const origOpenSync = fs.openSync;
  fs.openSync = (p, ...args) => {
    if (p === revPath) {
      const err = new Error('reviews.jsonl unreadable');
      err.code = 'EACCES';
      throw err;
    }
    return origOpenSync(p, ...args);
  };
  syncBuiltinESMExports();
  try {
    const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {})).report;
    assert.equal(dryRow.action, 'send', 'dry-run must still plan ordinary handoff when reviews.jsonl throws EACCES');
    assert.deepEqual(dryRow.mail, ['ordinary-eacces']);

    let sends = 0;
    const [liveRow] = (await wake.pass(dir, {}, { send: async () => { sends++; return { queued: true }; } })).report;
    assert.equal(sends, 1, 'live pass must deliver ordinary handoff when reviews.jsonl throws EACCES');
    assert.equal(liveRow.action, 'queued');
    assert.deepEqual(liveRow.mail, ['ordinary-eacces']);
  } finally {
    fs.openSync = origOpenSync;
    syncBuiltinESMExports();
  }
});

test('regression: manual wait with healthy reviews.jsonl and unreadable receipt memory still honors heldJobs and invalid review ledger instead of routing through onlyVerdicts', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-hlth-invmem', via: 'antigravity', conversation: 'conv-hlth-invmem', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-hlth-invmem', via: 'codex', thread: 'thread-hlth-invmem', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const ledgerMode of ['running', 'unknown', 'reviewed', 'invalid']) {
      const { dir, put, cli } = fixture(t);
      const now = Date.now();
      const sha = 'a'.repeat(40);
      const jobId = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, sha]).toLowerCase()).digest('hex');
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
      };
      put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      // Healthy reviews.jsonl, healthy heartbeat, CORRUPT receipt memory!
      put('reviews.jsonl', '');
      put('wake/' + a.route.name + '.service.json', { pid: process.pid, intervalSec: 60, at: now });
      put('wake/' + a.route.name + '.json', '{broken\n');
      if (ledgerMode === 'invalid') {
        put('wake/reviews/' + a.route.name + '.json', '{broken\n');
      } else {
        put('wake/reviews/' + a.route.name + '.json', {
          day: new Date(now).toISOString().slice(0, 10),
          sent: 1,
          items: { [jobId]: { state: ledgerMode, at: now - 1000 } },
        });
      }
      put('handoffs/held-rev.json', { id: 'held-rev', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 5000).toISOString(), goal: 'Held review' });
      put('handoffs/ordinary.json', { id: 'ordinary', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'handoff', createdAt: new Date(now - 4000).toISOString(), goal: 'Ordinary handoff' });

      const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
      assert.match(waitOut, /ordinary/, `${a.label}/${ledgerMode}: ordinary handoff must still reach manual wait`);
      assert.doesNotMatch(waitOut, /held-rev/, `${a.label}/${ledgerMode}: healthy reviews.jsonl + corrupt receipt memory must hold ${ledgerMode} review instead of falling through to onlyVerdicts`);
    }
  }
});

test('regression: acknowledged primary A coexisting with active desk A still persists primary supersession when primary B becomes HEAD', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-coexist-sup', via: 'antigravity', conversation: 'conv-coexist', agents: ['antigravity', 'desk'], directOnly: true }, ns: ['antigravity', 'conv-coexist'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-coexist-sup', via: 'codex', thread: 'thread-coexist', agents: ['codex', 'desk'], directOnly: true }, ns: 'thread-coexist', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = 'a'.repeat(40);
      const shaB = 'b'.repeat(40);
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
      };
      put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      writeFileSync(join(dir, 'wake/reviews/' + a.route.name + '.json'), JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} }));
      const createdPrimary = new Date(now - 20_000).toISOString();
      put('handoffs/pr18-primary-a.json', { id: 'pr18-primary-a', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: createdPrimary, goal: 'PR 18 A on primary' });

      // Pass 1: deliver pr18-primary-a and ACK it.
      await wake.pass(dir, {}, {
        send: async () => ({ queued: true }),
        listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaA }],
      });
      const afterP1 = Date.now();
      await new Promise(r => setTimeout(r, 20));
      const ackPrimary = 'wake-ack-' + createHash('sha256')
        .update(JSON.stringify([a.ns, 'handoff', 'pr18-primary-a', createdPrimary, a.fromAgent, a.reviewer]))
        .digest('hex').slice(0, 16);
      put(`handoffs/${ackPrimary}.json`, { id: ackPrimary, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(Date.now()).toISOString(), goal: 'ACK primary' });

      // Pass 2: active desk A coexists with acknowledged primary A as primary B becomes HEAD!
      if (damaged) put('reviews.jsonl', '{broken\n');
      const createdDesk = new Date(afterP1 + 5).toISOString();
      const tB = Date.now() + 500;
      put('handoffs/pr18-desk-a.json', { id: 'pr18-desk-a', fromAgent: a.fromAgent, toAgent: 'desk', mode: 'review', commitSha: shaA, prNumber: 18, createdAt: createdDesk, goal: 'Active desk A' });
      put('handoffs/pr18-primary-b.json', { id: 'pr18-primary-b', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaB, prNumber: 18, createdAt: new Date(tB).toISOString(), goal: 'PR 18 B on primary' });
      const [p2] = (await wake.pass(dir, {}, {
        send: async () => ({ queued: true }),
        listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaB }],
      })).report;
      const afterP2 = Date.now();
      // Active desk A MUST still deliver (not suppressed by primary B)!
      assert.equal(p2.mail.includes('pr18-desk-a'), true, `${a.label}/damaged=${damaged}: active desk A must NOT be suppressed by primary B`);
      const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
      const ledgerAfterP2 = JSON.parse(readFileSync(join(dir, 'wake/reviews/' + a.route.name + '.json'), 'utf8'));
      assert.equal(ledgerAfterP2.superseded?.[jobA]?.aliases?.[a.reviewer], tB, `${a.label}/damaged=${damaged}: primary A supersession must be persisted even while active desk A coexists`);

      // ACK desk A, remove desk A, then go OFFLINE and inject a late-synced stale primary A created AFTER Pass 2 dispatch (> afterP2) and BEFORE primary B (< tB):
      // sessionAcceptedAt is afterP2, so ONLY persisted primary supersession suppresses pr18-primary-late offline!
      const ackDesk = 'wake-ack-' + createHash('sha256')
        .update(JSON.stringify([a.ns, 'handoff', 'pr18-desk-a', createdDesk, a.fromAgent, 'desk']))
        .digest('hex').slice(0, 16);
      put(`handoffs/${ackDesk}.json`, { id: ackDesk, fromAgent: 'desk', toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(afterP2 + 10).toISOString(), goal: 'ACK desk' });
      rmSync(join(dir, 'handoffs/pr18-desk-a.json'));
      put('handoffs/pr18-primary-late.json', { id: 'pr18-primary-late', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(afterP2 + 100).toISOString(), goal: 'Late-synced stale primary A' });

      const [dryOffline] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => { throw new Error('offline'); } })).report;
      assert.equal(dryOffline.mail.includes('pr18-primary-late'), false, `${a.label}/damaged=${damaged}: persisted primary supersession must suppress late-synced stale primary A offline`);
    }
  }
});

test('regression: mergeSupersededRecord retains prior alias cutoffs across currentSha updates and never narrows legacy wildcard records', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  // Part 1: primary A superseded by primary B, then desk A superseded by desk C -> BOTH primary A and desk A stay suppressed offline!
  const { dir, put } = fixture(t);
  const now = Date.now();
  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);
  const shaC = 'c'.repeat(40);
  const jobA = createHash('sha256').update(JSON.stringify(['codex', 'antigravity', shaA]).toLowerCase()).digest('hex');
  const route = {
    name: 'ag-merge-sup',
    via: 'antigravity',
    conversation: 'conv-merge-sup',
    agents: ['antigravity', 'desk'],
    directOnly: true,
    reviewPool: { reviewer: 'antigravity', maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
  };
  put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
  mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
  const ledgerPath = join(dir, 'wake/reviews/ag-merge-sup.json');
  writeFileSync(ledgerPath, JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} }));
  put('handoffs/pr18-primary-a.json', { id: 'pr18-primary-a', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 30_000).toISOString(), goal: 'Primary A' });
  put('handoffs/pr18-primary-b.json', { id: 'pr18-primary-b', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: shaB, prNumber: 18, createdAt: new Date(now - 20_000).toISOString(), goal: 'Primary B' });

  // Pass 1: primary A superseded by primary B.
  await wake.pass(dir, {}, {
    send: async () => ({ queued: true }),
    listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaB }],
  });

  // Pass 2: desk A superseded by desk C (new currentSha = shaC!).
  put('handoffs/pr18-desk-a.json', { id: 'pr18-desk-a', fromAgent: 'codex', toAgent: 'desk', mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 15_000).toISOString(), goal: 'Desk A' });
  put('handoffs/pr18-desk-c.json', { id: 'pr18-desk-c', fromAgent: 'codex', toAgent: 'desk', mode: 'review', commitSha: shaC, prNumber: 18, createdAt: new Date(now - 5000).toISOString(), goal: 'Desk C' });
  await wake.pass(dir, {}, {
    send: async () => ({ queued: true }),
    listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaC }],
  });

  const ledgerAfterC = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  assert.equal(ledgerAfterC.superseded?.[jobA]?.currentSha, shaC);
  assert.ok(Number.isFinite(ledgerAfterC.superseded?.[jobA]?.aliases?.antigravity), 'primary alias cutoff must survive currentSha update to shaC');
  assert.ok(Number.isFinite(ledgerAfterC.superseded?.[jobA]?.aliases?.desk), 'desk alias cutoff must be recorded on shaC');

  // Offline check: stale primary A MUST still be suppressed!
  const [dryOffline] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => { throw new Error('offline'); } })).report;
  assert.equal(dryOffline.mail.includes('pr18-primary-a'), false, 'stale primary A must remain suppressed offline after desk A -> desk C');
  assert.equal(dryOffline.mail.includes('pr18-desk-a'), false, 'stale desk A must remain suppressed offline');

  // Part 2: Refreshing a legacy wildcard record (no aliases field) must preserve its original cutoff for unrelated aliases
  // while advancing ONLY the observed alias, and clearing one alias must NOT delete coverage for other aliases!
  const legacyCutoff = now - 12_000;
  writeFileSync(ledgerPath, JSON.stringify({
    day: new Date(now).toISOString().slice(0, 10),
    sent: 1,
    items: {},
    superseded: { [jobA]: { pr: 18, currentSha: shaB, at: now - 10_000, supersededByAt: legacyCutoff } },
  }));
  rmSync(join(dir, 'handoffs/pr18-desk-a.json'));
  rmSync(join(dir, 'handoffs/pr18-desk-c.json'));
  const tPrimaryC = now - 2000;
  put('handoffs/pr18-primary-c.json', { id: 'pr18-primary-c', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: shaC, prNumber: 18, createdAt: new Date(tPrimaryC).toISOString(), goal: 'Primary C' });
  await wake.pass(dir, {}, {
    send: async () => ({ queued: true }),
    listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaC }],
  });
  const ledgerAfterLegacyRefresh = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  assert.equal(ledgerAfterLegacyRefresh.superseded?.[jobA]?.defaultSupersededByAt, legacyCutoff, 'refreshing legacy wildcard must preserve original cutoff for unrelated aliases');
  assert.equal(ledgerAfterLegacyRefresh.superseded?.[jobA]?.aliases?.antigravity, tPrimaryC, 'refreshing legacy wildcard must advance cutoff only for the superseded alias');
  // Unrelated desk request created AFTER legacyCutoff (< tPrimaryC) must NOT be falsely suppressed offline!
  put('handoffs/pr18-desk-after-legacy.json', { id: 'pr18-desk-after-legacy', fromAgent: 'codex', toAgent: 'desk', mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 5000).toISOString(), goal: 'Desk after legacy cutoff' });
  const [dryDeskValid] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => { throw new Error('offline'); } })).report;
  assert.equal(dryDeskValid.mail.includes('pr18-desk-after-legacy'), true, 'refreshing legacy wildcard for primary must NOT advance cutoff for unrelated desk alias');
  // Clearing desk via live pass must NOT delete legacy wildcard coverage for stale primary (< legacyCutoff)!
  await wake.pass(dir, {}, {
    send: async () => ({ queued: true }),
    listPrs: async () => { throw new Error('offline'); },
  });
  rmSync(join(dir, 'handoffs/pr18-desk-after-legacy.json'));
  const [dryPrimaryStillSup] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => { throw new Error('offline'); } })).report;
  assert.equal(dryPrimaryStillSup.mail.includes('pr18-primary-a'), false, 'clearing desk alias from legacy wildcard must NOT resurrect stale primary A');
});

test('regression: re-superseded alias with coexisting active alias is not deleted by clearing pass', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  for (const damaged of [false, true]) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const shaA = 'a'.repeat(40);
    const shaB = 'b'.repeat(40);
    const shaC = 'c'.repeat(40);
    const jobA = createHash('sha256').update(JSON.stringify(['codex', 'antigravity', shaA]).toLowerCase()).digest('hex');
    const route = {
      name: 'ag-resup-clear',
      via: 'antigravity',
      conversation: 'conv-resup-clear',
      agents: ['antigravity', 'desk'],
      directOnly: true,
      reviewPool: { reviewer: 'antigravity', maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
    };
    put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    const ledgerPath = join(dir, 'wake/reviews/ag-resup-clear.json');
    // Saved supersession on antigravity at now - 20_000.
    writeFileSync(ledgerPath, JSON.stringify({
      day: new Date(now).toISOString().slice(0, 10),
      sent: 1,
      items: {},
      superseded: { [jobA]: { pr: 18, currentSha: shaB, at: now - 20_000, supersededByAt: now - 20_000, aliases: { antigravity: now - 20_000 } } },
    }));
    if (damaged) put('reviews.jsonl', '{broken\n');

    // Explicit request on antigravity at now - 10_000 (> old cutoff), PLUS still newer HEAD shaC on antigravity at now - 2000,
    // PLUS coexisting active desk A at now - 5000!
    const tNewHead = now - 2000;
    put('handoffs/pr18-primary-a2.json', { id: 'pr18-primary-a2', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 10_000).toISOString(), goal: 'Explicit A2 > old cutoff' });
    put('handoffs/pr18-primary-c.json', { id: 'pr18-primary-c', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: shaC, prNumber: 18, createdAt: new Date(tNewHead).toISOString(), goal: 'Newer HEAD C on primary' });
    put('handoffs/pr18-desk-a.json', { id: 'pr18-desk-a', fromAgent: 'codex', toAgent: 'desk', mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 5000).toISOString(), goal: 'Coexisting active desk A' });

    await wake.pass(dir, {}, {
      send: async () => ({ queued: true }),
      listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaC }],
    });
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    assert.equal(ledger.superseded?.[jobA]?.aliases?.antigravity, tNewHead, `damaged=${damaged}: newly persisted supersession cutoff must NOT be deleted by clearing pass`);
  }
});

test('regression: fully acknowledged group clears reactivated alias cutoff even when another alias gains live supersession', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  for (const damaged of [false, true]) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const shaA = 'a'.repeat(40);
    const shaB = 'b'.repeat(40);
    const shaC = 'c'.repeat(40);
    const jobA = createHash('sha256').update(JSON.stringify(['codex', 'antigravity', shaA]).toLowerCase()).digest('hex');
    const route = {
      name: 'ag-ack-both',
      via: 'antigravity',
      conversation: 'conv-ack-both',
      agents: ['antigravity', 'desk'],
      directOnly: true,
      reviewPool: { reviewer: 'antigravity', maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
    };
    put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    const ledgerPath = join(dir, 'wake/reviews/ag-ack-both.json');
    // Both antigravity and desk have old cutoffs at now - 20_000.
    writeFileSync(ledgerPath, JSON.stringify({
      day: new Date(now).toISOString().slice(0, 10),
      sent: 1,
      items: {},
      superseded: { [jobA]: { pr: 18, currentSha: shaB, at: now - 20_000, supersededByAt: now - 20_000, aliases: { antigravity: now - 20_000, desk: now - 20_000 } } },
    }));
    if (damaged) put('reviews.jsonl', '{broken\n');

    // Both primary A (old, superseded by primary C) and desk A (reactivated at now - 10_000 > old desk cutoff!) are acknowledged!
    const createdPrimary = new Date(now - 25_000).toISOString();
    const createdDesk = new Date(now - 10_000).toISOString();
    const ackPrimary = 'wake-ack-' + createHash('sha256').update(JSON.stringify([['antigravity', 'conv-ack-both'], 'handoff', 'pr18-primary-a', createdPrimary, 'codex', 'antigravity'])).digest('hex').slice(0, 16);
    const ackDesk = 'wake-ack-' + createHash('sha256').update(JSON.stringify([['antigravity', 'conv-ack-both'], 'handoff', 'pr18-desk-a', createdDesk, 'codex', 'desk'])).digest('hex').slice(0, 16);
    put('handoffs/pr18-primary-a.json', { id: 'pr18-primary-a', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: shaA, prNumber: 18, createdAt: createdPrimary, goal: 'Primary A' });
    put('handoffs/pr18-desk-a.json', { id: 'pr18-desk-a', fromAgent: 'codex', toAgent: 'desk', mode: 'review', commitSha: shaA, prNumber: 18, createdAt: createdDesk, goal: 'Reactivated Desk A' });
    put(`handoffs/${ackPrimary}.json`, { id: ackPrimary, fromAgent: 'antigravity', toAgent: 'codex', mode: 'ack', createdAt: new Date(now - 5000).toISOString(), goal: 'ACK primary' });
    put(`handoffs/${ackDesk}.json`, { id: ackDesk, fromAgent: 'desk', toAgent: 'codex', mode: 'ack', createdAt: new Date(now - 5000).toISOString(), goal: 'ACK desk' });
    const tPrimaryC = now - 2000;
    put('handoffs/pr18-primary-c.json', { id: 'pr18-primary-c', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: shaC, prNumber: 18, createdAt: new Date(tPrimaryC).toISOString(), goal: 'Primary C' });

    await wake.pass(dir, {}, {
      send: async () => ({ queued: true }),
      listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaC }],
    });
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    assert.equal(ledger.superseded?.[jobA]?.aliases?.antigravity, tPrimaryC, `damaged=${damaged}: primary live supersession must be persisted`);
    assert.equal(ledger.superseded?.[jobA]?.aliases?.desk, undefined, `damaged=${damaged}: reactivated desk alias cutoff must be cleared even when primary gains live supersession`);
  }
});

test('regression: manual wait with corrupt receipt memory still honors session-scoped limitFallbackAccepted from readable review ledger on healthy and damaged logs', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-corrmem-cov', via: 'antigravity', conversation: 'conv-corrmem-cov', agents: ['antigravity'], directOnly: true }, session: 'antigravity:conv-corrmem-cov', reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-corrmem-cov', via: 'codex', thread: 'thread-corrmem-cov', agents: ['codex'], directOnly: true }, session: 'codex:thread-corrmem-cov', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put, cli } = fixture(t);
      const now = Date.now();
      const sha = damaged ? 'd'.repeat(40) : 'e'.repeat(40);
      const jobId = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, sha]).toLowerCase()).digest('hex');
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
      };
      put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('reviews.jsonl', damaged ? '{broken\n' : '');
      put('wake/' + a.route.name + '.service.json', { pid: process.pid, intervalSec: 60, at: now });
      // Corrupt receipt memory, READABLE review ledger with session-scoped limitFallbackAccepted at now - 5000!
      put('wake/' + a.route.name + '.json', '{broken\n');
      put('wake/reviews/' + a.route.name + '.json', {
        day: new Date(now).toISOString().slice(0, 10),
        sent: 1,
        items: {},
        limitFallbackAccepted: { [jobId]: { sessions: { [a.session]: now - 5000 } } },
      });
      // Covered sibling (created at now - 10_000 <= now - 5000) MUST NOT reappear in manual wait!
      put('handoffs/covered-sib.json', { id: 'covered-sib', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 10_000).toISOString(), goal: 'Already covered sibling' });
      put('handoffs/ordinary.json', { id: 'ordinary', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'handoff', createdAt: new Date(now - 4000).toISOString(), goal: 'Ordinary handoff' });

      const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
      assert.match(waitOut, /ordinary/, `${a.label}/damaged=${damaged}: ordinary work must reach manual wait`);
      assert.doesNotMatch(waitOut, /covered-sib/, `${a.label}/damaged=${damaged}: corrupt receipt memory must still honor session-scoped limitFallbackAccepted from readable review ledger`);
    }
  }
});

test('regression: acknowledged reactivated alias clears saved cutoff even when every remaining active alias is superseded on healthy and damaged logs', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  for (const damaged of [false, true]) {
    for (const supMode of ['live', 'saved']) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = 'a'.repeat(40);
      const shaB = 'b'.repeat(40);
      const shaC = 'c'.repeat(40);
      const jobA = createHash('sha256').update(JSON.stringify(['codex', 'antigravity', shaA]).toLowerCase()).digest('hex');
      const route = {
        name: 'ag-empty-rem-clear',
        via: 'antigravity',
        conversation: 'conv-empty-rem-clear',
        agents: ['antigravity', 'desk'],
        directOnly: true,
        reviewPool: { reviewer: 'antigravity', maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
      };
      put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      const ledgerPath = join(dir, 'wake/reviews/ag-empty-rem-clear.json');
      const oldCutoffDesk = now - 12_000;
      const oldCutoffPrimary = now - 6000;
      writeFileSync(ledgerPath, JSON.stringify({
        day: new Date(now).toISOString().slice(0, 10),
        sent: 1,
        items: {},
        superseded: { [jobA]: { pr: 18, currentSha: shaB, at: oldCutoffPrimary, supersededByAt: oldCutoffPrimary, aliases: { antigravity: oldCutoffPrimary, desk: oldCutoffDesk } } },
      }));
      if (damaged) put('reviews.jsonl', '{broken\n');

      // Reactivated desk A is acknowledged at now - 9000 (through = now - 9000);
      // active primary A arrives at now - 8000 (>= through, so hasActive=true!) and is superseded (so remaining.length === 0!).
      const createdDesk = new Date(now - 10_000).toISOString();
      const ackDesk = 'wake-ack-' + createHash('sha256').update(JSON.stringify([['antigravity', 'conv-empty-rem-clear'], 'handoff', 'pr18-desk-a', createdDesk, 'codex', 'desk'])).digest('hex').slice(0, 16);
      put('handoffs/pr18-desk-a.json', { id: 'pr18-desk-a', fromAgent: 'codex', toAgent: 'desk', mode: 'review', commitSha: shaA, prNumber: 18, createdAt: createdDesk, goal: 'Acknowledged reactivated desk A' });
      put(`handoffs/${ackDesk}.json`, { id: ackDesk, fromAgent: 'desk', toAgent: 'codex', mode: 'ack', createdAt: new Date(now - 9000).toISOString(), goal: 'ACK desk A' });
      put('handoffs/pr18-primary-a.json', { id: 'pr18-primary-a', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 8000).toISOString(), goal: 'Active superseded primary A' });
      const tPrimaryC = now - 2000;
      if (supMode === 'live') {
        put('handoffs/pr18-primary-c.json', { id: 'pr18-primary-c', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: shaC, prNumber: 18, createdAt: new Date(tPrimaryC).toISOString(), goal: 'Newer HEAD C on primary' });
      }

      await wake.pass(dir, {}, {
        send: async () => ({ queued: true }),
        listPrs: supMode === 'live'
          ? async () => [{ number: 18, state: 'OPEN', headRefOid: shaC }]
          : async () => { throw new Error('offline'); },
      });

      const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
      assert.equal(ledger.superseded?.[jobA]?.aliases?.desk, undefined, `damaged=${damaged}/${supMode}: acknowledged reactivated desk cutoff must be cleared even when remaining active aliases are all superseded`);
      assert.equal(ledger.superseded?.[jobA]?.aliases?.antigravity, supMode === 'live' ? tPrimaryC : oldCutoffPrimary, `damaged=${damaged}/${supMode}: primary supersession cutoff must remain intact`);

      // Once pr18-desk-a expires/disappears, a subsequent offline plain follow-up on desk MUST NOT be suppressed!
      rmSync(join(dir, 'handoffs/pr18-desk-a.json'));
      put('handoffs/desk-plain-fu.json', { id: 'desk-plain-fu', fromAgent: 'codex', toAgent: 'desk', mode: 'review', commitSha: shaA, createdAt: new Date(now - 1000).toISOString(), goal: 'Offline plain follow-up for desk' });
      const [dryOffline] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => { throw new Error('offline'); } })).report;
      assert.equal(dryOffline.mail.includes('desk-plain-fu'), true, `damaged=${damaged}/${supMode}: subsequent offline plain follow-up on desk must not be suppressed`);
    }
  }
});

test('regression: older live supersession never lowers a legacy wildcard cutoff below defaultSupersededByAt', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  for (const damaged of [false, true]) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const shaA = 'a'.repeat(40);
    const shaC = 'c'.repeat(40);
    const jobA = createHash('sha256').update(JSON.stringify(['codex', 'antigravity', shaA]).toLowerCase()).digest('hex');
    const route = {
      name: 'ag-legacy-floor',
      via: 'antigravity',
      conversation: 'conv-legacy-floor',
      agents: ['antigravity', 'desk'],
      directOnly: true,
      reviewPool: { reviewer: 'antigravity', maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
    };
    put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    const ledgerPath = join(dir, 'wake/reviews/ag-legacy-floor.json');
    const legacyCutoff = now - 5000;
    const olderLiveHeadTs = now - 15_000;
    // Legacy wildcard record (no aliases field) with newer cutoff = now - 5000.
    writeFileSync(ledgerPath, JSON.stringify({
      day: new Date(now).toISOString().slice(0, 10),
      sent: 1,
      items: {},
      superseded: { [jobA]: { pr: 18, currentSha: shaC, at: legacyCutoff, supersededByAt: legacyCutoff } },
    }));
    if (damaged) put('reviews.jsonl', '{broken\n');

    // Older live supersession (shaC created at now - 15_000 < legacyCutoff) observed on antigravity!
    put('handoffs/pr18-primary-a.json', { id: 'pr18-primary-a', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 20_000).toISOString(), goal: 'Older primary A' });
    put('handoffs/pr18-primary-c.json', { id: 'pr18-primary-c', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: shaC, prNumber: 18, createdAt: new Date(olderLiveHeadTs).toISOString(), goal: 'Older live HEAD C' });

    await wake.pass(dir, {}, {
      send: async () => ({ queued: true }),
      listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaC }],
    });

    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    assert.equal(ledger.superseded?.[jobA]?.defaultSupersededByAt, legacyCutoff, `damaged=${damaged}: defaultSupersededByAt must retain legacyCutoff`);
    assert.equal(ledger.superseded?.[jobA]?.aliases?.antigravity, legacyCutoff, `damaged=${damaged}: older live supersession must never lower alias cutoff below legacyCutoff`);

    // Offline check: stale request predating original wildcard cutoff (now - 10_000 < legacyCutoff, though > olderLiveHeadTs) MUST stay suppressed!
    rmSync(join(dir, 'handoffs/pr18-primary-c.json'));
    put('handoffs/pr18-primary-stale.json', { id: 'pr18-primary-stale', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 10_000).toISOString(), goal: 'Stale request predating legacy wildcard cutoff' });
    const [dryOffline] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => { throw new Error('offline'); } })).report;
    assert.equal(dryOffline.mail.includes('pr18-primary-stale'), false, `damaged=${damaged}: stale request predating original wildcard cutoff must remain suppressed offline`);
  }
});

test('regression: manual wait with corrupt receipt memory marks fallback review handoffs awaitingReceipt so unrelated recipient activity never suppresses uncovered follow-ups', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-corrmem-act', via: 'antigravity', conversation: 'conv-corrmem-act', agents: ['antigravity'], directOnly: true }, session: 'antigravity:conv-corrmem-act', reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-corrmem-act', via: 'codex', thread: 'thread-corrmem-act', agents: ['codex'], directOnly: true }, session: 'codex:thread-corrmem-act', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      for (const branch of ['coveredFollowup', 'uncoveredFresh']) {
        const { dir, put, cli } = fixture(t);
        const now = Date.now();
        const sha = branch === 'coveredFollowup' ? 'a'.repeat(40) : 'b'.repeat(40);
        const jobId = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, sha]).toLowerCase()).digest('hex');
        const route = {
          ...a.route,
          reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
        };
        put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
        mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
        put('reviews.jsonl', damaged ? '{broken\n' : '');
        put('wake/' + a.route.name + '.service.json', { pid: process.pid, intervalSec: 60, at: now });
        // Corrupt receipt memory, READABLE review ledger!
        put('wake/' + a.route.name + '.json', '{broken\n');
        put('wake/reviews/' + a.route.name + '.json', {
          day: new Date(now).toISOString().slice(0, 10),
          sent: 1,
          items: {},
          ...(branch === 'coveredFollowup'
            ? { limitFallbackAccepted: { [jobId]: { sessions: { [a.session]: now - 10_000 } } } }
            : {}),
        });
        if (branch === 'coveredFollowup') {
          put('handoffs/covered-old.json', { id: 'covered-old', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 15_000).toISOString(), goal: 'Already covered review' });
          put('handoffs/uncovered-fu.json', { id: 'uncovered-fu', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 5000).toISOString(), goal: 'Uncovered follow-up' });
        } else {
          put('handoffs/fresh-rev.json', { id: 'fresh-rev', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 5000).toISOString(), goal: 'Fresh review' });
        }
        // Unrelated recipient activity AFTER the follow-up/fresh review!
        put('events.jsonl', JSON.stringify({ type: 'claim_acquired', agent: a.reviewer, ts: new Date(now - 1000).toISOString() }) + '\n');

        const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
        if (branch === 'coveredFollowup') {
          assert.match(waitOut, /uncovered-fu/, `${a.label}/damaged=${damaged}/${branch}: unrelated activity must NOT suppress uncovered follow-up when receipt memory is corrupt`);
          assert.doesNotMatch(waitOut, /covered-old/, `${a.label}/damaged=${damaged}/${branch}: already covered review must stay suppressed`);
        } else {
          assert.match(waitOut, /fresh-rev/, `${a.label}/damaged=${damaged}/${branch}: unrelated activity must NOT suppress fresh review on receipt route when receipt memory is corrupt`);
        }
      }
    }
  }
});

test('regression: manual wait with corrupt receipt memory still honors valid board ACKs and surfaces newer same-SHA follow-up on healthy and damaged logs', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-corrmem-ack', via: 'antigravity', conversation: 'conv-corrmem-ack', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-corrmem-ack'], session: 'antigravity:conv-corrmem-ack', reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-corrmem-ack', via: 'codex', thread: 'thread-corrmem-ack', agents: ['codex'], directOnly: true }, ns: 'thread-corrmem-ack', session: 'codex:thread-corrmem-ack', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      for (const withLimitLedger of [false, true]) {
        const { dir, put, cli } = fixture(t);
        const now = Date.now();
        const sha = withLimitLedger ? 'c'.repeat(40) : 'd'.repeat(40);
        const jobId = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, sha]).toLowerCase()).digest('hex');
        const route = {
          ...a.route,
          reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
        };
        put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
        mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
        put('reviews.jsonl', damaged ? '{broken\n' : '');
        put('wake/' + a.route.name + '.service.json', { pid: process.pid, intervalSec: 60, at: now });
        // Corrupt receipt memory, READABLE review ledger!
        put('wake/' + a.route.name + '.json', '{broken\n');
        put('wake/reviews/' + a.route.name + '.json', {
          day: new Date(now).toISOString().slice(0, 10),
          sent: 1,
          items: {},
          ...(withLimitLedger
            ? { limitFallbackAccepted: { [jobId]: { sessions: { [a.session]: now - 25_000 } } } }
            : {}),
        });

        const createdOrig = new Date(now - 30_000).toISOString();
        const ackOrig = 'wake-ack-' + createHash('sha256')
          .update(JSON.stringify([a.ns, 'handoff', 'ack-orig', createdOrig, a.fromAgent, a.reviewer]))
          .digest('hex').slice(0, 16);
        put('handoffs/ack-orig.json', { id: 'ack-orig', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: createdOrig, goal: 'Already acknowledged review' });
        put(`handoffs/${ackOrig}.json`, { id: ackOrig, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(now - 10_000).toISOString(), goal: 'Received ack-orig' });
        // With limitFallbackAccepted (-25s), a follow-up at -20s (between dispatch and late ACK -10s) must survive;
        // without limitFallbackAccepted or local memory, a post-ACK follow-up (-5s > -10s) must survive (while pre-ACK duplicates stay suppressed).
        const followupAge = withLimitLedger ? 20_000 : 5000;
        put('handoffs/ack-followup.json', { id: 'ack-followup', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - followupAge).toISOString(), goal: 'Newer same-SHA follow-up' });
        put('events.jsonl', JSON.stringify({ type: 'claim_acquired', agent: a.reviewer, ts: new Date(now - 1000).toISOString() }) + '\n');

        const waitWithFollowup = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
        assert.match(waitWithFollowup, /ack-followup/, `${a.label}/damaged=${damaged}/limit=${withLimitLedger}: manual wait must surface newer same-SHA follow-up instead of hiding it behind ACKed original`);
        assert.doesNotMatch(waitWithFollowup, /ack-orig/, `${a.label}/damaged=${damaged}/limit=${withLimitLedger}: manual wait must NOT return acknowledged original when valid board ACK exists`);

        // Removing the follow-up leaves only acknowledged ack-orig -> manual wait must return nothing!
        rmSync(join(dir, 'handoffs/ack-followup.json'));
        const waitOnlyAcked = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
        assert.doesNotMatch(waitOnlyAcked, /ack-orig/, `${a.label}/damaged=${damaged}/limit=${withLimitLedger}: acknowledged review alone must not be returned when receipt memory is corrupt`);
      }
    }
  }
});

test('regression: plain-only alias does not default to timestamp zero or get suppressed by an expired or older HEAD handoff when another alias supplies PR scope', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  for (const damaged of [false, true]) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const shaA = 'a'.repeat(40);
    const shaB = 'b'.repeat(40);
    const jobA = createHash('sha256').update(JSON.stringify(['codex', 'antigravity', shaA]).toLowerCase()).digest('hex');
    const route = {
      name: 'ag-plain-alias',
      via: 'antigravity',
      conversation: 'conv-plain-alias',
      agents: ['antigravity', 'desk'],
      directOnly: true,
      reviewPool: { reviewer: 'antigravity', maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
    };
    put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    const ledgerPath = join(dir, 'wake/reviews/ag-plain-alias.json');
    writeFileSync(ledgerPath, JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} }));
    if (damaged) put('reviews.jsonl', '{broken\n');

    // Primary alias supplies PR #18 scope; desk has ONLY a fresh plain request (no prNumber)!
    put('handoffs/pr18-primary-a.json', { id: 'pr18-primary-a', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 30_000).toISOString(), goal: 'Primary PR 18 A' });
    put('handoffs/pr18-primary-b.json', { id: 'pr18-primary-b', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: shaB, prNumber: 18, createdAt: new Date(now - 10_000).toISOString(), goal: 'Primary PR 18 B' });
    put('handoffs/desk-plain-a.json', { id: 'desk-plain-a', fromAgent: 'codex', toAgent: 'desk', mode: 'review', commitSha: shaA, createdAt: new Date(now - 5000).toISOString(), goal: 'Fresh plain desk request' });
    // Both an EXPIRED HEAD handoff (-48h) and an OLDER unexpired HEAD handoff (-20s < -5s) on desk!
    put('handoffs/pr18-desk-b-expired.json', { id: 'pr18-desk-b-expired', fromAgent: 'codex', toAgent: 'desk', mode: 'review', commitSha: shaB, prNumber: 18, createdAt: new Date(now - 48 * 3600_000).toISOString(), goal: 'Expired desk HEAD B' });
    put('handoffs/pr18-desk-b-older.json', { id: 'pr18-desk-b-older', fromAgent: 'codex', toAgent: 'desk', mode: 'review', commitSha: shaB, prNumber: 18, createdAt: new Date(now - 20_000).toISOString(), goal: 'Older desk HEAD B' });

    const [p1] = (await wake.pass(dir, {}, {
      send: async () => ({ queued: true }),
      listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaB }],
    })).report;
    const afterP1 = Date.now();
    assert.equal(p1.mail.includes('desk-plain-a'), true, `damaged=${damaged}: fresh plain desk request must NOT be suppressed by expired or older HEAD handoffs`);
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    assert.equal(ledger.superseded?.[jobA]?.aliases?.desk, undefined, `damaged=${damaged}: expired or older HEAD handoff must NOT persist supersession for plain-only desk alias`);

    // Offline follow-up on desk must also remain unsuppressed!
    await new Promise(r => setTimeout(r, 15));
    const createdDesk = new Date(now - 5000).toISOString();
    const ackDesk = 'wake-ack-' + createHash('sha256').update(JSON.stringify([['antigravity', 'conv-plain-alias'], 'handoff', 'desk-plain-a', createdDesk, 'codex', 'desk'])).digest('hex').slice(0, 16);
    put(`handoffs/${ackDesk}.json`, { id: ackDesk, fromAgent: 'desk', toAgent: 'codex', mode: 'ack', createdAt: new Date(Date.now()).toISOString(), goal: 'ACK desk-plain-a' });
    put('handoffs/desk-plain-a2.json', { id: 'desk-plain-a2', fromAgent: 'codex', toAgent: 'desk', mode: 'review', commitSha: shaA, createdAt: new Date(afterP1 + 5).toISOString(), goal: 'Follow-up plain desk request' });
    const [dryOffline] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => { throw new Error('offline'); } })).report;
    assert.equal(dryOffline.mail.includes('desk-plain-a2'), true, `damaged=${damaged}: offline follow-up on desk must not be suppressed`);
  }
});

test('regression: mergeSupersededRecord handles valid aliases constructor and __proto__ without prototype pollution or null cutoffs', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  for (const damaged of [false, true]) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const shaA = 'a'.repeat(40);
    const shaB = 'b'.repeat(40);
    const shaC = 'c'.repeat(40);
    const jobA = createHash('sha256').update(JSON.stringify(['codex', 'antigravity', shaA]).toLowerCase()).digest('hex');
    const route = {
      name: 'ag-proto-alias',
      via: 'antigravity',
      conversation: 'conv-proto-alias',
      agents: ['antigravity', 'constructor', '__proto__'],
      directOnly: true,
      reviewPool: { reviewer: 'antigravity', maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
    };
    put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    const ledgerPath = join(dir, 'wake/reviews/ag-proto-alias.json');
    writeFileSync(ledgerPath, JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} }));
    if (damaged) put('reviews.jsonl', '{broken\n');

    const tCtorB = now - 10_000;
    const tProtoB = now - 8000;
    put('handoffs/pr18-ctor-a.json', { id: 'pr18-ctor-a', fromAgent: 'codex', toAgent: 'constructor', mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 30_000).toISOString(), goal: 'Constructor A' });
    put('handoffs/pr18-ctor-b.json', { id: 'pr18-ctor-b', fromAgent: 'codex', toAgent: 'constructor', mode: 'review', commitSha: shaB, prNumber: 18, createdAt: new Date(tCtorB).toISOString(), goal: 'Constructor B' });
    put('handoffs/pr18-proto-a.json', { id: 'pr18-proto-a', fromAgent: 'codex', toAgent: '__proto__', mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 30_000).toISOString(), goal: 'Proto A' });
    put('handoffs/pr18-proto-b.json', { id: 'pr18-proto-b', fromAgent: 'codex', toAgent: '__proto__', mode: 'review', commitSha: shaB, prNumber: 18, createdAt: new Date(tProtoB).toISOString(), goal: 'Proto B' });

    await wake.pass(dir, {}, {
      send: async () => ({ queued: true }),
      listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaB }],
    });

    const ledger1 = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    const aliases1 = ledger1.superseded?.[jobA]?.aliases;
    assert.ok(aliases1 && Object.hasOwn(aliases1, 'constructor'), `damaged=${damaged}: constructor alias must be persisted as own property`);
    assert.equal(aliases1.constructor, tCtorB, `damaged=${damaged}: constructor cutoff must equal tCtorB (not null/NaN)`);
    assert.ok(Object.hasOwn(aliases1, '__proto__'), `damaged=${damaged}: __proto__ alias must be persisted as own property`);
    assert.equal(aliases1['__proto__'], tProtoB, `damaged=${damaged}: __proto__ cutoff must equal tProtoB`);

    // Offline check: NEITHER stale constructor nor stale __proto__ request may replay offline!
    const [dryOffline] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => { throw new Error('offline'); } })).report;
    assert.equal(dryOffline.mail.includes('pr18-ctor-a'), false, `damaged=${damaged}: stale constructor request must stay suppressed offline`);
    assert.equal(dryOffline.mail.includes('pr18-proto-a'), false, `damaged=${damaged}: stale __proto__ request must stay suppressed offline`);

    // Merging a newer shaC supersession must advance both constructor and __proto__ cleanly!
    const tCtorC = now - 2000;
    const tProtoC = now - 1000;
    put('handoffs/pr18-ctor-c.json', { id: 'pr18-ctor-c', fromAgent: 'codex', toAgent: 'constructor', mode: 'review', commitSha: shaC, prNumber: 18, createdAt: new Date(tCtorC).toISOString(), goal: 'Constructor C' });
    put('handoffs/pr18-proto-c.json', { id: 'pr18-proto-c', fromAgent: 'codex', toAgent: '__proto__', mode: 'review', commitSha: shaC, prNumber: 18, createdAt: new Date(tProtoC).toISOString(), goal: 'Proto C' });
    await wake.pass(dir, {}, {
      send: async () => ({ queued: true }),
      listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaC }],
    });
    const ledger2 = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    assert.equal(ledger2.superseded?.[jobA]?.aliases?.constructor, tCtorC);
    assert.equal(ledger2.superseded?.[jobA]?.aliases?.['__proto__'], tProtoC);
  }
});

test('regression: relayed reviews with author mismatch honor confirmedDispatch and awaitingReceipt in manual wait with corrupt receipt memory', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-relay-mm', via: 'antigravity', conversation: 'conv-relay-mm', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-relay-mm'], reviewer: 'antigravity' },
    { label: 'codex', route: { name: 'cx-relay-mm', via: 'codex', thread: 'thread-relay-mm', agents: ['codex'], directOnly: true }, ns: 'thread-relay-mm', reviewer: 'codex' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      for (const corruptMem of [true, false]) {
        const { dir, put, cli } = fixture(t);
        const now = Date.now();
        const sha = 'a'.repeat(40);
        const route = {
          ...a.route,
          reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
        };
        put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
        mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
        put('reviews.jsonl', damaged ? '{broken\n' : '');
        put('wake/' + a.route.name + '.service.json', { pid: process.pid, intervalSec: 60, at: now });
        if (corruptMem) put('wake/' + a.route.name + '.json', '{broken\n');
        put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 0, items: {} });

        // Relayed reviews: fromAgent='relay-bot' differs from declared --author alice -> mismatch === true!
        const createdOrig = new Date(now - 30_000).toISOString();
        const ackOrig = 'wake-ack-' + createHash('sha256')
          .update(JSON.stringify([a.ns, 'handoff', 'relay-orig', createdOrig, 'relay-bot', a.reviewer]))
          .digest('hex').slice(0, 16);
        put('handoffs/relay-orig.json', { id: 'relay-orig', fromAgent: 'relay-bot', toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: createdOrig, goal: 'Relayed review --author alice' });
        put(`handoffs/${ackOrig}.json`, { id: ackOrig, fromAgent: a.reviewer, toAgent: 'relay-bot', mode: 'ack', createdAt: new Date(now - 10_000).toISOString(), goal: 'Received relay-orig' });
        put('handoffs/relay-fu.json', { id: 'relay-fu', fromAgent: 'relay-bot', toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 15_000).toISOString(), goal: 'Relayed follow-up --author alice' });
        // Unrelated recipient activity after relay-fu!
        put('events.jsonl', JSON.stringify({ type: 'claim_acquired', agent: a.reviewer, ts: new Date(now - 1000).toISOString() }) + '\n');

        const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
        assert.match(waitOut, /relay-fu/, `${a.label}/damaged=${damaged}/corrupt=${corruptMem}: manual wait must surface unacknowledged relayed follow-up despite unrelated activity`);
        assert.doesNotMatch(waitOut, /relay-orig/, `${a.label}/damaged=${damaged}/corrupt=${corruptMem}: manual wait must NOT replay acknowledged relayed original`);

        rmSync(join(dir, 'handoffs/relay-fu.json'));
        const waitOnlyAck = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
        assert.doesNotMatch(waitOnlyAck, /relay-orig/, `${a.label}/damaged=${damaged}/corrupt=${corruptMem}: acknowledged relayed review alone must stay suppressed`);
      }
    }
  }
});

test('regression: receipt routes without a reviewPool honor live board ACKs and awaitingReceipt in manual wait on healthy and damaged logs', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-nopool-wait', via: 'antigravity', conversation: 'conv-nopool-wait', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-nopool-wait'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-nopool-wait', via: 'codex', thread: 'thread-nopool-wait', agents: ['codex'], directOnly: true }, ns: 'thread-nopool-wait', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      for (const corruptMem of [true, false]) {
        const { dir, put, cli } = fixture(t);
        const now = Date.now();
        const sha = 'b'.repeat(40);
        // NO reviewPool on this receipt route!
        put('wake.json', JSON.stringify({ targets: [a.route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
        put('reviews.jsonl', damaged ? '{broken\n' : '');
        if (corruptMem) {
          mkdirSync(join(dir, 'wake'), { recursive: true });
          put('wake/' + a.route.name + '.json', '{broken\n');
        }

        const createdOrig = new Date(now - 30_000).toISOString();
        const ackOrig = 'wake-ack-' + createHash('sha256')
          .update(JSON.stringify([a.ns, 'handoff', 'nopool-orig', createdOrig, a.fromAgent, a.reviewer]))
          .digest('hex').slice(0, 16);
        put('handoffs/nopool-orig.json', { id: 'nopool-orig', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: createdOrig, goal: 'Acknowledged non-pool review' });
        put(`handoffs/${ackOrig}.json`, { id: ackOrig, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(now - 10_000).toISOString(), goal: 'Received nopool-orig' });
        put('handoffs/nopool-fu.json', { id: 'nopool-fu', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 5000).toISOString(), goal: 'Unacknowledged non-pool follow-up' });
        // Unrelated recipient activity after nopool-fu!
        put('events.jsonl', JSON.stringify({ type: 'claim_acquired', agent: a.reviewer, ts: new Date(now - 1000).toISOString() }) + '\n');

        const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
        assert.match(waitOut, /nopool-fu/, `${a.label}/damaged=${damaged}/corrupt=${corruptMem}: non-pool receipt route must surface follow-up despite unrelated activity`);
        assert.doesNotMatch(waitOut, /nopool-orig/, `${a.label}/damaged=${damaged}/corrupt=${corruptMem}: non-pool receipt route must NOT replay acknowledged original`);

        rmSync(join(dir, 'handoffs/nopool-fu.json'));
        const waitOnlyAck = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
        assert.doesNotMatch(waitOnlyAck, /nopool-orig/, `${a.label}/damaged=${damaged}/corrupt=${corruptMem}: acknowledged non-pool review alone must not replay`);
      }
    }
  }
});

test('regression: missing or empty receipt memory preserves follow-up created between session dispatch and late ACK across wait, dry-run, and live delivery', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-empty-mem', via: 'antigravity', conversation: 'conv-empty-mem', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-empty-mem'], session: 'antigravity:conv-empty-mem', reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-empty-mem', via: 'codex', thread: 'thread-empty-mem', agents: ['codex'], directOnly: true }, ns: 'thread-empty-mem', session: 'codex:thread-empty-mem', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put, cli } = fixture(t);
      const now = Date.now();
      const sha = damaged ? 'c'.repeat(40) : 'd'.repeat(40);
      const jobId = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, sha]).toLowerCase()).digest('hex');
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
      };
      put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('reviews.jsonl', damaged ? '{broken\n' : '');
      put('wake/' + a.route.name + '.service.json', { pid: process.pid, intervalSec: 60, at: now });
      // Missing/empty receipt memory (no wake/<name>.json!), while review ledger records dispatch at now - 25_000!
      put('wake/reviews/' + a.route.name + '.json', {
        day: new Date(now).toISOString().slice(0, 10),
        sent: 1,
        items: {},
        limitFallbackAccepted: { [jobId]: { sessions: { [a.session]: now - 25_000 } } },
      });

      const createdOrig = new Date(now - 30_000).toISOString();
      const ackOrig = 'wake-ack-' + createHash('sha256')
        .update(JSON.stringify([a.ns, 'handoff', 'empty-orig', createdOrig, a.fromAgent, a.reviewer]))
        .digest('hex').slice(0, 16);
      put('handoffs/empty-orig.json', { id: 'empty-orig', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: createdOrig, goal: 'Original dispatched at -25s' });
      put('handoffs/empty-pre.json', { id: 'empty-pre', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 28_000).toISOString(), goal: 'Pre-dispatch sibling at -28s' });
      // Follow-up created BETWEEN dispatch (-25s) and late ACK (-10s)!
      put('handoffs/empty-fu.json', { id: 'empty-fu', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 20_000).toISOString(), goal: 'Follow-up between dispatch and late ACK' });
      put(`handoffs/${ackOrig}.json`, { id: ackOrig, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(now - 10_000).toISOString(), goal: 'Late ACK at -10s' });

      const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
      assert.match(waitOut, /empty-fu/, `${a.label}/damaged=${damaged}: manual wait must keep follow-up created between dispatch and late ACK`);
      assert.doesNotMatch(waitOut, /empty-orig|empty-pre/, `${a.label}/damaged=${damaged}: manual wait must suppress original and pre-dispatch sibling`);

      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {})).report;
      assert.equal(dryRow.action, 'send', `${a.label}/damaged=${damaged}: dry-run must plan empty-fu`);
      assert.deepEqual(dryRow.mail, ['empty-fu']);

      let poolLaunches = 0;
      const [liveRow] = (await wake.pass(dir, {}, {
        send: async () => ({ queued: true }),
        session: async () => { poolLaunches++; return JSON.stringify({ sha, verdict: 'approve', summary: 'dup' }); },
      })).report;
      assert.equal(poolLaunches, 0);
      assert.equal(liveRow.action, 'queued', `${a.label}/damaged=${damaged}: live delivery must deliver empty-fu`);
      assert.deepEqual(liveRow.mail, ['empty-fu']);
    }
  }
});

test('regression: unrelated earlier acknowledged PR sharing the same commit SHA does not invalidate active PR supersession on healthy and damaged logs', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-pr17-pr18', via: 'antigravity', conversation: 'conv-pr17-pr18', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-pr17-pr18'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-pr17-pr18', via: 'codex', thread: 'thread-pr17-pr18', agents: ['codex'], directOnly: true }, ns: 'thread-pr17-pr18', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = 'a'.repeat(40);
      const shaB = 'b'.repeat(40);
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
      };
      put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('reviews.jsonl', damaged ? '{broken\n' : '');
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });

      // Earlier PR #17 shared shaA and was already acknowledged!
      const createdPr17 = new Date(now - 40_000).toISOString();
      const ackPr17 = 'wake-ack-' + createHash('sha256')
        .update(JSON.stringify([a.ns, 'handoff', 'pr17-old', createdPr17, a.fromAgent, a.reviewer]))
        .digest('hex').slice(0, 16);
      put('handoffs/pr17-old.json', { id: 'pr17-old', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 17, createdAt: createdPr17, goal: 'Earlier acknowledged PR 17 sharing shaA' });
      put(`handoffs/${ackPr17}.json`, { id: ackPr17, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(now - 35_000).toISOString(), goal: 'ACK pr17-old' });

      // Active PR #18 has stale shaA AND newer HEAD shaB!
      put('handoffs/pr18-old.json', { id: 'pr18-old', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 20_000).toISOString(), goal: 'Stale PR 18 shaA' });
      put('handoffs/pr18-new.json', { id: 'pr18-new', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaB, prNumber: 18, createdAt: new Date(now - 5000).toISOString(), goal: 'Current PR 18 shaB' });

      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {
        listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaB }],
      })).report;
      assert.deepEqual(dryRow.mail, ['pr18-new'], `${a.label}/damaged=${damaged}: dry-run must supersede stale pr18-old despite earlier acknowledged pr17-old`);

      const [liveRow] = (await wake.pass(dir, {}, {
        send: async () => ({ queued: true }),
        listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaB }],
      })).report;
      assert.deepEqual(liveRow.mail, ['pr18-new'], `${a.label}/damaged=${damaged}: live delivery must deliver only pr18-new and suppress stale pr18-old`);
    }
  }
});

test('regression: stopped-worker manual wait on receipt route honors receipt ACKs and awaitingReceipt for relayed and regular reviews', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-stop-rcpt', via: 'antigravity', conversation: 'conv-stop-rcpt', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-stop-rcpt'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-stop-rcpt', via: 'codex', thread: 'thread-stop-rcpt', agents: ['codex'], directOnly: true }, ns: 'thread-stop-rcpt', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    const { dir, put, cli } = fixture(t);
    const now = Date.now();
    const shaRelay = '1'.repeat(40);
    const shaReg = '2'.repeat(40);
    const route = {
      ...a.route,
      reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
    };
    put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    put('reviews.jsonl', '');
    // Stopped worker (no .service.json heartbeat!), readable receipt memory!
    put('wake/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, walGen: 1, items: {} });

    const createdRelayOrig = new Date(now - 30_000).toISOString();
    const ackRelayOrig = 'wake-ack-' + createHash('sha256')
      .update(JSON.stringify([a.ns, 'handoff', 'stop-relay-orig', createdRelayOrig, 'relay-bot', a.reviewer]))
      .digest('hex').slice(0, 16);
    put('handoffs/stop-relay-orig.json', { id: 'stop-relay-orig', fromAgent: 'relay-bot', toAgent: a.reviewer, mode: 'review', commitSha: shaRelay, createdAt: createdRelayOrig, goal: 'Relayed review --author alice' });
    put(`handoffs/${ackRelayOrig}.json`, { id: ackRelayOrig, fromAgent: a.reviewer, toAgent: 'relay-bot', mode: 'ack', createdAt: new Date(now - 10_000).toISOString(), goal: 'ACK relay' });
    put('handoffs/stop-relay-fu.json', { id: 'stop-relay-fu', fromAgent: 'relay-bot', toAgent: a.reviewer, mode: 'review', commitSha: shaRelay, createdAt: new Date(now - 5000).toISOString(), goal: 'Relayed follow-up --author alice' });

    const createdRegOrig = new Date(now - 30_000).toISOString();
    const ackRegOrig = 'wake-ack-' + createHash('sha256')
      .update(JSON.stringify([a.ns, 'handoff', 'stop-reg-orig', createdRegOrig, a.fromAgent, a.reviewer]))
      .digest('hex').slice(0, 16);
    put('handoffs/stop-reg-orig.json', { id: 'stop-reg-orig', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaReg, createdAt: createdRegOrig, goal: 'Regular review' });
    put(`handoffs/${ackRegOrig}.json`, { id: ackRegOrig, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(now - 10_000).toISOString(), goal: 'ACK regular' });
    put('handoffs/stop-reg-fu.json', { id: 'stop-reg-fu', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaReg, createdAt: new Date(now - 5000).toISOString(), goal: 'Regular follow-up' });

    // Unrelated recipient activity after both follow-ups!
    put('events.jsonl', JSON.stringify({ type: 'claim_acquired', agent: a.reviewer, ts: new Date(now - 1000).toISOString() }) + '\n');

    const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
    assert.match(waitOut, /stop-relay-fu/, `${a.label}: stopped-worker wait must surface unacknowledged relayed follow-up despite unrelated activity`);
    assert.match(waitOut, /stop-reg-fu/, `${a.label}: stopped-worker wait must surface unacknowledged regular follow-up despite unrelated activity`);
    assert.doesNotMatch(waitOut, /stop-relay-orig/, `${a.label}: stopped-worker wait must NOT replay acknowledged relay`);
    assert.doesNotMatch(waitOut, /stop-reg-orig/, `${a.label}: stopped-worker wait must NOT replay acknowledged regular review`);
  }
});

test('regression: manual wait on receipt route honors receipt ACKs and awaitingReceipt for SHA-range review handoffs on healthy and damaged logs', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-range-wait', via: 'antigravity', conversation: 'conv-range-wait', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-range-wait'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-range-wait', via: 'codex', thread: 'thread-range-wait', agents: ['codex'], directOnly: true }, ns: 'thread-range-wait', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put, cli } = fixture(t);
      const now = Date.now();
      const shaA = 'a'.repeat(40);
      const shaB = 'b'.repeat(40);
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
      };
      put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('reviews.jsonl', damaged ? '{broken\n' : '');
      put('wake/' + a.route.name + '.service.json', { pid: process.pid, intervalSec: 60, at: now });
      put('wake/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, walGen: 1, items: {} });

      // SHA range in goal makes reviewable(h) return false!
      const createdOrig = new Date(now - 30_000).toISOString();
      const ackOrig = 'wake-ack-' + createHash('sha256')
        .update(JSON.stringify([a.ns, 'handoff', 'range-orig', createdOrig, a.fromAgent, a.reviewer]))
        .digest('hex').slice(0, 16);
      put('handoffs/range-orig.json', { id: 'range-orig', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaB, createdAt: createdOrig, goal: `Review ${shaA}..${shaB}` });
      put(`handoffs/${ackOrig}.json`, { id: ackOrig, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(now - 10_000).toISOString(), goal: 'ACK range-orig' });
      put('handoffs/range-fu.json', { id: 'range-fu', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaB, createdAt: new Date(now - 5000).toISOString(), goal: `Follow-up ${shaA}..${shaB}` });
      // Unrelated recipient activity after range-fu!
      put('events.jsonl', JSON.stringify({ type: 'claim_acquired', agent: a.reviewer, ts: new Date(now - 1000).toISOString() }) + '\n');

      const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
      assert.match(waitOut, /range-fu/, `${a.label}/damaged=${damaged}: SHA-range review follow-up must stay visible after unrelated activity`);
      assert.doesNotMatch(waitOut, /range-orig/, `${a.label}/damaged=${damaged}: acknowledged SHA-range review must NOT replay`);

      rmSync(join(dir, 'handoffs/range-fu.json'));
      const waitOnlyAck = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
      assert.doesNotMatch(waitOnlyAck, /range-orig/, `${a.label}/damaged=${damaged}: acknowledged SHA-range review alone must stay suppressed`);
    }
  }
});

test('regression: stale session acceptance predating an acknowledged handoff is never used as its dispatch cutoff', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-stale-acc', via: 'antigravity', conversation: 'conv-stale-acc', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-stale-acc'], session: 'antigravity:conv-stale-acc', reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-stale-acc', via: 'codex', thread: 'thread-stale-acc', agents: ['codex'], directOnly: true }, ns: 'thread-stale-acc', session: 'codex:thread-stale-acc', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put, cli } = fixture(t);
      const now = Date.now();
      const sha = damaged ? 'e'.repeat(40) : 'f'.repeat(40);
      const jobId = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, sha]).toLowerCase()).digest('hex');
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
      };
      put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('reviews.jsonl', damaged ? '{broken\n' : '');
      put('wake/' + a.route.name + '.service.json', { pid: process.pid, intervalSec: 60, at: now });
      // STALE session acceptance at -60s predating h2 (-30s)! Local receipt memory is missing!
      put('wake/reviews/' + a.route.name + '.json', {
        day: new Date(now).toISOString().slice(0, 10),
        sent: 1,
        items: {},
        limitFallbackAccepted: { [jobId]: { sessions: { [a.session]: now - 60_000 } } },
      });

      const createdH2 = new Date(now - 30_000).toISOString();
      const ackH2 = 'wake-ack-' + createHash('sha256')
        .update(JSON.stringify([a.ns, 'handoff', 'h2-acked', createdH2, a.fromAgent, a.reviewer]))
        .digest('hex').slice(0, 16);
      put('handoffs/h2-acked.json', { id: 'h2-acked', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: createdH2, goal: 'Acknowledged h2' });
      put('handoffs/h2-dup.json', { id: 'h2-dup', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 25_000).toISOString(), goal: 'Older duplicate before ACK' });
      put(`handoffs/${ackH2}.json`, { id: ackH2, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(now - 10_000).toISOString(), goal: 'ACK h2' });
      put('handoffs/h3-post-ack.json', { id: 'h3-post-ack', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 5000).toISOString(), goal: 'Genuine post-ACK follow-up' });

      const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
      assert.match(waitOut, /h3-post-ack/, `${a.label}/damaged=${damaged}: wait must select genuine post-ACK follow-up h3-post-ack`);
      assert.doesNotMatch(waitOut, /h2-acked|h2-dup/, `${a.label}/damaged=${damaged}: wait must suppress h2-dup predating ACK when session acceptance predates h2`);

      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {})).report;
      assert.deepEqual(dryRow.mail, ['h3-post-ack'], `${a.label}/damaged=${damaged}: dry-run must select h3-post-ack instead of h2-dup`);

      const [liveRow] = (await wake.pass(dir, {}, { send: async () => ({ queued: true }) })).report;
      assert.deepEqual(liveRow.mail, ['h3-post-ack'], `${a.label}/damaged=${damaged}: live delivery must deliver h3-post-ack instead of h2-dup`);
    }
  }
});

test('regression: corrupt receipt memory on one route fails closed for that route without aborting subsequent healthy routes in dry-run and live pass', async (t) => {
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const { dir, put } = fixture(t);
  const now = Date.now();
  const corruptRoute = { name: 'ag-corrupt-first', via: 'antigravity', conversation: 'conv-corrupt-first', agents: ['antigravity'], directOnly: true };
  const healthyRoute = { name: 'cx-healthy-second', via: 'codex', thread: 'thread-healthy-second', agents: ['codex'], directOnly: true };
  put('wake.json', JSON.stringify({ targets: [corruptRoute, healthyRoute], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  mkdirSync(join(dir, 'wake'), { recursive: true });
  put('wake/ag-corrupt-first.json', '{broken\n');
  put('handoffs/for-corrupt.json', { id: 'for-corrupt', fromAgent: 'codex', toAgent: 'antigravity', mode: 'handoff', createdAt: new Date(now - 5000).toISOString(), goal: 'Must fail closed' });
  put('handoffs/for-healthy.json', { id: 'for-healthy', fromAgent: 'antigravity', toAgent: 'codex', mode: 'handoff', createdAt: new Date(now - 4000).toISOString(), goal: 'Must still deliver' });

  const dryReport = (await wake.pass(dir, { 'dry-run': true }, {})).report;
  assert.equal(dryReport.length, 2, 'dry-run must report both corrupt and subsequent healthy route');
  assert.equal(dryReport[0].target, 'ag-corrupt-first');
  assert.equal(dryReport[0].action, 'blocked');
  assert.deepEqual(dryReport[0].mail, []);
  assert.equal(dryReport[1].target, 'cx-healthy-second');
  assert.equal(dryReport[1].action, 'send');
  assert.deepEqual(dryReport[1].mail, ['for-healthy']);

  const sentTargets = [];
  const liveReport = (await wake.pass(dir, {}, {
    send: async (target) => { sentTargets.push(target.name); return { queued: true }; },
  })).report;
  assert.deepEqual(sentTargets, ['cx-healthy-second'], 'live pass must fail closed on corrupt route and still deliver healthy subsequent route');
  assert.equal(liveReport[0].action, 'blocked');
  assert.equal(liveReport[1].action, 'queued');
  assert.deepEqual(liveReport[1].mail, ['for-healthy']);
  const hbCorrupt = JSON.parse(readFileSync(join(dir, 'wake/ag-corrupt-first.service.json'), 'utf8'));
  const hbHealthy = JSON.parse(readFileSync(join(dir, 'wake/cx-healthy-second.service.json'), 'utf8'));
  assert.match(hbCorrupt.action, /^blocked/);
  assert.equal(hbHealthy.action, 'queued');
});

test('regression: fully acknowledged multi-PR group persists supersession for actively superseded PR18 even when newer acknowledged PR17 shares the same SHA', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-multiack-pr', via: 'antigravity', conversation: 'conv-multiack-pr', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-multiack-pr'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-multiack-pr', via: 'codex', thread: 'thread-multiack-pr', agents: ['codex'], directOnly: true }, ns: 'thread-multiack-pr', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = 'a'.repeat(40);
      const shaB = 'b'.repeat(40);
      const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
      };
      put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      const ledgerPath = join(dir, 'wake/reviews/' + a.route.name + '.json');
      put('reviews.jsonl', damaged ? '{broken\n' : '');
      writeFileSync(ledgerPath, JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} }));

      // Acknowledged PR18 A (-40s) followed by NEWER acknowledged PR17 A (-30s), plus active PR18 B (-10s)!
      const createdPr18A = new Date(now - 40_000).toISOString();
      const ackPr18A = 'wake-ack-' + createHash('sha256').update(JSON.stringify([a.ns, 'handoff', 'pr18-a', createdPr18A, a.fromAgent, a.reviewer])).digest('hex').slice(0, 16);
      const createdPr17A = new Date(now - 30_000).toISOString();
      const ackPr17A = 'wake-ack-' + createHash('sha256').update(JSON.stringify([a.ns, 'handoff', 'pr17-a', createdPr17A, a.fromAgent, a.reviewer])).digest('hex').slice(0, 16);
      const tPr18B = now - 10_000;
      put('handoffs/pr18-a.json', { id: 'pr18-a', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: createdPr18A, goal: 'Acknowledged PR18 A' });
      put(`handoffs/${ackPr18A}.json`, { id: ackPr18A, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(now - 35_000).toISOString(), goal: 'ACK pr18-a' });
      put('handoffs/pr17-a.json', { id: 'pr17-a', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 17, createdAt: createdPr17A, goal: 'Newer acknowledged PR17 A' });
      put(`handoffs/${ackPr17A}.json`, { id: ackPr17A, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(now - 25_000).toISOString(), goal: 'ACK pr17-a' });
      put('handoffs/pr18-b.json', { id: 'pr18-b', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaB, prNumber: 18, createdAt: new Date(tPr18B).toISOString(), goal: 'PR18 HEAD B' });

      // Pass 1: both PR17 (still shaA) and PR18 (now shaB) are open -> MUST persist PR18 supersession for shaA!
      await wake.pass(dir, {}, {
        send: async () => ({ queued: true }),
        listPrs: async () => [
          { number: 17, state: 'OPEN', headRefOid: shaA },
          { number: 18, state: 'OPEN', headRefOid: shaB },
        ],
      });
      const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
      assert.equal(ledger.superseded?.[jobA]?.pr, 18, `${a.label}/damaged=${damaged}: PR18 supersession must be persisted despite newer acknowledged PR17 A`);
      assert.equal(ledger.superseded?.[jobA]?.aliases?.[a.reviewer], tPr18B);

      // Pass 2 offline: late stale PR18 A request (-20s < tPr18B) MUST remain suppressed!
      put('handoffs/pr18-a-late.json', { id: 'pr18-a-late', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 20_000).toISOString(), goal: 'Late stale PR18 A' });
      const [dryOffline] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => { throw new Error('offline'); } })).report;
      assert.equal(dryOffline.mail.includes('pr18-a-late'), false, `${a.label}/damaged=${damaged}: late stale PR18 A must stay suppressed offline`);
    }
  }
});

test('regression: stopped-worker manual wait honors persisted session coverage when acknowledged original disappears', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-stop-cov', via: 'antigravity', conversation: 'conv-stop-cov', agents: ['antigravity'], directOnly: true }, session: 'antigravity:conv-stop-cov', reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-stop-cov', via: 'codex', thread: 'thread-stop-cov', agents: ['codex'], directOnly: true }, session: 'codex:thread-stop-cov', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    const { dir, put, cli } = fixture(t);
    const now = Date.now();
    const sha = '3'.repeat(40);
    const jobId = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, sha]).toLowerCase()).digest('hex');
    const route = {
      ...a.route,
      reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
    };
    put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    put('reviews.jsonl', '');
    // Stopped worker (no .service.json!), persisted session coverage at -25s, acknowledged original disappeared!
    put('wake/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, walGen: 1, items: {} });
    put('wake/reviews/' + a.route.name + '.json', {
      day: new Date(now).toISOString().slice(0, 10),
      sent: 1,
      items: {},
      limitFallbackAccepted: { [jobId]: { sessions: { [a.session]: now - 25_000 } } },
    });
    put('handoffs/covered-dup.json', { id: 'covered-dup', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 28_000).toISOString(), goal: 'Covered pre-dispatch duplicate' });
    put('handoffs/newer-fu.json', { id: 'newer-fu', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 10_000).toISOString(), goal: 'Genuine newer follow-up' });

    const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
    assert.match(waitOut, /newer-fu/, `${a.label}: stopped-worker wait must return genuine newer follow-up`);
    assert.doesNotMatch(waitOut, /covered-dup/, `${a.label}: stopped-worker wait must suppress covered duplicate predating persisted session coverage`);
  }
});

test('regression: stopped-worker manual wait suppresses acknowledged pre-cutover review predating target.since', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-stop-since', via: 'antigravity', conversation: 'conv-stop-since', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-stop-since'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-stop-since', via: 'codex', thread: 'thread-stop-since', agents: ['codex'], directOnly: true }, ns: 'thread-stop-since', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    const { dir, put, cli } = fixture(t);
    const now = Date.now();
    const sha = '4'.repeat(40);
    const route = {
      ...a.route,
      since: new Date(now - 10_000).toISOString(),
      reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
    };
    put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
    mkdirSync(join(dir, 'wake'), { recursive: true });
    put('reviews.jsonl', '');
    // Stopped worker, acknowledged review created BEFORE target.since!
    put('wake/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, walGen: 1, items: {} });
    const createdPre = new Date(now - 20_000).toISOString();
    const ackPre = 'wake-ack-' + createHash('sha256')
      .update(JSON.stringify([a.ns, 'handoff', 'pre-since-ack', createdPre, a.fromAgent, a.reviewer]))
      .digest('hex').slice(0, 16);
    put('handoffs/pre-since-ack.json', { id: 'pre-since-ack', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: createdPre, goal: 'Acknowledged pre-since review' });
    put(`handoffs/${ackPre}.json`, { id: ackPre, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(now - 15_000).toISOString(), goal: 'ACK pre-since-ack' });

    const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
    assert.doesNotMatch(waitOut, /pre-since-ack/, `${a.label}: stopped-worker wait must NOT replay acknowledged pre-cutover review via final generic split`);
  }
});

test('regression: strict confirmation cutoff suppresses duplicate timestamped exactly at ACK in favor of genuine post-ACK follow-up', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-strict-ack', via: 'antigravity', conversation: 'conv-strict-ack', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-strict-ack'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-strict-ack', via: 'codex', thread: 'thread-strict-ack', agents: ['codex'], directOnly: true }, ns: 'thread-strict-ack', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put, cli } = fixture(t);
      const now = Date.now();
      const sha = damaged ? '5'.repeat(40) : '6'.repeat(40);
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
      };
      put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('reviews.jsonl', damaged ? '{broken\n' : '');
      put('wake/' + a.route.name + '.service.json', { pid: process.pid, intervalSec: 60, at: now });
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });

      const createdOrig = new Date(now - 30_000).toISOString();
      const tAck = new Date(now - 10_000).toISOString();
      const ackOrig = 'wake-ack-' + createHash('sha256')
        .update(JSON.stringify([a.ns, 'handoff', 'orig-at-ack', createdOrig, a.fromAgent, a.reviewer]))
        .digest('hex').slice(0, 16);
      put('handoffs/orig-at-ack.json', { id: 'orig-at-ack', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: createdOrig, goal: 'Original' });
      put(`handoffs/${ackOrig}.json`, { id: ackOrig, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: tAck, goal: 'ACK at exact tAck' });
      // Duplicate timestamped at EXACTLY tAck, plus genuine post-ACK follow-up strictly after tAck!
      put('handoffs/dup-at-ack.json', { id: 'dup-at-ack', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: tAck, goal: 'Duplicate at exact ACK timestamp' });
      put('handoffs/fu-after-ack.json', { id: 'fu-after-ack', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 5000).toISOString(), goal: 'Genuine post-ACK follow-up' });

      const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
      assert.match(waitOut, /fu-after-ack/, `${a.label}/damaged=${damaged}: wait must select fu-after-ack`);
      assert.doesNotMatch(waitOut, /dup-at-ack/, `${a.label}/damaged=${damaged}: wait must suppress duplicate at exact ACK timestamp`);

      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {})).report;
      assert.deepEqual(dryRow.mail, ['fu-after-ack'], `${a.label}/damaged=${damaged}: dry-run must select fu-after-ack instead of dup-at-ack`);

      const [liveRow] = (await wake.pass(dir, {}, { send: async () => ({ queued: true }) })).report;
      assert.deepEqual(liveRow.mail, ['fu-after-ack'], `${a.label}/damaged=${damaged}: live delivery must deliver fu-after-ack instead of dup-at-ack`);
    }
  }
});

test('regression: two acknowledged PRs sharing a SHA that both advance to newer heads persist supersession for both PRs offline', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-both-prs', via: 'antigravity', conversation: 'conv-both-prs', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-both-prs'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-both-prs', via: 'codex', thread: 'thread-both-prs', agents: ['codex'], directOnly: true }, ns: 'thread-both-prs', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = 'a'.repeat(40);
      const shaB = 'b'.repeat(40);
      const shaC = 'c'.repeat(40);
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
      };
      put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('reviews.jsonl', damaged ? '{broken\n' : '');
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });

      // BOTH PR #17 and PR #18 shared shaA, both were acknowledged, AND both advance to newer heads (shaB and shaC)!
      const c17 = new Date(now - 40_000).toISOString();
      const ack17 = 'wake-ack-' + createHash('sha256').update(JSON.stringify([a.ns, 'handoff', 'pr17-a', c17, a.fromAgent, a.reviewer])).digest('hex').slice(0, 16);
      const c18 = new Date(now - 30_000).toISOString();
      const ack18 = 'wake-ack-' + createHash('sha256').update(JSON.stringify([a.ns, 'handoff', 'pr18-a', c18, a.fromAgent, a.reviewer])).digest('hex').slice(0, 16);
      put('handoffs/pr17-a.json', { id: 'pr17-a', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 17, createdAt: c17, goal: 'PR17 A' });
      put(`handoffs/${ack17}.json`, { id: ack17, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(now - 35_000).toISOString(), goal: 'ACK pr17-a' });
      put('handoffs/pr18-a.json', { id: 'pr18-a', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: c18, goal: 'PR18 A' });
      put(`handoffs/${ack18}.json`, { id: ack18, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(now - 25_000).toISOString(), goal: 'ACK pr18-a' });
      put('handoffs/pr17-b.json', { id: 'pr17-b', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaB, prNumber: 17, createdAt: new Date(now - 15_000).toISOString(), goal: 'PR17 HEAD B' });
      put('handoffs/pr18-c.json', { id: 'pr18-c', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaC, prNumber: 18, createdAt: new Date(now - 10_000).toISOString(), goal: 'PR18 HEAD C' });

      // Pass 1 live: BOTH PR17 and PR18 advance -> BOTH supersessions MUST persist!
      await wake.pass(dir, {}, {
        send: async () => ({ queued: true }),
        listPrs: async () => [
          { number: 17, state: 'OPEN', headRefOid: shaB },
          { number: 18, state: 'OPEN', headRefOid: shaC },
        ],
      });

      // Pass 2 offline: late stale PR17 A MUST stay suppressed!
      put('handoffs/pr17-a-late.json', { id: 'pr17-a-late', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 17, createdAt: new Date(now - 20_000).toISOString(), goal: 'Late stale PR17 A' });
      const [dry17] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => { throw new Error('offline'); } })).report;
      assert.equal(dry17.mail.includes('pr17-a-late'), false, `${a.label}/damaged=${damaged}: stale PR17 A must stay suppressed offline`);

      // Late stale PR18 A MUST ALSO stay suppressed!
      rmSync(join(dir, 'handoffs/pr17-a-late.json'));
      put('handoffs/pr18-a-late.json', { id: 'pr18-a-late', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 20_000).toISOString(), goal: 'Late stale PR18 A' });
      const [dry18] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => { throw new Error('offline'); } })).report;
      assert.equal(dry18.mail.includes('pr18-a-late'), false, `${a.label}/damaged=${damaged}: stale PR18 A must stay suppressed offline`);
    }
  }
});

test('regression: manual wait keeps distinct relayed reviews with different explicit authors from same sender and SHA matching dry-run', async (t) => {
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-two-relays', via: 'antigravity', conversation: 'conv-two-relays', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity' },
    { label: 'codex', route: { name: 'cx-two-relays', via: 'codex', thread: 'thread-two-relays', agents: ['codex'], directOnly: true }, reviewer: 'codex' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put, cli } = fixture(t);
      const now = Date.now();
      const sha = '7'.repeat(40);
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
      };
      put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('reviews.jsonl', damaged ? '{broken\n' : '');
      put('wake/' + a.route.name + '.service.json', { pid: process.pid, intervalSec: 60, at: now });
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 0, items: {} });

      put('handoffs/relay-alice.json', { id: 'relay-alice', fromAgent: 'relay-bot', toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 10_000).toISOString(), goal: 'Relayed review --author alice' });
      put('handoffs/relay-bob.json', { id: 'relay-bob', fromAgent: 'relay-bot', toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 5000).toISOString(), goal: 'Relayed review --author bob' });

      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {})).report;
      assert.deepEqual(dryRow.mail, ['relay-alice', 'relay-bob'], `${a.label}/damaged=${damaged}: dry-run must select both distinct relayed reviews`);

      const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
      assert.match(waitOut, /relay-alice/, `${a.label}/damaged=${damaged}: wait must include relay-alice`);
      assert.match(waitOut, /relay-bob/, `${a.label}/damaged=${damaged}: wait must include relay-bob instead of collapsing by sender/SHA`);
    }
  }
});

test('regression: heartbeat write failure after report.push in multi-target pass does not append a second contradictory blocked row', async (t) => {
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const { dir, put } = fixture(t);
  const now = Date.now();
  const routeA = { name: 'ag-hb-multi-a', via: 'antigravity', conversation: 'conv-hb-a', agents: ['antigravity'], directOnly: true };
  const routeB = { name: 'cx-hb-multi-b', via: 'codex', thread: 'thread-hb-b', agents: ['codex'], directOnly: true };
  put('wake.json', JSON.stringify({ targets: [routeA, routeB], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  put('handoffs/for-a.json', { id: 'for-a', fromAgent: 'codex', toAgent: 'antigravity', mode: 'handoff', createdAt: new Date(now - 5000).toISOString(), goal: 'For A' });
  put('handoffs/for-b.json', { id: 'for-b', fromAgent: 'antigravity', toAgent: 'codex', mode: 'handoff', createdAt: new Date(now - 4000).toISOString(), goal: 'For B' });

  const serviceTmpPrefixA = join(dir, 'wake/ag-hb-multi-a.service.json.tmp.');
  const origWriteFileSync = fs.writeFileSync;
  fs.writeFileSync = (file, ...rest) => {
    if (typeof file === 'string' && file.startsWith(serviceTmpPrefixA)) {
      const err = new Error('simulated heartbeat EIO');
      err.code = 'EIO';
      throw err;
    }
    return origWriteFileSync(file, ...rest);
  };
  syncBuiltinESMExports();
  let report;
  try {
    ({ report } = await wake.pass(dir, {}, { send: async () => ({ queued: true }) }));
  } finally {
    fs.writeFileSync = origWriteFileSync;
    syncBuiltinESMExports();
  }
  assert.equal(report.length, 2, 'must emit exactly one row per route (no second contradictory blocked row)');
  assert.equal(report[0].target, 'ag-hb-multi-a');
  assert.equal(report[0].action, 'queued');
  assert.deepEqual(report[0].mail, ['for-a']);
  assert.equal(report[0].heartbeatError, 'EIO');
  assert.equal(report[1].target, 'cx-hb-multi-b');
  assert.equal(report[1].action, 'queued');
  assert.deepEqual(report[1].mail, ['for-b']);
});

test('regression: stopped-worker manual wait suppresses pre-cutover covered duplicate predating target.since and returns genuine newer follow-up', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-stop-precov', via: 'antigravity', conversation: 'conv-stop-precov', agents: ['antigravity'], directOnly: true }, session: 'antigravity:conv-stop-precov', reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-stop-precov', via: 'codex', thread: 'thread-stop-precov', agents: ['codex'], directOnly: true }, session: 'codex:thread-stop-precov', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    const { dir, put, cli } = fixture(t);
    const now = Date.now();
    const sha = '8'.repeat(40);
    const jobId = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, sha]).toLowerCase()).digest('hex');
    const route = {
      ...a.route,
      since: new Date(now - 20_000).toISOString(),
      reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
    };
    put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    put('reviews.jsonl', '');
    put('wake/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, walGen: 1, items: {} });
    put('wake/reviews/' + a.route.name + '.json', {
      day: new Date(now).toISOString().slice(0, 10),
      sent: 1,
      items: {},
      limitFallbackAccepted: { [jobId]: { sessions: { [a.session]: now - 15_000 } } },
    });
    // Pre-cutover duplicate (-25s <= target.since -20s AND <= coveredAt -15s) plus genuine newer follow-up (-5s > -15s)!
    put('handoffs/pre-covered-dup.json', { id: 'pre-covered-dup', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 25_000).toISOString(), goal: 'Pre-cutover covered duplicate' });
    put('handoffs/post-newer-fu.json', { id: 'post-newer-fu', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 5000).toISOString(), goal: 'Genuine newer follow-up' });

    const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
    assert.match(waitOut, /post-newer-fu/, `${a.label}: stopped-worker wait must return genuine newer follow-up`);
    assert.doesNotMatch(waitOut, /pre-covered-dup/, `${a.label}: stopped-worker wait must suppress pre-cutover covered duplicate`);
  }
});

test('regression: stopped-worker manual wait honors unresolvedFallbacks when unacknowledged dispatched original disappears', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-stop-unres', via: 'antigravity', conversation: 'conv-stop-unres', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-stop-unres'], session: 'antigravity:conv-stop-unres', reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-stop-unres', via: 'codex', thread: 'thread-stop-unres', agents: ['codex'], directOnly: true }, ns: 'thread-stop-unres', session: 'codex:thread-stop-unres', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    const { dir, put, cli } = fixture(t);
    const now = Date.now();
    const sha = '9'.repeat(40);
    const jobId = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, sha]).toLowerCase()).digest('hex');
    const route = {
      ...a.route,
      reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
    };
    put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    put('reviews.jsonl', '');
    // Stopped worker (no .service.json heartbeat!), unresolved receipt whose original disappeared!
    const origAt = now - 20_000;
    const origCreated = new Date(origAt - 5000).toISOString();
    const ackGone = 'wake-ack-' + createHash('sha256').update(JSON.stringify([a.ns, 'handoff', 'gone-orig', origCreated, a.fromAgent, a.reviewer])).digest('hex').slice(0, 16);
    put('wake/' + a.route.name + '.json', {
      day: new Date(now).toISOString().slice(0, 10),
      sent: 1,
      walGen: 1,
      items: {
        [ackGone]: { id: 'gone-orig', from: a.fromAgent, to: a.reviewer, created: origAt - 5000, at: origAt, tries: 1, state: 'unconfirmed', session: a.session, limitFallbackId: jobId },
      },
    });
    put('wake/reviews/' + a.route.name + '.json', {
      day: new Date(now).toISOString().slice(0, 10),
      sent: 1,
      items: {},
      limitFallbackAccepted: { [jobId]: { sessions: { [a.session]: origAt } } },
    });
    put('handoffs/unsent-sib.json', { id: 'unsent-sib', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 5000).toISOString(), goal: 'Unsent sibling held by disappeared original' });

    const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {})).report;
    assert.equal(dryRow.action, 'unconfirmed');
    assert.deepEqual(dryRow.mail, ['gone-orig']);

    const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
    assert.doesNotMatch(waitOut, /unsent-sib/, `${a.label}: stopped-worker wait must hold unsent same-SHA sibling while disappeared original remains unacknowledged`);
  }
});

test('regression: active plain follow-up does not block independent supersession persistence for two acknowledged PRs sharing a SHA', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-plain-2ack', via: 'antigravity', conversation: 'conv-plain-2ack', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-plain-2ack'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-plain-2ack', via: 'codex', thread: 'thread-plain-2ack', agents: ['codex'], directOnly: true }, ns: 'thread-plain-2ack', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = 'a'.repeat(40);
      const shaB = 'b'.repeat(40);
      const shaC = 'c'.repeat(40);
      const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
      };
      put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      const ledgerPath = join(dir, 'wake/reviews/' + a.route.name + '.json');
      put('reviews.jsonl', damaged ? '{broken\n' : '');
      writeFileSync(ledgerPath, JSON.stringify({ day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} }));

      const c17 = new Date(now - 40_000).toISOString();
      const ack17 = 'wake-ack-' + createHash('sha256').update(JSON.stringify([a.ns, 'handoff', 'pr17-a', c17, a.fromAgent, a.reviewer])).digest('hex').slice(0, 16);
      const c18 = new Date(now - 30_000).toISOString();
      const ack18 = 'wake-ack-' + createHash('sha256').update(JSON.stringify([a.ns, 'handoff', 'pr18-a', c18, a.fromAgent, a.reviewer])).digest('hex').slice(0, 16);
      put('handoffs/pr17-a.json', { id: 'pr17-a', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 17, createdAt: c17, goal: 'PR17 A' });
      put(`handoffs/${ack17}.json`, { id: ack17, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(now - 35_000).toISOString(), goal: 'ACK pr17-a' });
      put('handoffs/pr18-a.json', { id: 'pr18-a', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: c18, goal: 'PR18 A' });
      put(`handoffs/${ack18}.json`, { id: ack18, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(now - 25_000).toISOString(), goal: 'ACK pr18-a' });
      // Active plain follow-up (no PR number) alongside the two acknowledged PRs!
      put('handoffs/plain-fu.json', { id: 'plain-fu', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 5000).toISOString(), goal: 'Active plain follow-up' });
      put('handoffs/pr17-b.json', { id: 'pr17-b', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaB, prNumber: 17, createdAt: new Date(now - 15_000).toISOString(), goal: 'PR17 HEAD B' });
      put('handoffs/pr18-c.json', { id: 'pr18-c', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaC, prNumber: 18, createdAt: new Date(now - 10_000).toISOString(), goal: 'PR18 HEAD C' });

      await wake.pass(dir, {}, {
        send: async () => ({ queued: true }),
        listPrs: async () => [
          { number: 17, state: 'OPEN', headRefOid: shaB },
          { number: 18, state: 'OPEN', headRefOid: shaC },
        ],
      });
      const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
      assert.ok(ledger.superseded?.[jobA]?.byPr?.['17'], `${a.label}/damaged=${damaged}: PR17 supersession must persist despite active plain follow-up`);
      assert.ok(ledger.superseded?.[jobA]?.byPr?.['18'], `${a.label}/damaged=${damaged}: PR18 supersession must persist despite active plain follow-up`);
    }
  }
});

test('regression: simultaneously arriving stale requests for two independently superseded PRs stay suppressed via saved byPr offline', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-simul-2pr', via: 'antigravity', conversation: 'conv-simul-2pr', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-simul-2pr', via: 'codex', thread: 'thread-simul-2pr', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put, cli } = fixture(t);
      const now = Date.now();
      const shaA = 'a'.repeat(40);
      const shaB = 'b'.repeat(40);
      const shaC = 'c'.repeat(40);
      const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
      };
      put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('reviews.jsonl', damaged ? '{broken\n' : '');
      put('wake/' + a.route.name + '.service.json', { pid: process.pid, intervalSec: 60, at: now });
      const rec17 = { pr: 17, currentSha: shaB, at: now - 10_000, supersededByAt: now - 10_000, aliases: { [a.reviewer]: now - 10_000 } };
      const rec18 = { pr: 18, currentSha: shaC, at: now - 10_000, supersededByAt: now - 10_000, aliases: { [a.reviewer]: now - 10_000 } };
      put('wake/reviews/' + a.route.name + '.json', {
        day: new Date(now).toISOString().slice(0, 10),
        sent: 1,
        items: {},
        superseded: { [jobA]: { ...rec18, byPr: { '17': rec17, '18': rec18 } } },
      });

      // TWO stale requests for independently superseded PRs arrive SIMULTANEOUSLY offline!
      put('handoffs/pr17-a-late.json', { id: 'pr17-a-late', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 17, createdAt: new Date(now - 20_000).toISOString(), goal: 'Stale PR17 A' });
      put('handoffs/pr18-a-late.json', { id: 'pr18-a-late', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 15_000).toISOString(), goal: 'Stale PR18 A' });

      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => { throw new Error('offline'); } })).report;
      assert.deepEqual(dryRow.mail, [], `${a.label}/damaged=${damaged}: dry-run must suppress both simultaneously arriving stale PRs via saved byPr`);

      let sends = 0, launches = 0;
      const [liveRow] = (await wake.pass(dir, {}, {
        send: async () => { sends++; return { queued: true }; },
        session: async () => { launches++; return JSON.stringify({ sha: shaA, verdict: 'approve', summary: 'stale' }); },
        listPrs: async () => { throw new Error('offline'); },
      })).report;
      assert.equal(sends, 0, `${a.label}/damaged=${damaged}: live delivery must not replay either stale PR offline`);
      assert.equal(launches, 0);
      assert.deepEqual(liveRow.mail, []);

      const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
      assert.doesNotMatch(waitOut, /pr17-a-late|pr18-a-late/, `${a.label}/damaged=${damaged}: manual wait must suppress both simultaneously arriving stale PRs`);
    }
  }
});

test('regression: final heartbeat write failure in one-shot multi-target pass does not abort pass or prevent subsequent sibling final heartbeat updates', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const { dir, put } = fixture(t);
  const repoDir = join(dir, 'repo');
  mkdirSync(repoDir, { recursive: true });
  const git = (args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  writeFileSync(join(repoDir, 'a.txt'), 'base\n');
  git(['add', 'a.txt']);
  git(['commit', '-m', 'base']);
  git(['branch', 'base']);
  writeFileSync(join(repoDir, 'a.txt'), 'changed\n');
  git(['add', 'a.txt']);
  git(['commit', '-m', 'change']);
  const headSha = git(['rev-parse', 'HEAD']);

  const now = Date.now();
  const routeA = { name: 'ag-finhb-a', via: 'antigravity', conversation: 'conv-finhb-a', agents: ['antigravity'], directOnly: true, reviewPool: { reviewer: 'antigravity', maxParallel: 1, base: 'base', maxPerDay: 5 } };
  const routeB = { name: 'cx-finhb-b', via: 'codex', thread: 'thread-finhb-b', agents: ['codex'], directOnly: true, reviewPool: { reviewer: 'codex', maxParallel: 1, base: 'base', maxPerDay: 5 } };
  put('wake.json', JSON.stringify({ targets: [routeA, routeB], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
  put('handoffs/rev-a.json', { id: 'rev-a', fromAgent: 'alice', toAgent: 'antigravity', mode: 'review', commitSha: headSha, createdAt: new Date(now - 5000).toISOString(), goal: 'Review A' });
  put('handoffs/rev-b.json', { id: 'rev-b', fromAgent: 'alice', toAgent: 'codex', mode: 'review', commitSha: headSha, createdAt: new Date(now - 4000).toISOString(), goal: 'Review B' });

  const serviceTmpPrefixA = join(dir, 'wake/ag-finhb-a.service.json.tmp.');
  let writesA = 0;
  const origWriteFileSync = fs.writeFileSync;
  fs.writeFileSync = (file, ...rest) => {
    if (typeof file === 'string' && file.startsWith(serviceTmpPrefixA)) {
      writesA++;
      // Allow initial heartbeat (1st write), fail ONLY final settled heartbeat (2nd write)!
      if (writesA >= 2) {
        const err = new Error('simulated final heartbeat EIO');
        err.code = 'EIO';
        throw err;
      }
    }
    return origWriteFileSync(file, ...rest);
  };
  syncBuiltinESMExports();
  let report;
  try {
    ({ report } = await wake.pass(dir, { cwd: repoDir }, {
      send: async () => ({ queued: true }),
      session: async () => ({ sha: headSha, verdict: 'approve', summary: 'Looks good' }),
    }));
  } finally {
    fs.writeFileSync = origWriteFileSync;
    syncBuiltinESMExports();
  }
  assert.equal(report.length, 2, 'one-shot pass must complete and return both routes when only routeA final heartbeat fails');
  assert.equal(report[0].heartbeatError, 'EIO', 'routeA must annotate final heartbeat failure without aborting routeB');
  const hbB = JSON.parse(readFileSync(join(dir, 'wake/cx-finhb-b.service.json'), 'utf8'));
  assert.match(hbB.reviews ?? '', /reviewed/, 'sibling routeB must still receive its final settled heartbeat');
});

test('regression: plain or matching text-only follow-up alongside two superseded explicit PRs does not replay stale PR requests on healthy or damaged logs', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-2pr-extra', via: 'antigravity', conversation: 'conv-2pr-extra', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-2pr-extra', via: 'codex', thread: 'thread-2pr-extra', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      for (const extraKind of ['plain', 'text-pr']) {
        const { dir, put } = fixture(t);
        const now = Date.now();
        const shaA = 'a'.repeat(40);
        const shaB = 'b'.repeat(40);
        const shaC = 'c'.repeat(40);
        const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
        const route = {
          ...a.route,
          reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
        };
        put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
        mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
        put('reviews.jsonl', damaged ? '{broken\n' : '');
        const rec17 = { pr: 17, currentSha: shaB, at: now - 10_000, supersededByAt: now - 10_000, aliases: { [a.reviewer]: now - 10_000 } };
        const rec18 = { pr: 18, currentSha: shaC, at: now - 10_000, supersededByAt: now - 10_000, aliases: { [a.reviewer]: now - 10_000 } };
        put('wake/reviews/' + a.route.name + '.json', {
          day: new Date(now).toISOString().slice(0, 10),
          sent: 1,
          items: {},
          superseded: { [jobA]: { ...rec18, byPr: { '17': rec17, '18': rec18 } } },
        });

        put('handoffs/pr17-a-late.json', { id: 'pr17-a-late', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 17, createdAt: new Date(now - 20_000).toISOString(), goal: 'Stale PR17 A' });
        put('handoffs/pr18-a-late.json', { id: 'pr18-a-late', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 15_000).toISOString(), goal: 'Stale PR18 A' });
        put('handoffs/extra-fu.json', {
          id: 'extra-fu',
          fromAgent: a.fromAgent,
          toAgent: a.reviewer,
          mode: 'review',
          commitSha: shaA,
          createdAt: new Date(now - 5000).toISOString(),
          goal: extraKind === 'plain' ? 'Please re-check' : 'Review PR #18',
        });

        const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => { throw new Error('offline'); } })).report;
        assert.equal(dryRow.mail.includes('pr17-a-late'), false, `${a.label}/damaged=${damaged}/${extraKind}: must never replay stale pr17-a-late`);
        assert.equal(dryRow.mail.includes('pr18-a-late'), false, `${a.label}/damaged=${damaged}/${extraKind}: must never replay stale pr18-a-late`);
        assert.deepEqual(dryRow.mail, extraKind === 'plain' ? ['extra-fu'] : [], `${a.label}/damaged=${damaged}/${extraKind}: dry-run mail mismatch`);

        const [liveRow] = (await wake.pass(dir, {}, {
          send: async () => ({ queued: true }),
          listPrs: async () => { throw new Error('offline'); },
        })).report;
        assert.deepEqual(liveRow.mail, extraKind === 'plain' ? ['extra-fu'] : [], `${a.label}/damaged=${damaged}/${extraKind}: live delivery must match dry-run`);
      }
    }
  }
});

test('regression: pre-cutover original board-only ACK advances confirmedThrough and suppresses post-cutover duplicate created before ACK', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-precut-ack', via: 'antigravity', conversation: 'conv-precut-ack', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-precut-ack'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-precut-ack', via: 'codex', thread: 'thread-precut-ack', agents: ['codex'], directOnly: true }, ns: 'thread-precut-ack', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put, cli } = fixture(t);
      const now = Date.now();
      const sha = damaged ? '1'.repeat(40) : '2'.repeat(40);
      const route = {
        ...a.route,
        since: new Date(now - 20_000).toISOString(),
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
      };
      put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('reviews.jsonl', damaged ? '{broken\n' : '');
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });

      // Pre-cutover original (-30s <= since -20s) has board-only ACK at -10s;
      // post-cutover duplicate at -15s (> since, < ACK) must be suppressed in favor of genuine post-ACK follow-up (-5s)!
      const createdOrig = new Date(now - 30_000).toISOString();
      const ackOrig = 'wake-ack-' + createHash('sha256')
        .update(JSON.stringify([a.ns, 'handoff', 'orig-pre', createdOrig, a.fromAgent, a.reviewer]))
        .digest('hex').slice(0, 16);
      put('handoffs/orig-pre.json', { id: 'orig-pre', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: createdOrig, goal: 'Pre-cutover original' });
      put(`handoffs/${ackOrig}.json`, { id: ackOrig, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(now - 10_000).toISOString(), goal: 'Board-only ACK at -10s' });
      put('handoffs/dup-post-before-ack.json', { id: 'dup-post-before-ack', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 15_000).toISOString(), goal: 'Post-cutover duplicate before ACK' });
      put('handoffs/fu-post-ack.json', { id: 'fu-post-ack', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 5000).toISOString(), goal: 'Genuine post-ACK follow-up' });

      // Stopped worker wait!
      const waitStopped = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
      assert.match(waitStopped, /fu-post-ack/, `${a.label}/damaged=${damaged}: stopped wait must select fu-post-ack`);
      assert.doesNotMatch(waitStopped, /dup-post-before-ack/, `${a.label}/damaged=${damaged}: stopped wait must suppress post-cutover duplicate created before pre-cutover ACK`);

      // Running worker wait, dry-run, and live delivery!
      put('wake/' + a.route.name + '.service.json', { pid: process.pid, intervalSec: 60, at: now });
      const waitRunning = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
      assert.match(waitRunning, /fu-post-ack/, `${a.label}/damaged=${damaged}: running wait must select fu-post-ack`);
      assert.doesNotMatch(waitRunning, /dup-post-before-ack/, `${a.label}/damaged=${damaged}: running wait must suppress dup-post-before-ack`);

      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {})).report;
      assert.deepEqual(dryRow.mail, ['fu-post-ack'], `${a.label}/damaged=${damaged}: dry-run must suppress dup-post-before-ack and select fu-post-ack`);

      const [liveRow] = (await wake.pass(dir, {}, { send: async () => ({ queued: true }) })).report;
      assert.deepEqual(liveRow.mail, ['fu-post-ack'], `${a.label}/damaged=${damaged}: live pass must deliver fu-post-ack instead of dup-post-before-ack`);
    }
  }
});

test('regression: stopped-worker manual wait marks dispatched unacknowledged pre-cutover review awaitingReceipt so unrelated activity does not hide it', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-stop-disp-pre', via: 'antigravity', conversation: 'conv-stop-disp-pre', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-stop-disp-pre'], session: 'antigravity:conv-stop-disp-pre', reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-stop-disp-pre', via: 'codex', thread: 'thread-stop-disp-pre', agents: ['codex'], directOnly: true }, ns: 'thread-stop-disp-pre', session: 'codex:thread-stop-disp-pre', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    const { dir, put, cli } = fixture(t);
    const now = Date.now();
    const sha = '3'.repeat(40);
    const route = {
      ...a.route,
      since: new Date(now - 10_000).toISOString(),
      reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
    };
    put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
    mkdirSync(join(dir, 'wake'), { recursive: true });
    put('reviews.jsonl', '');
    const createdPre = new Date(now - 20_000).toISOString();
    const ackPre = 'wake-ack-' + createHash('sha256')
      .update(JSON.stringify([a.ns, 'handoff', 'disp-pre', createdPre, a.fromAgent, a.reviewer]))
      .digest('hex').slice(0, 16);
    put('wake/' + a.route.name + '.json', {
      day: new Date(now).toISOString().slice(0, 10),
      sent: 1,
      walGen: 1,
      items: {
        [ackPre]: { id: 'disp-pre', from: a.fromAgent, to: a.reviewer, created: now - 20_000, at: now - 15_000, tries: 1, state: 'queued', queued: true, session: a.session },
      },
    });
    put('handoffs/disp-pre.json', { id: 'disp-pre', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: createdPre, goal: 'Dispatched unacknowledged pre-cutover review' });
    // Unrelated recipient activity after disp-pre!
    put('events.jsonl', JSON.stringify({ type: 'claim_acquired', agent: a.reviewer, ts: new Date(now - 1000).toISOString() }) + '\n');

    const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
    assert.match(waitOut, /disp-pre/, `${a.label}: stopped-worker wait must mark dispatched unacknowledged pre-cutover review awaitingReceipt so unrelated activity does not hide it`);
  }
});

test('regression: invalid review ledger still collects unresolvedFallbacks from readable receipt memory so stopped-worker wait holds unsent same-SHA siblings', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-invled-unres', via: 'antigravity', conversation: 'conv-invled-unres', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-invled-unres'], session: 'antigravity:conv-invled-unres', reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-invled-unres', via: 'codex', thread: 'thread-invled-unres', agents: ['codex'], directOnly: true }, ns: 'thread-invled-unres', session: 'codex:thread-invled-unres', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    const { dir, put, cli } = fixture(t);
    const now = Date.now();
    const sha = '4'.repeat(40);
    const jobId = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, sha]).toLowerCase()).digest('hex');
    const route = {
      ...a.route,
      reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
    };
    put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    put('reviews.jsonl', '');
    // Stopped worker, INVALID review ledger, READABLE receipt memory with unresolved disappeared original!
    put('wake/reviews/' + a.route.name + '.json', '{broken\n');
    const origAt = now - 20_000;
    const origCreated = new Date(origAt - 5000).toISOString();
    const ackGone = 'wake-ack-' + createHash('sha256').update(JSON.stringify([a.ns, 'handoff', 'gone-inv', origCreated, a.fromAgent, a.reviewer])).digest('hex').slice(0, 16);
    put('wake/' + a.route.name + '.json', {
      day: new Date(now).toISOString().slice(0, 10),
      sent: 1,
      walGen: 1,
      items: {
        [ackGone]: { id: 'gone-inv', from: a.fromAgent, to: a.reviewer, created: origAt - 5000, at: origAt, tries: 1, state: 'unconfirmed', session: a.session, limitFallbackId: jobId },
      },
    });
    put('handoffs/unsent-inv-sib.json', { id: 'unsent-inv-sib', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 5000).toISOString(), goal: 'Unsent sibling held despite invalid review ledger' });

    const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
    assert.doesNotMatch(waitOut, /unsent-inv-sib/, `${a.label}: stopped-worker wait must still hold unsent same-SHA sibling from readable receipt memory when review ledger is invalid`);
  }
});

test('regression: stopped-worker wait suppresses pre-cutover duplicate when same-SHA sibling has confirmed board-only ACK', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-predup-ack', via: 'antigravity', conversation: 'conv-predup-ack', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-predup-ack'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-predup-ack', via: 'codex', thread: 'thread-predup-ack', agents: ['codex'], directOnly: true }, ns: 'thread-predup-ack', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const ackedSide of ['pre', 'post']) {
      const { dir, put, cli } = fixture(t);
      const now = Date.now();
      const sha = ackedSide === 'pre' ? '5'.repeat(40) : '6'.repeat(40);
      const route = {
        ...a.route,
        since: new Date(now - 20_000).toISOString(),
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
      };
      put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
      put('reviews.jsonl', '');

      // Older pre-cutover duplicate (-30s <= since -20s) alongside a same-SHA sibling (pre at -25s or post at -15s) that got a board-only ACK at -10s!
      put('handoffs/dup-pre-older.json', { id: 'dup-pre-older', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: new Date(now - 30_000).toISOString(), goal: 'Older pre-cutover duplicate' });
      const createdAcked = new Date(now - (ackedSide === 'pre' ? 25_000 : 15_000)).toISOString();
      const ackId = 'wake-ack-' + createHash('sha256')
        .update(JSON.stringify([a.ns, 'handoff', 'acked-sib', createdAcked, a.fromAgent, a.reviewer]))
        .digest('hex').slice(0, 16);
      put('handoffs/acked-sib.json', { id: 'acked-sib', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: createdAcked, goal: 'ACKed sibling' });
      put(`handoffs/${ackId}.json`, { id: ackId, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(now - 10_000).toISOString(), goal: 'Board-only ACK' });

      const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
      assert.doesNotMatch(waitOut, /dup-pre-older/, `${a.label}/${ackedSide}: stopped-worker wait must suppress older pre-cutover duplicate covered by same-SHA board-only ACK`);
      assert.doesNotMatch(waitOut, /acked-sib/, `${a.label}/${ackedSide}: acknowledged sibling must stay suppressed`);
    }
  }
});

test('regression: manual wait marks dispatched unacknowledged pre-cutover non-reviewable and author-mismatch handoffs awaitingReceipt so unrelated activity does not hide them', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-disp-pre-other', via: 'antigravity', conversation: 'conv-disp-pre-other', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-disp-pre-other'], session: 'antigravity:conv-disp-pre-other', reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-disp-pre-other', via: 'codex', thread: 'thread-disp-pre-other', agents: ['codex'], directOnly: true }, ns: 'thread-disp-pre-other', session: 'codex:thread-disp-pre-other', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const kind of ['non-reviewable', 'mismatch']) {
      for (const running of [false, true]) {
        const { dir, put, cli } = fixture(t);
        const now = Date.now();
        const route = {
          ...a.route,
          since: new Date(now - 10_000).toISOString(),
          reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
        };
        put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
        mkdirSync(join(dir, 'wake'), { recursive: true });
        put('reviews.jsonl', '');
        if (running) put('wake/' + a.route.name + '.service.json', { pid: process.pid, intervalSec: 60, at: now });
        const createdPre = new Date(now - 20_000).toISOString();
        const id = kind === 'non-reviewable' ? 'disp-pre-range' : 'disp-pre-mismatch';
        const ackPre = 'wake-ack-' + createHash('sha256')
          .update(JSON.stringify([a.ns, 'handoff', id, createdPre, a.fromAgent, a.reviewer]))
          .digest('hex').slice(0, 16);
        put('wake/' + a.route.name + '.json', {
          day: new Date(now).toISOString().slice(0, 10),
          sent: 1,
          walGen: 1,
          items: {
            [ackPre]: { id, from: a.fromAgent, to: a.reviewer, created: now - 20_000, at: now - 15_000, tries: 1, state: 'queued', queued: true, session: a.session },
          },
        });
        put(`handoffs/${id}.json`, kind === 'non-reviewable'
          ? { id, fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: 'abc1234..def5678', createdAt: createdPre, goal: 'Dispatched pre-cutover SHA-range review' }
          : { id, fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: '7'.repeat(40), createdAt: createdPre, goal: 'Dispatched pre-cutover relayed review --author claude' });
        put('events.jsonl', JSON.stringify({ type: 'claim_acquired', agent: a.reviewer, ts: new Date(now - 1000).toISOString() }) + '\n');

        const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
        assert.match(waitOut, new RegExp(id), `${a.label}/${kind}/running=${running}: manual wait must mark dispatched unacknowledged pre-cutover ${kind} handoff awaitingReceipt`);
      }
    }
  }
});

test('regression: ACKed PR17 plus newer stale PR18 and text-only PR17 follow-up evaluates per-PR supersession with saved and live HEADs on healthy and damaged logs', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-ack17-18', via: 'antigravity', conversation: 'conv-ack17-18', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-ack17-18'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-ack17-18', via: 'codex', thread: 'thread-ack17-18', agents: ['codex'], directOnly: true }, ns: 'thread-ack17-18', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      for (const mode of ['saved', 'live']) {
        for (const pr17Superseded of [true, false]) {
          const { dir, put } = fixture(t);
          const now = Date.now();
          const shaA = 'a'.repeat(40);
          const shaB = 'b'.repeat(40);
          const shaC = 'c'.repeat(40);
          const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
          const route = {
            ...a.route,
            reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
          };
          put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
          mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
          put('reviews.jsonl', damaged ? '{broken\n' : '');

          const rec17 = { pr: 17, currentSha: shaB, at: now - 10_000, supersededByAt: now - 10_000, aliases: { [a.reviewer]: now - 10_000 } };
          const rec18 = { pr: 18, currentSha: shaC, at: now - 10_000, supersededByAt: now - 10_000, aliases: { [a.reviewer]: now - 10_000 } };
          put('wake/reviews/' + a.route.name + '.json', {
            day: new Date(now).toISOString().slice(0, 10),
            sent: 1,
            items: {},
            ...(mode === 'saved'
              ? { superseded: { [jobA]: pr17Superseded ? { ...rec18, byPr: { '17': rec17, '18': rec18 } } : rec18 } }
              : {}),
          });

          // PR17 on shaA was ACKed; then a newer stale PR18 request + a text-only PR17 follow-up arrive on shaA!
          const created17 = new Date(now - 30_000).toISOString();
          const ack17 = 'wake-ack-' + createHash('sha256')
            .update(JSON.stringify([a.ns, 'handoff', 'pr17-a', created17, a.fromAgent, a.reviewer]))
            .digest('hex').slice(0, 16);
          put('handoffs/pr17-a.json', { id: 'pr17-a', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 17, createdAt: created17, goal: 'ACKed PR17 A' });
          put(`handoffs/${ack17}.json`, { id: ack17, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(now - 25_000).toISOString(), goal: 'ACK pr17-a' });
          put('handoffs/pr18-a-stale.json', { id: 'pr18-a-stale', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 20_000).toISOString(), goal: 'Stale PR18 A' });
          put('handoffs/followup-17-text.json', { id: 'followup-17-text', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 15_000).toISOString(), goal: 'Follow up on PR #17' });

          if (mode === 'live') {
            put('handoffs/pr18-c-head.json', { id: 'pr18-c-head', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaC, prNumber: 18, createdAt: new Date(now - 10_000).toISOString(), goal: 'Live HEAD PR18 C' });
            if (pr17Superseded) {
              put('handoffs/pr17-b-head.json', { id: 'pr17-b-head', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaB, prNumber: 17, createdAt: new Date(now - 10_000).toISOString(), goal: 'Live HEAD PR17 B' });
            }
          }

          const listPrs = mode === 'live'
            ? async () => [
              { number: 18, state: 'OPEN', headRefOid: shaC },
              ...(pr17Superseded ? [{ number: 17, state: 'OPEN', headRefOid: shaB }] : [{ number: 17, state: 'OPEN', headRefOid: shaA }]),
            ]
            : async () => { throw new Error('offline'); };

          const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, { listPrs })).report;
          assert.equal(dryRow.mail.includes('pr18-a-stale'), false, `${a.label}/damaged=${damaged}/${mode}/pr17Sup=${pr17Superseded}: must never replay stale pr18-a-stale`);
          assert.equal(dryRow.mail.includes('followup-17-text'), !pr17Superseded, `${a.label}/damaged=${damaged}/${mode}/pr17Sup=${pr17Superseded}: followup-17-text should only be delivered when PR17 is not superseded`);
        }
      }
    }
  }
});

test('regression: running-worker and damaged-log manual wait preserve dispatched unacknowledged pre-cutover reviews on both adapters', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-run-pre', via: 'antigravity', conversation: 'conv-run-pre', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-run-pre'], session: 'antigravity:conv-run-pre', reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-run-pre', via: 'codex', thread: 'thread-run-pre', agents: ['codex'], directOnly: true }, ns: 'thread-run-pre', session: 'codex:thread-run-pre', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const scenario of ['running-healthy', 'running-damaged', 'no-pool']) {
      const { dir, put, cli } = fixture(t);
      const now = Date.now();
      const sha = '8'.repeat(40);
      const route = {
        ...a.route,
        since: new Date(now - 10_000).toISOString(),
        ...(scenario === 'no-pool' ? {} : { reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 5 } }),
      };
      put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('reviews.jsonl', scenario === 'running-damaged' ? '{broken\n' : '');
      if (scenario !== 'no-pool') {
        put('wake/' + a.route.name + '.service.json', { pid: process.pid, intervalSec: 60, at: now });
        put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
      }
      const createdPre = new Date(now - 20_000).toISOString();
      const ackPre = 'wake-ack-' + createHash('sha256')
        .update(JSON.stringify([a.ns, 'handoff', 'disp-pre-run', createdPre, a.fromAgent, a.reviewer]))
        .digest('hex').slice(0, 16);
      put('wake/' + a.route.name + '.json', {
        day: new Date(now).toISOString().slice(0, 10),
        sent: 1,
        walGen: 1,
        items: {
          [ackPre]: { id: 'disp-pre-run', from: a.fromAgent, to: a.reviewer, created: now - 20_000, at: now - 15_000, tries: 1, state: 'queued', queued: true, session: a.session },
        },
      });
      put('handoffs/disp-pre-run.json', { id: 'disp-pre-run', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: createdPre, goal: 'Dispatched pre-cutover review' });
      put('events.jsonl', JSON.stringify({ type: 'claim_acquired', agent: a.reviewer, ts: new Date(now - 1000).toISOString() }) + '\n');

      const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
      assert.match(waitOut, /disp-pre-run/, `${a.label}/${scenario}: manual wait must preserve dispatched unacknowledged pre-cutover review`);
    }
  }
});

test('regression: stopped-worker and running-worker manual wait suppress tracked pre-cutover reviews when persisted supersession shows PR has advanced', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-sup-pre', via: 'antigravity', conversation: 'conv-sup-pre', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-sup-pre'], session: 'antigravity:conv-sup-pre', reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-sup-pre', via: 'codex', thread: 'thread-sup-pre', agents: ['codex'], directOnly: true }, ns: 'thread-sup-pre', session: 'codex:thread-sup-pre', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const running of [false, true]) {
      const { dir, put, cli } = fixture(t);
      const now = Date.now();
      const shaA = '9'.repeat(40);
      const shaB = 'b'.repeat(40);
      const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
      const route = {
        ...a.route,
        since: new Date(now - 10_000).toISOString(),
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
      };
      put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('reviews.jsonl', '');
      if (running) put('wake/' + a.route.name + '.service.json', { pid: process.pid, intervalSec: 60, at: now });
      put('wake/reviews/' + a.route.name + '.json', {
        day: new Date(now).toISOString().slice(0, 10),
        sent: 1,
        items: {},
        superseded: { [jobA]: { pr: 18, currentSha: shaB, at: now - 15_000, supersededByAt: now - 15_000, aliases: { [a.reviewer]: now - 15_000 } } },
      });
      const createdPre = new Date(now - 20_000).toISOString();
      const ackPre = 'wake-ack-' + createHash('sha256')
        .update(JSON.stringify([a.ns, 'handoff', 'pr18-pre-queued', createdPre, a.fromAgent, a.reviewer]))
        .digest('hex').slice(0, 16);
      put('wake/' + a.route.name + '.json', {
        day: new Date(now).toISOString().slice(0, 10),
        sent: 1,
        walGen: 1,
        items: {
          [ackPre]: { id: 'pr18-pre-queued', from: a.fromAgent, to: a.reviewer, created: now - 20_000, at: now - 18_000, tries: 1, state: 'queued', queued: true, session: a.session },
        },
      });
      put('handoffs/pr18-pre-queued.json', { id: 'pr18-pre-queued', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: createdPre, goal: 'Obsolete queued pre-cutover PR18 review' });

      const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
      assert.doesNotMatch(waitOut, /pr18-pre-queued/, `${a.label}/running=${running}: wait must suppress tracked pre-cutover review when persisted supersession shows PR has advanced`);
    }
  }
});

test('regression: stale PR18 does not replay over valid PR17 text follow-up when PR17 ACK predates target.since or HEAD revert cleared byPr[17]', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-pre17-18', via: 'antigravity', conversation: 'conv-pre17-18', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-pre17-18'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-pre17-18', via: 'codex', thread: 'thread-pre17-18', agents: ['codex'], directOnly: true }, ns: 'thread-pre17-18', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      for (const scenario of ['pre-since-ack', 'reverted-cleared-bypr']) {
        const { dir, put } = fixture(t);
        const now = Date.now();
        const shaA = 'a'.repeat(40);
        const shaC = 'c'.repeat(40);
        const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
        const route = {
          ...a.route,
          ...(scenario === 'pre-since-ack' ? { since: new Date(now - 25_000).toISOString() } : {}),
          reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
        };
        put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
        mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
        put('reviews.jsonl', damaged ? '{broken\n' : '');

        const rec18 = { pr: 18, currentSha: shaC, at: now - 10_000, supersededByAt: now - 10_000, aliases: { [a.reviewer]: now - 10_000 } };
        put('wake/reviews/' + a.route.name + '.json', {
          day: new Date(now).toISOString().slice(0, 10),
          sent: 1,
          items: {},
          superseded: { [jobA]: rec18 },
        });

        if (scenario === 'pre-since-ack') {
          // PR17 ACK predates target.since (-35s <= -25s), while stale PR18 and valid PR17 text follow-up are post-cutover.
          const created17 = new Date(now - 35_000).toISOString();
          const ack17 = 'wake-ack-' + createHash('sha256')
            .update(JSON.stringify([a.ns, 'handoff', 'pr17-pre', created17, a.fromAgent, a.reviewer]))
            .digest('hex').slice(0, 16);
          put('handoffs/pr17-pre.json', { id: 'pr17-pre', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 17, createdAt: created17, goal: 'Pre-since PR17 A' });
          put(`handoffs/${ack17}.json`, { id: ack17, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(now - 30_000).toISOString(), goal: 'ACK pr17-pre' });
        }
        // In reverted-cleared-bypr: original PR17 handoff expired and revert cleared byPr['17'], leaving only rec18 + stale PR18 + valid PR17 text follow-up.
        put('handoffs/pr18-stale-a.json', { id: 'pr18-stale-a', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 20_000).toISOString(), goal: 'Stale PR18 A' });
        put('handoffs/followup-17-valid.json', { id: 'followup-17-valid', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 15_000).toISOString(), goal: 'Please check PR #17 again' });

        const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => { throw new Error('offline'); } })).report;
        assert.equal(dryRow.mail.includes('pr18-stale-a'), false, `${a.label}/damaged=${damaged}/${scenario}: stale pr18-stale-a must not replay`);
        assert.deepEqual(dryRow.mail, ['followup-17-valid'], `${a.label}/damaged=${damaged}/${scenario}: valid PR17 text follow-up must be delivered`);
      }
    }
  }
});

test('regression: pendingReviewPrs includes pre-target.since requests so wait detects HEAD revert back to queued SHA', async (t) => {
  const { createHash } = await import('node:crypto');
  const { pendingReviewPrs, splitReviews } = await import('../skills/agent-coop/scripts/wake-reviews.mjs');
  const now = Date.now();
  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);
  const jobA = createHash('sha256').update(JSON.stringify(['codex', 'antigravity', shaA]).toLowerCase()).digest('hex');
  const target = {
    name: 'ag-revert-pre',
    via: 'antigravity',
    conversation: 'conv-revert-pre',
    agents: ['antigravity'],
    since: new Date(now - 10_000).toISOString(),
    reviewPool: { reviewer: 'antigravity', maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
  };
  const h = { id: 'pr18-pre-queued', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 20_000).toISOString(), goal: 'Queued pre-cutover PR18 review' };
  const board = { handoffs: [h], reviewed: new Set(), events: [], mail: [], locks: [] };
  const opts = { maxAgeHours: 24 };
  const prs = pendingReviewPrs(board, [target], now, opts, 'owner/test-repo', () => ({
    [jobA]: { pr: 18, currentSha: shaB, at: now - 15_000, supersededByAt: now - 15_000, aliases: { antigravity: now - 15_000 } },
  }));
  assert.deepEqual(prs, [18], 'pendingReviewPrs must include pre-target.since requests within maxAgeHours so wait can detect HEAD revert');

  // With PR #18 reverted back to shaA in openPrHeads, splitReviews must NOT suppress the queued pre-cutover review.
  const ack = 'wake-ack-pre18';
  const trackedItems = { [ack]: { id: h.id, state: 'queued', queued: true, at: now - 18_000 } };
  const persistedSuperseded = { [jobA]: { pr: 18, currentSha: shaB, at: now - 15_000, supersededByAt: now - 15_000, aliases: { antigravity: now - 15_000 } } };
  const reverted = splitReviews(board, target, now, opts, {
    onlyVerdicts: true,
    trackedItems,
    ackFor: () => ack,
    waitingFor: ['antigravity'],
    openPrHeads: new Map([[18, shaA]]),
    persistedSuperseded,
    repo: 'owner/test-repo',
  });
  assert.deepEqual(reverted.handoffs.map(x => x.id), ['pr18-pre-queued'], 'reverted HEAD back to queued SHA must unsuppress pre-cutover review in wait');
});

test('regression: live pre-cutover supersession suppresses queued text-only follow-up to an ACKed explicit PR once newer request targets live HEAD', async (t) => {
  const { createHash } = await import('node:crypto');
  const { splitReviews } = await import('../skills/agent-coop/scripts/wake-reviews.mjs');
  const adapters = [
    { label: 'antigravity', route: { name: 'ag-live-txt-pre', via: 'antigravity', conversation: 'conv-live-txt-pre', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-live-txt-pre', via: 'codex', thread: 'thread-live-txt-pre', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const onlyVerdicts of [true, false]) {
      const now = Date.now();
      const shaA = 'a'.repeat(40);
      const shaB = 'b'.repeat(40);
      const route = {
        ...a.route,
        since: new Date(now - 10_000).toISOString(),
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
      };
      const pr18Orig = { id: 'pr18-orig-pre', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 30_000).toISOString(), goal: 'ACKed explicit PR18 A' };
      const textFollow = { id: 'followup-18-pre', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 20_000).toISOString(), goal: 'Follow up on PR #18' };
      const pr18Head = { id: 'pr18-head-post', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaB, prNumber: 18, createdAt: new Date(now - 5000).toISOString(), goal: 'New HEAD PR18 B' };
      const board = { handoffs: [pr18Orig, textFollow, pr18Head], reviewed: new Set(), events: [], mail: [], locks: [] };
      const ackMap = new Map([[pr18Orig, 'ack-orig'], [textFollow, 'ack-fu'], [pr18Head, 'ack-head']]);
      const trackedItems = {
        'ack-orig': { id: pr18Orig.id, state: 'confirmed', at: now - 25_000 },
        'ack-fu': { id: textFollow.id, state: 'queued', queued: true, at: now - 18_000 },
      };
      const out = splitReviews(board, route, now, { maxAgeHours: 24 }, {
        onlyVerdicts,
        confirmedDispatch: (h) => (h === pr18Orig ? now - 25_000 : undefined),
        trackedItems,
        ackFor: (h) => ackMap.get(h),
        waitingFor: [a.reviewer],
        openPrHeads: new Map([[18, shaB]]),
        repo: 'owner/test-repo',
      });
      assert.equal(out.handoffs.some(h => h.id === 'followup-18-pre'), false, `${a.label}/onlyVerdicts=${onlyVerdicts}: queued pre-cutover text-only follow-up to ACKed PR18 must be suppressed by live HEAD supersession`);
    }
  }
});

test('regression: healthy running-worker wait honors heldJobs and ledgerInvalid for tracked pre-cutover reviews on both adapters', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-run-guard', via: 'antigravity', conversation: 'conv-run-guard', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-run-guard'], session: 'antigravity:conv-run-guard', reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-run-guard', via: 'codex', thread: 'thread-run-guard', agents: ['codex'], directOnly: true }, ns: 'thread-run-guard', session: 'codex:thread-run-guard', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const mode of ['running-job', 'malformed-ledger']) {
      const { dir, put, cli } = fixture(t);
      const now = Date.now();
      const sha = mode === 'running-job' ? 'd'.repeat(40) : 'e'.repeat(40);
      const jobId = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, sha]).toLowerCase()).digest('hex');
      const route = {
        ...a.route,
        since: new Date(now - 10_000).toISOString(),
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
      };
      put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('reviews.jsonl', '');
      put('wake/' + a.route.name + '.service.json', { pid: process.pid, intervalSec: 60, at: now });
      put('wake/reviews/' + a.route.name + '.json', mode === 'running-job'
        ? { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: { [jobId]: { state: 'running', at: now - 5000 } } }
        : '{broken\n');

      const createdPre = new Date(now - 20_000).toISOString();
      const ackPre = 'wake-ack-' + createHash('sha256')
        .update(JSON.stringify([a.ns, 'handoff', 'disp-pre-guarded', createdPre, a.fromAgent, a.reviewer]))
        .digest('hex').slice(0, 16);
      put('wake/' + a.route.name + '.json', {
        day: new Date(now).toISOString().slice(0, 10),
        sent: 1,
        walGen: 1,
        items: {
          [ackPre]: { id: 'disp-pre-guarded', from: a.fromAgent, to: a.reviewer, created: now - 20_000, at: now - 15_000, tries: 1, state: 'queued', queued: true, session: a.session },
        },
      });
      put('handoffs/disp-pre-guarded.json', { id: 'disp-pre-guarded', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: sha, createdAt: createdPre, goal: 'Tracked pre-cutover review blocked by running job or malformed ledger' });

      const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
      assert.doesNotMatch(waitOut, /disp-pre-guarded/, `${a.label}/${mode}: healthy running-worker wait must honor ${mode} and not expose tracked pre-cutover review`);
    }
  }
});

test('regression: conflicting multi-PR sibling does not disable independent PR filtering or replay stale PR18 over valid PR17 text follow-up', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-conf-sib', via: 'antigravity', conversation: 'conv-conf-sib', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-conf-sib', via: 'codex', thread: 'thread-conf-sib', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      for (const mode of ['saved', 'live']) {
        const { dir, put } = fixture(t);
        const now = Date.now();
        const shaA = 'a'.repeat(40);
        const shaC = 'c'.repeat(40);
        const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
        const route = {
          ...a.route,
          reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
        };
        put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
        mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
        put('reviews.jsonl', damaged ? '{broken\n' : '');
        const rec18 = { pr: 18, currentSha: shaC, at: now - 10_000, supersededByAt: now - 10_000, aliases: { [a.reviewer]: now - 10_000 } };
        put('wake/reviews/' + a.route.name + '.json', {
          day: new Date(now).toISOString().slice(0, 10),
          sent: 1,
          items: {},
          ...(mode === 'saved' ? { superseded: { [jobA]: rec18 } } : {}),
        });

        // Oldest is stale PR18, followed by valid PR17 text follow-up and a conflicting multi-PR sibling!
        put('handoffs/pr18-stale-conf.json', { id: 'pr18-stale-conf', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 20_000).toISOString(), goal: 'Stale PR18 A' });
        put('handoffs/followup-17-conf.json', { id: 'followup-17-conf', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 15_000).toISOString(), goal: 'Please check PR #17' });
        put('handoffs/ambig-17-18.json', { id: 'ambig-17-18', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 12_000).toISOString(), goal: 'Review PR #17 and PR #18' });
        if (mode === 'live') {
          put('handoffs/pr18-head-conf.json', { id: 'pr18-head-conf', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaC, prNumber: 18, createdAt: new Date(now - 10_000).toISOString(), goal: 'New HEAD PR18 C' });
        }

        const listPrs = mode === 'live'
          ? async () => [{ number: 18, state: 'OPEN', headRefOid: shaC }]
          : async () => { throw new Error('offline'); };
        const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, { listPrs })).report;
        assert.equal(dryRow.mail.includes('pr18-stale-conf'), false, `${a.label}/damaged=${damaged}/${mode}: stale PR18 must not replay despite conflicting sibling`);
        assert.equal(dryRow.mail.includes('followup-17-conf'), true, `${a.label}/damaged=${damaged}/${mode}: valid PR17 text follow-up must be selected instead of stale PR18`);
      }
    }
  }
});

test('regression: plain post-cutover follow-up retains pre-cutover explicit PR anchor for live HEAD supersession on healthy and damaged logs', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-plain-preanc', via: 'antigravity', conversation: 'conv-plain-preanc', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-plain-preanc'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-plain-preanc', via: 'codex', thread: 'thread-plain-preanc', agents: ['codex'], directOnly: true }, ns: 'thread-plain-preanc', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = 'a'.repeat(40);
      const shaB = 'b'.repeat(40);
      const route = {
        ...a.route,
        since: new Date(now - 20_000).toISOString(),
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
      };
      put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('reviews.jsonl', damaged ? '{broken\n' : '');
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });

      // Pre-cutover explicit PR #18 anchor (ACKed), post-cutover plain follow-up on shaA, and live HEAD PR #18 on shaB!
      const createdPre = new Date(now - 30_000).toISOString();
      const ackPre = 'wake-ack-' + createHash('sha256')
        .update(JSON.stringify([a.ns, 'handoff', 'pr18-pre-anc', createdPre, a.fromAgent, a.reviewer]))
        .digest('hex').slice(0, 16);
      put('handoffs/pr18-pre-anc.json', { id: 'pr18-pre-anc', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: createdPre, goal: 'Pre-cutover PR18 A' });
      put(`handoffs/${ackPre}.json`, { id: ackPre, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(now - 25_000).toISOString(), goal: 'ACK pr18-pre-anc' });
      put('handoffs/plain-post-fu.json', { id: 'plain-post-fu', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 15_000).toISOString(), goal: 'Please re-check this commit' });
      put('handoffs/pr18-live-head.json', { id: 'pr18-live-head', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaB, prNumber: 18, createdAt: new Date(now - 5000).toISOString(), goal: 'Live HEAD PR18 B' });

      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {
        listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaB }],
      })).report;
      assert.equal(dryRow.mail.includes('plain-post-fu'), false, `${a.label}/damaged=${damaged}: plain post-cutover follow-up must inherit pre-cutover PR18 anchor and be suppressed by live HEAD`);
    }
  }
});

test('regression: pre-cutover saved supersession honors newer explicit re-review anchors and never suppresses queued plain PR17 follow-up using unrelated PR18 coverage', async (t) => {
  const { createHash } = await import('node:crypto');
  const { splitReviews } = await import('../skills/agent-coop/scripts/wake-reviews.mjs');
  const adapters = [
    { label: 'antigravity', route: { name: 'ag-pre-saved', via: 'antigravity', conversation: 'conv-pre-saved', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-pre-saved', via: 'codex', thread: 'thread-pre-saved', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const onlyVerdicts of [true, false]) {
      const now = Date.now();
      const shaA = 'a'.repeat(40);
      const shaC = 'c'.repeat(40);
      const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
      const route = {
        ...a.route,
        since: new Date(now - 10_000).toISOString(),
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
      };

      // Case A: Queued plain follow-up anchored to PR17 alongside unrelated saved PR18 coverage must NOT be suppressed!
      const pr17Anc = { id: 'pr17-pre-anc', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 17, createdAt: new Date(now - 30_000).toISOString(), goal: 'ACKed PR17 A' };
      const plain17 = { id: 'plain-17-pre', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 20_000).toISOString(), goal: 'Please check again' };
      const rec18 = { pr: 18, currentSha: shaC, at: now - 15_000, supersededByAt: now - 15_000, aliases: { [a.reviewer]: now - 15_000 } };
      const outA = splitReviews(
        { handoffs: [pr17Anc, plain17], reviewed: new Set(), events: [], mail: [], locks: [] },
        route, now, { maxAgeHours: 24 },
        {
          onlyVerdicts,
          confirmedDispatch: (h) => (h === pr17Anc ? now - 25_000 : undefined),
          trackedItems: { 'ack-p17': { id: plain17.id, state: 'queued', queued: true, at: now - 18_000 } },
          ackFor: (h) => (h === plain17 ? 'ack-p17' : 'ack-anc'),
          waitingFor: [a.reviewer],
          persistedSuperseded: { [jobA]: rec18 },
          repo: 'owner/test-repo',
        },
      );
      assert.equal(outA.handoffs.some(h => h.id === 'plain-17-pre'), true, `${a.label}/onlyVerdicts=${onlyVerdicts}: unrelated PR18 saved coverage must NOT suppress queued plain PR17 follow-up`);

      // Case B: Newer explicit PR18 re-review anchor (>= supCutoff) reactivates PR18, so queued text-only/old pre-cutover PR18 review must NOT be suppressed by stale saved cutoff!
      const pr18Old = { id: 'pr18-old-pre', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 30_000).toISOString(), goal: 'Original PR18 A' };
      const pr18React = { id: 'pr18-react-pre', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 14_000).toISOString(), goal: 'Reactivated PR18 A' };
      const text18Pre = { id: 'text-18-pre', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 12_000).toISOString(), goal: 'Follow up on PR #18' };
      const rec18Old = { pr: 18, currentSha: shaC, at: now - 20_000, supersededByAt: now - 20_000, aliases: { [a.reviewer]: now - 20_000 } };
      const outB = splitReviews(
        { handoffs: [pr18Old, pr18React, text18Pre], reviewed: new Set(), events: [], mail: [], locks: [] },
        route, now, { maxAgeHours: 24 },
        {
          onlyVerdicts,
          confirmedDispatch: (h) => (h === pr18Old ? now - 25_000 : h === pr18React ? now - 13_000 : undefined),
          trackedItems: { 'ack-t18': { id: text18Pre.id, state: 'queued', queued: true, at: now - 11_000 } },
          ackFor: (h) => (h === text18Pre ? 'ack-t18' : 'ack-' + h.id),
          waitingFor: [a.reviewer],
          persistedSuperseded: { [jobA]: rec18Old },
          repo: 'owner/test-repo',
        },
      );
      assert.equal(outB.handoffs.some(h => h.id === 'text-18-pre'), true, `${a.label}/onlyVerdicts=${onlyVerdicts}: newer explicit PR18 re-review anchor must override stale saved cutoff for queued pre-cutover follow-up`);
    }
  }
});

test('regression: live supersession rejects newer HEAD requests with mismatched explicit --author across pre-cutover, single-PR, and multi-PR paths', async (t) => {
  const { splitReviews } = await import('../skills/agent-coop/scripts/wake-reviews.mjs');
  const adapters = [
    { label: 'antigravity', route: { name: 'ag-mis-head', via: 'antigravity', conversation: 'conv-mis-head', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-mis-head', via: 'codex', thread: 'thread-mis-head', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    const now = Date.now();
    const shaA = 'a'.repeat(40);
    const shaB = 'b'.repeat(40);
    const route = {
      ...a.route,
      since: new Date(now - 10_000).toISOString(),
      reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
    };

    // 1) Pre-cutover path (both stopped and running wait): mismatched --author claude on shaB must NOT suppress original author's queued review on shaA!
    for (const onlyVerdicts of [true, false]) {
      const preOrig = { id: 'pr18-pre-orig', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 20_000).toISOString(), goal: 'Original PR18 A' };
      const misHead = { id: 'pr18-mis-head', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaB, prNumber: 18, createdAt: new Date(now - 5000).toISOString(), goal: 'Relayed PR18 B --author claude' };
      const outPre = splitReviews(
        { handoffs: [preOrig, misHead], reviewed: new Set(), events: [], mail: [], locks: [] },
        route, now, { maxAgeHours: 24 },
        {
          onlyVerdicts,
          trackedItems: { 'ack-pre': { id: preOrig.id, state: 'queued', queued: true, at: now - 18_000 } },
          ackFor: (h) => (h === preOrig ? 'ack-pre' : 'ack-mis'),
          waitingFor: [a.reviewer],
          openPrHeads: new Map([[18, shaB]]),
          repo: 'owner/test-repo',
        },
      );
      assert.equal(outPre.handoffs.some(h => h.id === 'pr18-pre-orig'), true, `${a.label}/pre/onlyVerdicts=${onlyVerdicts}: mismatched --author on newer HEAD must NOT suppress original author's queued pre-cutover review`);
    }

    // 2) Single-PR post-cutover path & Multi-PR post-cutover path: mismatched --author claude on shaB must NOT supersede shaA!
    const postOrig = { id: 'pr18-post-orig', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 8000).toISOString(), goal: 'Post-cutover PR18 A' };
    const misHead = { id: 'pr18-mis-head2', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaB, prNumber: 18, createdAt: new Date(now - 3000).toISOString(), goal: 'Relayed PR18 B --author claude' };
    const outSingle = splitReviews(
      { handoffs: [postOrig, misHead], reviewed: new Set(), events: [], mail: [], locks: [] },
      route, now, { maxAgeHours: 24 },
      { openPrHeads: new Map([[18, shaB]]), repo: 'owner/test-repo' },
    );
    assert.equal(outSingle.requests.find(r => r.sha === shaA)?.superseded, undefined, `${a.label}/single-PR: mismatched --author on newer HEAD must NOT supersede post-cutover PR18`);

    const postPr17 = { id: 'pr17-post-orig', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 17, createdAt: new Date(now - 7000).toISOString(), goal: 'Post-cutover PR17 A' };
    const outMulti = splitReviews(
      { handoffs: [postOrig, postPr17, misHead], reviewed: new Set(), events: [], mail: [], locks: [] },
      route, now, { maxAgeHours: 24 },
      { openPrHeads: new Map([[18, shaB]]), repo: 'owner/test-repo' },
    );
    const multiRev = outMulti.requests.find(r => r.sha === shaA);
    assert.equal(multiRev?.handoffs.some(h => h.id === 'pr18-post-orig'), true, `${a.label}/multi-PR: mismatched --author on newer HEAD must NOT suppress PR18 in multi-PR group`);
  }
});

test('regression: acknowledged pre-cutover PR17 anchor followed by plain request and stale PR18 does not suppress plain request with live or saved PR18 coverage', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-pre17-plain18', via: 'antigravity', conversation: 'conv-pre17-plain18', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-pre17-plain18'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-pre17-plain18', via: 'codex', thread: 'thread-pre17-plain18', agents: ['codex'], directOnly: true }, ns: 'thread-pre17-plain18', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      for (const mode of ['saved', 'live']) {
        const { dir, put } = fixture(t);
        const now = Date.now();
        const shaA = 'a'.repeat(40);
        const shaC = 'c'.repeat(40);
        const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
        const route = {
          ...a.route,
          since: new Date(now - 25_000).toISOString(),
          reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
        };
        put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
        mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
        put('reviews.jsonl', damaged ? '{broken\n' : '');
        const rec18 = { pr: 18, currentSha: shaC, at: now - 10_000, supersededByAt: now - 10_000, aliases: { [a.reviewer]: now - 10_000 } };
        put('wake/reviews/' + a.route.name + '.json', {
          day: new Date(now).toISOString().slice(0, 10),
          sent: 1,
          items: {},
          ...(mode === 'saved' ? { superseded: { [jobA]: rec18 } } : {}),
        });

        // Pre-cutover ACKed PR17 anchor, then post-cutover plain request, then stale PR18 on the same SHA!
        const created17 = new Date(now - 35_000).toISOString();
        const ack17 = 'wake-ack-' + createHash('sha256')
          .update(JSON.stringify([a.ns, 'handoff', 'pr17-pre-anc', created17, a.fromAgent, a.reviewer]))
          .digest('hex').slice(0, 16);
        put('handoffs/pr17-pre-anc.json', { id: 'pr17-pre-anc', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 17, createdAt: created17, goal: 'Pre-cutover PR17 A' });
        put(`handoffs/${ack17}.json`, { id: ack17, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(now - 30_000).toISOString(), goal: 'ACK pr17-pre-anc' });
        put('handoffs/plain-ambig-req.json', { id: 'plain-ambig-req', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 20_000).toISOString(), goal: 'Please review this commit' });
        put('handoffs/pr18-stale-later.json', { id: 'pr18-stale-later', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 15_000).toISOString(), goal: 'Stale PR18 A' });
        if (mode === 'live') {
          put('handoffs/pr18-head-live.json', { id: 'pr18-head-live', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaC, prNumber: 18, createdAt: new Date(now - 5000).toISOString(), goal: 'Live HEAD PR18 C' });
        }

        const listPrs = mode === 'live'
          ? async () => [{ number: 18, state: 'OPEN', headRefOid: shaC }]
          : async () => { throw new Error('offline'); };
        const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, { listPrs })).report;
        assert.equal(dryRow.mail.includes('pr18-stale-later'), false, `${a.label}/damaged=${damaged}/${mode}: stale PR18 must be suppressed`);
        assert.equal(dryRow.mail.includes('plain-ambig-req'), true, `${a.label}/damaged=${damaged}/${mode}: ambiguous plain request after pre-cutover PR17 anchor must NOT be suppressed by PR18 coverage`);
      }
    }
  }
});

test('regression: bare-hash Review #17 anchor with only saved PR18 context prevents unrelated PR18 coverage from suppressing queued plain pre-cutover follow-up', async (t) => {
  const { createHash } = await import('node:crypto');
  const { splitReviews } = await import('../skills/agent-coop/scripts/wake-reviews.mjs');
  const adapters = [
    { label: 'antigravity', route: { name: 'ag-bare17-pre', via: 'antigravity', conversation: 'conv-bare17-pre', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-bare17-pre', via: 'codex', thread: 'thread-bare17-pre', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const onlyVerdicts of [true, false]) {
      const now = Date.now();
      const shaA = 'a'.repeat(40);
      const shaC = 'c'.repeat(40);
      const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
      const route = {
        ...a.route,
        since: new Date(now - 10_000).toISOString(),
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 5 },
      };
      // Only saved PR18 supplies explicit PR context; group has an ACKed bare-hash 'Review #17' + queued plain pre-cutover follow-up!
      const bare17 = { id: 'bare-17-anc', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 30_000).toISOString(), goal: 'Review #17' };
      const plainPre = { id: 'plain-bare17-pre', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 20_000).toISOString(), goal: 'Please check again' };
      const rec18 = { pr: 18, currentSha: shaC, at: now - 15_000, supersededByAt: now - 15_000, aliases: { [a.reviewer]: now - 15_000 } };
      const out = splitReviews(
        { handoffs: [bare17, plainPre], reviewed: new Set(), events: [], mail: [], locks: [] },
        route, now, { maxAgeHours: 24 },
        {
          onlyVerdicts,
          confirmedDispatch: (h) => (h === bare17 ? now - 25_000 : undefined),
          trackedItems: { 'ack-plain': { id: plainPre.id, state: 'queued', queued: true, at: now - 18_000 } },
          ackFor: (h) => (h === plainPre ? 'ack-plain' : 'ack-bare'),
          waitingFor: [a.reviewer],
          persistedSuperseded: { [jobA]: rec18 },
          repo: 'owner/test-repo',
        },
      );
      assert.equal(out.handoffs.some(h => h.id === 'plain-bare17-pre'), true, `${a.label}/onlyVerdicts=${onlyVerdicts}: bare-hash Review #17 anchor must prevent unrelated saved PR18 from suppressing queued plain pre-cutover follow-up`);
    }
  }
});

test('regression: acknowledged PR18 persists supersession and clears on revert alongside lone active conflicting handoff or pre-cutover PR17 text reference with active plain follow-up', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-ack18-pers', via: 'antigravity', conversation: 'conv-ack18-pers', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-ack18-pers'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-ack18-pers', via: 'codex', thread: 'thread-ack18-pers', agents: ['codex'], directOnly: true }, ns: 'thread-ack18-pers', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      for (const variant of ['lone-conflict', 'pre-text17-plain']) {
        for (const op of ['persist', 'clear-revert']) {
          const { dir, put } = fixture(t);
          const now = Date.now();
          const shaA = 'a'.repeat(40);
          const shaC = 'c'.repeat(40);
          const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
          const route = {
            ...a.route,
            ...(variant === 'pre-text17-plain' ? { since: new Date(now - 25_000).toISOString() } : {}),
            reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
          };
          put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
          mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
          const ledgerPath = join(dir, 'wake/reviews/' + a.route.name + '.json');
          put('reviews.jsonl', damaged ? '{broken\n' : '');
          const savedRec18 = { pr: 18, currentSha: shaC, at: now - 15_000, supersededByAt: now - 15_000, aliases: { [a.reviewer]: now - 15_000 } };
          put('wake/reviews/' + a.route.name + '.json', {
            day: new Date(now).toISOString().slice(0, 10),
            sent: 1,
            items: {},
            ...(op === 'clear-revert' ? { superseded: { [jobA]: savedRec18 } } : {}),
          });

          // Post-cutover ACKed PR18 on shaA
          const created18 = new Date(now - 20_000).toISOString();
          const ack18 = 'wake-ack-' + createHash('sha256')
            .update(JSON.stringify([a.ns, 'handoff', 'pr18-ack-main', created18, a.fromAgent, a.reviewer]))
            .digest('hex').slice(0, 16);
          put('handoffs/pr18-ack-main.json', { id: 'pr18-ack-main', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: created18, goal: 'ACKed PR18 A' });
          put(`handoffs/${ack18}.json`, { id: ack18, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(now - 18_000).toISOString(), goal: 'ACK pr18-ack-main' });

          if (variant === 'lone-conflict') {
            put('handoffs/lone-conf.json', { id: 'lone-conf', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 12_000).toISOString(), goal: 'Review PR #17 and PR #18' });
          } else {
            // Pre-cutover PR17 text-only reference + active plain follow-up
            put('handoffs/pre-txt17.json', { id: 'pre-txt17', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 30_000).toISOString(), goal: 'Follow up on PR #17' });
            put('handoffs/active-plain.json', { id: 'active-plain', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 12_000).toISOString(), goal: 'Please check this commit' });
          }

          if (op === 'persist') {
            put('handoffs/pr18-head-new.json', { id: 'pr18-head-new', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaC, prNumber: 18, createdAt: new Date(now - 5000).toISOString(), goal: 'New HEAD PR18 C' });
          }

          const listPrs = async () => [{ number: 18, state: 'OPEN', headRefOid: op === 'persist' ? shaC : shaA }];
          await wake.pass(dir, {}, { send: async () => ({ queued: true }), listPrs });
          const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
          if (op === 'persist') {
            assert.equal(ledger.superseded?.[jobA]?.pr, 18, `${a.label}/damaged=${damaged}/${variant}/${op}: acknowledged PR18 must persist supersession`);
          } else {
            assert.equal(ledger.superseded?.[jobA], undefined, `${a.label}/damaged=${damaged}/${variant}/${op}: acknowledged PR18 must clear saved supersession on HEAD revert`);
          }
        }
      }
    }
  }
});

test('regression: acknowledged pre-cutover PR17 anchor with active plain request, stale PR18, and uncovered PR18 on another alias never suppresses the ambiguous plain request', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-multi-alias-plain', via: 'antigravity', conversation: 'conv-multi-alias-plain', agents: ['antigravity', 'desk'], directOnly: true }, ns: ['antigravity', 'conv-multi-alias-plain'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-multi-alias-plain', via: 'codex', thread: 'thread-multi-alias-plain', agents: ['codex', 'desk'], directOnly: true }, ns: 'thread-multi-alias-plain', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      for (const mode of ['saved', 'live']) {
        const { dir, put } = fixture(t);
        const now = Date.now();
        const shaA = 'a'.repeat(40);
        const shaC = 'c'.repeat(40);
        const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
        const route = {
          ...a.route,
          since: new Date(now - 25_000).toISOString(),
          reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
        };
        put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
        mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
        put('reviews.jsonl', damaged ? '{broken\n' : '');
        const rec18 = { pr: 18, currentSha: shaC, at: now - 10_000, supersededByAt: now - 10_000, aliases: { [a.reviewer]: now - 10_000 } };
        put('wake/reviews/' + a.route.name + '.json', {
          day: new Date(now).toISOString().slice(0, 10),
          sent: 1,
          items: {},
          ...(mode === 'saved' ? { superseded: { [jobA]: rec18 } } : {}),
        });

        // Pre-cutover ACKed PR17 anchor + active plain on primary + stale PR18 on primary + uncovered PR18 on desk!
        const created17 = new Date(now - 35_000).toISOString();
        const ack17 = 'wake-ack-' + createHash('sha256')
          .update(JSON.stringify([a.ns, 'handoff', 'pr17-pre-ma', created17, a.fromAgent, a.reviewer]))
          .digest('hex').slice(0, 16);
        put('handoffs/pr17-pre-ma.json', { id: 'pr17-pre-ma', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 17, createdAt: created17, goal: 'Pre-cutover PR17 A' });
        put(`handoffs/${ack17}.json`, { id: ack17, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(now - 30_000).toISOString(), goal: 'ACK pr17-pre-ma' });
        put('handoffs/plain-primary.json', { id: 'plain-primary', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 20_000).toISOString(), goal: 'Please check this commit' });
        put('handoffs/pr18-stale-primary.json', { id: 'pr18-stale-primary', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 18_000).toISOString(), goal: 'Stale PR18 primary' });
        put('handoffs/pr18-uncovered-desk.json', { id: 'pr18-uncovered-desk', fromAgent: a.fromAgent, toAgent: 'desk', mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 15_000).toISOString(), goal: 'Uncovered PR18 desk' });
        if (mode === 'live') {
          put('handoffs/pr18-head-primary.json', { id: 'pr18-head-primary', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaC, prNumber: 18, createdAt: new Date(now - 5000).toISOString(), goal: 'Live HEAD PR18 primary' });
        }

        const listPrs = mode === 'live'
          ? async () => [{ number: 18, state: 'OPEN', headRefOid: shaC }]
          : async () => { throw new Error('offline'); };
        const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, { listPrs })).report;
        assert.equal(dryRow.mail.includes('pr18-stale-primary'), false, `${a.label}/damaged=${damaged}/${mode}: stale PR18 on primary must be suppressed`);
        assert.equal(dryRow.mail.includes('plain-primary'), true, `${a.label}/damaged=${damaged}/${mode}: ambiguous plain request on primary must NOT be suppressed when uncovered PR18 remains on desk`);
      }
    }
  }
});

test('regression: saved-only PR17 coverage with live PR18 supersession filters stale PR18 without suppressing surviving plain request on first or second pass', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-saved17-live18', via: 'antigravity', conversation: 'conv-saved17-live18', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-saved17-live18', via: 'codex', thread: 'thread-saved17-live18', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = 'a'.repeat(40);
      const shaB = 'b'.repeat(40);
      const shaC = 'c'.repeat(40);
      const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
      };
      put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('reviews.jsonl', damaged ? '{broken\n' : '');
      // Saved-only PR17 coverage (no PR17 handoff left on disk!) + active plain request + active stale PR18 with live HEAD!
      const rec17 = { pr: 17, currentSha: shaB, at: now - 15_000, supersededByAt: now - 15_000, aliases: { [a.reviewer]: now - 15_000 } };
      put('wake/reviews/' + a.route.name + '.json', {
        day: new Date(now).toISOString().slice(0, 10),
        sent: 1,
        items: {},
        superseded: { [jobA]: rec17 },
      });
      put('handoffs/plain-unscoped.json', { id: 'plain-unscoped', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 20_000).toISOString(), goal: 'Please review this commit' });
      put('handoffs/pr18-live-stale.json', { id: 'pr18-live-stale', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 18_000).toISOString(), goal: 'Stale PR18 A' });
      put('handoffs/pr18-live-head.json', { id: 'pr18-live-head', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaC, prNumber: 18, createdAt: new Date(now - 5000).toISOString(), goal: 'Live HEAD PR18 C' });

      const listPrs = async () => [{ number: 18, state: 'OPEN', headRefOid: shaC }];
      const [pass1] = (await wake.pass(dir, { 'dry-run': true }, { listPrs })).report;
      assert.equal(pass1.mail.includes('pr18-live-stale'), false, `${a.label}/damaged=${damaged}/pass1: stale PR18 must be suppressed`);
      assert.equal(pass1.mail.includes('plain-unscoped'), true, `${a.label}/damaged=${damaged}/pass1: surviving plain request must NOT inherit saved-only PR17 coverage on first pass`);

      const [livePass1] = (await wake.pass(dir, {}, { send: async () => ({ queued: true }), listPrs })).report;
      assert.equal(livePass1.mail.includes('plain-unscoped'), true, `${a.label}/damaged=${damaged}/livePass1: live pass 1 must deliver plain-unscoped`);
    }
  }
});

test('regression: acknowledged pre-cutover PR18 alongside lone active conflicting handoff persists supersession and clears on HEAD revert', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-pre18-conf', via: 'antigravity', conversation: 'conv-pre18-conf', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-pre18-conf'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-pre18-conf', via: 'codex', thread: 'thread-pre18-conf', agents: ['codex'], directOnly: true }, ns: 'thread-pre18-conf', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      for (const op of ['persist', 'clear-revert']) {
        const { dir, put } = fixture(t);
        const now = Date.now();
        const shaA = 'a'.repeat(40);
        const shaC = 'c'.repeat(40);
        const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
        const route = {
          ...a.route,
          since: new Date(now - 25_000).toISOString(),
          reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
        };
        put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
        mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
        const ledgerPath = join(dir, 'wake/reviews/' + a.route.name + '.json');
        put('reviews.jsonl', damaged ? '{broken\n' : '');
        const savedRec18 = { pr: 18, currentSha: shaC, at: now - 15_000, supersededByAt: now - 15_000, aliases: { [a.reviewer]: now - 15_000 } };
        put('wake/reviews/' + a.route.name + '.json', {
          day: new Date(now).toISOString().slice(0, 10),
          sent: 1,
          items: {},
          ...(op === 'clear-revert' ? { superseded: { [jobA]: savedRec18 } } : {}),
        });

        // Pre-cutover ACKed PR18 (-35s <= since -25s) + lone active post-cutover conflicting handoff!
        const created18 = new Date(now - 35_000).toISOString();
        const ack18 = 'wake-ack-' + createHash('sha256')
          .update(JSON.stringify([a.ns, 'handoff', 'pr18-pre-ack', created18, a.fromAgent, a.reviewer]))
          .digest('hex').slice(0, 16);
        put('handoffs/pr18-pre-ack.json', { id: 'pr18-pre-ack', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: created18, goal: 'Pre-cutover ACKed PR18 A' });
        put(`handoffs/${ack18}.json`, { id: ack18, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(now - 30_000).toISOString(), goal: 'ACK pr18-pre-ack' });
        put('handoffs/lone-conf-post.json', { id: 'lone-conf-post', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 12_000).toISOString(), goal: 'Review PR #17 and PR #18' });
        if (op === 'persist') {
          put('handoffs/pr18-head-c.json', { id: 'pr18-head-c', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaC, prNumber: 18, createdAt: new Date(now - 5000).toISOString(), goal: 'New HEAD PR18 C' });
        }

        const listPrs = async () => [{ number: 18, state: 'OPEN', headRefOid: op === 'persist' ? shaC : shaA }];
        await wake.pass(dir, {}, { send: async () => ({ queued: true }), listPrs });
        const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
        if (op === 'persist') {
          assert.equal(ledger.superseded?.[jobA]?.pr, 18, `${a.label}/damaged=${damaged}/${op}: pre-cutover ACKed PR18 alongside lone conflict must persist supersession`);
        } else {
          assert.equal(ledger.superseded?.[jobA], undefined, `${a.label}/damaged=${damaged}/${op}: pre-cutover ACKed PR18 alongside lone conflict must clear saved supersession on HEAD revert`);
        }
      }
    }
  }
});

test('regression: multi-PR evaluation clears saved-only PR17 on authoritative HEAD revert while filtering stale PR18 so next offline PR17 text follow-up is not suppressed', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-rev17-fil18', via: 'antigravity', conversation: 'conv-rev17-fil18', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-rev17-fil18'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-rev17-fil18', via: 'codex', thread: 'thread-rev17-fil18', agents: ['codex'], directOnly: true }, ns: 'thread-rev17-fil18', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = 'a'.repeat(40);
      const shaB = 'b'.repeat(40);
      const shaC = 'c'.repeat(40);
      const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
      };
      put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      const ledgerPath = join(dir, 'wake/reviews/' + a.route.name + '.json');
      put('reviews.jsonl', damaged ? '{broken\n' : '');
      // Saved-only PR17 (original PR17 handoff expired!) + active plain + active stale PR18!
      const rec17 = { pr: 17, currentSha: shaB, at: now - 15_000, supersededByAt: now - 15_000, aliases: { [a.reviewer]: now - 15_000 } };
      put('wake/reviews/' + a.route.name + '.json', {
        day: new Date(now).toISOString().slice(0, 10),
        sent: 1,
        items: {},
        superseded: { [jobA]: rec17 },
      });
      const createdPlain = new Date(now - 20_000).toISOString();
      put('handoffs/plain-rev17.json', { id: 'plain-rev17', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: createdPlain, goal: 'Please check commit' });
      put('handoffs/pr18-stale-rev17.json', { id: 'pr18-stale-rev17', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 18_000).toISOString(), goal: 'Stale PR18 A' });
      put('handoffs/pr18-head-rev17.json', { id: 'pr18-head-rev17', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaC, prNumber: 18, createdAt: new Date(now - 5000).toISOString(), goal: 'Live HEAD PR18 C' });

      // Pass 1 (live): PR #17 REVERTED back to shaA while PR #18 advanced to shaC!
      const queriedPrs = [];
      await wake.pass(dir, {}, {
        send: async () => ({ queued: true }),
        listPrs: async (_, nums) => {
          queriedPrs.push(...(nums ?? []));
          return [
            { number: 17, state: 'OPEN', headRefOid: shaA },
            { number: 18, state: 'OPEN', headRefOid: shaC },
          ];
        },
      });
      assert.equal(queriedPrs.includes(17), true, `${a.label}/damaged=${damaged}: pass 1 must query saved-only PR17 for revert check`);
      const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
      assert.equal(ledger.superseded?.[jobA]?.pr, 18, `${a.label}/damaged=${damaged}: PR18 supersession must persist`);
      assert.equal(ledger.superseded?.[jobA]?.byPr?.['17'], undefined, `${a.label}/damaged=${damaged}: reverted saved-only PR17 must be cleared`);

      // Pass 2 (offline): acknowledge plain-rev17 from Pass 1, then send a valid text-only PR #17 follow-up!
      await new Promise(r => setTimeout(r, 15));
      const ackPlain = 'wake-ack-' + createHash('sha256')
        .update(JSON.stringify([a.ns, 'handoff', 'plain-rev17', createdPlain, a.fromAgent, a.reviewer]))
        .digest('hex').slice(0, 16);
      put(`handoffs/${ackPlain}.json`, { id: ackPlain, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(Date.now()).toISOString(), goal: 'ACK plain-rev17' });
      await new Promise(r => setTimeout(r, 15));
      put('handoffs/followup-17-offline.json', { id: 'followup-17-offline', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(Date.now()).toISOString(), goal: 'Please review PR #17' });

      const [offlineRow] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => { throw new Error('offline'); } })).report;
      assert.equal(offlineRow.mail.includes('followup-17-offline'), true, `${a.label}/damaged=${damaged}: valid text-only PR17 follow-up must NOT be suppressed offline after PR17 HEAD revert`);
    }
  }
});

test('regression: acknowledged pre-cutover request without a post-cutover sibling updates persisted supersession on HEAD advance and clears on HEAD revert', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-solo-pre', via: 'antigravity', conversation: 'conv-solo-pre', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-solo-pre'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-solo-pre', via: 'codex', thread: 'thread-solo-pre', agents: ['codex'], directOnly: true }, ns: 'thread-solo-pre', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      for (const op of ['advance', 'revert']) {
        const { dir, put } = fixture(t);
        const now = Date.now();
        const shaA = 'a'.repeat(40);
        const shaC = 'c'.repeat(40);
        const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
        const route = {
          ...a.route,
          since: new Date(now - 25_000).toISOString(),
          reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
        };
        put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
        mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
        const ledgerPath = join(dir, 'wake/reviews/' + a.route.name + '.json');
        put('reviews.jsonl', damaged ? '{broken\n' : '');
        const savedRec18 = { pr: 18, currentSha: shaC, at: now - 15_000, supersededByAt: now - 15_000, aliases: { [a.reviewer]: now - 15_000 } };
        put('wake/reviews/' + a.route.name + '.json', {
          day: new Date(now).toISOString().slice(0, 10),
          sent: 1,
          items: {},
          ...(op === 'revert' ? { superseded: { [jobA]: savedRec18 } } : {}),
        });

        // ONLY a pre-cutover ACKed PR18 on shaA (ZERO post-cutover siblings on shaA)!
        const createdPre = new Date(now - 35_000).toISOString();
        const ackPre = 'wake-ack-' + createHash('sha256')
          .update(JSON.stringify([a.ns, 'handoff', 'pr18-solo-pre', createdPre, a.fromAgent, a.reviewer]))
          .digest('hex').slice(0, 16);
        put('handoffs/pr18-solo-pre.json', { id: 'pr18-solo-pre', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: createdPre, goal: 'Solo pre-cutover ACKed PR18 A' });
        put(`handoffs/${ackPre}.json`, { id: ackPre, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(now - 30_000).toISOString(), goal: 'ACK pr18-solo-pre' });
        if (op === 'advance') {
          put('handoffs/pr18-solo-head.json', { id: 'pr18-solo-head', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaC, prNumber: 18, createdAt: new Date(now - 5000).toISOString(), goal: 'New HEAD PR18 C' });
        }

        const listPrs = async () => [{ number: 18, state: 'OPEN', headRefOid: op === 'advance' ? shaC : shaA }];
        await wake.pass(dir, {}, { send: async () => ({ queued: true }), listPrs });
        const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
        if (op === 'advance') {
          assert.equal(ledger.superseded?.[jobA]?.pr, 18, `${a.label}/damaged=${damaged}/${op}: solo pre-cutover ACKed PR18 must persist supersession on HEAD advance`);
        } else {
          assert.equal(ledger.superseded?.[jobA], undefined, `${a.label}/damaged=${damaged}/${op}: solo pre-cutover ACKed PR18 must clear persisted supersession on HEAD revert`);
        }

        // Next offline pass: verify follow-up delivery/suppression matches persisted state!
        if (op === 'advance') rmSync(join(dir, 'handoffs/pr18-solo-head.json'));
        put('handoffs/followup-solo-post.json', { id: 'followup-solo-post', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 1000).toISOString(), goal: 'Follow up on PR #18' });
        const [offlineRow] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => { throw new Error('offline'); } })).report;
        assert.equal(offlineRow.mail.includes('followup-solo-post'), op === 'revert', `${a.label}/damaged=${damaged}/${op}: offline follow-up must ${op === 'revert' ? 'be delivered after revert' : 'stay suppressed after advance'}`);
      }
    }
  }
});

test('regression: merged PR18 handoff still clears reverted saved-only PR17 supersession so next offline PR17 follow-up is not suppressed', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-mrg18-rev17', via: 'antigravity', conversation: 'conv-mrg18-rev17', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-mrg18-rev17', via: 'codex', thread: 'thread-mrg18-rev17', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = 'a'.repeat(40);
      const shaB = 'b'.repeat(40);
      const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
      };
      put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      const ledgerPath = join(dir, 'wake/reviews/' + a.route.name + '.json');
      put('reviews.jsonl', damaged ? '{broken\n' : '');
      const rec17 = { pr: 17, currentSha: shaB, at: now - 15_000, supersededByAt: now - 15_000, aliases: { [a.reviewer]: now - 15_000 } };
      put('wake/reviews/' + a.route.name + '.json', {
        day: new Date(now).toISOString().slice(0, 10),
        sent: 1,
        items: {},
        superseded: { [jobA]: rec17 },
      });

      // Only a PR18 handoff on shaA exists, and PR18 is MERGED while saved-only PR17 REVERTED back to shaA!
      put('handoffs/pr18-merged-a.json', { id: 'pr18-merged-a', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 20_000).toISOString(), goal: 'Merged PR18 A' });
      await wake.pass(dir, {}, {
        send: async () => ({ queued: true }),
        listPrs: async () => [
          { number: 18, state: 'MERGED', headRefOid: shaA, mergedAt: new Date(now - 10_000).toISOString() },
          { number: 17, state: 'OPEN', headRefOid: shaA },
        ],
      });
      const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
      assert.equal(ledger.superseded?.[jobA], undefined, `${a.label}/damaged=${damaged}: merged PR18 handoff must still clear reverted saved-only PR17 supersession`);

      // Next offline pass: valid PR17 follow-up must be delivered!
      put('handoffs/followup-17-after-mrg.json', { id: 'followup-17-after-mrg', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 1000).toISOString(), goal: 'Follow up on PR #17' });
      const [offlineRow] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => { throw new Error('offline'); } })).report;
      assert.deepEqual(offlineRow.mail, ['followup-17-after-mrg'], `${a.label}/damaged=${damaged}: offline PR17 follow-up must not be suppressed after revert`);
    }
  }
});

test('regression: two acknowledged pre-cutover requests within maxAgeHours corroborate live HEAD supersession so later stale offline follow-up stays suppressed', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-both-pre', via: 'antigravity', conversation: 'conv-both-pre', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-both-pre'], reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-both-pre', via: 'codex', thread: 'thread-both-pre', agents: ['codex'], directOnly: true }, ns: 'thread-both-pre', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = 'a'.repeat(40);
      const shaB = 'b'.repeat(40);
      const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
      const route = {
        ...a.route,
        since: new Date(now - 10_000).toISOString(),
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
      };
      put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      const ledgerPath = join(dir, 'wake/reviews/' + a.route.name + '.json');
      put('reviews.jsonl', damaged ? '{broken\n' : '');
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });

      // BOTH pr18-old (-30s) and pr18-head (-20s) predate target.since (-10s), both ACKed, both within 24h!
      const createdOld = new Date(now - 30_000).toISOString();
      const createdHead = new Date(now - 20_000).toISOString();
      const ackOld = 'wake-ack-' + createHash('sha256').update(JSON.stringify([a.ns, 'handoff', 'pr18-old-pre', createdOld, a.fromAgent, a.reviewer])).digest('hex').slice(0, 16);
      const ackHead = 'wake-ack-' + createHash('sha256').update(JSON.stringify([a.ns, 'handoff', 'pr18-head-pre', createdHead, a.fromAgent, a.reviewer])).digest('hex').slice(0, 16);
      put('handoffs/pr18-old-pre.json', { id: 'pr18-old-pre', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: createdOld, goal: 'Old pre-cutover PR18 A' });
      put(`handoffs/${ackOld}.json`, { id: ackOld, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(now - 28_000).toISOString(), goal: 'ACK pr18-old-pre' });
      put('handoffs/pr18-head-pre.json', { id: 'pr18-head-pre', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaB, prNumber: 18, createdAt: createdHead, goal: 'Newer pre-cutover PR18 B' });
      put(`handoffs/${ackHead}.json`, { id: ackHead, fromAgent: a.reviewer, toAgent: a.fromAgent, mode: 'ack', createdAt: new Date(now - 18_000).toISOString(), goal: 'ACK pr18-head-pre' });

      await wake.pass(dir, {}, {
        send: async () => ({ queued: true }),
        listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaB }],
      });
      const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
      assert.equal(ledger.superseded?.[jobA]?.pr, 18, `${a.label}/damaged=${damaged}: newer in-window pre-cutover HEAD request must corroborate live supersession`);

      // Next offline pass: stale follow-up on shaA must stay suppressed!
      rmSync(join(dir, 'handoffs/pr18-head-pre.json'));
      put('handoffs/stale-offline-fu.json', { id: 'stale-offline-fu', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 1000).toISOString(), goal: 'Follow up on PR #18' });
      const [offlineRow] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => { throw new Error('offline'); } })).report;
      assert.equal(offlineRow.mail.includes('stale-offline-fu'), false, `${a.label}/damaged=${damaged}: stale offline follow-up must remain suppressed`);
    }
  }
});

test('regression: clearing reverted PR17 while persisting stale PR18 preserves ambiguous plain scope across busy pass so unsent plain request is not suppressed on next pass', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-busy-rev17', via: 'antigravity', conversation: 'conv-busy-rev17', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-busy-rev17', via: 'codex', thread: 'thread-busy-rev17', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = 'a'.repeat(40);
      const shaB = 'b'.repeat(40);
      const shaC = 'c'.repeat(40);
      const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
      };
      put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 60, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('reviews.jsonl', damaged ? '{broken\n' : '');
      // Saved-only PR17 + active plain + active stale PR18 + recipient currently BUSY (quietSec)!
      const rec17 = { pr: 17, currentSha: shaB, at: now - 15_000, supersededByAt: now - 15_000, aliases: { [a.reviewer]: now - 15_000 } };
      put('wake/reviews/' + a.route.name + '.json', {
        day: new Date(now).toISOString().slice(0, 10),
        sent: 1,
        items: {},
        superseded: { [jobA]: rec17 },
      });
      put('handoffs/plain-busy.json', { id: 'plain-busy', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 20_000).toISOString(), goal: 'Please check this commit' });
      put('handoffs/pr18-stale-busy.json', { id: 'pr18-stale-busy', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 18_000).toISOString(), goal: 'Stale PR18 A' });
      put('handoffs/pr18-head-busy.json', { id: 'pr18-head-busy', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaC, prNumber: 18, createdAt: new Date(now - 5000).toISOString(), goal: 'Live HEAD PR18 C' });
      // Make recipient busy on Pass 1 so plain-busy is NOT sent yet!
      put('events.jsonl', JSON.stringify({ type: 'claim_acquired', agent: a.reviewer, ts: new Date(now - 1000).toISOString() }) + '\n');

      const [pass1] = (await wake.pass(dir, {}, {
        send: async () => ({ queued: true }),
        listPrs: async () => [
          { number: 17, state: 'OPEN', headRefOid: shaA },
          { number: 18, state: 'OPEN', headRefOid: shaC },
        ],
      })).report;
      assert.equal(pass1.action, 'busy', `${a.label}/damaged=${damaged}: Pass 1 should be busy so plain-busy remains unsent`);

      // Pass 2: recipient is no longer busy (and GitHub offline) -> plain-busy MUST still be delivered while pr18-stale-busy stays suppressed!
      put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      const [pass2] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => { throw new Error('offline'); } })).report;
      assert.equal(pass2.mail.includes('pr18-stale-busy'), false, `${a.label}/damaged=${damaged}: stale PR18 must stay suppressed on Pass 2`);
      assert.equal(pass2.mail.includes('plain-busy'), true, `${a.label}/damaged=${damaged}: unsent ambiguous plain request must NOT be suppressed under PR18 on Pass 2 after busy Pass 1`);
    }
  }
});

test('regression: after CLOSED PR18 clears reverted PR17, next offline pass selects PR17 follow-up instead of CLOSED PR18 and reopening PR18 still wakes online', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-cls18-rev17', via: 'antigravity', conversation: 'conv-cls18-rev17', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-cls18-rev17', via: 'codex', thread: 'thread-cls18-rev17', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = 'a'.repeat(40);
      const shaB = 'b'.repeat(40);
      const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
      };
      put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      const ledgerPath = join(dir, 'wake/reviews/' + a.route.name + '.json');
      put('reviews.jsonl', damaged ? '{broken\n' : '');
      const rec17 = { pr: 17, currentSha: shaB, at: now - 15_000, supersededByAt: now - 15_000, aliases: { [a.reviewer]: now - 15_000 } };
      put('wake/reviews/' + a.route.name + '.json', {
        day: new Date(now).toISOString().slice(0, 10),
        sent: 1,
        items: {},
        superseded: { [jobA]: rec17 },
      });

      // Pass 1 (online): PR18 is CLOSED on shaA while saved-only PR17 REVERTED back to shaA!
      put('handoffs/pr18-closed-a.json', { id: 'pr18-closed-a', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 20_000).toISOString(), goal: 'Closed PR18 A' });
      const [pass1] = (await wake.pass(dir, {}, {
        send: async () => ({ queued: true }),
        listPrs: async () => [
          { number: 18, state: 'CLOSED', headRefOid: shaA, closedAt: new Date(now - 10_000).toISOString() },
          { number: 17, state: 'OPEN', headRefOid: shaA },
        ],
      })).report;
      assert.deepEqual(pass1.mail, [], `${a.label}/damaged=${damaged}: CLOSED PR18 must stay quiet on Pass 1`);
      const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
      assert.equal(ledger.superseded?.[jobA], undefined, `${a.label}/damaged=${damaged}: CLOSED PR18 must clear reverted saved-only PR17`);

      // Pass 1b (online reopen dry-run): if PR18 reopens online, it immediately wakes!
      const [reopenedDry] = (await wake.pass(dir, { 'dry-run': true }, {
        listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaA }],
      })).report;
      assert.deepEqual(reopenedDry.mail, ['pr18-closed-a'], `${a.label}/damaged=${damaged}: reopening PR18 online must immediately wake pr18-closed-a`);

      // Pass 2 (offline): valid PR17 follow-up arrives while pr18-closed-a is still on disk -> MUST select PR17 follow-up, NOT pr18-closed-a!
      put('handoffs/followup-17-after-cls.json', { id: 'followup-17-after-cls', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 5000).toISOString(), goal: 'Follow up on PR #17' });
      const [offlineDry] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => { throw new Error('offline'); } })).report;
      assert.deepEqual(offlineDry.mail, ['followup-17-after-cls'], `${a.label}/damaged=${damaged}: offline dry-run must select PR17 follow-up instead of previously CLOSED PR18`);
      const [offlineLive] = (await wake.pass(dir, {}, { send: async () => ({ queued: true }), listPrs: async () => { throw new Error('offline'); } })).report;
      assert.deepEqual(offlineLive.mail, ['followup-17-after-cls'], `${a.label}/damaged=${damaged}: offline live pass must deliver PR17 follow-up instead of CLOSED PR18`);
    }
  }
});

test('regression: clearing last saved PR18 alias before persisting supersession for another alias preserves existing revertedPrs across busy pass', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-keep-revprs', via: 'antigravity', conversation: 'conv-keep-revprs', agents: ['antigravity', 'desk'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-keep-revprs', via: 'codex', thread: 'thread-keep-revprs', agents: ['codex', 'desk'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = 'a'.repeat(40);
      const shaC = 'c'.repeat(40);
      const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
      };
      put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 60, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      const ledgerPath = join(dir, 'wake/reviews/' + a.route.name + '.json');
      put('reviews.jsonl', damaged ? '{broken\n' : '');

      // Saved state already has PR18 covering ONLY 'desk' (last saved PR18 alias) PLUS existing revertedPrs: [17]!
      put('wake/reviews/' + a.route.name + '.json', {
        day: new Date(now).toISOString().slice(0, 10),
        sent: 1,
        items: {},
        superseded: {
          [jobA]: {
            pr: 18,
            currentSha: shaC,
            at: now - 30_000,
            supersededByAt: now - 30_000,
            aliases: { desk: now - 30_000 },
            revertedPrs: [17],
          },
        },
      });
      // Pass 1 (busy): desk PR18 is reactivated (-15s >= -30s, clearing last saved PR18 alias!),
      // while primary PR18 is simultaneously live-superseded (-20s -> shaC at -5s), alongside unsent plain request on primary!
      put('handoffs/plain-keep-rev.json', { id: 'plain-keep-rev', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 22_000).toISOString(), goal: 'Please review commit' });
      put('handoffs/pr18-primary-stale.json', { id: 'pr18-primary-stale', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 20_000).toISOString(), goal: 'Stale PR18 primary' });
      put('handoffs/pr18-desk-react.json', { id: 'pr18-desk-react', fromAgent: a.fromAgent, toAgent: 'desk', mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 15_000).toISOString(), goal: 'Reactivated PR18 desk' });
      put('handoffs/pr18-primary-head.json', { id: 'pr18-primary-head', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaC, prNumber: 18, createdAt: new Date(now - 5000).toISOString(), goal: 'Live HEAD PR18 primary' });
      put('events.jsonl', JSON.stringify({ type: 'claim_acquired', agent: a.reviewer, ts: new Date(now - 1000).toISOString() }) + '\n');

      const [pass1] = (await wake.pass(dir, {}, {
        send: async () => ({ queued: true }),
        listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaC }],
      })).report;
      assert.equal(pass1.action, 'busy', `${a.label}/damaged=${damaged}: Pass 1 should be busy`);
      const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
      assert.deepEqual(ledger.superseded?.[jobA]?.revertedPrs, [17], `${a.label}/damaged=${damaged}: existing revertedPrs [17] must survive clearing last PR18 alias before persisting another PR18 alias`);

      // Pass 2 (offline, no longer busy, desk reactivated removed): unsent ambiguous plain request on primary must NOT be suppressed under PR18!
      rmSync(join(dir, 'handoffs/pr18-desk-react.json'));
      put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      const [pass2] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => { throw new Error('offline'); } })).report;
      assert.equal(pass2.mail.includes('pr18-primary-stale'), false, `${a.label}/damaged=${damaged}: stale PR18 on primary must stay suppressed`);
      assert.equal(pass2.mail.includes('plain-keep-rev'), true, `${a.label}/damaged=${damaged}: unsent ambiguous plain request must NOT be suppressed on Pass 2 offline`);
    }
  }
});

test('regression: damaged-log fallback ignores resolved PR18 receipts in unresolvedFallbacks so newer same-SHA PR17 follow-up delivers immediately', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-dmg-res18', via: 'antigravity', conversation: 'conv-dmg-res18', agents: ['antigravity'], directOnly: true }, ns: ['antigravity', 'conv-dmg-res18'], session: 'antigravity:conv-dmg-res18', reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-dmg-res18', via: 'codex', thread: 'thread-dmg-res18', agents: ['codex'], directOnly: true }, ns: 'thread-dmg-res18', session: 'codex:thread-dmg-res18', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const shaA = 'a'.repeat(40);
    const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
    const route = {
      ...a.route,
      reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
    };
    put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    put('reviews.jsonl', '{broken\n');
    put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });

    // Unconfirmed PR18 receipt in wake memory holding limitFallbackId = jobA!
    const created18 = new Date(now - 20_000).toISOString();
    const ack18 = 'wake-ack-' + createHash('sha256')
      .update(JSON.stringify([a.ns, 'handoff', 'pr18-unconf', created18, a.fromAgent, a.reviewer]))
      .digest('hex').slice(0, 16);
    put('wake/' + a.route.name + '.json', {
      day: new Date(now).toISOString().slice(0, 10),
      sent: 1,
      walGen: 1,
      items: {
        [ack18]: { id: 'pr18-unconf', from: a.fromAgent, to: a.reviewer, created: now - 20_000, at: now - 18_000, tries: 1, state: 'queued', queued: true, session: a.session, limitFallbackId: jobA },
      },
    });
    put('handoffs/pr18-unconf.json', { id: 'pr18-unconf', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: created18, goal: 'Closed PR18 A' });
    put('handoffs/followup-17-now.json', { id: 'followup-17-now', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 5000).toISOString(), goal: 'Follow up on PR #17' });

    const listPrs = async () => [
      { number: 18, state: 'CLOSED', headRefOid: shaA, closedAt: new Date(now - 10_000).toISOString() },
      { number: 17, state: 'OPEN', headRefOid: shaA },
    ];
    const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, { listPrs })).report;
    assert.deepEqual(dryRow.mail, ['followup-17-now'], `${a.label}: damaged-log dry-run must ignore resolved PR18 receipt in unresolvedFallbacks and select PR17 follow-up immediately`);
    const [liveRow] = (await wake.pass(dir, {}, { send: async () => ({ queued: true }), listPrs })).report;
    assert.deepEqual(liveRow.mail, ['followup-17-now'], `${a.label}: damaged-log live pass must deliver PR17 follow-up immediately without waiting for another pass`);
  }
});

test('regression: closing a PR retires retryable ENOENT delivery failure without marking it reviewed so reopening PR retries delivery', async (t) => {
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-cls-enoent', via: 'antigravity', conversation: 'conv-cls-enoent', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-cls-enoent', via: 'codex', thread: 'thread-cls-enoent', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = 'a'.repeat(40);
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
      };
      put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 0, maxTries: 3, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('reviews.jsonl', damaged ? '{broken\n' : '');
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
      put('handoffs/pr18-enoent.json', { id: 'pr18-enoent', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 20_000).toISOString(), goal: 'Review PR #18' });

      // Pass 1 (OPEN): retryable ENOENT delivery failure -> state: 'failed'
      const enoentErr = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
      const [p1] = (await wake.pass(dir, {}, {
        send: async () => { throw enoentErr; },
        listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaA }],
      })).report;
      assert.equal(p1.action, 'failed', `${a.label}/damaged=${damaged}: Pass 1 should record retryable ENOENT failure`);

      // Pass 2 (CLOSED): PR18 closes -> retires failed item without marking it permanently 'reviewed'!
      const [p2] = (await wake.pass(dir, {}, {
        send: async () => ({ queued: true }),
        listPrs: async () => [{ number: 18, state: 'CLOSED', headRefOid: shaA, closedAt: new Date(now - 5000).toISOString() }],
      })).report;
      assert.deepEqual(p2.mail, [], `${a.label}/damaged=${damaged}: Pass 2 CLOSED must stay quiet`);

      // Pass 3 (OPEN): PR18 reopens -> MUST retry and deliver!
      const [p3] = (await wake.pass(dir, {}, {
        send: async () => ({ queued: true }),
        listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaA }],
      })).report;
      assert.deepEqual(p3.mail, ['pr18-enoent'], `${a.label}/damaged=${damaged}: reopening PR18 after ENOENT failure + CLOSED must retry delivery instead of marking it reviewed`);
    }
  }
});

test('regression: OPEN PR response clears wake/closed cache even when listed in skipPrs so busy reopen followed by offline pass after removing skipPrs delivers', async (t) => {
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-skip-reopen', via: 'antigravity', conversation: 'conv-skip-reopen', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-skip-reopen', via: 'codex', thread: 'thread-skip-reopen', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = 'a'.repeat(40);
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
      };
      put('wake.json', JSON.stringify({ repo: 'owner/test-repo', skipPrs: [18], targets: [route], options: { quietSec: 60, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('reviews.jsonl', damaged ? '{broken\n' : '');
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
      put('handoffs/pr18-skip-reopen.json', { id: 'pr18-skip-reopen', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, prNumber: 18, createdAt: new Date(now - 20_000).toISOString(), goal: 'Review PR #18' });

      // Pass 1 (CLOSED): writes wake/closed cache
      await wake.pass(dir, {}, {
        send: async () => ({ queued: true }),
        listPrs: async () => [{ number: 18, state: 'CLOSED', headRefOid: shaA, closedAt: new Date(now - 10_000).toISOString() }],
      });

      // Pass 2 (OPEN while skipPrs: [18] and busy): MUST still clear wake/closed cache!
      put('events.jsonl', JSON.stringify({ type: 'claim_acquired', agent: a.reviewer, ts: new Date(now - 1000).toISOString() }) + '\n');
      await wake.pass(dir, {}, {
        send: async () => ({ queued: true }),
        listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaA }],
      });

      // Pass 3 (offline, skipPrs removed, no longer busy): MUST deliver pr18-skip-reopen!
      put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      const [p3] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => { throw new Error('offline'); } })).report;
      assert.deepEqual(p3.mail, ['pr18-skip-reopen'], `${a.label}/damaged=${damaged}: OPEN response under skipPrs must clear wake/closed cache so subsequent offline pass delivers`);
    }
  }
});

test('regression: retained 25h-old unresolved fallback receipt resolves against cached MERGED PR18 so newer same-SHA PR17 delivers on pass 1 (healthy and damaged logs, on-disk and deleted handoff)', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-age-merged', via: 'antigravity', conversation: 'conv-age-merged', agents: ['antigravity'], directOnly: true }, session: 'antigravity:conv-age-merged', reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-age-merged', via: 'codex', thread: 'thread-age-merged', agents: ['codex'], directOnly: true }, session: 'codex:thread-age-merged', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      for (const mode of ['on-disk-25h', 'deleted-25h', 'dispatched-nonpr-id-deleted-25h']) {
        const { dir, put } = fixture(t);
        const now = Date.now();
        const shaA = 'a'.repeat(40);
        const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
        const route = {
          ...a.route,
          reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
        };
        put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
        mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
        put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });

        const oldHandoffId = mode === 'dispatched-nonpr-id-deleted-25h' ? 'rev-alpha-old' : 'pr18-old-ret';
        const oldGoal = mode === 'dispatched-nonpr-id-deleted-25h' ? 'Review https://github.com/owner/test-repo/pull/18' : 'Review PR #18';
        let oldCreated = now - 60_000;
        let oldCreatedIso = new Date(oldCreated).toISOString();
        put('handoffs/' + oldHandoffId + '.json', {
          id: oldHandoffId, fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
          commitSha: shaA, ...(mode === 'dispatched-nonpr-id-deleted-25h' ? { prNumber: 18 } : {}), createdAt: oldCreatedIso, goal: oldGoal,
        });

        let ackOld;
        if (mode === 'dispatched-nonpr-id-deleted-25h') {
          // Dispatch via real receiptPass first (records optional `pr: 18` on receipt item), then cache MERGED, then age to 25h and delete file.
          const [p0] = (await wake.pass(dir, {}, {
            send: async () => ({ queued: true }),
            listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaA }],
          })).report;
          assert.deepEqual(p0.mail, [oldHandoffId]);
          // Review-only pass caches PR18 as MERGED while handoff is still within 24h.
          await wake.pass(dir, { 'review-only': true }, {
            listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaA, mergedAt: new Date(now - 30_000).toISOString() }],
          });
          // Age receipt and review-ledger acceptance to 25h old and delete the original handoff file.
          const memPath = join(dir, 'wake', a.route.name + '.json');
          const mem0 = JSON.parse(readFileSync(memPath, 'utf8'));
          const oldEntryKey = Object.keys(mem0.items)[0];
          ackOld = oldEntryKey;
          assert.equal(mem0.items[oldEntryKey].pr, 18, `${a.label}: receiptPass must record pr: 18 for explicit local PR URL handoff`);
          mem0.items[oldEntryKey].created = now - 25 * 3600_000;
          mem0.items[oldEntryKey].at = now - 25 * 3600_000 + 1000;
          mem0.items[oldEntryKey].state = 'unconfirmed';
          put('wake/' + a.route.name + '.json', mem0);
          const revLedgerPath = join(dir, 'wake/reviews', a.route.name + '.json');
          const revLedger = JSON.parse(readFileSync(revLedgerPath, 'utf8'));
          if (revLedger.limitFallbackAccepted?.[jobA]?.sessions?.[a.session]) {
            revLedger.limitFallbackAccepted[jobA].sessions[a.session] = now - 25 * 3600_000 + 1000;
          }
          put('wake/reviews/' + a.route.name + '.json', revLedger);
          rmSync(join(dir, 'handoffs', oldHandoffId + '.json'));
        } else {
          // Review-only pass caches PR18 as MERGED while handoff is still within 24h.
          await wake.pass(dir, { 'review-only': true }, {
            listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaA, mergedAt: new Date(now - 30_000).toISOString() }],
          });
          // Now age original handoff & retained unresolved receipt to 25 hours old (> maxAgeHours: 24).
          oldCreated = now - 25 * 3600_000;
          oldCreatedIso = new Date(oldCreated).toISOString();
          if (mode === 'on-disk-25h') {
            put('handoffs/' + oldHandoffId + '.json', {
              id: oldHandoffId, fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
              commitSha: shaA, createdAt: oldCreatedIso, goal: 'Review PR #18',
            });
          } else {
            rmSync(join(dir, 'handoffs', oldHandoffId + '.json'));
          }
          const ns = a.route.via === 'codex' ? a.route.thread : a.session;
          ackOld = 'wake-ack-' + createHash('sha256')
            .update(JSON.stringify([ns, 'handoff', oldHandoffId, oldCreatedIso, a.fromAgent, a.reviewer]))
            .digest('hex').slice(0, 16);
          put('wake/' + a.route.name + '.json', {
            day: new Date(now).toISOString().slice(0, 10),
            sent: 1,
            walGen: 1,
            items: {
              [ackOld]: {
                id: oldHandoffId, from: a.fromAgent, to: a.reviewer, created: oldCreated, at: oldCreated + 1000,
                tries: 1, state: 'unconfirmed', session: a.session, limitFallbackId: jobA,
                ...(mode === 'deleted-25h' ? { pr: 18, prRepo: 'owner/test-repo' } : {}),
              },
            },
          });
        }

        put('reviews.jsonl', damaged ? '{broken\n' : '');
        // Newer same-SHA PR17 handoff arrives (pool cap exhausted / damaged log -> falls back to primary).
        put('handoffs/pr17-new-sib.json', {
          id: 'pr17-new-sib', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
          commitSha: shaA, createdAt: new Date(now - 5_000).toISOString(), goal: 'Review PR #17',
        });

        // Also seed an ordinary non-review handoff with a pr18- prefix to prove merge resolution never clears non-reviews!
        if (mode === 'on-disk-25h' && !damaged) {
          put('handoffs/pr18-deploy-task.json', {
            id: 'pr18-deploy-task', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'implement',
            createdAt: new Date(now - 4_000).toISOString(), goal: 'Post-merge follow-up task for PR #18',
          });
        }

        // Pass 1 (with listPrs only returning PR17 OPEN — PR18 MUST resolve from wake/merged cache!):
        let sends = 0;
        const [p1] = (await wake.pass(dir, {}, {
          send: async () => { sends++; return { queued: true }; },
          listPrs: async () => [{ number: 17, state: 'OPEN', headRefOid: shaA }],
        })).report;
        assert.equal(sends, 1, `${a.label}/damaged=${damaged}/${mode}: Pass 1 must deliver PR17 immediately once 25h-old PR18 resolves against cached MERGED evidence`);
        assert.ok(p1.mail.includes('pr17-new-sib'), `${a.label}/damaged=${damaged}/${mode}: Pass 1 must deliver pr17-new-sib`);
        if (mode === 'on-disk-25h' && !damaged) {
          assert.ok(p1.mail.includes('pr18-deploy-task'), `${a.label}: non-review handoff pr18-deploy-task must not be suppressed by PR18 merge`);
        }
        const memAfter = JSON.parse(readFileSync(join(dir, 'wake', a.route.name + '.json'), 'utf8'));
        assert.equal(memAfter.items?.[ackOld], undefined, `${a.label}/damaged=${damaged}/${mode}: resolved 25h-old PR18 receipt must settle and prune cleanly`);
      }
    }
  }

  // Conflicting on-disk 25h-old multi-PR handoff ("Review PR #18 and PR #19") must NOT be resolved by PR18 merge alone.
  {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const shaA = 'b'.repeat(40);
    const jobA = createHash('sha256').update(JSON.stringify(['codex', 'antigravity', shaA]).toLowerCase()).digest('hex');
    const route = {
      name: 'ag-age-conflict', via: 'antigravity', conversation: 'conv-age-conflict',
      agents: ['antigravity'], directOnly: true,
      reviewPool: { reviewer: 'antigravity', maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
    };
    put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    put('wake/reviews/ag-age-conflict.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
    // Pre-cache PR18 as MERGED via a clean PR18 review-only pass first.
    put('handoffs/pr18-seed.json', { id: 'pr18-seed', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: shaA, createdAt: new Date(now - 30_000).toISOString(), goal: 'Review PR #18' });
    await wake.pass(dir, { 'review-only': true }, { listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaA, mergedAt: new Date(now - 20_000).toISOString() }] });
    rmSync(join(dir, 'handoffs/pr18-seed.json'));

    const oldCreated = now - 25 * 3600_000;
    const oldCreatedIso = new Date(oldCreated).toISOString();
    put('handoffs/pr18-conflict-old.json', {
      id: 'pr18-conflict-old', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review',
      commitSha: shaA, createdAt: oldCreatedIso, goal: 'Review PR #18 and PR #19',
    });
    const ackOld = 'wake-ack-' + createHash('sha256')
      .update(JSON.stringify(['antigravity:conv-age-conflict', 'handoff', 'pr18-conflict-old', oldCreatedIso, 'codex', 'antigravity']))
      .digest('hex').slice(0, 16);
    put('wake/ag-age-conflict.json', {
      day: new Date(now).toISOString().slice(0, 10),
      sent: 1,
      walGen: 1,
      items: {
        [ackOld]: { id: 'pr18-conflict-old', from: 'codex', to: 'antigravity', created: oldCreated, at: oldCreated + 1000, tries: 1, state: 'unconfirmed', session: 'antigravity:conv-age-conflict', limitFallbackId: jobA },
      },
    });
    put('handoffs/pr17-conflict-sib.json', {
      id: 'pr17-conflict-sib', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review',
      commitSha: shaA, createdAt: new Date(now - 5_000).toISOString(), goal: 'Review PR #17',
    });
    let sends = 0;
    await wake.pass(dir, {}, {
      send: async () => { sends++; return { queued: true }; },
      listPrs: async () => [{ number: 17, state: 'OPEN', headRefOid: shaA }],
    });
    assert.equal(sends, 0, 'conflicting on-disk multi-PR handoff (PR #18 and PR #19) must not be falsely resolved by PR18 merge alone');
  }
});

test('regression: deleted receipt whose dispatched handoff had rejected multi-PR or foreign-repo scope persists pr:null and is not falsely resolved by local PR18 merge', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-rej-pr', via: 'antigravity', conversation: 'conv-rej-pr', agents: ['antigravity'], directOnly: true }, session: 'antigravity:conv-rej-pr', reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-rej-pr', via: 'codex', thread: 'thread-rej-pr', agents: ['codex'], directOnly: true }, session: 'codex:thread-rej-pr', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      for (const variant of [
        { name: 'multi-pr', id: 'pr18-multi-del', goal: 'Review PR #18 and PR #19' },
        { name: 'foreign-repo', id: 'pr18-foreign-del', goal: 'Review https://github.com/other/repo/pull/18' },
      ]) {
        const { dir, put } = fixture(t);
        const now = Date.now();
        const shaA = 'c'.repeat(40);
        const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
        const route = {
          ...a.route,
          reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
        };
        put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
        mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
        put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });

        // Pre-cache local owner/test-repo PR #18 as MERGED via a clean seed handoff.
        put('handoffs/pr18-local-seed.json', { id: 'pr18-local-seed', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 30_000).toISOString(), goal: 'Review PR #18' });
        await wake.pass(dir, { 'review-only': true }, { listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaA, mergedAt: new Date(now - 20_000).toISOString() }] });
        rmSync(join(dir, 'handoffs/pr18-local-seed.json'));

        // Dispatch rejected-scope handoff via real receiptPass (pool cap exhausted -> fallback to primary).
        put('handoffs/' + variant.id + '.json', {
          id: variant.id, fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
          commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(), goal: variant.goal,
        });
        const [p0] = (await wake.pass(dir, {}, {
          send: async () => ({ queued: true }),
          listPrs: async () => [],
        })).report;
        assert.deepEqual(p0.mail, [variant.id], `${a.label}/${variant.name}: initial dispatch must succeed`);

        // Age receipt + review ledger to simulate earlier dispatch, then DELETE the original handoff file!
        const memPath = join(dir, 'wake', a.route.name + '.json');
        const mem0 = JSON.parse(readFileSync(memPath, 'utf8'));
        const ackKey = Object.keys(mem0.items)[0];
        mem0.items[ackKey].created = now - 25 * 3600_000;
        mem0.items[ackKey].at = now - 25 * 3600_000 + 1000;
        mem0.items[ackKey].state = 'unconfirmed';
        put('wake/' + a.route.name + '.json', mem0);
        const revPath = join(dir, 'wake/reviews', a.route.name + '.json');
        const revLedger = JSON.parse(readFileSync(revPath, 'utf8'));
        if (revLedger.limitFallbackAccepted?.[jobA]?.sessions?.[a.session]) {
          revLedger.limitFallbackAccepted[jobA].sessions[a.session] = now - 25 * 3600_000 + 1000;
        }
        put('wake/reviews/' + a.route.name + '.json', revLedger);
        rmSync(join(dir, 'handoffs', variant.id + '.json'));

        put('reviews.jsonl', damaged ? '{broken\n' : '');
        put('handoffs/pr17-sib-rej.json', {
          id: 'pr17-sib-rej', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
          commitSha: shaA, createdAt: new Date(now - 2_000).toISOString(), goal: 'Review PR #17',
        });

        let sends = 0;
        await wake.pass(dir, {}, {
          send: async () => { sends++; return { queued: true }; },
          listPrs: async () => [{ number: 17, state: 'OPEN', headRefOid: shaA }],
        });
        assert.equal(sends, 0, `${a.label}/damaged=${damaged}/${variant.name}: deleted receipt with rejected PR scope must NOT be falsely resolved by local PR18 merge`);
      }
    }
  }
});

test('regression: removing a recipient alias while keeping the same session still resolves retained merged-PR receipt so newer same-SHA sibling delivers', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-rm-alias', via: 'antigravity', conversation: 'conv-rm-alias', directOnly: true }, session: 'antigravity:conv-rm-alias', reviewer: 'antigravity', oldAlias: 'antigravity-legacy', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-rm-alias', via: 'codex', thread: 'thread-rm-alias', directOnly: true }, session: 'codex:thread-rm-alias', reviewer: 'codex', oldAlias: 'codex-legacy', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      for (const mode of ['deleted', 'on-disk']) {
        const { dir, put } = fixture(t);
        const now = Date.now();
        const shaA = 'd'.repeat(40);
        const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
        const routeWithOldAlias = {
          ...a.route,
          agents: [a.reviewer, a.oldAlias],
          reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
        };
        put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [routeWithOldAlias], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
        mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
        put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });

        // Dispatch PR18 handoff addressed to oldAlias, then cache PR18 as MERGED via review-only.
        put('handoffs/pr18-old-alias.json', {
          id: 'pr18-old-alias', fromAgent: a.fromAgent, toAgent: a.oldAlias, mode: 'review',
          commitSha: shaA, createdAt: new Date(now - 60_000).toISOString(), goal: 'Review PR #18',
        });
        const [p0] = (await wake.pass(dir, {}, {
          send: async () => ({ queued: true }),
          listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaA }],
        })).report;
        assert.deepEqual(p0.mail, ['pr18-old-alias']);
        await wake.pass(dir, { 'review-only': true }, {
          listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaA, mergedAt: new Date(now - 30_000).toISOString() }],
        });

        // Age receipt + review ledger to 25h old, remove oldAlias from route.agents (retaining same session!), and optionally delete handoff.
        const memPath = join(dir, 'wake', a.route.name + '.json');
        const mem0 = JSON.parse(readFileSync(memPath, 'utf8'));
        const ackKey = Object.keys(mem0.items)[0];
        const agedCreated = now - 25 * 3600_000;
        mem0.items[ackKey].created = agedCreated;
        mem0.items[ackKey].at = agedCreated + 1000;
        mem0.items[ackKey].state = 'unconfirmed';
        put('wake/' + a.route.name + '.json', mem0);
        const revPath = join(dir, 'wake/reviews', a.route.name + '.json');
        const revLedger = JSON.parse(readFileSync(revPath, 'utf8'));
        if (revLedger.limitFallbackAccepted?.[jobA]?.sessions?.[a.session]) {
          revLedger.limitFallbackAccepted[jobA].sessions[a.session] = agedCreated + 1000;
        }
        put('wake/reviews/' + a.route.name + '.json', revLedger);
        if (mode === 'deleted') {
          rmSync(join(dir, 'handoffs/pr18-old-alias.json'));
        } else {
          put('handoffs/pr18-old-alias.json', {
            id: 'pr18-old-alias', fromAgent: a.fromAgent, toAgent: a.oldAlias, mode: 'review',
            commitSha: shaA, createdAt: new Date(agedCreated).toISOString(), goal: 'Review PR #18',
          });
        }

        // Remove oldAlias from target.agents while keeping same conversation/thread!
        const routeWithoutOldAlias = { ...routeWithOldAlias, agents: [a.reviewer] };
        put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [routeWithoutOldAlias], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
        put('reviews.jsonl', damaged ? '{broken\n' : '');
        put('handoffs/pr17-after-alias.json', {
          id: 'pr17-after-alias', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
          commitSha: shaA, createdAt: new Date(now - 2_000).toISOString(), goal: 'Review PR #17',
        });

        let sends = 0;
        const [p1] = (await wake.pass(dir, {}, {
          send: async () => { sends++; return { queued: true }; },
          listPrs: async () => [{ number: 17, state: 'OPEN', headRefOid: shaA }],
        })).report;
        assert.equal(sends, 1, `${a.label}/damaged=${damaged}/${mode}: removed-alias merged-PR receipt must resolve so PR17 delivers on pass 1`);
        assert.deepEqual(p1.mail, ['pr17-after-alias']);
      }
    }
  }
});

test('regression: receipt dispatched with unset repo persists pr:null so deleted foreign-URL pr18 handoff cannot falsely resolve after repo is configured', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-unset-repo', via: 'antigravity', conversation: 'conv-unset-repo', agents: ['antigravity'], directOnly: true }, session: 'antigravity:conv-unset-repo', reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-unset-repo', via: 'codex', thread: 'thread-unset-repo', agents: ['codex'], directOnly: true }, session: 'codex:thread-unset-repo', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = 'e'.repeat(40);
      const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
      };
      // Pass 0: config.repo is UNSET when pr18-foreign-unset is dispatched!
      put('wake.json', JSON.stringify({ targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
      put('handoffs/pr18-foreign-unset.json', {
        id: 'pr18-foreign-unset', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(), goal: 'Review https://github.com/other/repo/pull/18',
      });
      const [p0] = (await wake.pass(dir, {}, { send: async () => ({ queued: true }) })).report;
      assert.deepEqual(p0.mail, ['pr18-foreign-unset']);

      // Age receipt + review ledger, delete original handoff, then configure local repo and merge local PR #18.
      const memPath = join(dir, 'wake', a.route.name + '.json');
      const mem0 = JSON.parse(readFileSync(memPath, 'utf8'));
      const ackKey = Object.keys(mem0.items)[0];
      const aged = now - 25 * 3600_000;
      mem0.items[ackKey].created = aged;
      mem0.items[ackKey].at = aged + 1000;
      mem0.items[ackKey].state = 'unconfirmed';
      put('wake/' + a.route.name + '.json', mem0);
      const revPath = join(dir, 'wake/reviews', a.route.name + '.json');
      const revLedger = JSON.parse(readFileSync(revPath, 'utf8'));
      if (revLedger.limitFallbackAccepted?.[jobA]?.sessions?.[a.session]) {
        revLedger.limitFallbackAccepted[jobA].sessions[a.session] = aged + 1000;
      }
      put('wake/reviews/' + a.route.name + '.json', revLedger);
      rmSync(join(dir, 'handoffs/pr18-foreign-unset.json'));

      put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      put('handoffs/pr18-seed-local.json', { id: 'pr18-seed-local', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: 'f'.repeat(40), createdAt: new Date(now - 30_000).toISOString(), goal: 'Review PR #18' });
      await wake.pass(dir, { 'review-only': true }, { listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: 'f'.repeat(40), mergedAt: new Date(now - 20_000).toISOString() }] });
      rmSync(join(dir, 'handoffs/pr18-seed-local.json'));

      put('reviews.jsonl', damaged ? '{broken\n' : '');
      put('handoffs/pr17-after-unset.json', {
        id: 'pr17-after-unset', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 2_000).toISOString(), goal: 'Review PR #17',
      });

      let sends = 0;
      await wake.pass(dir, {}, {
        send: async () => { sends++; return { queued: true }; },
        listPrs: async () => [{ number: 17, state: 'OPEN', headRefOid: shaA }],
      });
      assert.equal(sends, 0, `${a.label}/damaged=${damaged}: receipt dispatched without repo must persist pr:null and never resolve against later-configured local PR18 merge`);
    }
  }
});

test('regression: receipt persists originating prRepo so switching config.repo cannot resolve deleted receipt against same PR number in new repo', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-switch-repo', via: 'antigravity', conversation: 'conv-switch-repo', agents: ['antigravity'], directOnly: true }, session: 'antigravity:conv-switch-repo', reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-switch-repo', via: 'codex', thread: 'thread-switch-repo', agents: ['codex'], directOnly: true }, session: 'codex:thread-switch-repo', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = '1'.repeat(40);
      const shaOther = '2'.repeat(40);
      const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
      };
      // Pass 0: dispatch PR #18 in owner/repo-a.
      put('wake.json', JSON.stringify({ repo: 'owner/repo-a', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
      put('handoffs/pr18-repo-a.json', {
        id: 'pr18-repo-a', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(), goal: 'Review PR #18',
      });
      const [p0] = (await wake.pass(dir, {}, {
        send: async () => ({ queued: true }),
        listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaA }],
      })).report;
      assert.deepEqual(p0.mail, ['pr18-repo-a']);

      // Age receipt + review ledger, delete original handoff, switch config.repo to owner/repo-b, and merge PR #18 in repo-b (different head SHA!).
      const memPath = join(dir, 'wake', a.route.name + '.json');
      const mem0 = JSON.parse(readFileSync(memPath, 'utf8'));
      const ackKey = Object.keys(mem0.items)[0];
      const aged = now - 25 * 3600_000;
      mem0.items[ackKey].created = aged;
      mem0.items[ackKey].at = aged + 1000;
      mem0.items[ackKey].state = 'unconfirmed';
      put('wake/' + a.route.name + '.json', mem0);
      const revPath = join(dir, 'wake/reviews', a.route.name + '.json');
      const revLedger = JSON.parse(readFileSync(revPath, 'utf8'));
      if (revLedger.limitFallbackAccepted?.[jobA]?.sessions?.[a.session]) {
        revLedger.limitFallbackAccepted[jobA].sessions[a.session] = aged + 1000;
      }
      put('wake/reviews/' + a.route.name + '.json', revLedger);
      rmSync(join(dir, 'handoffs/pr18-repo-a.json'));

      put('wake.json', JSON.stringify({ repo: 'owner/repo-b', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      put('handoffs/pr18-seed-b.json', { id: 'pr18-seed-b', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaOther, createdAt: new Date(now - 30_000).toISOString(), goal: 'Review PR #18' });
      await wake.pass(dir, { 'review-only': true }, { listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaOther, mergedAt: new Date(now - 20_000).toISOString() }] });
      rmSync(join(dir, 'handoffs/pr18-seed-b.json'));

      put('reviews.jsonl', damaged ? '{broken\n' : '');
      put('handoffs/pr17-after-switch.json', {
        id: 'pr17-after-switch', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 2_000).toISOString(), goal: 'Review PR #17',
      });

      let sends = 0;
      await wake.pass(dir, {}, {
        send: async () => { sends++; return { queued: true }; },
        listPrs: async () => [{ number: 17, state: 'OPEN', headRefOid: shaA }],
      });
      assert.equal(sends, 0, `${a.label}/damaged=${damaged}: deleted receipt from owner/repo-a must NOT resolve against PR #18 merge in owner/repo-b`);
    }
  }
});

test('regression: on-disk receipt retains prRepo scope across repo switch for both current and removed aliases', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-ondisk-switch', via: 'antigravity', conversation: 'conv-ondisk-switch', directOnly: true }, session: 'antigravity:conv-ondisk-switch', reviewer: 'antigravity', oldAlias: 'antigravity-old', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-ondisk-switch', via: 'codex', thread: 'thread-ondisk-switch', directOnly: true }, session: 'codex:thread-ondisk-switch', reviewer: 'codex', oldAlias: 'codex-old', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      for (const aliasMode of ['current-alias', 'removed-alias']) {
        const { dir, put } = fixture(t);
        const now = Date.now();
        const shaA = '3'.repeat(40);
        const shaOther = '4'.repeat(40);
        const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
        const initialAgents = aliasMode === 'removed-alias' ? [a.reviewer, a.oldAlias] : [a.reviewer];
        const targetTo = aliasMode === 'removed-alias' ? a.oldAlias : a.reviewer;
        const routeInit = {
          ...a.route,
          agents: initialAgents,
          reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
        };
        // Pass 0: dispatch PR #18 in owner/repo-a while handoff remains on disk!
        put('wake.json', JSON.stringify({ repo: 'owner/repo-a', targets: [routeInit], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
        mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
        put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
        put('handoffs/pr18-ondisk-a.json', {
          id: 'pr18-ondisk-a', fromAgent: a.fromAgent, toAgent: targetTo, mode: 'review',
          commitSha: shaA, createdAt: new Date(now - 60_000).toISOString(), goal: 'Review PR #18',
        });
        const [p0] = (await wake.pass(dir, {}, {
          send: async () => ({ queued: true }),
          listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaA }],
        })).report;
        assert.deepEqual(p0.mail, ['pr18-ondisk-a']);

        // Age receipt + handoff + review ledger to 25h old, KEEP handoff on disk, switch config.repo to owner/repo-b, and merge PR #18 in repo-b!
        const memPath = join(dir, 'wake', a.route.name + '.json');
        const mem0 = JSON.parse(readFileSync(memPath, 'utf8'));
        const ackKey = Object.keys(mem0.items)[0];
        const aged = now - 25 * 3600_000;
        mem0.items[ackKey].created = aged;
        mem0.items[ackKey].at = aged + 1000;
        mem0.items[ackKey].state = 'unconfirmed';
        put('wake/' + a.route.name + '.json', mem0);
        const revPath = join(dir, 'wake/reviews', a.route.name + '.json');
        const revLedger = JSON.parse(readFileSync(revPath, 'utf8'));
        if (revLedger.limitFallbackAccepted?.[jobA]?.sessions?.[a.session]) {
          revLedger.limitFallbackAccepted[jobA].sessions[a.session] = aged + 1000;
        }
        put('wake/reviews/' + a.route.name + '.json', revLedger);
        put('handoffs/pr18-ondisk-a.json', {
          id: 'pr18-ondisk-a', fromAgent: a.fromAgent, toAgent: targetTo, mode: 'review',
          commitSha: shaA, createdAt: new Date(aged).toISOString(), goal: 'Review PR #18',
        });

        const routeSwitched = { ...routeInit, agents: [a.reviewer] };
        put('wake.json', JSON.stringify({ repo: 'owner/repo-b', targets: [routeSwitched], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
        // Seed PR #18 MERGED in owner/repo-b.
        put('handoffs/pr18-seed-b2.json', { id: 'pr18-seed-b2', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaOther, createdAt: new Date(now - 30_000).toISOString(), goal: 'Review PR #18' });
        await wake.pass(dir, { 'review-only': true }, { listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaOther, mergedAt: new Date(now - 20_000).toISOString() }] });
        rmSync(join(dir, 'handoffs/pr18-seed-b2.json'));

        put('reviews.jsonl', damaged ? '{broken\n' : '');
        put('handoffs/pr17-ondisk-sib.json', {
          id: 'pr17-ondisk-sib', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
          commitSha: shaA, createdAt: new Date(now - 2_000).toISOString(), goal: 'Review PR #17',
        });

        let sends = 0;
        await wake.pass(dir, {}, {
          send: async () => { sends++; return { queued: true }; },
          listPrs: async () => [{ number: 17, state: 'OPEN', headRefOid: shaA }],
        });
        assert.equal(sends, 0, `${a.label}/damaged=${damaged}/${aliasMode}: on-disk receipt from owner/repo-a must NOT resolve against owner/repo-b PR #18 merge`);
      }
    }
  }
});

test('regression: deleted legacy fallback receipt without pr/prRepo fails closed and never infers PR scope from item.id', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-leg-del', via: 'antigravity', conversation: 'conv-leg-del', agents: ['antigravity'], directOnly: true }, session: 'antigravity:conv-leg-del', ns: 'antigravity:conv-leg-del', reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-leg-del', via: 'codex', thread: 'thread-leg-del', agents: ['codex'], directOnly: true }, session: 'codex:thread-leg-del', ns: 'thread-leg-del', reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = '5'.repeat(40);
      const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
      const route = {
        ...a.route,
        reviewPool: { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 },
      };
      put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [route], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });

      // Cache local PR #18 as MERGED.
      put('handoffs/pr18-seed-leg.json', { id: 'pr18-seed-leg', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: '6'.repeat(40), createdAt: new Date(now - 30_000).toISOString(), goal: 'Review PR #18' });
      await wake.pass(dir, { 'review-only': true }, { listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: '6'.repeat(40), mergedAt: new Date(now - 20_000).toISOString() }] });
      rmSync(join(dir, 'handoffs/pr18-seed-leg.json'));

      // Seed a deleted legacy fallback receipt with NO pr and NO prRepo (e.g. from unset-repo or pre-prRepo dispatch).
      const aged = now - 25 * 3600_000;
      const agedIso = new Date(aged).toISOString();
      const ackLeg = 'wake-ack-' + createHash('sha256')
        .update(JSON.stringify([a.ns, 'handoff', 'pr18-legacy-del', agedIso, a.fromAgent, a.reviewer]))
        .digest('hex').slice(0, 16);
      put('wake/' + a.route.name + '.json', {
        day: new Date(now).toISOString().slice(0, 10),
        sent: 1,
        walGen: 1,
        items: {
          [ackLeg]: { id: 'pr18-legacy-del', from: a.fromAgent, to: a.reviewer, created: aged, at: aged + 1000, tries: 1, state: 'unconfirmed', session: a.session, limitFallbackId: jobA },
        },
      });
      put('reviews.jsonl', damaged ? '{broken\n' : '');
      put('handoffs/pr17-leg-sib.json', {
        id: 'pr17-leg-sib', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 2_000).toISOString(), goal: 'Review PR #17',
      });

      let sends = 0;
      await wake.pass(dir, {}, {
        send: async () => { sends++; return { queued: true }; },
        listPrs: async () => [{ number: 17, state: 'OPEN', headRefOid: shaA }],
      });
      assert.equal(sends, 0, `${a.label}/damaged=${damaged}: deleted legacy receipt without pr/prRepo must fail closed instead of inferring PR #18 from item.id`);
    }
  }
});

test('regression: switching both repository and session never settles old session receipt or erases its limitFallbackId/prRepo on new repo merge', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', r1: { name: 'ag-both-sw', via: 'antigravity', conversation: 'conv-sw-1', agents: ['antigravity'], directOnly: true }, r2: { name: 'ag-both-sw', via: 'antigravity', conversation: 'conv-sw-2', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', r1: { name: 'cx-both-sw', via: 'codex', thread: 'thread-sw-1', agents: ['codex'], directOnly: true }, r2: { name: 'cx-both-sw', via: 'codex', thread: 'thread-sw-2', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = '7'.repeat(40);
      const shaB = '8'.repeat(40);
      const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      put('wake.json', JSON.stringify({ repo: 'owner/repo-a', targets: [{ ...a.r1, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('wake/reviews/' + a.r1.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
      put('handoffs/pr18-both-sw.json', {
        id: 'pr18-both-sw', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 20_000).toISOString(), goal: 'Review PR #18',
      });
      const [p0] = (await wake.pass(dir, {}, {
        send: async () => ({ queued: true }),
        listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaA }],
      })).report;
      assert.deepEqual(p0.mail, ['pr18-both-sw']);
      const memPath = join(dir, 'wake', a.r1.name + '.json');
      const memBefore = JSON.parse(readFileSync(memPath, 'utf8'));
      const ack1 = Object.keys(memBefore.items)[0];
      assert.equal(memBefore.items[ack1].pr, 18);
      assert.equal(memBefore.items[ack1].prRepo, 'owner/repo-a');
      assert.equal(memBefore.items[ack1].limitFallbackId, jobA);

      // Switch BOTH repository (owner/repo-b) AND session (r2), then merge PR #18 in owner/repo-b while pr18-both-sw remains on disk!
      put('wake.json', JSON.stringify({ repo: 'owner/repo-b', targets: [{ ...a.r2, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      put('reviews.jsonl', damaged ? '{broken\n' : '');
      await wake.pass(dir, {}, {
        send: async () => ({ queued: true }),
        listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaB, mergedAt: new Date(now - 5_000).toISOString() }],
      });

      const memAfter = JSON.parse(readFileSync(memPath, 'utf8'));
      assert.notEqual(memAfter.items?.[ack1]?.state, 'reviewed', `${a.label}/damaged=${damaged}: switching both repo and session must NOT mark old session receipt reviewed`);
      assert.equal(memAfter.items?.[ack1]?.limitFallbackId, jobA, `${a.label}/damaged=${damaged}: old session receipt must retain limitFallbackId`);
      assert.equal(memAfter.items?.[ack1]?.pr, 18, `${a.label}/damaged=${damaged}: old session receipt must retain pr`);
      assert.equal(memAfter.items?.[ack1]?.prRepo, 'owner/repo-a', `${a.label}/damaged=${damaged}: old session receipt must retain prRepo`);
    }
  }
});

test('regression: open-PR supersession and persisted supersession evidence enforce repository scope across repo switches', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-sup-repo', via: 'antigravity', conversation: 'conv-sup-repo', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-sup-repo', via: 'codex', thread: 'thread-sup-repo', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    // Subcase A: Live open-PR supersession must NOT supersede an outstanding repo-A PR18 receipt when repo B advances PR18!
    for (const damaged of [false, true]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = '9'.repeat(40);
      const shaB = 'a'.repeat(40);
      const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      put('wake.json', JSON.stringify({ repo: 'owner/repo-a', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
      put('handoffs/pr18-open-a.json', {
        id: 'pr18-open-a', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 20_000).toISOString(), goal: 'Review PR #18',
      });
      await wake.pass(dir, {}, {
        send: async () => ({ queued: true }),
        listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaA }],
      });

      // Switch to owner/repo-b and send a newer PR #18 request at shaB!
      put('wake.json', JSON.stringify({ repo: 'owner/repo-b', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      put('reviews.jsonl', damaged ? '{broken\n' : '');
      put('handoffs/pr18-open-b.json', {
        id: 'pr18-open-b', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaB, createdAt: new Date(now - 5_000).toISOString(), goal: 'Review PR #18',
      });
      const [p1] = (await wake.pass(dir, {}, {
        send: async () => ({ queued: true }),
        listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaB }],
      })).report;
      const revA = p1.reviews?.find(r => r.sha === shaA);
      assert.notEqual(revA?.state, 'superseded', `${a.label}/damaged=${damaged}: repo B PR #18 must NOT live-supersede repo A PR #18 receipt`);
      const ledger = JSON.parse(readFileSync(join(dir, 'wake/reviews', a.route.name + '.json'), 'utf8'));
      assert.equal(ledger.superseded?.[jobA], undefined, `${a.label}/damaged=${damaged}: repo B PR #18 must NOT persist supersession for repo A PR #18 receipt`);
    }

    // Subcase B: Persisted supersession from owner/repo-a must NOT supersede PR #18 in owner/repo-b (even offline),
    // and repo-b PR #18 at shaA must NOT erase repo-a's persisted supersession!
    {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = 'b'.repeat(40);
      const shaB = 'c'.repeat(40);
      const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      put('wake.json', JSON.stringify({ repo: 'owner/repo-a', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
      put('handoffs/pr18-sup-a1.json', { id: 'pr18-sup-a1', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 20_000).toISOString(), goal: 'Review PR #18' });
      put('handoffs/pr18-sup-a2.json', { id: 'pr18-sup-a2', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaB, createdAt: new Date(now - 10_000).toISOString(), goal: 'Review PR #18' });
      await wake.pass(dir, { 'review-only': true }, { listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaB }] });

      const ledgerA = JSON.parse(readFileSync(join(dir, 'wake/reviews', a.route.name + '.json'), 'utf8'));
      assert.equal(ledgerA.superseded?.[jobA]?.pr, 18);
      assert.equal(ledgerA.superseded?.[jobA]?.repo, 'owner/repo-a', `${a.label}: persisted supersession must record originating repo`);

      // Switch to owner/repo-b, replace handoffs with repo-b PR #18 at shaA, and test offline!
      rmSync(join(dir, 'handoffs/pr18-sup-a1.json'));
      rmSync(join(dir, 'handoffs/pr18-sup-a2.json'));
      put('wake.json', JSON.stringify({ repo: 'owner/repo-b', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      put('handoffs/pr18-in-repo-b.json', { id: 'pr18-in-repo-b', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 5_000).toISOString(), goal: 'Review PR #18' });

      const [offlineB] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => { throw new Error('offline'); } })).report;
      assert.deepEqual(offlineB.mail, ['pr18-in-repo-b'], `${a.label}: repo-a persisted supersession must NOT suppress repo-b PR #18 offline`);

      // Even online with repo-b PR #18 at shaA, repo-a's persisted supersession must NOT be erased!
      await wake.pass(dir, { 'review-only': true }, { listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaA }] });
      const ledgerAfterB = JSON.parse(readFileSync(join(dir, 'wake/reviews', a.route.name + '.json'), 'utf8'));
      assert.equal(ledgerAfterB.superseded?.[jobA]?.repo, 'owner/repo-a', `${a.label}: repo-b lookup must NOT erase repo-a persisted supersession`);
    }
  }
});

test('regression: readWakeMemory normalizes legacy pr:null sentinel in snapshot and WAL while rejecting corrupt pr/prRepo combinations', async (t) => {
  const { createHash } = await import('node:crypto');
  const { readWakeMemory } = await import('../skills/agent-coop/scripts/wake-state.mjs');
  const { dir, put } = fixture(t);
  const now = Date.now();
  const ack1 = 'wake-ack-' + createHash('sha256').update('legacy-snap-null').digest('hex').slice(0, 16);
  const ack2 = 'wake-ack-' + createHash('sha256').update('legacy-wal-null').digest('hex').slice(0, 16);
  const memPath = join(dir, 'wake/ag-leg-null.json');
  mkdirSync(join(dir, 'wake'), { recursive: true });
  put('wake/ag-leg-null.json', {
    day: new Date(now).toISOString().slice(0, 10),
    sent: 1,
    walGen: 1,
    items: {
      [ack1]: { id: 'pr18-snap', from: 'codex', to: 'antigravity', created: now - 10_000, at: now - 9_000, tries: 1, state: 'queued', session: 'antigravity:conv-1', pr: null },
    },
  });
  writeFileSync(memPath + '.wal', JSON.stringify({
    gen: 2,
    day: new Date(now).toISOString().slice(0, 10),
    sent: 2,
    items: {
      [ack2]: { id: 'pr18-wal', from: 'codex', to: 'antigravity', created: now - 5_000, at: now - 4_000, tries: 1, state: 'sending', session: 'antigravity:conv-1', pr: null },
    },
  }) + '\n');

  const recovered = readWakeMemory(memPath);
  assert.equal(Object.hasOwn(recovered.items[ack1], 'pr'), false, 'snapshot legacy pr:null must normalize to absent pr');
  assert.equal(Object.hasOwn(recovered.items[ack2], 'pr'), false, 'WAL legacy pr:null must normalize to absent pr');

  // Corrupt combination (pr: null WITH prRepo) must still fail validation fail-closed.
  const badPath = join(dir, 'wake/ag-bad-null.json');
  put('wake/ag-bad-null.json', {
    day: new Date(now).toISOString().slice(0, 10),
    sent: 1,
    walGen: 1,
    items: {
      [ack1]: { id: 'pr18-bad', from: 'codex', to: 'antigravity', created: now - 10_000, at: now - 9_000, tries: 1, state: 'queued', session: 'antigravity:conv-1', pr: null, prRepo: 'owner/test-repo' },
    },
  });
  assert.throws(() => readWakeMemory(badPath), /invalid memory/, 'corrupt pr:null paired with prRepo must fail validation');
});

test('regression: superseding PR #18 in both repo A and repo B preserves both repos independently in byRepo across offline switches', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-byrepo', via: 'antigravity', conversation: 'conv-byrepo', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-byrepo', via: 'codex', thread: 'thread-byrepo', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const shaA = 'a'.repeat(40);
    const shaB = 'b'.repeat(40);
    const shaC = 'c'.repeat(40);
    const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
    const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });

    // 1. Supersede PR #18 in owner/repo-a (shaA -> shaB).
    put('wake.json', JSON.stringify({ repo: 'owner/repo-a', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    put('handoffs/pr18-a-old.json', { id: 'pr18-a-old', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 30_000).toISOString(), goal: 'Review PR #18' });
    put('handoffs/pr18-a-new.json', { id: 'pr18-a-new', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaB, createdAt: new Date(now - 20_000).toISOString(), goal: 'Review PR #18' });
    await wake.pass(dir, { 'review-only': true }, { listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaB }] });

    // 2. Switch to owner/repo-b and ALSO supersede PR #18 for the SAME review job (shaA -> shaC).
    rmSync(join(dir, 'handoffs/pr18-a-old.json'));
    rmSync(join(dir, 'handoffs/pr18-a-new.json'));
    put('wake.json', JSON.stringify({ repo: 'owner/repo-b', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    put('handoffs/pr18-b-old.json', { id: 'pr18-b-old', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 15_000).toISOString(), goal: 'Review PR #18' });
    put('handoffs/pr18-b-new.json', { id: 'pr18-b-new', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaC, createdAt: new Date(now - 10_000).toISOString(), goal: 'Review PR #18' });
    await wake.pass(dir, { 'review-only': true }, { listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaC }] });

    // 3. Switch back to owner/repo-a OFFLINE with stale pr18-a-old (createdAt < shaB's supersededByAt): must STILL be suppressed!
    rmSync(join(dir, 'handoffs/pr18-b-old.json'));
    rmSync(join(dir, 'handoffs/pr18-b-new.json'));
    put('wake.json', JSON.stringify({ repo: 'owner/repo-a', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    put('handoffs/pr18-a-old.json', { id: 'pr18-a-old', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 30_000).toISOString(), goal: 'Review PR #18' });
    const [offA] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => { throw new Error('offline'); } })).report;
    assert.deepEqual(offA.mail, [], `${a.label}: switching back to repo A offline must keep repo A PR #18 suppressed even after repo B superseded PR #18`);

    const ledger = JSON.parse(readFileSync(join(dir, 'wake/reviews', a.route.name + '.json'), 'utf8'));
    assert.ok(ledger.superseded?.[jobA]?.byRepo?.['owner/repo-a'], `${a.label}: byRepo must preserve owner/repo-a`);
    assert.ok(ledger.superseded?.[jobA]?.byRepo?.['owner/repo-b'], `${a.label}: byRepo must preserve owner/repo-b`);
  }
});

test('regression: reverting PR #19 in repo B does not contaminate repo A saved PR #18 revertedPrs or release repo A plain follow-up', async (t) => {
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-rev-iso', via: 'antigravity', conversation: 'conv-rev-iso', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-rev-iso', via: 'codex', thread: 'thread-rev-iso', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const shaA = '1'.repeat(40);
    const shaB = '2'.repeat(40);
    const shaC = '3'.repeat(40);
    const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });

    // 1. Supersede PR #18 in owner/repo-a.
    put('wake.json', JSON.stringify({ repo: 'owner/repo-a', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    put('handoffs/pr18-a1.json', { id: 'pr18-a1', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 40_000).toISOString(), goal: 'Review PR #18' });
    put('handoffs/pr18-a2.json', { id: 'pr18-a2', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaB, createdAt: new Date(now - 30_000).toISOString(), goal: 'Review PR #18' });
    await wake.pass(dir, { 'review-only': true }, { listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaB }] });

    // 2. Switch to owner/repo-b, supersede PR #19 (shaA -> shaC), then REVERT PR #19 back to shaA!
    rmSync(join(dir, 'handoffs/pr18-a1.json'));
    rmSync(join(dir, 'handoffs/pr18-a2.json'));
    put('wake.json', JSON.stringify({ repo: 'owner/repo-b', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    put('handoffs/pr19-b1.json', { id: 'pr19-b1', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 25_000).toISOString(), goal: 'Review PR #19' });
    put('handoffs/pr19-b2.json', { id: 'pr19-b2', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaC, createdAt: new Date(now - 20_000).toISOString(), goal: 'Review PR #19' });
    await wake.pass(dir, { 'review-only': true }, { listPrs: async () => [{ number: 19, state: 'OPEN', headRefOid: shaC }] });
    // Now PR #19 in repo B reverts back to shaA!
    rmSync(join(dir, 'handoffs/pr19-b2.json'));
    await wake.pass(dir, { 'review-only': true }, { listPrs: async () => [{ number: 19, state: 'OPEN', headRefOid: shaA }] });

    // 3. Switch back to owner/repo-a offline with a plain follow-up for shaA: repo A's PR #18 MUST remain clean (no revertedPrs from repo B) and suppress the plain follow-up!
    rmSync(join(dir, 'handoffs/pr19-b1.json'));
    put('wake.json', JSON.stringify({ repo: 'owner/repo-a', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    put('handoffs/plain-fu-a.json', { id: 'plain-fu-a', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 5_000).toISOString(), goal: 'Please check this commit' });
    const [offA] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => { throw new Error('offline'); } })).report;
    assert.deepEqual(offA.mail, [], `${a.label}: reverting PR #19 in repo B must NOT contaminate repo A PR #18 saved record or release repo A plain follow-up`);
  }
});

test('regression: with config.repo omitted, multi-PR evaluation does not clear saved repo-A alias using a newer repo-B receipt', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-mpr-clr', via: 'antigravity', conversation: 'conv-mpr-clr', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-mpr-clr', via: 'codex', thread: 'thread-mpr-clr', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    const { dir, put } = fixture(t);
    const now = Date.now();
    const shaA = '4'.repeat(40);
    const shaB = '5'.repeat(40);
    const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
    const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    put('wake/reviews/' + a.route.name + '.json', {
      day: new Date(now).toISOString().slice(0, 10),
      sent: 1,
      items: {},
      superseded: {
        [jobA]: { pr: 18, repo: 'owner/repo-a', currentSha: shaB, at: now - 30_000, supersededByAt: now - 20_000, aliases: { [a.reviewer]: now - 20_000 } },
      },
    });

    // Dispatch a newer PR #18 handoff in owner/repo-b so its receipt records pr: 18, prRepo: 'owner/repo-b'.
    put('wake.json', JSON.stringify({ repo: 'owner/repo-b', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    put('handoffs/pr18-b-newer.json', { id: 'pr18-b-newer', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 5_000).toISOString(), goal: 'Review PR #18' });
    const [pB] = (await wake.pass(dir, {}, {
      send: async () => ({ queued: true }),
      listPrs: async () => [{ number: 18, state: 'OPEN', headRefOid: shaA }],
    })).report;
    assert.deepEqual(pB.mail, ['pr18-b-newer']);

    // Now OMIT config.repo and add a second PR #17 handoff (triggering multi-PR evalPrScope for PR #18)!
    put('wake.json', JSON.stringify({ targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    put('handoffs/pr17-other.json', { id: 'pr17-other', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 3_000).toISOString(), goal: 'Review PR #17' });
    await wake.pass(dir, { 'review-only': true }, {});

    const ledgerAfter = JSON.parse(readFileSync(join(dir, 'wake/reviews', a.route.name + '.json'), 'utf8'));
    assert.ok(ledgerAfter.superseded?.[jobA]?.aliases?.[a.reviewer], `${a.label}: newer repo-B receipt must NOT clear saved repo-A alias when config.repo is omitted`);
  }
});

test('regression: with config.repo omitted, saved repo-A supersession does not suppress an untracked handoff explicitly linking to repo B GitHub PR #18', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-url-iso', via: 'antigravity', conversation: 'conv-url-iso', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-url-iso', via: 'codex', thread: 'thread-url-iso', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = '6'.repeat(40);
      const shaB = '7'.repeat(40);
      const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      // config.repo is OMITTED!
      put('wake.json', JSON.stringify({ targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('reviews.jsonl', damaged ? '{broken\n' : '');
      put('wake/reviews/' + a.route.name + '.json', {
        day: new Date(now).toISOString().slice(0, 10),
        sent: 1,
        items: {},
        superseded: {
          [jobA]: { pr: 18, repo: 'owner/repo-a', currentSha: shaB, at: now - 30_000, supersededByAt: now - 1_000, aliases: { [a.reviewer]: now - 1_000 } },
        },
      });
      put('handoffs/pr18-explicit-b.json', {
        id: 'pr18-explicit-b', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(), goal: 'Review https://github.com/owner/repo-b/pull/18',
      });

      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {})).report;
      assert.deepEqual(dryRow.mail, ['pr18-explicit-b'], `${a.label}/damaged=${damaged}: saved repo-A supersession must NOT suppress untracked handoff linking to repo B PR #18 when config.repo is omitted`);
    }
  }
});

test('regression: upgrading mixed-repo top-level byPr from parent commit preserves both repos and suppresses stale reviews', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-mix-bypr', via: 'antigravity', conversation: 'conv-mix-bypr', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-mix-bypr', via: 'codex', thread: 'thread-mix-bypr', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = '1'.repeat(40);
      const shaB = '2'.repeat(40);
      const shaC = '3'.repeat(40);
      const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      const rec18A = { pr: 18, repo: 'owner/repo-a', currentSha: shaB, at: now - 30_000, supersededByAt: now - 1_000, aliases: { [a.reviewer]: now - 1_000 } };
      const rec19B = { pr: 19, repo: 'owner/repo-b', currentSha: shaC, at: now - 25_000, supersededByAt: now - 1_000, aliases: { [a.reviewer]: now - 1_000 } };
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('reviews.jsonl', damaged ? '{broken\n' : '');
      // Exact parent-commit mixed-repo top-level byPr shape!
      put('wake/reviews/' + a.route.name + '.json', {
        day: new Date(now).toISOString().slice(0, 10),
        sent: 1,
        items: {},
        superseded: {
          [jobA]: { ...rec19B, byPr: { '18': rec18A, '19': rec19B } },
        },
      });
      put('wake.json', JSON.stringify({ repo: 'owner/repo-a', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      put('handoffs/pr18-stale-upg.json', { id: 'pr18-stale-upg', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review', commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(), goal: 'Review PR #18' });

      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, { listPrs: async () => { throw new Error('offline'); } })).report;
      assert.deepEqual(dryRow.mail, [], `${a.label}/damaged=${damaged}: upgraded mixed-repo top-level byPr must remain valid and suppress stale PR #18 in owner/repo-a`);
    }
  }
});

test('regression: with config.repo omitted and multiple byRepo buckets, explicit GitHub URL uniquely selects its repo bucket and suppresses stale PR #18', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-url-byrepo', via: 'antigravity', conversation: 'conv-url-byrepo', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-url-byrepo', via: 'codex', thread: 'thread-url-byrepo', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = '4'.repeat(40);
      const shaB = '5'.repeat(40);
      const shaC = '6'.repeat(40);
      const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      const rec18A = { pr: 18, repo: 'owner/repo-a', currentSha: shaB, at: now - 30_000, supersededByAt: now - 1_000, aliases: { [a.reviewer]: now - 1_000 } };
      const rec18B = { pr: 18, repo: 'owner/repo-b', currentSha: shaC, at: now - 25_000, supersededByAt: now - 1_000, aliases: { [a.reviewer]: now - 1_000 } };
      // config.repo is OMITTED!
      put('wake.json', JSON.stringify({ targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('reviews.jsonl', damaged ? '{broken\n' : '');
      put('wake/reviews/' + a.route.name + '.json', {
        day: new Date(now).toISOString().slice(0, 10),
        sent: 1,
        items: {},
        superseded: {
          [jobA]: { ...rec18B, byRepo: { 'owner/repo-a': rec18A, 'owner/repo-b': rec18B } },
        },
      });
      put('handoffs/pr18-url-a.json', {
        id: 'pr18-url-a', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(), goal: 'Review https://github.com/owner/repo-a/pull/18',
      });

      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {})).report;
      assert.deepEqual(dryRow.mail, [], `${a.label}/damaged=${damaged}: explicit GitHub URL must select byRepo['owner/repo-a'] and suppress stale PR #18 when config.repo is omitted`);
    }
  }
});

test('regression: with config.repo omitted, repository-qualified shorthand owner/repo-a#19 retains PR #19 scope and is not suppressed by saved PR #18', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-short-pr', via: 'antigravity', conversation: 'conv-short-pr', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-short-pr', via: 'codex', thread: 'thread-short-pr', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = '7'.repeat(40);
      const shaB = '8'.repeat(40);
      const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      put('wake.json', JSON.stringify({ targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('reviews.jsonl', damaged ? '{broken\n' : '');
      put('wake/reviews/' + a.route.name + '.json', {
        day: new Date(now).toISOString().slice(0, 10),
        sent: 1,
        items: {},
        superseded: {
          [jobA]: { pr: 18, repo: 'owner/repo-a', currentSha: shaB, at: now - 30_000, supersededByAt: now - 1_000, aliases: { [a.reviewer]: now - 1_000 } },
        },
      });
      put('handoffs/fu-short-19.json', {
        id: 'fu-short-19', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 5_000).toISOString(), goal: 'Please review owner/repo-a#19',
      });

      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {})).report;
      assert.deepEqual(dryRow.mail, ['fu-short-19'], `${a.label}/damaged=${damaged}: owner/repo-a#19 shorthand must retain PR #19 scope and NOT be suppressed by saved PR #18 when config.repo is omitted`);
    }
  }
});

test('regression: with config.repo omitted, older superseded repo-A PR #18 stays suppressed and cannot displace valid repo-B PR #18 in same-number group', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-same-num', via: 'antigravity', conversation: 'conv-same-num', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-same-num', via: 'codex', thread: 'thread-same-num', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = '9'.repeat(40);
      const shaB = 'a'.repeat(40);
      const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      put('wake.json', JSON.stringify({ targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('reviews.jsonl', damaged ? '{broken\n' : '');
      put('wake/reviews/' + a.route.name + '.json', {
        day: new Date(now).toISOString().slice(0, 10),
        sent: 1,
        items: {},
        superseded: {
          [jobA]: { pr: 18, repo: 'owner/repo-a', currentSha: shaB, at: now - 30_000, supersededByAt: now - 1_000, aliases: { [a.reviewer]: now - 1_000 } },
        },
      });
      // Older superseded repo-A PR #18 + valid newer repo-B PR #18 on the SAME SHA!
      put('handoffs/pr18-old-a-disp.json', {
        id: 'pr18-old-a-disp', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 20_000).toISOString(), goal: 'Review https://github.com/owner/repo-a/pull/18',
      });
      put('handoffs/pr18-valid-b-disp.json', {
        id: 'pr18-valid-b-disp', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(), goal: 'Review https://github.com/owner/repo-b/pull/18',
      });

      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {})).report;
      assert.deepEqual(dryRow.mail, ['pr18-valid-b-disp'], `${a.label}/damaged=${damaged}: older superseded repo-A PR #18 must stay suppressed and never displace valid repo-B PR #18`);
    }
  }
});

test('regression: with config.repo omitted and two saved PR #18 repo buckets, newer unqualified pr18-fresh does not clear either bucket or unsuppress stale pr18-a (post-cutover and pre-cutover)', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-unq-byrepo', via: 'antigravity', conversation: 'conv-unq-byrepo', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-unq-byrepo', via: 'codex', thread: 'thread-unq-byrepo', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      const { dir, put, cli } = fixture(t);
      const now = Date.now();
      const shaA = 'b'.repeat(40);
      const shaB = 'c'.repeat(40);
      const shaC = 'd'.repeat(40);
      const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      const rec18A = { pr: 18, repo: 'owner/repo-a', currentSha: shaB, at: now - 30_000, supersededByAt: now - 10_000, aliases: { [a.reviewer]: now - 10_000 } };
      const rec18B = { pr: 18, repo: 'owner/repo-b', currentSha: shaC, at: now - 25_000, supersededByAt: now - 10_000, aliases: { [a.reviewer]: now - 10_000 } };
      // config.repo is OMITTED and two saved PR #18 buckets exist!
      put('wake.json', JSON.stringify({ targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('reviews.jsonl', damaged ? '{broken\n' : '');
      put('wake/reviews/' + a.route.name + '.json', {
        day: new Date(now).toISOString().slice(0, 10),
        sent: 1,
        items: {},
        superseded: {
          [jobA]: { ...rec18B, byRepo: { 'owner/repo-a': rec18A, 'owner/repo-b': rec18B } },
        },
      });
      // Stale explicit repo-A PR #18 (older than cutoff) + newer UNQUALIFIED pr18-fresh (newer than cutoff)!
      put('handoffs/pr18-stale-a.json', {
        id: 'pr18-stale-a', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 20_000).toISOString(), goal: 'Review https://github.com/owner/repo-a/pull/18',
      });
      put('handoffs/pr18-fresh-unq.json', {
        id: 'pr18-fresh-unq', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 2_000).toISOString(), goal: 'Review PR #18',
      });

      // Verify pre-cutover stopped-worker wait path FIRST (target.since between pr18-stale-a and pr18-fresh-unq)!
      if (!damaged) {
        put('wake.json', JSON.stringify({ targets: [{ ...a.route, since: new Date(now - 15_000).toISOString(), reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
        const waitOut = cli(script, 'wait', '--agent', a.reviewer, '--max-min', '0.001');
        assert.doesNotMatch(waitOut, /pr18-stale-a/, `${a.label}: pre-cutover stale pr18-stale-a must stay suppressed despite newer unqualified pr18-fresh-unq`);
        assert.match(waitOut, /pr18-fresh-unq/);
        put('wake.json', JSON.stringify({ targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      }

      const [liveRow] = (await wake.pass(dir, {}, { send: async () => ({ queued: true }) })).report;
      assert.deepEqual(liveRow.mail, ['pr18-fresh-unq'], `${a.label}/damaged=${damaged}: unqualified pr18-fresh must deliver instead of stale pr18-stale-a`);
      const ledgerAfter = JSON.parse(readFileSync(join(dir, 'wake/reviews', a.route.name + '.json'), 'utf8'));
      assert.ok(ledgerAfter.superseded?.[jobA]?.byRepo?.['owner/repo-a']?.aliases?.[a.reviewer], `${a.label}/damaged=${damaged}: unqualified pr18-fresh must NOT clear owner/repo-a alias`);
      assert.ok(ledgerAfter.superseded?.[jobA]?.byRepo?.['owner/repo-b']?.aliases?.[a.reviewer], `${a.label}/damaged=${damaged}: unqualified pr18-fresh must NOT clear owner/repo-b alias`);
    }
  }
});

test('regression: textPrNumbers excludes repository names like owner/pr2#18 and github.com/owner/pr2/pull/18 from free-text PR extraction', async (t) => {
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-repopr', via: 'antigravity', conversation: 'conv-repopr', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-repopr', via: 'codex', thread: 'thread-repopr', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  const formats = [
    { label: 'shorthand-repo-pr2', repo: 'owner/pr2', goal: 'Review owner/pr2#18' },
    { label: 'url-repo-pr2', repo: 'owner/pr2', goal: 'Review https://github.com/owner/pr2/pull/18' },
    { label: 'shorthand-owner-pr2', repo: 'pr2/pr-3', goal: 'Review pr2/pr-3#18' },
    { label: 'url-owner-pr2', repo: 'pr2/pr-3', goal: 'Review https://github.com/pr2/pr-3/pull/18' },
    { label: 'url-owner-pull-repo-2', repo: 'pull/2', goal: 'Review https://github.com/pull/2/pull/18' },
    { label: 'shorthand-owner-pull-repo-2', repo: 'pull/2', goal: 'Review pull/2#18' },
  ];

  for (const a of adapters) {
    for (const damaged of [false, true]) {
      for (const f of formats) {
        const { dir, put } = fixture(t);
        const now = Date.now();
        const shaA = 'e'.repeat(40);
        const shaB = 'f'.repeat(40);
        const shaC = '1'.repeat(40);
        const jobA = createHash('sha256').update(JSON.stringify([a.fromAgent, a.reviewer, shaA]).toLowerCase()).digest('hex');
        const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
        const rec18Target = { pr: 18, repo: f.repo, currentSha: shaB, at: now - 30_000, supersededByAt: now - 10_000, aliases: { [a.reviewer]: now - 10_000 } };
        const rec18Other = { pr: 18, repo: 'owner/other-repo', currentSha: shaC, at: now - 25_000, supersededByAt: now - 10_000, aliases: { [a.reviewer]: now - 10_000 } };
        // config.repo omitted, two saved PR #18 buckets exist!
        put('wake.json', JSON.stringify({ targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
        mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
        put('reviews.jsonl', damaged ? '{broken\n' : '');
        put('wake/reviews/' + a.route.name + '.json', {
          day: new Date(now).toISOString().slice(0, 10),
          sent: 1,
          items: {},
          superseded: {
            [jobA]: { ...rec18Other, byRepo: { [f.repo]: rec18Target, 'owner/other-repo': rec18Other } },
          },
        });
        put('handoffs/pr18-stale-pr2.json', {
          id: 'pr18-stale-pr2', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
          commitSha: shaA, createdAt: new Date(now - 20_000).toISOString(), goal: f.goal,
        });
        put('handoffs/pr18-fresh-pr2.json', {
          id: 'pr18-fresh-pr2', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
          commitSha: shaA, createdAt: new Date(now - 2_000).toISOString(), goal: 'Review PR #18',
        });

        const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {})).report;
        assert.deepEqual(dryRow.mail, ['pr18-fresh-pr2'], `${a.label}/damaged=${damaged}/${f.label}: stale ${f.goal} must be suppressed (not treated as PR 2 vs 18 conflict) so pr18-fresh-pr2 delivers`);
      }
    }
  }
});

test('regression: slash-separated multi-PR syntax (PR8/PR9 and PR18/PR19) remains a conflict and is never truncated or dropped when one PR merges', async (t) => {
  const { extractPrNumber } = await import('../skills/agent-coop/scripts/wake-reviews.mjs');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  // Direct parser check: neither PR8/PR9 nor PR18/PR19 may collapse to a single PR or truncated PR 1.
  assert.equal(extractPrNumber({ id: 'pr8-multi', goal: 'Review PR8/PR9' }), null, 'PR8/PR9 must be treated as conflict, not PR 8 alone');
  assert.equal(extractPrNumber({ id: 'pr18-multi', goal: 'Review PR18/PR19' }), null, 'PR18/PR19 must be treated as conflict, not truncated PR 1 or PR 18');

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-slash-pr', via: 'antigravity', conversation: 'conv-slash-pr', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-slash-pr', via: 'codex', thread: 'thread-slash-pr', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    for (const caseSpec of [
      { id: 'pr8-slash', goal: 'Review PR8/PR9', mergedPr: 8 },
      { id: 'pr18-slash', goal: 'Review PR18/PR19', mergedPr: 18 },
    ]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = '2'.repeat(40);
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      put('wake.json', JSON.stringify({ repo: 'owner/test-repo', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
      put('handoffs/' + caseSpec.id + '.json', {
        id: caseSpec.id, fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(), goal: caseSpec.goal,
      });

      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {
        listPrs: async () => [{ number: caseSpec.mergedPr, state: 'MERGED', headRefOid: shaA, mergedAt: new Date(now - 5_000).toISOString() }],
      })).report;
      assert.deepEqual(dryRow.mail, [caseSpec.id], `${a.label}/${caseSpec.id}: ${caseSpec.goal} must stay preserved when only PR #${caseSpec.mergedPr} merges`);
    }
  }
});

test('regression: repository arguments, URLs, and file/ref paths like --repo owner/pr2 or src/pr2/index.mjs are excluded from free-text PR extraction so merged PR #18 resolves cleanly', async (t) => {
  const { extractPrNumber } = await import('../skills/agent-coop/scripts/wake-reviews.mjs');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  assert.equal(extractPrNumber({ id: 'pr18-review', goal: 'Review PR #18', verifyCmd: 'gh pr view 18 --repo owner/pr2' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-review', goal: 'Review PR #18', verifyCmd: 'gh pr view 18 -R owner/pr2' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-review', goal: 'Review PR #18', verifyCmd: 'gh pr view 18 --repo=pr2/pr3' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-review', goal: 'Review PR #18', verifyCmd: 'gh pr view 18 --repo github.com/pr2/pr3' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-review', goal: 'Review PR #18 in owner/pr2' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-review', goal: 'Review pr2/pr3#18' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-review', goal: 'Review PR #18 touching src/pr2/index.mjs, refs/heads/pr3, /tmp/pr4, pr5/, and https://example.com/pr6' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-review', goal: 'Review https://github.com/owner/pr2/pull/18#99' }), 18);
  assert.equal(extractPrNumber({ id: 'pr8-multi', goal: 'Review PR8/PR9' }), null);
  assert.equal(extractPrNumber({ id: 'pr18-multi', goal: 'Review PR18/PR19.' }), null);
  assert.equal(extractPrNumber({ id: 'pr8-multi', goal: 'Review PR 8/PR 9' }), null);
  assert.equal(extractPrNumber({ id: 'pr8-multi', goal: 'Review PR #8/PR #9' }), null);
  assert.equal(extractPrNumber({ id: 'pr8-multi', goal: 'Review PR#8/PR#9' }), null);
  assert.equal(extractPrNumber({ id: 'pr8-multi', goal: 'Review PR-8/PR-9' }), null);
  assert.equal(extractPrNumber({ id: 'pr8-multi', goal: 'Review PR 8/9' }), null);
  assert.equal(extractPrNumber({ id: 'pr8-multi', goal: 'Review PR 8/pull request 9' }), null);

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-repo-arg', via: 'antigravity', conversation: 'conv-repo-arg', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-repo-arg', via: 'codex', thread: 'thread-repo-arg', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  const cases = [
    { repo: 'owner/pr2', verifyCmd: 'gh pr view 18 --repo owner/pr2' },
    { repo: 'owner/pr2', verifyCmd: 'gh pr view 18 -R owner/pr2' },
    { repo: 'pr2/pr3', verifyCmd: 'gh pr view 18 --repo=pr2/pr3' },
    { repo: 'owner/repo', verifyCmd: 'node src/pr2/check.mjs && git diff refs/heads/pr3 /tmp/pr4' },
  ];

  for (const a of adapters) {
    for (const c of cases) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = '3'.repeat(40);
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      put('wake.json', JSON.stringify({ repo: c.repo, targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
      put('handoffs/pr18-review.json', {
        id: 'pr18-review', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(),
        goal: 'Review PR #18', verifyCmd: c.verifyCmd,
      });

      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {
        listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaA, mergedAt: new Date(now - 5_000).toISOString() }],
      })).report;
      assert.deepEqual(dryRow.mail, [], `${a.label} (${c.verifyCmd}): merged PR #18 must resolve cleanly instead of conflicting with repo/path name`);
    }
  }
});

test('regression: asymmetric slash-spaced PR lists stay conflicts while file paths containing /pull/N (e.g. src/pull/2/test.js) do not invent PR numbers', async (t) => {
  const { extractPrNumber } = await import('../skills/agent-coop/scripts/wake-reviews.mjs');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  // Asymmetric slash spacing in multi-PR requests MUST remain conflicting (null).
  for (const goal of [
    'Review PRs 18 /19',
    'Review PR18 /PR19',
    'Review PR18/ PR19',
    'Review PR 18/ 19',
    'Review PR #18 /#19',
    'Review PR #18/ #19',
    'Review PR #18 /PR #19',
    'Review PR #18/ PR #19',
    'Review PR 18 /pull request 19',
    'Review PR 18/ pull request 19',
    'Review PR18 /PR19 /20',
    'Review PR18 /PR19.',
    'Review #18 /#19',
    'Review #18/ #19',
  ]) {
    assert.equal(extractPrNumber({ id: 'pr18-asym', goal }), null, `expected conflict for: ${goal}`);
  }
  assert.equal(extractPrNumber({ id: 'pr19-asym', goal: 'Review #18/ #19' }), null, 'expected conflict for bare-hash trailing slash when id matches second PR');

  // File paths / blob URLs containing /pull/2 MUST NOT invent PR 2, while real PR URLs & standalone /pull/18 still resolve to 18.
  assert.equal(extractPrNumber({ id: 'pr18-path', goal: 'Review PR #18', verifyCmd: 'node --test src/pull/2/test.js' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-path', goal: 'Review PR #18 touching packages/pull/2, /pull/2/test.js, /pull/2.js, and https://github.com/owner/repo/blob/main/src/pull/2/test.js' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-url', goal: 'Review https://github.com/owner/repo/pull/18/' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-url', goal: 'Review https://github.com/owner/repo/pull/18/files?w=1' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-url', goal: 'Review https://github.com/pull/2/pull/18.' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-url', goal: 'See /pull/18' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-url', goal: 'See /pull/19' }), null);

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-asym-pull', via: 'antigravity', conversation: 'conv-asym-pull', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-asym-pull', via: 'codex', thread: 'thread-asym-pull', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    // 1) Asymmetric slash spacing must NOT be discarded when only PR 18 merges.
    for (const [idx, goal] of ['Review PRs 18 /19', 'Review PR18 /PR19', 'Review PR18/ PR19'].entries()) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = '4'.repeat(40);
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      put('wake.json', JSON.stringify({ repo: 'owner/repo', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
      const id = `pr18-asym-${idx}`;
      put(`handoffs/${id}.json`, {
        id, fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(),
        goal,
      });
      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {
        listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaA, mergedAt: new Date(now - 5_000).toISOString() }],
      })).report;
      assert.deepEqual(dryRow.mail, [id], `${a.label} (${goal}): multi-PR request must stay preserved when only PR #18 merges`);
    }

    // 2) File paths with /pull/2 (e.g. src/pull/2/test.js) must NOT prevent merged PR #18 from settling cleanly.
    for (const verifyCmd of ['node --test src/pull/2/test.js', 'git diff -- packages/pull/2 /pull/2/test.js /pull/2.js']) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = '5'.repeat(40);
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      put('wake.json', JSON.stringify({ repo: 'owner/repo', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
      put('handoffs/pr18-review.json', {
        id: 'pr18-review', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(),
        goal: 'Review PR #18', verifyCmd,
      });
      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {
        listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaA, mergedAt: new Date(now - 5_000).toISOString() }],
      })).report;
      assert.deepEqual(dryRow.mail, [], `${a.label} (${verifyCmd}): merged PR #18 must settle cleanly despite /pull/2 in file path`);
    }
  }
});

test('regression: PR URL punctuation (: and !), nested /pull/N/files/test.js paths, and field-boundary /pr2 isolation work across both adapters', async (t) => {
  const { extractPrNumber } = await import('../skills/agent-coop/scripts/wake-reviews.mjs');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  // 1) Colon, exclamation mark, or em-dash after a PR URL or standalone /pull/N must still extract the PR number (conflict).
  assert.equal(extractPrNumber({ id: 'pr18-colon', goal: 'Review PR18 and https://github.com/owner/repo/pull/19: check both' }), null);
  assert.equal(extractPrNumber({ id: 'pr18-bang', goal: 'Review PR18 and https://github.com/owner/repo/pull/19! check both' }), null);
  assert.equal(extractPrNumber({ id: 'pr18-standalone-colon', goal: 'Review PR18 and /pull/19: check both' }), null);
  assert.equal(extractPrNumber({ id: 'pr18-standalone-bang', goal: 'Review PR18 and /pull/19! check both' }), null);
  assert.equal(extractPrNumber({ id: 'pr18-files-colon', goal: 'Review PR18 and https://github.com/owner/repo/pull/19/files: check both' }), null);

  // 2) Nested paths under /pull/N/files/... (or commits/checks/changes/conflicts) must NOT invent PR numbers.
  assert.equal(extractPrNumber({ id: 'pr18-nested', goal: 'Review PR18', verifyCmd: 'node --test /pull/2/files/test.js' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-nested', goal: 'Review PR18', verifyCmd: 'node --test /pull/2/commits/test.js /pull/3/checks/a.js /pull/4/changes/b.js /pull/5/conflicts/c.js' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-nested', goal: 'Review PR18', verifyCmd: 'node --test /pull/2/files/abc1234/test.js' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-url-commit', goal: 'Review https://github.com/owner/repo/pull/18/commits/abcdef1234' }), 18);

  // 3) Field/line boundaries and stripped tokens must NOT bridge PR18 with a rooted path like /pr2.
  assert.equal(extractPrNumber({ id: 'pr18-boundary', goal: 'Review PR18', verifyCmd: '/pr2' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-boundary', goal: 'Review PR18', verifyCmd: '  /pr2' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-boundary', goal: 'Review PR18\n/pr2' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-boundary', goal: 'Review PR18 --repo owner/repo /pr2' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-boundary', goal: 'Review PR18', verifyCmd: '-R owner/repo /pr2' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-boundary', goal: 'Review PR18', verifyCmd: '/ 2' }), 18);

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-punct-bound', via: 'antigravity', conversation: 'conv-punct-bound', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-punct-bound', via: 'codex', thread: 'thread-punct-bound', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    // 1) Colon/bang URL conflict must stay preserved when only PR18 merges.
    for (const [idx, goal] of [
      'Review PR18 and https://github.com/owner/repo/pull/19: check both',
      'Review PR18 and https://github.com/owner/repo/pull/19! check both',
    ].entries()) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = '6'.repeat(40);
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      put('wake.json', JSON.stringify({ repo: 'owner/repo', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
      const id = `pr18-punct-${idx}`;
      put(`handoffs/${id}.json`, {
        id, fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(),
        goal,
      });
      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {
        listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaA, mergedAt: new Date(now - 5_000).toISOString() }],
      })).report;
      assert.deepEqual(dryRow.mail, [id], `${a.label} (${goal}): PR18 + PR19 URL conflict must stay preserved when only PR18 merges`);
    }

    // 2 & 3) Nested /pull/2/files/test.js and separate-field verifyCmd /pr2 must allow merged PR18 to settle cleanly.
    for (const verifyCmd of ['node --test /pull/2/files/test.js', '/pr2']) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = '7'.repeat(40);
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      put('wake.json', JSON.stringify({ repo: 'owner/repo', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
      put('handoffs/pr18-review.json', {
        id: 'pr18-review', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(),
        goal: 'Review PR18', verifyCmd,
      });
      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {
        listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaA, mergedAt: new Date(now - 5_000).toISOString() }],
      })).report;
      assert.deepEqual(dryRow.mail, [], `${a.label} (${verifyCmd}): merged PR18 must settle cleanly`);
    }
  }
});

test('regression: .diff/.patch PR URLs, standalone /pull/N/commits|files/<sha> links, refs/pull/N/head, and comma/semicolon blob URLs work across both adapters', async (t) => {
  const { extractPrNumber } = await import('../skills/agent-coop/scripts/wake-reviews.mjs');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  // 1) .diff/.patch PR URLs and standalone commit/files SHA links MUST extract PR #19 and conflict with id pr18-*.
  for (const goal of [
    'Review PR18 and https://github.com/owner/repo/pull/19.diff',
    'Review PR18 and https://github.com/owner/repo/pull/19.patch',
    'Review PR18 and https://github.com/owner/repo/pull/19/commits/abcdef1234',
    'Review PR18 and https://github.com/owner/repo/pull/19/files/abcdef1234..12345678',
    'Review PR18 and /pull/19.diff',
    'Review PR18 and /pull/19.patch',
    'Review PR18 and /pull/19/commits/abcdef1234',
    'Review PR18 and /pull/19/files/abcdef1234',
    'Review PR18 and /pull/19/files/abcdef1234..12345678',
    'Review PR18 and refs/pull/19/head',
    'Review PR18 and refs/pull/19/merge',
  ]) {
    assert.equal(extractPrNumber({ id: 'pr18-conflict', goal }), null, `expected conflict for: ${goal}`);
  }

  // 2) Blob URLs containing commas/semicolons + pr2 filename fragments MUST NOT invent PR 2.
  assert.equal(extractPrNumber({ id: 'pr18-blob', goal: 'Review PR18 (see https://github.com/owner/repo/blob/main/notes,pr2.md)' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-blob', goal: 'Review PR18 (see https://github.com/owner/repo/blob/main/notes;pr2.md)' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-blob', goal: 'Review PR18 (see github.com/owner/repo/blob/main/notes,pr2.md)' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-blob', goal: 'Review PR18 (see src/pull/2.diff and /pull/2/files/test.js)' }), 18);

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-diff-sha', via: 'antigravity', conversation: 'conv-diff-sha', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-diff-sha', via: 'codex', thread: 'thread-diff-sha', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    // 1) .diff/.patch & standalone /pull/19/commits|files/<sha> conflicts must stay preserved when only PR18 merges.
    for (const [idx, goal] of [
      'Review PR18 and https://github.com/owner/repo/pull/19.diff',
      'Review PR18 and https://github.com/owner/repo/pull/19.patch',
      'Review PR18 and /pull/19/commits/abcdef1234',
      'Review PR18 and /pull/19/files/abcdef1234',
    ].entries()) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = '8'.repeat(40);
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      put('wake.json', JSON.stringify({ repo: 'owner/repo', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
      const id = `pr18-ref-${idx}`;
      put(`handoffs/${id}.json`, {
        id, fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(),
        goal,
      });
      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {
        listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaA, mergedAt: new Date(now - 5_000).toISOString() }],
      })).report;
      assert.deepEqual(dryRow.mail, [id], `${a.label} (${goal}): PR18 + PR19 conflict must stay preserved when only PR18 merges`);
    }

    // 2) Comma/semicolon blob URLs must NOT invent PR2 and must allow merged PR18 to settle cleanly.
    for (const goal of [
      'Review PR18 (see https://github.com/owner/repo/blob/main/notes,pr2.md)',
      'Review PR18 (see https://github.com/owner/repo/blob/main/notes;pr2.md)',
    ]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = '9'.repeat(40);
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      put('wake.json', JSON.stringify({ repo: 'owner/repo', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
      put('handoffs/pr18-review.json', {
        id: 'pr18-review', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(),
        goal,
      });
      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {
        listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaA, mergedAt: new Date(now - 5_000).toISOString() }],
      })).report;
      assert.deepEqual(dryRow.mail, [], `${a.label} (${goal}): merged PR18 must settle cleanly despite comma/semicolon blob URL`);
    }
  }
});

test('regression: git revision ranges with refs/pull/N, patch-diff URLs, repo-relative Markdown PR links, and punctuation-prefixed nested paths (@scope/:id/[id]) work across both adapters', async (t) => {
  const { extractPrNumber } = await import('../skills/agent-coop/scripts/wake-reviews.mjs');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  // 1) Git revision ranges with refs/pull/19, patch-diff raw URLs, and repo-relative Markdown links MUST extract PR #19 and conflict with id pr18-*.
  for (const goal of [
    'Review PR18 and origin/main...refs/pull/19/head',
    'Review PR18 and HEAD..refs/pull/19/merge',
    'Review PR18 and refs/pull/19/head..HEAD',
    'Review PR18 and refs/pull/19/head~1',
    'Review PR18 and https://patch-diff.githubusercontent.com/raw/owner/repo/pull/19.patch',
    'Review PR18 and https://patch-diff.githubusercontent.com/raw/owner/repo/pull/19.diff',
    'Review PR18 and [second](/owner/repo/pull/19)',
    'Review PR18 and [second](/owner/repo/pull/19/files)',
    'Review PR18 and [second](/owner/repo/pull/19/commits/abcdef1234)',
  ]) {
    assert.equal(extractPrNumber({ id: 'pr18-range-link', goal }), null, `expected conflict for: ${goal}`);
  }

  // 2) Same-PR repo-relative link (/pull/2/pull/18) and punctuation-prefixed nested file paths (@scope, :id, [id], (group)) MUST NOT invent PR 2.
  assert.equal(extractPrNumber({ id: 'pr18-ok', goal: 'Review PR18 and [first](/pull/2/pull/18)' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-ok', goal: 'Review PR18 and https://patch-diff.githubusercontent.com/raw/pull/2/pull/18.patch' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-ok', goal: 'Review PR18', verifyCmd: 'node --test /pull/2/files/@scope/test.js' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-ok', goal: 'Review PR18', verifyCmd: 'node --test /pull/2/files/@pr3 /pull/2/files/:id/test.js /pull/2/files/[id]/page.js /pull/2/files/(group)/page.js' }), 18);

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-range-scope', via: 'antigravity', conversation: 'conv-range-scope', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-range-scope', via: 'codex', thread: 'thread-range-scope', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    // 1) Range, patch-diff, and repo-relative Markdown link conflicts MUST stay preserved when only PR18 merges.
    for (const [idx, goal] of [
      'Review PR18 and origin/main...refs/pull/19/head',
      'Review PR18 and HEAD..refs/pull/19/merge',
      'Review PR18 and https://patch-diff.githubusercontent.com/raw/owner/repo/pull/19.patch',
      'Review PR18 and [second](/owner/repo/pull/19)',
    ].entries()) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = 'a'.repeat(40);
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      put('wake.json', JSON.stringify({ repo: 'owner/repo', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
      const id = `pr18-rc-${idx}`;
      put(`handoffs/${id}.json`, {
        id, fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(),
        goal,
      });
      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {
        listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaA, mergedAt: new Date(now - 5_000).toISOString() }],
      })).report;
      assert.deepEqual(dryRow.mail, [id], `${a.label} (${goal}): PR18 + PR19 conflict must stay preserved when only PR18 merges`);
    }

    // 2) Punctuation-prefixed nested path /pull/2/files/@scope/test.js MUST allow merged PR18 to settle cleanly.
    for (const verifyCmd of [
      'node --test /pull/2/files/@scope/test.js',
      'node --test /pull/2/files/:id/test.js /pull/2/files/[id]/page.js',
    ]) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = 'b'.repeat(40);
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      put('wake.json', JSON.stringify({ repo: 'owner/repo', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
      put('handoffs/pr18-review.json', {
        id: 'pr18-review', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(),
        goal: 'Review PR18', verifyCmd,
      });
      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {
        listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaA, mergedAt: new Date(now - 5_000).toISOString() }],
      })).report;
      assert.deepEqual(dryRow.mail, [], `${a.label} (${verifyCmd}): merged PR18 must settle cleanly despite punctuation-prefixed nested path`);
    }
  }
});

test('regression: Markdown emphasis PR URLs, relative ../pull/N links, comma-adjacent /pull/N, remote-tracking origin/pull/N/head, and foreign patch-diff/root-relative repo validation work across both adapters', async (t) => {
  const { extractPrNumber } = await import('../skills/agent-coop/scripts/wake-reviews.mjs');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  // 1) Emphasis URLs, relative ../pull/19, comma-adjacent /pull/19, and remote-tracking origin/pull/19/head MUST conflict with PR18.
  for (const goal of [
    'Review PR18 and **https://github.com/owner/repo/pull/19**',
    'Review PR18 and *https://github.com/owner/repo/pull/19*.',
    'Review PR18 and ***https://github.com/owner/repo/pull/19***',
    'Review PR18 and ~~https://github.com/owner/repo/pull/19~~',
    'Review PR18 and **https://github.com/owner/repo/pull/19.patch**',
    '|https://github.com/owner/repo/pull/18|/pull/19|',
    'Review PR18 and [second](../pull/19)',
    'Review PR18 and [second](../../pull/19/files)',
    'Review PR18 and [second](./pull/19)',
    'Review PR18 and https://github.com/owner/repo/pull/18,/pull/19',
    'Review PR18 and https://github.com/owner/repo/pull/18,../pull/19',
    'Review PR18 and https://github.com/owner/repo/pull/18,/owner/repo/pull/19',
    'Review PR18 and origin/pull/19/head',
    'Review PR18 and upstream/pull/19/merge',
    'Review PR18 and refs/remotes/origin/pull/19/head',
    'Review PR18 and origin/main...origin/pull/19/head',
    'Review https://github.com/owner/repo/pull/18 and https://patch-diff.githubusercontent.com/raw/other/repo/pull/18.patch',
    'Review https://github.com/owner/repo/pull/18 and [other](/other/repo/pull/18)',
  ]) {
    assert.equal(extractPrNumber({ id: 'pr18-emph', goal }), null, `expected conflict for: ${goal}`);
  }

  // 2) Glob paths like /pull/2/files/* or /pull/2/files/** and ../pull/2/test.js MUST NOT invent PR 2.
  assert.equal(extractPrNumber({ id: 'pr18-glob', goal: 'Review PR18', verifyCmd: 'node --test /pull/2/files/* /pull/2/files/** /pull/2/files/*.test.js ../pull/2/test.js src/pull/2/head/test.js' }), 18);

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-emph-rel', via: 'antigravity', conversation: 'conv-emph-rel', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-emph-rel', via: 'codex', thread: 'thread-emph-rel', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    // 1) All 5 conflict cases (including foreign patch-diff and root-relative links for PR18) MUST stay preserved when local owner/repo PR18 merges.
    for (const [idx, goal] of [
      'Review PR18 and **https://github.com/owner/repo/pull/19**',
      'Review PR18 and [second](../pull/19)',
      'Review PR18 and https://github.com/owner/repo/pull/18,/pull/19',
      'Review PR18 and origin/pull/19/head',
      'Review https://patch-diff.githubusercontent.com/raw/other/repo/pull/18.patch',
      'Review [other](/other/repo/pull/18)',
    ].entries()) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = 'c'.repeat(40);
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      put('wake.json', JSON.stringify({ repo: 'owner/repo', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
      const id = `pr18-ef-${idx}`;
      put(`handoffs/${id}.json`, {
        id, fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(),
        goal,
      });
      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {
        listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaA, mergedAt: new Date(now - 5_000).toISOString() }],
      })).report;
      assert.deepEqual(dryRow.mail, [id], `${a.label} (${goal}): request must NOT settle when only local owner/repo PR18 merges`);
    }

    // 2) Same-repo patch-diff & root-relative links for PR18, plus glob paths, MUST settle cleanly when owner/repo PR18 merges.
    for (const [idx, hSpec] of [
      { goal: 'Review https://patch-diff.githubusercontent.com/raw/owner/repo/pull/18.patch', verifyCmd: '' },
      { goal: 'Review [same](/owner/repo/pull/18)', verifyCmd: '' },
      { goal: 'Review PR18', verifyCmd: 'node --test /pull/2/files/* /pull/2/files/** /pull/2/files/*.test.js' },
    ].entries()) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = 'd'.repeat(40);
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      put('wake.json', JSON.stringify({ repo: 'owner/repo', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
      put(`handoffs/pr18-ok-${idx}.json`, {
        id: `pr18-ok-${idx}`, fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(),
        goal: hSpec.goal, verifyCmd: hSpec.verifyCmd,
      });
      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {
        listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaA, mergedAt: new Date(now - 5_000).toISOString() }],
      })).report;
      assert.deepEqual(dryRow.mail, [], `${a.label} (${hSpec.goal} | ${hSpec.verifyCmd}): same-repo PR18 must settle cleanly`);
    }
  }
});

test('regression: emphasized trailing-slash URLs (**.../pull/19/**, **.../pull/19/files/**), comma-adjacent emphasized /pull/19, and relative Markdown [second](pull/19) work while globs stay excluded', async (t) => {
  const { extractPrNumber } = await import('../skills/agent-coop/scripts/wake-reviews.mjs');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  // 1) Emphasized trailing-slash PR URLs, comma-adjacent emphasized /pull/19, and [second](pull/19) MUST conflict with PR18.
  for (const goal of [
    'Review PR18 and **https://github.com/owner/repo/pull/19/**',
    'Review PR18 and **https://github.com/owner/repo/pull/19/files/**',
    'Review PR18 and **See https://github.com/owner/repo/pull/19/**',
    'Review PR18 and ~~https://github.com/owner/repo/pull/19/~~',
    'Review PR18 and _https://github.com/my_org/my_repo/pull/19/_',
    'Review PR18 and https://github.com/owner/repo/pull/18,**/pull/19**',
    'Review PR18 and [second](pull/19)',
    'Review PR18 and [second](pull/19/files)',
    'Review PR18 and [second](<pull/19>)',
  ]) {
    assert.equal(extractPrNumber({ id: 'pr18-emph-trail', goal }), null, `expected conflict for: ${goal}`);
  }

  // 2) Unemphasized globs (/pull/2/files/**, *.js + /pull/2/files/*) and non-PR Markdown file links ([file](pull/2/test.js)) MUST NOT invent PR 2.
  assert.equal(extractPrNumber({ id: 'pr18-globs', goal: 'Review PR18', verifyCmd: 'node --test /pull/2/files/** /pull/3/files/** /pull/4/files/* *.js /pull/5/files/*' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-mdfile', goal: 'Review PR18 and [file](pull/2/test.js) and [file](pull/2.js) and [file](pull/2/files/@scope/test.js)' }), 18);

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-emph-trail', via: 'antigravity', conversation: 'conv-emph-trail', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-emph-trail', via: 'codex', thread: 'thread-emph-trail', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    // 1) All emphasized trailing-slash, comma-adjacent emphasized, and [second](pull/19) conflicts MUST stay preserved when only PR18 merges.
    for (const [idx, goal] of [
      'Review PR18 and **https://github.com/owner/repo/pull/19/**',
      'Review PR18 and **https://github.com/owner/repo/pull/19/files/**',
      'Review PR18 and https://github.com/owner/repo/pull/18,**/pull/19**',
      'Review PR18 and [second](pull/19)',
      'Review **https://github.com/other/repo/pull/18/**',
    ].entries()) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = 'e'.repeat(40);
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      put('wake.json', JSON.stringify({ repo: 'owner/repo', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
      const id = `pr18-et-${idx}`;
      put(`handoffs/${id}.json`, {
        id, fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(),
        goal,
      });
      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {
        listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaA, mergedAt: new Date(now - 5_000).toISOString() }],
      })).report;
      assert.deepEqual(dryRow.mail, [id], `${a.label} (${goal}): conflict must stay preserved when only owner/repo PR18 merges`);
    }

    // 2) Glob paths must still allow merged PR18 to settle cleanly.
    const { dir, put } = fixture(t);
    const now = Date.now();
    const shaA = 'f'.repeat(40);
    const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
    put('wake.json', JSON.stringify({ repo: 'owner/repo', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
    put('handoffs/pr18-glob-ok.json', {
      id: 'pr18-glob-ok', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
      commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(),
      goal: 'Review PR18', verifyCmd: 'node --test /pull/2/files/** /pull/3/files/** *.js /pull/4/files/*',
    });
    const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {
      listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaA, mergedAt: new Date(now - 5_000).toISOString() }],
    })).report;
    assert.deepEqual(dryRow.mail, [], `${a.label}: merged PR18 must settle cleanly despite glob paths`);
  }
});

test('regression: smart-quoted URLs, HTML-delimited links (<br>), em-dash-adjacent /pull/N, spaced Markdown destinations, and globstar **/pull/2/files/**/*.test.js work across both adapters', async (t) => {
  const { extractPrNumber } = await import('../skills/agent-coop/scripts/wake-reviews.mjs');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  // 1) Smart quotes, HTML <br>/</a>, em/en-dash adjacent /pull/19, and spaced [second]( pull/19 ) MUST conflict with PR18.
  for (const goal of [
    'Review PR18 and \u201Chttps://github.com/owner/repo/pull/19\u201D',
    'Review PR18 and \u2018https://github.com/owner/repo/pull/19\u2019',
    'Review PR18 and \u00ABhttps://github.com/owner/repo/pull/19\u00BB',
    'Review PR18 and https://github.com/owner/repo/pull/19<br>',
    'Review PR18 and https://github.com/owner/repo/pull/19</a>',
    'Review PR18 and https://github.com/owner/repo/pull/19/files<br>',
    'Review PR18 and /pull/19<br>',
    'Review PR18 and https://github.com/owner/repo/pull/18<br>/pull/19',
    'Review PR18 and https://github.com/owner/repo/pull/18\u2014/pull/19',
    'Review PR18 and https://github.com/owner/repo/pull/18\u2013/pull/19',
    'Review PR18 and [second]( pull/19 )',
    'Review PR18 and [second]( <pull/19> )',
    'Review PR18 and [second]( pull/19/files )',
  ]) {
    assert.equal(extractPrNumber({ id: 'pr18-smart-html', goal }), null, `expected conflict for: ${goal}`);
  }

  // 2) Globstar paths **/pull/2/files/**/*.test.js and **/pull/2/files/**.test.js MUST NOT be unwrapped as Markdown emphasis.
  assert.equal(extractPrNumber({ id: 'pr18-globstar', goal: 'Review PR18', verifyCmd: 'node --test **/pull/2/files/**/*.test.js **/pull/3/files/**.test.js' }), 18);

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-smart-html', via: 'antigravity', conversation: 'conv-smart-html', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-smart-html', via: 'codex', thread: 'thread-smart-html', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    // 1) Smart quotes, HTML <br>, em-dash /pull/19, and spaced [second]( pull/19 ) conflicts MUST stay preserved when only PR18 merges.
    for (const [idx, goal] of [
      'Review PR18 and \u201Chttps://github.com/owner/repo/pull/19\u201D',
      'Review PR18 and https://github.com/owner/repo/pull/19<br>',
      'Review PR18 and https://github.com/owner/repo/pull/18\u2014/pull/19',
      'Review PR18 and [second]( pull/19 )',
      'Review \u201Chttps://github.com/other/repo/pull/18\u201D',
      'Review https://github.com/other/repo/pull/18<br>',
    ].entries()) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = '1'.repeat(39) + 'a';
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      put('wake.json', JSON.stringify({ repo: 'owner/repo', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
      const id = `pr18-sh-${idx}`;
      put(`handoffs/${id}.json`, {
        id, fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(),
        goal,
      });
      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {
        listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaA, mergedAt: new Date(now - 5_000).toISOString() }],
      })).report;
      assert.deepEqual(dryRow.mail, [id], `${a.label} (${goal}): conflict must stay preserved when only owner/repo PR18 merges`);
    }

    // 2) Globstar **/pull/2/files/**/*.test.js MUST allow merged PR18 to settle cleanly.
    const { dir, put } = fixture(t);
    const now = Date.now();
    const shaA = '1'.repeat(39) + 'b';
    const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
    put('wake.json', JSON.stringify({ repo: 'owner/repo', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
    put('handoffs/pr18-globstar-ok.json', {
      id: 'pr18-globstar-ok', fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
      commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(),
      goal: 'Review PR18', verifyCmd: 'node --test **/pull/2/files/**/*.test.js',
    });
    const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {
      listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaA, mergedAt: new Date(now - 5_000).toISOString() }],
    })).report;
    assert.deepEqual(dryRow.mail, [], `${a.label}: merged PR18 must settle cleanly despite **/pull/2/files/**/*.test.js globstar`);
  }
});

test('regression: HTML entity & Unicode punctuation URL delimiters (&nbsp;, 。), em-dash blob URLs, globstar **/pull/2/files/**, and relative ../../repo/pull/19 links work across both adapters', async (t) => {
  const { extractPrNumber } = await import('../skills/agent-coop/scripts/wake-reviews.mjs');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  // 1) HTML entities (&nbsp;), CJK/Unicode punctuation (。), and multi-segment relative Markdown links MUST conflict with PR18.
  for (const goal of [
    'Review PR18 and https://github.com/owner/repo/pull/19&nbsp;please',
    'Review PR18 and https://github.com/owner/repo/pull/19/files&nbsp;please',
    'Review PR18 and https://github.com/owner/repo/pull/19\u3002',
    'Review PR18 and https://github.com/owner/repo/pull/19\uFF0Ccheck',
    'Review PR18 and /pull/19&nbsp;please',
    'Review PR18 and /pull/19\u3002',
    'Review PR18 and [second](../../repo/pull/19)',
    'Review PR18 and [second](../../../org/repo/pull/19/files)',
  ]) {
    assert.equal(extractPrNumber({ id: 'pr18-entity-uni', goal }), null, `expected conflict for: ${goal}`);
  }

  // 2) Em-dash blob URLs (notes—pr2.md) and git diff globstar **/pull/2/files/** MUST NOT invent PR 2.
  assert.equal(extractPrNumber({ id: 'pr18-emdash-blob', goal: 'Review PR18 (see https://github.com/owner/repo/blob/main/notes\u2014pr2.md)' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-glob-diff', goal: 'Review PR18', verifyCmd: 'git diff -- **/pull/2/files/**' }), 18);

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-ent-uni', via: 'antigravity', conversation: 'conv-ent-uni', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-ent-uni', via: 'codex', thread: 'thread-ent-uni', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    // 1) HTML entity, CJK punctuation, and ../../repo/pull/19 conflicts MUST stay preserved when only PR18 merges.
    for (const [idx, goal] of [
      'Review PR18 and https://github.com/owner/repo/pull/19&nbsp;please',
      'Review PR18 and https://github.com/owner/repo/pull/19\u3002',
      'Review PR18 and [second](../../repo/pull/19)',
      'Review https://github.com/other/repo/pull/18&nbsp;please',
    ].entries()) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = '2'.repeat(39) + 'a';
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      put('wake.json', JSON.stringify({ repo: 'owner/repo', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
      const id = `pr18-eu-${idx}`;
      put(`handoffs/${id}.json`, {
        id, fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(),
        goal,
      });
      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {
        listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaA, mergedAt: new Date(now - 5_000).toISOString() }],
      })).report;
      assert.deepEqual(dryRow.mail, [id], `${a.label} (${goal}): conflict must stay preserved when only owner/repo PR18 merges`);
    }

    // 2) Em-dash blob URL and git diff **/pull/2/files/** globstar MUST allow merged PR18 to settle cleanly.
    for (const [idx, hSpec] of [
      { goal: 'Review PR18 (see https://github.com/owner/repo/blob/main/notes\u2014pr2.md)', verifyCmd: '' },
      { goal: 'Review PR18', verifyCmd: 'git diff -- **/pull/2/files/**' },
    ].entries()) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = '2'.repeat(39) + 'b';
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      put('wake.json', JSON.stringify({ repo: 'owner/repo', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
      put(`handoffs/pr18-eu-ok-${idx}.json`, {
        id: `pr18-eu-ok-${idx}`, fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(),
        goal: hSpec.goal, verifyCmd: hSpec.verifyCmd,
      });
      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {
        listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaA, mergedAt: new Date(now - 5_000).toISOString() }],
      })).report;
      assert.deepEqual(dryRow.mail, [], `${a.label} (${hSpec.goal} | ${hSpec.verifyCmd}): merged PR18 must settle cleanly`);
    }
  }
});

test('regression: pipe/em-dash blob+PR cells, underscore-emphasized PR URLs, foreign ../../../other/repo/pull/18, ./src/pull/2, and Unicode/? globs under /pull/2/files/ work across both adapters', async (t) => {
  const { extractPrNumber } = await import('../skills/agent-coop/scripts/wake-reviews.mjs');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  // 1) Adjacent blob+PR URLs (pipe/em-dash), underscore-emphasized URLs, and foreign parent-relative repo links MUST conflict.
  for (const goal of [
    'Review PR18 |https://github.com/owner/repo/blob/main/a.js|https://github.com/owner/repo/pull/19|',
    'Review PR18 and https://github.com/owner/repo/blob/main/a.js\u2014https://github.com/owner/repo/pull/19',
    'Review PR18 and https://github.com/owner/repo/blob/main/a.js\u2014/pull/19',
    'Review PR18 and _https://github.com/owner/repo/pull/19_',
    'Review PR18 and _https://github.com/owner/repo/pull/19/files_',
    'Review PR18 and __https://github.com/owner/repo/pull/19/files__',
    'Review PR18 and _https://github.com/owner/repo/pull/19.diff_',
    'Review https://github.com/owner/repo/pull/18 and [other](../../../other/repo/pull/18)',
  ]) {
    assert.equal(extractPrNumber({ id: 'pr18-five', goal }), null, `expected conflict for: ${goal}`);
  }

  // 2) ./src/pull/2, ../src/pull/2 (outside Markdown), Unicode filenames & ? globs under /pull/2/files/ MUST NOT invent PR 2.
  assert.equal(extractPrNumber({ id: 'pr18-local', goal: 'Review PR18', verifyCmd: 'node --test ./src/pull/2 ../src/pull/3' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-uni-glob', goal: 'Review PR18', verifyCmd: 'node --test /pull/2/files/\u6D4B\u8BD5.js /pull/3/files/caf\u00E9.js /pull/4/files/?.js /pull/5/files/?' }), 18);

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-five-fixes', via: 'antigravity', conversation: 'conv-five-fixes', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-five-fixes', via: 'codex', thread: 'thread-five-fixes', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    // 1) Adjacent pipe/em-dash blob+PR cells (incl. foreign repo same PR), underscore-emphasized PR URLs, and foreign ../../../other/repo/pull/18 MUST stay preserved when local PR18 merges.
    for (const [idx, goal] of [
      'Review PR18 |https://github.com/owner/repo/blob/main/a.js|https://github.com/owner/repo/pull/19|',
      'Review PR18 |https://github.com/owner/repo/blob/main/a.js|https://github.com/other/repo/pull/18|',
      'Review PR18 and https://github.com/owner/repo/blob/main/a.js\u2014https://github.com/owner/repo/pull/19',
      'Review PR18 and _https://github.com/owner/repo/pull/19/files_',
      'Review [other](../../../other/repo/pull/18)',
    ].entries()) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = '3'.repeat(39) + 'a';
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      put('wake.json', JSON.stringify({ repo: 'owner/repo', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
      const id = `pr18-ff-${idx}`;
      put(`handoffs/${id}.json`, {
        id, fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(),
        goal,
      });
      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {
        listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaA, mergedAt: new Date(now - 5_000).toISOString() }],
      })).report;
      assert.deepEqual(dryRow.mail, [id], `${a.label} (${goal}): conflict/foreign request must NOT settle when only local owner/repo PR18 merges`);
    }

    // 2) ./src/pull/2, Unicode filenames, ? globs, and same-repo ../../../owner/repo/pull/18 MUST allow merged PR18 to settle cleanly.
    for (const [idx, hSpec] of [
      { goal: 'Review PR18', verifyCmd: 'node --test ./src/pull/2' },
      { goal: 'Review PR18', verifyCmd: 'node --test /pull/2/files/\u6D4B\u8BD5.js /pull/3/files/?.js /pull/4/files/?' },
      { goal: 'Review [same](../../../owner/repo/pull/18)', verifyCmd: '' },
    ].entries()) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = '3'.repeat(39) + 'b';
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      put('wake.json', JSON.stringify({ repo: 'owner/repo', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
      put(`handoffs/pr18-ff-ok-${idx}.json`, {
        id: `pr18-ff-ok-${idx}`, fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(),
        goal: hSpec.goal, verifyCmd: hSpec.verifyCmd,
      });
      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {
        listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaA, mergedAt: new Date(now - 5_000).toISOString() }],
      })).report;
      assert.deepEqual(dryRow.mail, [], `${a.label} (${hSpec.goal} | ${hSpec.verifyCmd}): merged PR18 must settle cleanly`);
    }
  }
});

test('regression: blob-adjacent emphasized PR URLs, newline Markdown destinations, single-segment sibling repo ../../another-repo/pull/18, and dot-segment paths (/files/../other.js) work across both adapters', async (t) => {
  const { extractPrNumber } = await import('../skills/agent-coop/scripts/wake-reviews.mjs');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  // 1) Blob-adjacent emphasized PR URLs, newline Markdown destinations, and sibling-repo conflicts MUST conflict.
  for (const goal of [
    'Review PR18 and https://github.com/owner/repo/blob/main/a.js,**https://github.com/owner/repo/pull/19**',
    'Review PR18 and https://github.com/owner/repo/blob/main/a.js\u2014**https://github.com/owner/repo/pull/19**',
    'Review PR18 and https://github.com/owner/repo/blob/main/a.js,_https://github.com/owner/repo/pull/19_',
    'Review PR18 and https://github.com/owner/repo/blob/main/a.js,\u201Chttps://github.com/owner/repo/pull/19\u201D',
    'Review PR18 and [second](\n../../../other/repo/pull/19)',
    'Review PR18 and [second](\npull/19\n)',
    'Review https://github.com/owner/repo/pull/18 and [other](../../another-repo/pull/18)',
  ]) {
    assert.equal(extractPrNumber({ id: 'pr18-four', goal }), null, `expected conflict for: ${goal}`);
  }

  // 2) Dot-segment traversal paths (/pull/2/files/../other.js, /pull/2/files/./other.js) MUST NOT invent PR 2.
  assert.equal(extractPrNumber({ id: 'pr18-dotseg', goal: 'Review PR18', verifyCmd: 'node --test /pull/2/files/../other.js /pull/3/files/./other.js /pull/4/../other.js /pull/5/files/..' }), 18);

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-four-fixes', via: 'antigravity', conversation: 'conv-four-fixes', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-four-fixes', via: 'codex', thread: 'thread-four-fixes', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    // 1) All 4 conflict/foreign cases (including blob + comma/em-dash emphasized foreign PR18 and ../../another-repo/pull/18) MUST stay preserved when local owner/repo PR18 merges.
    for (const [idx, goal] of [
      'Review PR18 and https://github.com/owner/repo/blob/main/a.js,**https://github.com/owner/repo/pull/19**',
      'Review PR18 and https://github.com/owner/repo/blob/main/a.js,**https://github.com/other/repo/pull/18**',
      'Review PR18 and https://github.com/owner/repo/blob/main/a.js\u2014**https://github.com/owner/repo/pull/19**',
      'Review PR18 and [second](\n../../../other/repo/pull/19)',
      'Review [other](../../another-repo/pull/18)',
    ].entries()) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = '4'.repeat(39) + 'a';
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      put('wake.json', JSON.stringify({ repo: 'owner/repo', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
      const id = `pr18-f4-${idx}`;
      put(`handoffs/${id}.json`, {
        id, fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(),
        goal,
      });
      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {
        listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaA, mergedAt: new Date(now - 5_000).toISOString() }],
      })).report;
      assert.deepEqual(dryRow.mail, [id], `${a.label} (${goal}): conflict/foreign request must NOT settle when only local owner/repo PR18 merges`);
    }

    // 2) Dot-segment traversal paths and matching-name ../../repo/pull/18 MUST allow merged PR18 to settle cleanly.
    for (const [idx, hSpec] of [
      { goal: 'Review PR18', verifyCmd: 'node --test /pull/2/files/../other.js /pull/3/files/./other.js' },
      { goal: 'Review [same](../../repo/pull/18)', verifyCmd: '' },
    ].entries()) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = '4'.repeat(39) + 'b';
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      put('wake.json', JSON.stringify({ repo: 'owner/repo', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
      put(`handoffs/pr18-f4-ok-${idx}.json`, {
        id: `pr18-f4-ok-${idx}`, fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(),
        goal: hSpec.goal, verifyCmd: hSpec.verifyCmd,
      });
      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {
        listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaA, mergedAt: new Date(now - 5_000).toISOString() }],
      })).report;
      assert.deepEqual(dryRow.mail, [], `${a.label} (${hSpec.goal} | ${hSpec.verifyCmd}): merged PR18 must settle cleanly`);
    }
  }
});

test('regression: trailing-slash URLs before sentence periods (pull/19/.), Markdown reference definitions ([second]: ../../../other/repo/pull/19), and fullwidth-comma blob+PR links work across both adapters', async (t) => {
  const { extractPrNumber, reviewHandoffPr } = await import('../skills/agent-coop/scripts/wake-reviews.mjs');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });

  // 1) Trailing-slash sentence periods, Markdown reference definitions (including multiline labels & CR whitespace), and Unicode-punctuation-separated blob+PR URLs MUST conflict.
  for (const goal of [
    'Review PR18 and https://github.com/owner/repo/pull/19/.',
    'Review PR18 and /pull/19/files/.',
    'Review PR18 and /pull/19/. 2 tests failed.',
    'Review PR18 and /pull/19/. **Next steps**',
    'Review PR18 and /pull/19/. **iOS** tests failed.',
    'Review PR18 and /pull/19/. iOS tests failed.',
    'Review PR18 and /pull/19/. @alice will review.',
    'Review PR18/' + ' '.repeat(80) + '19',
    'Review PR18 /pull request' + ' '.repeat(80) + '19',
    'Review PR' + ' '.repeat(300) + '18 /19',
    'Review PR18' + ' '.repeat(300) + '/19',
    'Review PR18\n[second]: ../../../other/repo/pull/19',
    'Review PR18\n[second]: pull/19',
    'Review PR18\n[second]: <pull/19>',
    'Review PR18\n[second]:\n  ../../repo/pull/19',
    'Review PR18\n[foo\nbar]: ../../fork/pull/19',
    'Review PR18\n[foo\r\nbar]:\r\n  <../../fork/pull/19>',
    'Review https://github.com/owner/repo/pull/18\n[other]: ../../../other/repo/pull/18',
    'Review https://github.com/owner/repo/pull/18\n[other]: ../../another-repo/pull/18',
    'Review PR18 and https://github.com/owner/repo/blob/main/a.js\uFF0Chttps://github.com/owner/repo/pull/19',
    'Review PR18 and https://github.com/owner/repo/blob/main/a.js\u3001https://github.com/owner/repo/pull/19',
    'Review PR18 and https://github.com/owner/repo/blob/main/a.js\u3002https://github.com/owner/repo/pull/19',
    'Review PR18 and https://github.com/owner/repo/blob/main/a.js\u3002/pull/19',
    'Review PR18 and https://github.com/owner/repo/blob/main/a.js\uFF08https://github.com/owner/repo/pull/19\uFF09',
    'Review PR18 and https://github.com/owner/repo/blob/main/a.js\uFF08/other/repo/pull/19\uFF09',
    'Review PR18 and \uFF08https://github.com/owner/repo/blob/main/a.js\uFF09/pull/19',
    'Review PR18 and https://github.com/owner/repo/blob/main/a.js:https://github.com/other/repo/pull/19',
    'Review PR18 and https://github.com/owner/repo/blob/main/a.js!https://github.com/other/repo/pull/19',
  ]) {
    assert.equal(extractPrNumber({ id: 'pr18-refdef', goal }), null, `expected conflict for: ${goal}`);
  }

  // Foreign-repo inline CR links, multiline/list/continuation reference labels, punctuation-adjacent foreign URLs, and long query keys MUST return null under repo='owner/repo'.
  const baseReview = { id: 'pr18-check', fromAgent: 'codex', toAgent: 'antigravity', mode: 'review', commitSha: '5'.repeat(40) };
  for (const goal of [
    'Review [other](\r../../../other/repo/pull/18)',
    '[foo\nbar]: ../../fork/pull/18',
    '[foo\r\nbar]:\r\n  <../../fork/pull/18>',
    'Review [other]\n\n- [other]: ../../../other/repo/pull/18',
    'Review [other]\n\n  * [other]: ../../../other/repo/pull/18',
    'Review [other]\n\n+ [other]: ../../fork/pull/18',
    'Review [other]\n\n1. [other]: ../../../other/repo/pull/18',
    'Review [other]\n\n> - [other]: ../../../other/repo/pull/18',
    '10. See [other]\n\n    [other]: ../../../other/repo/pull/18',
    '10. See [other]\nfor details.\n\n    [other]: ../../../other/repo/pull/18',
    '10. See [other]\n\n    More details\nfor reviewers.\n\n    [other]: ../../../other/repo/pull/18',
    '10. See [other]\n        more details\nfor reviewers.\n\n    [other]: ../../../other/repo/pull/18',
    '9. First\n10. See [other]\n\n       [other]: ../../../other/repo/pull/18',
    'Review [other]\n01. Notes\n\n    [other]: ../../../other/repo/pull/18',
    'Review [other]\n001) Notes\n\n     [other]: ../../../other/repo/pull/18',
    'Review [other]\n===\n10. Notes\n\n    [other]: ../../../other/repo/pull/18',
    'Review PR18\n===\n10. See [other]\n\n    [other]: ../../../other/repo/pull/18',
    'Review [other]\n-\n10. Notes\n\n    [other]: ../../../other/repo/pull/18',
    'Review [other]\n---\n10. Notes\n\n    [other]: ../../../other/repo/pull/18',
    '> Review [other]\n> ===\n> 10. Notes\n>\n>     [other]: ../../../other/repo/pull/18',
    '- Review [other]\n  ===\n  10. Notes\n\n      [other]: ../../../other/repo/pull/18',
    '[a]: /foo\n10. See [other]\n\n    [other]: ../../../other/repo/pull/18',
    '[a]:\n  /foo\n10. See [other]\n\n    [other]: ../../../other/repo/pull/18',
    'Review [other]\n<!-- note -->\n10. Notes\n\n    [other]: ../../../other/repo/pull/18',
    'Review [other]\n```\ncode\n```\n10. Notes\n\n    [other]: ../../../other/repo/pull/18',
    'Review [other]\n```\ncode\n```\n[other]: ../../../other/repo/pull/18',
    'Review [other]\n<pre>\n[artifact]: pull/2\n</pre>\n[other]: ../../../other/repo/pull/18',
    'Review [other]\n<!--\n[artifact]: pull/2\n-->\n[other]: ../../../other/repo/pull/18',
    'Review [other]\n<div>\n[artifact]: pull/2\n</div>\n\n[other]: ../../../other/repo/pull/18',
    'Review PR18\n    See [other](../../../other/repo/pull/18)',
    '10.\n    [other]: ../../../other/repo/pull/18',
    '100. See [other]\n    for details.\n\n     [other]: ../../../other/repo/pull/18',
    '10. See [other]\n\n    - [other]: ../../../other/repo/pull/18',
    `10. See [other] ${'x'.repeat(4100)}\n\n    [other]: ../../../other/repo/pull/18`,
    '10. See [other]\n\n\t[other]: ../../../other/repo/pull/18',
    '- 10. See [other]\n\n      [other]: ../../../other/repo/pull/18',
    'Review https://github.com/owner/repo/blob/main/a.js:https://github.com/other/repo/pull/18',
    'Review https://github.com/owner/repo/blob/main/a.js\uFF01https://github.com/other/repo/pull/18',
    'Review https://github.com/owner/repo/blob/main/a.js\u3002/other/repo/pull/18',
    'Review https://github.com/owner/repo/blob/main/a.js\uFF08/other/repo/pull/18\uFF09',
    'Review https://github.com/other/repo/pull/18/files/.',
    'Review PR18; ls /other/repo/pull/18/.',
    `Review https://github.com/other/repo/pull/18/?${'a'.repeat(200)}=1`,
  ]) {
    assert.equal(reviewHandoffPr({ ...baseReview, goal }, 'owner/repo'), null, `expected foreign-repo conflict for: ${goal}`);
  }

  // 2) Dot-segment traversal paths (/pull/2/files/../other.js, verifyCmd ls /pull/2/files/., notes 'Run ls /pull/2/files/. before testing', diff /pull/19/. local, ls /owner/repo/pull/2/files/. before testing), indented code blocks, blob paths with fullwidth parens (notes（draft）/pull/19), @ segments (examples/@/pull/2.patch), and Unicode-comma blob filenames MUST preserve PR18.
  for (const hSpec of [
    { goal: 'Review PR18 (see https://github.com/owner/repo/blob/main/notes\uFF0Cpr2.md)', verifyCmd: 'node --test /pull/2/files/../other.js /pull/3/files/./other.js /pull/4/files/..' },
    { goal: 'Review PR18 (see https://github.com/owner/repo/blob/main/notes\uFF08draft\uFF09/pull/19)', verifyCmd: '' },
    { goal: 'Review PR18 (see https://github.com/owner/repo/blob/main/examples/@/pull/2.patch)', verifyCmd: '' },
    { goal: 'Review PR18', verifyCmd: 'ls /pull/2/files/.' },
    { goal: 'Review PR18', verifyCmd: 'ls "/pull/2/files/." "/pull/3/files/.."' },
    { goal: 'Review PR18', notes: 'Run ls /pull/2/files/. before testing' },
    { goal: 'Review PR18', notes: 'Run ls /owner/repo/pull/2/files/. before testing' },
    { goal: 'Review PR18', notes: 'Run cp -r /tmp/src /pull/2/files/. before testing' },
    { goal: 'Review PR18; diff /pull/19/. local' },
    { goal: 'Review PR18', notes: 'Run cp -r /pull/2/files/. /tmp/dst' },
    { goal: 'Review PR18\n\n    [artifact]: pull/2' },
    { goal: 'Review PR18\n\n- - -\n\n    [artifact]: pull/2' },
    { goal: 'Review PR18\n\n* * *\n\n    [artifact]: pull/2' },
    { goal: 'Review PR18\n10. Notes\n\n    [artifact]: pull/2' },
    { goal: 'Review PR18\n01.\n\n    [artifact]: pull/2' },
    { goal: 'Review PR18\n001) Notes\n\n    [artifact]: pull/2' },
    { goal: 'Review PR18\n\n===\n10. Notes\n\n    [artifact]: pull/2' },
    { goal: 'Review PR18\n    ===\n10. Notes\n\n    [artifact]: pull/2' },
    { goal: 'Review PR18\n= =\n10. Notes\n\n    [artifact]: pull/2' },
    { goal: '> Review PR18\n===\n10. Notes\n\n    [artifact]: pull/2' },
    { goal: 'Review PR18\n\n10.\n\n    [artifact]: pull/2' },
    { goal: 'Review PR18\n```\n10. Notes\n```\n\n    [artifact]: pull/2' },
    { goal: 'Review PR18\n```\n[artifact]: pull/2\n```' },
    { goal: 'Review PR18\n```\n[other]: ../../../other/repo/pull/18\n```' },
    { goal: 'Review PR18\n~~~\n[artifact]: pull/2\n~~~' },
    { goal: 'Review PR18\n~~~\n[other]: ../../../other/repo/pull/18\n~~~' },
    { goal: 'Review PR18\n```\n[artifact](pull/2)\n```' },
    { goal: 'Review PR18\n```\n[other](../../../other/repo/pull/18)\n```' },
    { goal: 'Review PR18\n```[artifact](pull/2)\ncode\n```' },
    { goal: 'Review PR18\n\n> ```\n> [artifact]: pull/2\n> ```' },
    { goal: 'Review PR18\n\n- ```\n  [other]: ../../../other/repo/pull/18\n  ```' },
    { goal: 'Review PR18\n[foo\n```\nbar]: pull/2\n```' },
    { goal: 'Review PR18\n```foo`bar\n10. Notes\n\n    [artifact]: pull/2' },
    { goal: 'Review PR18\n<div>\n10. Notes\n</div>\n\n    [artifact]: pull/2' },
    { goal: 'Review PR18\n<div>\n[artifact]: pull/2\n</div>' },
    { goal: 'Review PR18\n<div>\n[other]: ../../../other/repo/pull/18\n</div>' },
    { goal: 'Review PR18\n<div>[artifact](pull/2)</div>' },
    { goal: 'Review PR18\n<!--\n[artifact]: pull/2\n-->' },
    { goal: 'Review PR18\n<!--\n[other]: ../../../other/repo/pull/18\n-->' },
    { goal: 'Review PR18\n<!-- [other](../../../other/repo/pull/18) -->' },
    { goal: 'Review PR18\n<pre>\n[artifact]: pull/2\n</pre>' },
    { goal: 'Review PR18\n<pre>\n[other]: ../../../other/repo/pull/18\n</pre>' },
    { goal: 'Review PR18\n\n<custom>\n[artifact]: pull/2\n</custom>' },
    { goal: 'Review PR18\n\n<custom>\n[other]: ../../../other/repo/pull/18\n</custom>' },
    { goal: 'Review PR18\n\n> <div>\n> [other]: ../../../other/repo/pull/18\n> </div>' },
    { goal: 'Review PR18\n\n    [artifact](pull/2)' },
    { goal: 'Review PR18\n\n    [other](../../../other/repo/pull/18)' },
    { goal: 'Review PR18\n10. [artifact]: pull/2' },
    { goal: '[a]: /foo\n===\n10. Notes\n\n    [artifact]: pull/2' },
    { goal: '1.   Review PR18\n2. Next\n\n       [artifact]: pull/2' },
    { goal: 'Review PR18\n\n\t[artifact]: pull/2' },
    { goal: '10. See notes\n\nReview PR18\n\n    [artifact]: pull/2' },
    { goal: '10. Review PR18\n\n        [artifact]: pull/2' },
    { goal: '- 10. Review PR18\n\n          [artifact]: pull/2' },
  ]) {
    assert.equal(extractPrNumber({ id: 'pr18-dot-keep', ...hSpec }), 18, `expected PR18 preserved for: ${hSpec.goal} | ${hSpec.notes ?? ''} | ${hSpec.verifyCmd ?? ''}`);
    assert.equal(reviewHandoffPr({ ...baseReview, ...hSpec }, 'owner/repo'), 18, `expected reviewHandoffPr=18 for: ${hSpec.goal} | ${hSpec.notes ?? ''} | ${hSpec.verifyCmd ?? ''}`);
  }

  // Linear-time scaling & zero-ReDoS checks across whitespace-separated, contiguous path-repeated, unmatched `]: pull/2`, deep blockquote-prefix, and deeply nested list + blank-line inputs.
  const tPerfStart = Date.now();
  assert.equal(extractPrNumber({ id: 'pr18-perf1', goal: 'Review PR18 ' + 'pull/2 '.repeat(8000) }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-perf2', goal: 'Review PR18 ' + '[a]: pull/2 '.repeat(4000) }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-perf3', goal: 'Review PR18 x' + '/pull/2.diff'.repeat(8000) }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-perf4', goal: 'Review PR18 ' + '/pull/2.'.repeat(4000) }), null);
  assert.equal(extractPrNumber({ id: 'pr18-perf5', goal: 'Review PR18 ' + 'x'.repeat(50000) + ']: pull/2 '.repeat(4000) }), 18);
  assert.equal(reviewHandoffPr({ ...baseReview, goal: '> '.repeat(5000) + '1[other]: ../../../other/repo/pull/18' }, 'owner/repo'), 18);
  assert.equal(extractPrNumber({ id: 'pr18-perf6', goal: '- '.repeat(4000) + 'Review PR18' + '\n'.repeat(4000) + '    [artifact]: pull/2' }), null);
  assert.equal(extractPrNumber({ id: 'pr18-perf7', goal: '[a]: /x\n"unclosed\n# h\n'.repeat(1500) + 'Review PR18\n\n    [artifact]: pull/2' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-perf8', goal: 'Review PR18' + ' and, , '.repeat(400) + 'x' }), 18);
  assert.equal(extractPrNumber({ id: 'pr18-perf9', goal: 'Review PR18 ' + 'x'.repeat(50000) + '](pull/2 '.repeat(4000) }), null);
  assert.ok(Date.now() - tPerfStart < 1500, `expected linear-time parsing, took ${Date.now() - tPerfStart}ms`);

  const adapters = [
    { label: 'antigravity', route: { name: 'ag-refdef', via: 'antigravity', conversation: 'conv-refdef', agents: ['antigravity'], directOnly: true }, reviewer: 'antigravity', fromAgent: 'codex' },
    { label: 'codex', route: { name: 'cx-refdef', via: 'codex', thread: 'thread-refdef', agents: ['codex'], directOnly: true }, reviewer: 'codex', fromAgent: 'antigravity' },
  ];

  for (const a of adapters) {
    // 1) All regression families (including CR inline foreign links, multiline/list/continuation/lazy foreign ref defs, punctuation-adjacent absolute & relative PR links, fullwidth-parenthesized relative links, sentence-period+digit/emphasis/iOS, foreign /pull/18/files/., and fullwidth-comma blob+PR URLs) MUST stay preserved when local PR18 merges.
    for (const [idx, goal] of [
      'Review PR18 and https://github.com/owner/repo/pull/19/.',
      'Review PR18 and /pull/19/files/.',
      'Review PR18 and /pull/19/. 2 tests failed.',
      'Review PR18 and /pull/19/. **Next steps**',
      'Review PR18 and /pull/19/. **iOS** tests failed.',
      'Review PR18 and /pull/19/. @alice will review.',
      'Review https://github.com/other/repo/pull/18/files/.',
      'Review [other](\r../../../other/repo/pull/18)',
      'Review [foo bar]\n\n[foo\nbar]: ../../fork/pull/18',
      'Review [other]\n\n- [other]: ../../../other/repo/pull/18',
      'Review [other]\n\n1. [other]: ../../fork/pull/18',
      '10. See [other]\n\n    [other]: ../../../other/repo/pull/18',
      '10. See [other]\nfor details.\n\n    [other]: ../../../other/repo/pull/18',
      '10. See [other]\n\n    More details\nfor reviewers.\n\n    [other]: ../../../other/repo/pull/18',
      '10. See [other]\n        more details\nfor reviewers.\n\n    [other]: ../../../other/repo/pull/18',
      '9. First\n10. See [other]\n\n       [other]: ../../../other/repo/pull/18',
      'Review [other]\n01. Notes\n\n    [other]: ../../../other/repo/pull/18',
      'Review [other]\n===\n10. Notes\n\n    [other]: ../../../other/repo/pull/18',
      'Review PR18\n===\n10. See [other]\n\n    [other]: ../../../other/repo/pull/18',
      'Review [other]\n-\n10. Notes\n\n    [other]: ../../../other/repo/pull/18',
      '[a]: /foo\n10. See [other]\n\n    [other]: ../../../other/repo/pull/18',
      'Review [other]\n<!-- note -->\n10. Notes\n\n    [other]: ../../../other/repo/pull/18',
      'Review [other]\n```\ncode\n```\n10. Notes\n\n    [other]: ../../../other/repo/pull/18',
      'Review [other]\n```\ncode\n```\n[other]: ../../../other/repo/pull/18',
      'Review [other]\n<!--\n[artifact]: pull/2\n-->\n[other]: ../../../other/repo/pull/18',
      'Review [other]\n<div>\n[artifact]: pull/2\n</div>\n\n[other]: ../../../other/repo/pull/18',
      `10. See [other] ${'x'.repeat(4100)}\n\n    [other]: ../../../other/repo/pull/18`,
      '10. See [other]\n\n\t[other]: ../../../other/repo/pull/18',
      '- 10. See [other]\n\n      [other]: ../../../other/repo/pull/18',
      'Review PR18 and https://github.com/owner/repo/blob/main/a.js:https://github.com/other/repo/pull/19',
      'Review https://github.com/owner/repo/blob/main/a.js\uFF01https://github.com/other/repo/pull/18',
      'Review PR18 and https://github.com/owner/repo/blob/main/a.js\u3002/pull/19',
      'Review https://github.com/owner/repo/blob/main/a.js\u3002/other/repo/pull/18',
      'Review PR18 and https://github.com/owner/repo/blob/main/a.js\uFF08/other/repo/pull/19\uFF09',
      'Review https://github.com/owner/repo/blob/main/a.js\uFF08/other/repo/pull/18\uFF09',
      'Review PR18 and \uFF08https://github.com/owner/repo/blob/main/a.js\uFF09/pull/19',
      'Review PR18\n[second]: ../../../other/repo/pull/19',
      'Review [other]\n\n[other]: ../../../other/repo/pull/18',
      'Review [other]\n\n[other]: ../../another-repo/pull/18',
      'Review PR18 and https://github.com/owner/repo/blob/main/a.js\uFF0Chttps://github.com/owner/repo/pull/19',
      'Review PR18 and https://github.com/owner/repo/blob/main/a.js\uFF0Chttps://github.com/other/repo/pull/18',
    ].entries()) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = '5'.repeat(39) + 'a';
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      put('wake.json', JSON.stringify({ repo: 'owner/repo', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
      const id = `pr18-rd-${idx}`;
      put(`handoffs/${id}.json`, {
        id, fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(),
        goal,
      });
      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {
        listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaA, mergedAt: new Date(now - 5_000).toISOString() }],
      })).report;
      assert.deepEqual(dryRow.mail, [id], `${a.label} (${goal}): conflict/foreign request must NOT settle when only local owner/repo PR18 merges`);
    }

    // 2) Fullwidth-paren blob paths, @ blob segments, verifyCmd & notes dot-directory paths, and 4-space indented code blocks MUST allow merged local PR18 to settle cleanly.
    for (const [idx, hSpec] of [
      { goal: 'Review PR18 (see https://github.com/owner/repo/blob/main/notes\uFF08draft\uFF09/pull/19)', verifyCmd: '' },
      { goal: 'Review PR18 (see https://github.com/owner/repo/blob/main/examples/@/pull/2.patch)', verifyCmd: '' },
      { goal: 'Review PR18', verifyCmd: 'ls /pull/2/files/.' },
      { goal: 'Review PR18', notes: 'Run ls /pull/2/files/. before testing', verifyCmd: '' },
      { goal: 'Review PR18', notes: 'Run ls /owner/repo/pull/2/files/. before testing', verifyCmd: '' },
      { goal: 'Review PR18', notes: 'Run cp -r /tmp/src /pull/2/files/. before testing', verifyCmd: '' },
      { goal: 'Review PR18; diff /pull/19/. local', verifyCmd: '' },
      { goal: 'Review PR18\n\n    [artifact]: pull/2', verifyCmd: '' },
      { goal: 'Review PR18\n\n- - -\n\n    [artifact]: pull/2', verifyCmd: '' },
      { goal: 'Review PR18\n10. Notes\n\n    [artifact]: pull/2', verifyCmd: '' },
      { goal: 'Review PR18\n\n===\n10. Notes\n\n    [artifact]: pull/2', verifyCmd: '' },
      { goal: 'Review PR18\n\n10.\n\n    [artifact]: pull/2', verifyCmd: '' },
      { goal: 'Review PR18\n```\n10. Notes\n```\n\n    [artifact]: pull/2', verifyCmd: '' },
      { goal: 'Review PR18\n```\n[artifact]: pull/2\n```', verifyCmd: '' },
      { goal: 'Review PR18\n```\n[other]: ../../../other/repo/pull/18\n```', verifyCmd: '' },
      { goal: 'Review PR18\n<div>\n10. Notes\n</div>\n\n    [artifact]: pull/2', verifyCmd: '' },
      { goal: 'Review PR18\n<div>\n[artifact]: pull/2\n</div>', verifyCmd: '' },
      { goal: 'Review PR18\n<div>\n[other]: ../../../other/repo/pull/18\n</div>', verifyCmd: '' },
      { goal: 'Review PR18\n<!--\n[other]: ../../../other/repo/pull/18\n-->', verifyCmd: '' },
      { goal: 'Review PR18\n```\n[artifact](pull/2)\n```', verifyCmd: '' },
      { goal: '1.   Review PR18\n2. Next\n\n       [artifact]: pull/2', verifyCmd: '' },
    ].entries()) {
      const { dir, put } = fixture(t);
      const now = Date.now();
      const shaA = '5'.repeat(39) + 'b';
      const poolCfg = { reviewer: a.reviewer, maxParallel: 1, base: 'origin/main', maxPerDay: 1 };
      put('wake.json', JSON.stringify({ repo: 'owner/repo', targets: [{ ...a.route, reviewPool: poolCfg }], options: { quietSec: 0, retryMin: 10, maxTries: 2, maxPerDay: 10, maxAgeHours: 24 } }));
      mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
      put('wake/reviews/' + a.route.name + '.json', { day: new Date(now).toISOString().slice(0, 10), sent: 1, items: {} });
      put(`handoffs/pr18-rd-ok-${idx}.json`, {
        id: `pr18-rd-ok-${idx}`, fromAgent: a.fromAgent, toAgent: a.reviewer, mode: 'review',
        commitSha: shaA, createdAt: new Date(now - 10_000).toISOString(),
        goal: hSpec.goal, notes: hSpec.notes, verifyCmd: hSpec.verifyCmd,
      });
      const [dryRow] = (await wake.pass(dir, { 'dry-run': true }, {
        listPrs: async () => [{ number: 18, state: 'MERGED', headRefOid: shaA, mergedAt: new Date(now - 5_000).toISOString() }],
      })).report;
      assert.deepEqual(dryRow.mail, [], `${a.label} (${hSpec.goal} | ${hSpec.notes ?? ''} | ${hSpec.verifyCmd}): merged PR18 must settle cleanly`);
    }
  }
});
