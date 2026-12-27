import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import * as wake from '../skills/agent-coop/scripts/coop-wake.mjs';
import { deliver } from '../skills/agent-coop/scripts/wake-adapters.mjs';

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
  put('wake/probe.json', { lastReceipt: { id: 'probe-2', at: Date.now() } });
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

test('upgrading legacy Antigravity delivery memory skips only proven delivered items and preserves earlier unread handoffs', async (t) => {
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
  configure([{
    name: 'ag-legacy',
    via: 'antigravity',
    conversation: 'conv-legacy-1',
    agents: ['antigravity', 'antigravity-alias'],
    directOnly: true,
  }]);
  mkdirSync(join(dir, 'wake'), { recursive: true });
  // Handoff #0 arrived BEFORE an unrelated outbound reply and BEFORE a subsequent legacy delivery of Handoff #1:
  // it has NO evidence of acceptance and must be preserved and delivered on upgrade.
  handoff('swallowed-before-legacy-delivery', { fromAgent: 'codex', toAgent: 'antigravity', createdAt: new Date(legacyAt - 8000).toISOString() });
  // Handoff #1 WAS actually delivered by legacy decide() at legacyAt (proven by memory.work hash).
  handoff('delivered-before-upgrade', { fromAgent: 'codex', toAgent: 'antigravity', createdAt: new Date(legacyAt - 2000).toISOString() });
  // Handoffs #2 and #3 arrived AFTER legacyAt, followed by an unrelated outbound reply before upgrade.
  handoff('unread-before-reply', { fromAgent: 'codex', toAgent: 'antigravity', createdAt: new Date(legacyAt + 1000).toISOString() });
  handoff('unread-for-alias', { fromAgent: 'codex', toAgent: 'antigravity-alias', createdAt: new Date(legacyAt + 1500).toISOString() });
  put('events.jsonl', [
    JSON.stringify({ ts: new Date(legacyAt - 5000).toISOString(), type: 'handoff_written', fromAgent: 'antigravity', toAgent: 'codex', id: 'earlier-unrelated-reply' }),
    JSON.stringify({ ts: new Date(legacyAt + 2000).toISOString(), type: 'handoff_written', fromAgent: 'antigravity', toAgent: 'codex', id: 'later-unrelated-reply' }),
  ].join('\n') + '\n');
  const legacyWork = createHash('sha256').update(JSON.stringify([['delivered-before-upgrade'], null])).digest('hex').slice(0, 16);
  // Pre-upgrade activity-based delivery memory written by decide() for this conversation (no items map).
  put('wake/ag-legacy.json', { work: legacyWork, tries: 1, at: legacyAt, day, sent: 2, conversation: 'conv-legacy-1' });

  // Dry-run status must preview post-migration behavior without mutating wake/ag-legacy.json.
  const dryRow = (await wake.pass(dir, { 'dry-run': true }, { send: async () => { throw new Error('dry run'); } })).report[0];
  assert.equal(dryRow.action, 'send');
  assert.deepEqual(dryRow.mail, ['swallowed-before-legacy-delivery', 'unread-before-reply', 'unread-for-alias']);
  const beforeWrite = JSON.parse(readFileSync(join(dir, 'wake/ag-legacy.json'), 'utf8'));
  assert.equal(beforeWrite.work, legacyWork, 'dry-run must not mutate legacy memory on disk');

  // First live pass migrates state, preserves daily sent count, skips only proven delivered-before-upgrade,
  // and delivers the earlier swallowed handoff plus both post-legacyAt unread handoffs with per-ID receipts.
  const sendAg = async (_, text) => { sent.push(text); return { queued: true }; };
  const first = await step(sendAg);
  assert.equal(first.action, 'queued');
  assert.deepEqual(first.mail, ['swallowed-before-legacy-delivery', 'unread-before-reply', 'unread-for-alias']);
  assert.equal(sent.length, 1);
  const migrated = JSON.parse(readFileSync(join(dir, 'wake/ag-legacy.json'), 'utf8'));
  assert.equal(migrated.work, undefined);
  assert.equal(migrated.sent, 3, 'migration must preserve existing daily sent count');
  const migratedEntries = Object.entries(migrated.items).filter(([, i]) => i.migrated);
  assert.deepEqual(migratedEntries.map(([, i]) => i.id), ['delivered-before-upgrade']);
  assert.ok(['queued', 'unconfirmed'].includes(migratedEntries[0][1].state), 'legacy acceptance must stay unconfirmed until acknowledged');
  assert.equal(migratedEntries[0][1].confirmedAt, undefined);

  // Only a matching wake-ack receipt promotes the migrated entry to confirmed.
  const [migratedAck] = migratedEntries[0];
  handoff(migratedAck, { mode: 'ack', fromAgent: 'antigravity', toAgent: 'codex' });

  // Subsequent pass confirms the migrated entry via its ack, does not replay queued items, and delivers new work.
  const postCreated = new Date(now - 2000).toISOString();
  handoff('post-upgrade-msg', { fromAgent: 'codex', toAgent: 'antigravity', createdAt: postCreated });
  put('events.jsonl', [
    JSON.stringify({ ts: new Date(legacyAt - 5000).toISOString(), type: 'handoff_written', fromAgent: 'antigravity', toAgent: 'codex', id: 'earlier-unrelated-reply' }),
    JSON.stringify({ ts: new Date(legacyAt + 2000).toISOString(), type: 'handoff_written', fromAgent: 'antigravity', toAgent: 'codex', id: 'later-unrelated-reply' }),
    JSON.stringify({ ts: new Date(now - 500).toISOString(), type: 'handoff_written', fromAgent: 'antigravity', toAgent: 'codex', id: 'post-upgrade-reply' }),
  ].join('\n') + '\n');
  const second = await step(sendAg);
  assert.equal(second.action, 'queued');
  assert.deepEqual(second.mail, ['post-upgrade-msg']);
  assert.equal(sent.length, 2);
  const afterAck = JSON.parse(readFileSync(join(dir, 'wake/ag-legacy.json'), 'utf8'));
  assert.equal(afterAck.items[migratedAck].state, 'confirmed');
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

test('legacy migration keys acceptance by full identity so a delivered handoff never drops an unread mail sharing the same ID', async (t) => {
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
  configure([{
    name: 'ag-shared-id',
    via: 'antigravity',
    conversation: 'conv-shared-1',
    agents: ['antigravity'],
    directOnly: true,
  }]);
  mkdirSync(join(dir, 'wake'), { recursive: true });
  // Handoff "shared-1" was delivered at legacyAt (proven by memory.work + wake/log.jsonl).
  handoff('shared-1', { fromAgent: 'codex', toAgent: 'antigravity', createdAt: new Date(legacyAt - 2000).toISOString(), goal: 'delivered handoff' });
  // Unread mail "shared-1" arrived AFTER legacyAt and shares the same bare ID.
  put('mail.jsonl', JSON.stringify({
    id: 'shared-1',
    to: 'antigravity',
    from: 'codex',
    kind: 'question',
    text: 'unread mail with colliding id',
    at: legacyAt + 1000,
  }) + '\n');
  put('wake/log.jsonl', JSON.stringify({ ts: new Date(legacyAt).toISOString(), target: 'ag-shared-id', action: 'send', mail: ['shared-1'], prs: [] }) + '\n');
  const legacyWork = createHash('sha256').update(JSON.stringify([['shared-1'], null])).digest('hex').slice(0, 16);
  put('wake/ag-shared-id.json', { work: legacyWork, tries: 1, at: legacyAt, day, sent: 1, conversation: 'conv-shared-1' });

  const sendAg = async (_, text) => { sent.push(text); return { queued: true }; };
  const first = await step(sendAg);
  assert.equal(first.action, 'queued');
  assert.deepEqual(first.mail, ['shared-1']);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /Unread mail for antigravity: shared-1/);
  assert.doesNotMatch(sent[0], /Unread handoffs for antigravity/);
  const migrated = JSON.parse(readFileSync(join(dir, 'wake/ag-shared-id.json'), 'utf8'));
  const migratedItem = Object.values(migrated.items).find(i => i.migrated);
  assert.ok(migratedItem && ['queued', 'unconfirmed'].includes(migratedItem.state));
  assert.equal(Object.values(migrated.items).filter(i => !i.migrated && i.state === 'queued').length, 1);
});

test('legacy migration does not accept an ambiguous ID collision when both items predate legacyAt', async (t) => {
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
  configure([{
    name: 'ag-pre-collision',
    via: 'antigravity',
    conversation: 'conv-pre-col-1',
    agents: ['antigravity'],
    directOnly: true,
  }]);
  mkdirSync(join(dir, 'wake'), { recursive: true });
  // Both items share ID "dup-1" and predate legacyAt; activity filtering leaves only the unread mail in legacyPending.
  handoff('dup-1', { fromAgent: 'codex', toAgent: 'antigravity', createdAt: new Date(legacyAt - 6000).toISOString(), goal: 'earlier handoff' });
  put('events.jsonl', JSON.stringify({ ts: new Date(legacyAt - 4000).toISOString(), type: 'handoff_written', fromAgent: 'antigravity', toAgent: 'codex', id: 'reply' }) + '\n');
  put('mail.jsonl', JSON.stringify({ id: 'dup-1', to: 'antigravity', from: 'codex', kind: 'question', text: 'unread mail before legacyAt', at: legacyAt - 2000 }) + '\n');
  const legacyWork = createHash('sha256').update(JSON.stringify([['dup-1'], null])).digest('hex').slice(0, 16);
  put('wake/ag-pre-collision.json', { work: legacyWork, tries: 1, at: legacyAt, day, sent: 1, conversation: 'conv-pre-col-1' });

  const sendAg = async (_, text) => { sent.push(text); return { queued: true }; };
  const row = await step(sendAg);
  assert.equal(row.action, 'queued');
  assert.equal(sent.length, 1);
  assert.match(sent[0], /Unread mail for antigravity: dup-1/);
  const mem = JSON.parse(readFileSync(join(dir, 'wake/ag-pre-collision.json'), 'utf8'));
  assert.equal(Object.values(mem.items).some(i => i.migrated), false, 'ambiguous pre-legacyAt ID collision must not silently mark either item accepted');
});

test('work-only legacy memory without valid delivery timestamp never suppresses a reused handoff ID', async (t) => {
  const { dir, configure, handoff, put, sent, step } = fixture(t);
  const { createHash } = await import('node:crypto');
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  configure([{
    name: 'ag-work-only',
    via: 'antigravity',
    conversation: 'conv-work-only-1',
    agents: ['antigravity'],
    directOnly: true,
  }]);
  mkdirSync(join(dir, 'wake'), { recursive: true });
  // Work-only legacy memory (no valid `at` timestamp) cannot prove a newer replacement with the same ID was delivered.
  const staleWork = createHash('sha256').update(JSON.stringify([['reused-id'], null])).digest('hex').slice(0, 16);
  put('wake/ag-work-only.json', { work: staleWork, tries: 1, day: new Date().toISOString().slice(0, 10), sent: 1, conversation: 'conv-work-only-1' });
  handoff('reused-id', { fromAgent: 'codex', toAgent: 'antigravity', goal: 'unread replacement with reused id' });

  const sendAg = async (_, text) => { sent.push(text); return { queued: true }; };
  const row = await step(sendAg);
  assert.equal(row.action, 'queued');
  assert.deepEqual(row.mail, ['reused-id']);
  assert.equal(sent.length, 1);
});

test('legacy migration does not drop an unread mail when a delivered handoff sharing its ID is no longer pending', async (t) => {
  const { dir, configure, put, sent, step } = fixture(t);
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
  configure([{
    name: 'ag-absent-handoff',
    via: 'antigravity',
    conversation: 'conv-absent-1',
    agents: ['antigravity'],
    directOnly: true,
  }]);
  mkdirSync(join(dir, 'wake'), { recursive: true });
  // Handoff "same-1" was previously written (recorded in events.jsonl), delivered at legacyAt, and later deleted from handoffs/.
  // Unread mail "same-1" also predates legacyAt and is the sole remaining pending candidate with ID "same-1".
  put('events.jsonl', JSON.stringify({
    ts: new Date(legacyAt - 2000).toISOString(),
    type: 'handoff_written',
    id: 'same-1',
    fromAgent: 'codex',
    toAgent: 'antigravity',
  }) + '\n');
  put('mail.jsonl', JSON.stringify({
    id: 'same-1',
    to: 'antigravity',
    from: 'codex',
    kind: 'question',
    text: 'unread mail predating legacyAt',
    at: legacyAt - 3000,
  }) + '\n');
  put('wake/log.jsonl', JSON.stringify({ ts: new Date(legacyAt).toISOString(), target: 'ag-absent-handoff', action: 'send', mail: ['same-1'], prs: [] }) + '\n');
  const legacyWork = createHash('sha256').update(JSON.stringify([['same-1'], null])).digest('hex').slice(0, 16);
  put('wake/ag-absent-handoff.json', { work: legacyWork, tries: 1, at: legacyAt, day, sent: 1, conversation: 'conv-absent-1' });

  const sendAg = async (_, text) => { sent.push(text); return { queued: true }; };
  const row = await step(sendAg);
  assert.equal(row.action, 'queued');
  assert.deepEqual(row.mail, ['same-1']);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /Unread mail for antigravity: same-1/);
  const mem = JSON.parse(readFileSync(join(dir, 'wake/ag-absent-handoff.json'), 'utf8'));
  assert.equal(Object.values(mem.items).some(i => i.migrated), false, 'deleted handoff with same ID must not suppress unread mail');
});

