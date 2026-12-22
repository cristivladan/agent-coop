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