test('legacy migration rejects ID reuse when a deleted handoff and its surviving replacement both have write events before legacyAt', async (t) => {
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
  configure([{
    name: 'ag-reused-handoff',
    via: 'antigravity',
    conversation: 'conv-reused-h-1',
    agents: ['antigravity'],
    directOnly: true,
  }]);
  mkdirSync(join(dir, 'wake'), { recursive: true });
  const originalTs = new Date(legacyAt - 8000).toISOString();
  const replacementTs = new Date(legacyAt - 2000).toISOString();
  // Original handoff "reuse-1" was delivered and deleted; replacement "reuse-1" survives on disk.
  // Both write events predate legacyAt.
  handoff('reuse-1', { fromAgent: 'codex', toAgent: 'antigravity', createdAt: replacementTs, goal: 'unread replacement handoff' });
  put('events.jsonl', [
    JSON.stringify({ ts: originalTs, type: 'handoff_written', id: 'reuse-1', fromAgent: 'codex', toAgent: 'antigravity' }),
    JSON.stringify({ ts: replacementTs, type: 'handoff_written', id: 'reuse-1', fromAgent: 'codex', toAgent: 'antigravity' }),
  ].join('\n') + '\n');
  const legacyWork = createHash('sha256').update(JSON.stringify([['reuse-1'], null])).digest('hex').slice(0, 16);
  put('wake/ag-reused-handoff.json', { work: legacyWork, tries: 1, at: legacyAt, day, sent: 1, conversation: 'conv-reused-h-1' });

  const sendAg = async (_, text) => { sent.push(text); return { queued: true }; };
  const row = await step(sendAg);
  assert.equal(row.action, 'queued');
  assert.deepEqual(row.mail, ['reuse-1']);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /unread replacement handoff/);
  const mem = JSON.parse(readFileSync(join(dir, 'wake/ag-reused-handoff.json'), 'utf8'));
  assert.equal(Object.values(mem.items).some(i => i.migrated), false, 'reused handoff ID across two write events must not suppress replacement');
});

test('legacy migration handles a large unmatched backlog in linear time and bounds batches under Windows CLI limit until all items deliver', async (t) => {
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
  put('wake/ag-large-backlog.json', { work: '0000000000000000', tries: 1, at: legacyAt, day, sent: 1, conversation: 'conv-large-1' });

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

test('legacy migration does not treat an approximate timestamp match within five seconds as the same handoff identity', async (t) => {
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
  configure([{
    name: 'ag-near-ts',
    via: 'antigravity',
    conversation: 'conv-near-ts-1',
    agents: ['antigravity'],
    directOnly: true,
  }]);
  mkdirSync(join(dir, 'wake'), { recursive: true });
  // One original write event at legacyAt - 4000, and a same-ID replacement created 2s later (within 5s)
  // without a second write event. Must NOT suppress the unread replacement.
  put('events.jsonl', JSON.stringify({
    ts: new Date(legacyAt - 4000).toISOString(),
    type: 'handoff_written',
    id: 'near-1',
    fromAgent: 'codex',
    toAgent: 'antigravity',
  }) + '\n');
  handoff('near-1', {
    fromAgent: 'codex',
    toAgent: 'antigravity',
    createdAt: new Date(legacyAt - 2000).toISOString(),
    goal: 'replacement created 2s after original write event',
  });
  const legacyWork = createHash('sha256').update(JSON.stringify([['near-1'], null])).digest('hex').slice(0, 16);
  put('wake/ag-near-ts.json', { work: legacyWork, tries: 1, at: legacyAt, day, sent: 1, conversation: 'conv-near-ts-1' });

  const sendAg = async (_, text) => { sent.push(text); return { queued: true }; };
  const row = await step(sendAg);
  assert.equal(row.action, 'queued');
  assert.deepEqual(row.mail, ['near-1']);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /replacement created 2s after original write event/);
  const mem = JSON.parse(readFileSync(join(dir, 'wake/ag-near-ts.json'), 'utf8'));
  assert.equal(Object.values(mem.items).some(i => i.migrated), false);
});

test('mixed legacy batch preserves uniquely identified delivered handoff while delivering colliding ID', async (t) => {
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
  configure([{
    name: 'ag-mixed-batch',
    via: 'antigravity',
    conversation: 'conv-mixed-1',
    agents: ['antigravity'],
    directOnly: true,
  }]);
  mkdirSync(join(dir, 'wake'), { recursive: true });
  // Legacy batch delivered ["unique-1", "collide-1"], where "collide-1" has a conflicting write event
  // while "unique-1" is uniquely identifiable.
  handoff('unique-1', { fromAgent: 'codex', toAgent: 'antigravity', createdAt: new Date(legacyAt - 4000).toISOString(), goal: 'already delivered' });
  handoff('collide-1', { fromAgent: 'codex', toAgent: 'antigravity', createdAt: new Date(legacyAt - 2000).toISOString(), goal: 'colliding replacement' });
  put('events.jsonl', JSON.stringify({
    ts: new Date(legacyAt - 6000).toISOString(),
    type: 'handoff_written',
    id: 'collide-1',
    fromAgent: 'codex',
    toAgent: 'antigravity',
  }) + '\n');
  const legacyWork = createHash('sha256').update(JSON.stringify([['unique-1', 'collide-1'], null])).digest('hex').slice(0, 16);
  put('wake/ag-mixed-batch.json', { work: legacyWork, tries: 1, at: legacyAt, day, sent: 1, conversation: 'conv-mixed-1' });

  const sendAg = async (_, text) => { sent.push(text); return { queued: true }; };
  const row = await step(sendAg);
  assert.equal(row.action, 'queued');
  assert.deepEqual(row.mail, ['collide-1'], 'only the colliding item should be sent; unique-1 must not replay');
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0], /unique-1/);
  const mem = JSON.parse(readFileSync(join(dir, 'wake/ag-mixed-batch.json'), 'utf8'));
  const migratedIds = Object.values(mem.items).filter(i => i.migrated).map(i => i.id);
  assert.deepEqual(migratedIds, ['unique-1']);
});

test('regression: changing or unverified Antigravity conversation during upgrade never silently suppresses delivery', async (t) => {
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
  const legacyWork = createHash('sha256').update(JSON.stringify([['pending-work'], null])).digest('hex').slice(0, 16);
  handoff('pending-work', { fromAgent: 'codex', toAgent: 'antigravity', createdAt: new Date(legacyAt - 2000).toISOString(), goal: 'Must reach new conversation' });

  for (const [name, legacyMemory] of [
    ['ag-conv-changed', { work: legacyWork, tries: 1, at: legacyAt, day, sent: 1, conversation: 'conv-old' }],
    ['ag-conv-unverified', { work: legacyWork, tries: 1, at: legacyAt, day, sent: 1 }],
  ]) {
    const before = sent.length;
    configure([{
      name,
      via: 'antigravity',
      conversation: 'conv-new',
      agents: ['antigravity'],
      directOnly: true,
    }]);
    mkdirSync(join(dir, 'wake'), { recursive: true });
    put(`wake/${name}.json`, legacyMemory);

    const row = await step(async (_, text) => { sent.push(text); return { queued: true }; });
    assert.equal(row.action, 'queued', `${name} must deliver instead of suppressing`);
    assert.deepEqual(row.mail, ['pending-work']);
    assert.equal(sent.length, before + 1);
    assert.match(sent.at(-1), /Must reach new conversation/);
    const mem = JSON.parse(readFileSync(join(dir, `wake/${name}.json`), 'utf8'));
    assert.equal(mem.work, undefined);
    assert.equal(mem.conversation, undefined);
    assert.equal(Object.values(mem.items).some(i => i.migrated), false, `${name} must not mark work migrated for unverified/changed conversation`);
  }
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
