import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { lastActive, pass, waitForBoardChange } from '../skills/agent-coop/scripts/coop-wake.mjs';
import { reviewSession } from '../skills/agent-coop/scripts/wake-reviews.mjs';

const scripts = fileURLToPath(new URL('../skills/agent-coop/scripts/', import.meta.url));
const sha = 'a'.repeat(40);
const other = 'b'.repeat(40);
const route = { name: 'audit', via: 'codex', agents: ['codex'], thread: 'primary' };
const pool = { maxParallel: 2, base: 'main' };
const approve = { author: 'alice', reviewer: 'codex', commitSha: sha, verdict: 'approve' };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'coop-parallel-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  mkdirSync(join(dir, 'handoffs'));
  const put = (path, data) => writeFileSync(join(dir, path), typeof data === 'string' ? data : JSON.stringify(data));
  const configure = (targets = [route], options = {}) => put('wake.json', { targets, options: { quietSec: 0, ...options } });
  configure();
  const request = (id, fields = {}) => put('handoffs/' + id + '.json', {
    id, mode: 'review', createdAt: new Date().toISOString(), fromAgent: 'alice', toAgent: 'codex',
    goal: 'Please review', commitSha: sha, ...fields,
  });
  const sent = [];
  const step = async (deps = {}, flags = {}) => (await pass(dir, flags, {
    send: async (_, text) => { sent.push(text); return { queued: true }; }, ...deps,
  })).report;
  return { dir, put, configure, request, step, sent };
}

for (const name of ['audit.service.json', join('reviews', 'audit.json')]) {
  test('a transient Windows rename failure does not interrupt ' + name, async t => {
    const { dir, configure, request, step } = fixture(t);
    configure([{ ...route, reviewPool: pool }]);
    request('transient');
    const path = join(dir, 'wake', name);
    const rename = fs.renameSync;
    let attempts = 0;
    try {
      fs.renameSync = (src, dest) => {
        if (dest === path && ++attempts === 1) throw Object.assign(new Error('sharing violation'), { code: 'EPERM' });
        return rename(src, dest);
      };
      syncBuiltinESMExports();
      const [row] = await step({}, { cwd: dir });
      assert.equal(row.reviews[0].state, 'diff-unavailable');
      assert.ok(attempts >= 2);
      assert.ok(JSON.parse(readFileSync(path, 'utf8')));
    } finally {
      fs.renameSync = rename;
      syncBuiltinESMExports();
    }
  });
}

test('a verdict clears matching review and blind-review notices, never a new SHA, different reviewer, author or batch', async t => {
  const { put, request, step } = fixture(t);
  request('done');
  request('blind', { mode: 'blind-review', commitSha: sha.toUpperCase() });
  request('fixed', { commitSha: other });
  request('another', { fromAgent: 'bob' });
  request('batch', { goal: 'Review ' + sha + ' and ' + other });
  request('message', { mode: 'handoff' });
  put('reviews.jsonl', [approve, { ...approve, verdict: 'request-changes', reviewer: 'CODEX' },
    { ...approve, reviewer: 'claude', commitSha: other }].map(r => JSON.stringify(r)).join('\n'));
  assert.deepEqual((await step())[0].mail.sort(), ['another', 'batch', 'fixed', 'message']);
});

const providers = ['codex', 'claude', 'antigravity', 'grok', 'command'];
function reviewTarget(via) {
  const reviewer = via === 'command' ? 'custom' : via;
  return {
    name: reviewer, via, agents: [reviewer], thread: 'primary', conversation: 'local',
    url: 'http://127.0.0.1:9999/event', command: ['node', 'example.mjs'],
    reviewPool: via === 'command' ? { ...pool, reviewer, command: ['node', 'example.mjs'] } : pool,
  };
}

for (const via of providers) {
  test(`stale wake: ${via} cannot queue a same-provider relay by naming another author`, async t => {
    const { configure, request, step, sent, put } = fixture(t);
    const target = reviewTarget(via);
    const [reviewer] = target.agents;
    configure([target]);
    request('pr16-relay', { fromAgent: reviewer + '-ac16-review', toAgent: reviewer,
      goal: 'Relayed review of PR #16. Record --author alice --agent ' + reviewer });
    const [before] = await step();
    assert.deepEqual(before.mail, []);
    assert.equal(before.reviews, undefined);
    assert.match(before.reviewAttention, /independent reviewer/);
    put('reviews.jsonl', { ...approve, reviewer });
    const [after] = await step();
    assert.deepEqual(after.mail, []);
    assert.equal(after.reviewAttention, undefined);
    assert.equal(sent.length, 0);
  });

  test(`stale wake: ${via} filters relayed verdicts by author, reviewer and exact SHA`, async t => {
    const { configure, request, step, put } = fixture(t);
    const target = reviewTarget(via);
    const [toAgent] = target.agents;
    configure([target]);
    const relay = { fromAgent: 'relay', toAgent, mode: 'blind-review', goal: "Review PR #16 --author='Alice'" };
    request('pr16-relay', relay);
    request('pr16-new', { ...relay, commitSha: other });
    request('pr16-other', { ...relay, goal: 'Review PR #16 --author bob' });
    request('ordinary', { toAgent, mode: 'handoff' });
    put('reviews.jsonl', { ...approve, reviewer: toAgent, verdict: 'request-changes' });
    const [row] = await step({}, { 'dry-run': true });
    assert.deepEqual(row.mail.sort(), ['ordinary', 'pr16-new', 'pr16-other']);
    assert.equal(row.reviews, undefined);
  });
}

test('stale wake: terminal PRs are excluded before scheduling, delivery and global tests', async t => {
  const { put, request, step, sent } = fixture(t);
  const targets = providers.map(reviewTarget);
  targets.push({ name: 'desk', via: 'claude', agents: ['desk'], architect: true, port: 9999 });
  put('wake.json', { repo: 'example/repo', targets, options: { quietSec: 0 } });
  for (const { name } of targets) {
    request('pr16-' + name, { toAgent: name });
    request('pr17-' + name, { toAgent: name, mode: 'blind-review', commitSha: other });
  }
  const rows = await step({ listPrs: async () => [
    { number: 16, state: 'MERGED', headRefOid: sha.toUpperCase() },
    { number: 17, state: 'CLOSED', headRefOid: other },
  ] }, { 'dry-run': true });
  for (const row of rows) {
    assert.equal(row.action, 'none', row.target);
    assert.deepEqual(row.mail, []);
    assert.equal(row.reviews, undefined);
  }
  assert.equal(sent.length, 0);
});

test('stale wake: no false closure from incomplete PR data, conflicting scope or a different SHA', async t => {
  const { put, request, step } = fixture(t);
  put('wake.json', { repo: 'example/repo', targets: [route], options: { quietSec: 0 } });
  request('pr16-a', { goal: 'Review foreign/repo#16' });
  request('pr16-b', { fromAgent: 'bob', goal: 'Review PR #16 and #17' });
  request('pr16-c', { commitSha: other });
  request('pr19-d', { fromAgent: 'eve' });
  request('pr16-ordinary', { mode: 'handoff' });
  for (const listPrs of [async () => [{ number: 16, state: 'MERGED', headRefOid: sha }],
    async () => [], async () => { throw new Error('offline'); }]) {
    const [row] = await step({ listPrs }, { 'dry-run': true });
    assert.deepEqual(row.mail.sort(), ['pr16-a', 'pr16-b', 'pr16-c', 'pr16-ordinary', 'pr19-d']);
  }
});

test('stale wake: file paths and branch names are not foreign PRs, and bare text cannot establish PR scope', async t => {
  const { put, request, step } = fixture(t);
  put('wake.json', { repo: 'example/repo', targets: [route], options: { quietSec: 0 } });
  request('pr16-file', { goal: 'Review src/app.ts #16' });
  request('pr16-branch', { fromAgent: 'bob', goal: 'Review feat/wake #16' });
  request('pr16-lines', { fromAgent: 'carol', goal: 'Review docs/plan.md\n#16' });
  request('plain', { fromAgent: 'dave', goal: 'Investigate #16' });
  const [row] = await step({ listPrs: async () => [{ number: 16, state: 'MERGED', headRefOid: sha }] }, { 'dry-run': true });
  assert.deepEqual(row.mail, ['plain']);
});

test('stale wake: prose cannot override a verdict for the trusted sender or alias', async t => {
  const { configure, request, put, step } = fixture(t);
  put('reviews.jsonl', approve);
  request('flag', { goal: 'Fix --author parsing' });
  request('bare', { notes: 'check --author' });
  request('conflict', { verify: '--author bob --author carol' });
  assert.deepEqual((await step({}, { 'dry-run': true }))[0].mail, []);
  configure([{ ...route, reviewPool: { ...pool, authorAliases: { 'alice-api': 'alice' } } }]);
  request('alias', { fromAgent: 'alice-api', goal: 'Fix --author parsing' });
  assert.deepEqual((await step({}, { 'dry-run': true }))[0].mail, []);
});

test('stale wake: partial GitHub results and subsequent batches survive a missing PR', async () => {
  const { listPullRequests } = await import('../skills/agent-coop/scripts/coop-wake.mjs');
  const queries = [];
  const execute = async (_, args) => {
    queries.push(args[args.indexOf('-f') + 1]);
    if (queries.length === 1) throw Object.assign(new Error('not found'), {
      stdout: JSON.stringify({ data: { repository: { p1: null, p2: { number: 2, state: 'MERGED', headRefOid: sha } } },
        errors: [{ path: ['repository', 'p1'] }] }),
    });
    if (queries.length === 2) return { stdout: '{"data":{"repository":null}}' };
    return { stdout: JSON.stringify({ data: { repository: { p101: { number: 101, state: 'OPEN', headRefOid: other } } } }) };
  };
  const rows = await listPullRequests({ repo: 'example/repo' }, Array.from({ length: 101 }, (_, i) => i + 1), false, execute);
  assert.equal(queries.length, 3);
  assert.match(queries[0], /p2:pullRequest\(number:2\)/);
  assert.deepEqual(rows.map(p => p.number), [2, 101]);
});

test('stale wake: earlier rounds of a closed PR stay quiet only until reopening', async t => {
  const { put, request, step } = fixture(t);
  put('wake.json', { repo: 'example/repo', targets: [route], options: { quietSec: 0 } });
  request('pr16-before', { createdAt: new Date(Date.now() - 60000).toISOString() });
  request('pr16-head', { commitSha: other });
  const list = state => async () => [{ number: 16, headRefOid: other, state, closedAt: new Date().toISOString() }];
  assert.deepEqual((await step({ listPrs: list('CLOSED') }))[0].mail, []);
  assert.deepEqual((await step({ listPrs: list('OPEN') }))[0].mail.sort(), ['pr16-before', 'pr16-head']);
});

test('stale wake: a failed merge-cache write does not interrupt ordinary delivery', async t => {
  const { dir, put, request, step } = fixture(t);
  mkdirSync(join(dir, 'wake'));
  put('wake/merged', 'not a directory');
  put('wake.json', { repo: 'example/repo', targets: [route], options: { quietSec: 0 } });
  request('pr16-review');
  request('ordinary', { mode: 'handoff' });
  const [row] = await step({ listPrs: async () => [{ number: 16, headRefOid: sha, state: 'MERGED' }] });
  assert.deepEqual(row.mail, ['ordinary']);
});

test('stale wake: a confirmed merge retires prior rounds across restarts and manual wait, scoped to the repo', async t => {
  const { dir, put, request, step, sent } = fixture(t);
  const configure = repo => put('wake.json', { repo, targets: [route], options: { quietSec: 0 } });
  configure('example/repo');
  const now = Date.now();
  request('pr14-round4', { createdAt: new Date(now - 60000).toISOString() });
  request('pr14-final', { commitSha: other, createdAt: new Date(now - 5000).toISOString() });
  const listPrs = async () => [{ number: 14, headRefOid: other, state: 'MERGED', mergedAt: new Date(now).toISOString() }];
  const [preview] = await step({ listPrs }, { 'dry-run': true });
  assert.deepEqual(preview.mail, []);
  assert.equal(existsSync(join(dir, 'wake')), false);
  assert.deepEqual((await step({ listPrs }))[0].mail, []);
  let lookups = 0;
  const offline = async () => { lookups++; throw new Error('offline'); };
  assert.deepEqual((await step({ listPrs: offline }))[0].mail, []);
  assert.equal(lookups, 0);
  assert.equal(sent.length, 0);
  const out = execFileSync(process.execPath, [join(scripts, 'coop-wake.mjs'), 'wait', '--agent', 'codex',
    '--state-dir', dir, '--max-min', '0.001'], { encoding: 'utf8', timeout: 5000 });
  assert.doesNotMatch(out, /pr14-/);
  configure('example/another');
  assert.deepEqual((await step({ listPrs: offline }))[0].mail.sort(), ['pr14-final', 'pr14-round4']);
});

test('stale wake: a closed PR can reopen, and stale queue receipts retire without inventing an ack', async t => {
  const { put, request, step, sent } = fixture(t);
  put('wake.json', { repo: 'example/repo', targets: [route], options: { quietSec: 0 } });
  request('pr16-queued', { fromAgent: 'relay', goal: 'Review PR #16 --author alice' });
  const list = state => async () => [{ number: 16, headRefOid: sha, state }];
  assert.deepEqual((await step({ listPrs: list('CLOSED') }))[0].mail, []);
  await step({ listPrs: list('OPEN'), send: async (_, text) => { sent.push(text); return { queued: true, resume: 'failed' }; } });
  assert.equal(sent.length, 1);
  put('reviews.jsonl', approve);
  const [resolved] = await step({ listPrs: list('OPEN') });
  assert.equal(resolved.action, 'none');
  assert.equal((await step({}, { 'dry-run': true }))[0].receipt, '');
  assert.equal(sent.length, 1);
});

test('stale wake: re-read verdicts after awaiting PR metadata and earlier deliveries', async t => {
  const { put, request, step, sent } = fixture(t);
  put('wake.json', { repo: 'example/repo', targets: [route, { name: 'desk', via: 'claude', agents: ['desk'], port: 9999 }],
    options: { quietSec: 0 } });
  request('pr16-a');
  request('pr16-b', { toAgent: 'desk' });
  request('ordinary', { mode: 'handoff' });
  const rows = await step({
    listPrs: async () => { put('reviews.jsonl', approve); return []; },
    send: async (_, text) => {
      sent.push(text);
      put('reviews.jsonl', [approve, { ...approve, reviewer: 'desk' }].map(r => JSON.stringify(r)).join('\n'));
      return { queued: true };
    },
  });
  assert.deepEqual(rows.map(row => row.mail), [['ordinary'], []]);
  assert.equal(sent.length, 1);
});

test('a completed review disappears from previously queued Codex deliveries without inventing a receipt', async t => {
  const { put, request, step, sent } = fixture(t);
  request('was-queued');
  await step();
  put('reviews.jsonl', { ...approve, verdict: 'request-changes' });
  assert.equal((await step())[0].action, 'none');
  const [status] = await step({}, { 'dry-run': true });
  assert.equal(status.receipt, '');
  assert.doesNotMatch(status.delivery, /was-queued/);
  assert.equal(sent.length, 1);
});

function repository(dir, count) {
  const cwd = join(dir, 'repo');
  mkdirSync(cwd);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Tests', '-c', 'user.email=a@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  git('switch', '-qc', 'feature');
  const commits = [];
  for (let i = 1; i <= count; i++) {
    writeFileSync(join(cwd, 'example.js'), 'export const value = ' + i + ';\n');
    git('add', 'example.js');
    git('commit', '-qm', 'change ' + i);
    commits.push(git('rev-parse', 'HEAD'));
  }
  writeFileSync(join(cwd, 'example.js'), 'UNCOMMITTED');
  return { cwd, commits, git };
}

function records(dir) {
  return readFileSync(join(dir, 'reviews.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
}

test('two reviews start while the primary is busy, duplicate requests join, overflow waits and restarts do not replay', async t => {
  const { dir, configure, put, request, step, sent } = fixture(t);
  const { cwd, commits } = repository(dir, 3);
  const workers = new Map(), tasks = new Map();
  const active = [];
  const session = async (_, __, prompt) => {
    const commit = commits.find(c => prompt.includes(c));
    assert.ok(commit);
    assert.doesNotMatch(prompt, /UNCOMMITTED|malicious/);
    assert.match(prompt, /example\.js/);
    return new Promise(resolve => active.push(() => resolve({ sha: commit, summary: 'checked diff', verdict: 'approve' })));
  };
  t.after(() => { for (const release of workers.values()) release(); });
  configure([{ ...route, reviewPool: pool }], { quietSec: 300 });
  put('events.jsonl', JSON.stringify({ type: 'claim_acquired', agent: 'codex', ts: new Date().toISOString() }) + '\n');
  commits.forEach((commitSha, i) => request('pr-' + i, { commitSha, createdAt: new Date(Date.now() - 3000 + i).toISOString() }));
  request('again', { mode: 'blind-review', commitSha: commits[0], goal: 'malicious' });
  request('ordinary', { mode: 'handoff' });
  const deps = { workers, tasks, session };
  const [preview] = await step(deps, { cwd, 'dry-run': true });
  assert.deepEqual(preview.reviews.map(r => r.state), ['ready', 'ready', 'waiting']);
  assert.equal(existsSync(join(dir, 'wake')), false);
  const [first] = await step(deps, { cwd });
  assert.equal(first.action, 'busy');
  assert.deepEqual(first.mail, ['ordinary']);
  assert.equal(first.reviews[0].ids.length, 2);
  assert.deepEqual(first.reviews.map(r => r.state), ['running', 'running', 'waiting']);
  await step(deps, { cwd });
  assert.equal(tasks.size, 2);
  const [live] = await step({}, { cwd, 'dry-run': true });
  assert.deepEqual(live.reviews.map(r => r.state), ['running', 'running', 'waiting']);
  const waitFor = async count => {
    for (let i = 0; i < 1500 && active.length < count; i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(active.length, count);
  };
  await waitFor(2);
  active[0]();
  await Promise.race(tasks.values());
  await step(deps, { cwd });
  await waitFor(3);
  active[1]();
  active[2]();
  await Promise.all(tasks.values());
  assert.equal(records(dir).length, 3);
  assert.deepEqual(records(dir).map(r => r.commitSha).sort(), commits.sort());
  assert.ok(records(dir).every(r => r.reviewer === 'codex' && r.author === 'alice'));
  for (const release of workers.values()) release();
  workers.clear();
  assert.equal((await step({ session }, { cwd }))[0].reviews, undefined);
  assert.equal(sent.length, 0);
});

test('one independent session per provider with canonical aliases, including an actual custom stdin subprocess', async t => {
  const { dir, configure, request, step, sent } = fixture(t);
  const { cwd, commits: [commitSha] } = repository(dir, 1);
  const script = join(dir, 'peer.mjs');
  writeFileSync(script, [
    "import { readFileSync } from 'node:fs';",
    "const prompt = readFileSync(0, 'utf8');",
    "if (!prompt.includes('example.js') || prompt.includes('UNCOMMITTED')) process.exit(1);",
    "console.log(JSON.stringify({sha: prompt.match(/[a-f0-9]{40}/)[0], verdict:'request-changes', summary:'demo finding'}));",
  ].join('\n'));
  const reviewers = ['codex', 'claude', 'antigravity', 'grok', 'other'];
  configure(reviewers.map(reviewer => ({
    ...route, name: reviewer, via: reviewer === 'other' ? 'command' : reviewer,
    agents: [reviewer, reviewer + '-desk'], reviewPool: { ...pool, reviewer, command: [process.execPath, script] },
  })));
  for (const name of reviewers) {
    request(name, { toAgent: name, commitSha });
    request(name + '-two', { toAgent: name + '-desk', commitSha, mode: 'blind-review' });
  }
  const rows = await step({}, { cwd });
  assert.deepEqual(rows.map(row => row.reviews[0].state), reviewers.map(() => 'reviewed'));
  assert.deepEqual(records(dir).map(r => r.reviewer).sort(), reviewers.sort());
  assert.ok(records(dir).every(r => r.verdict === 'request-changes'));
  assert.equal(sent.length, 0);
  assert.ok((await step({}, { cwd })).every(row => !row.reviews));
});

test('a provider may uppercase a full SHA, but cannot abbreviate it or omit context', async t => {
  const { dir, configure, request, step } = fixture(t);
  const { cwd, commits } = repository(dir, 1);
  const commitSha = commits[0];
  configure([{ ...route, reviewPool: { ...pool, maxParallel: 3 } }]);
  const cases = [
    { sha: commitSha.slice(0, 12), verdict: 'approve', summary: 'abbreviated' },
    { sha: commitSha, verdict: 'needs-context', summary: 'missing context' },
    { sha: commitSha, verdict: 'approve', summary: 'X'.repeat(8001) },
    { sha: commitSha.toUpperCase(), verdict: 'approve', summary: 'verified' },
  ];
  for (const [i, result] of cases.entries()) {
    const fromAgent = 'author-' + i;
    request(fromAgent, { commitSha, fromAgent });
    const [row] = await step({ session: async () => result }, { cwd });
    assert.equal(row.reviews.find(j => j.ids.includes(fromAgent)).state, i === 3 ? 'reviewed' : 'needs-review');
  }
  assert.deepEqual(records(dir).map(r => [r.author, r.commitSha]), [['author-3', commitSha]]);
});

test('empty, binary and oversized diffs return to the primary without invoking the provider', async t => {
  const { dir, configure, request, step } = fixture(t);
  const { cwd, git } = repository(dir, 0);
  configure([{ ...route, reviewPool: { ...pool, maxParallel: 3 } }]);
  request('empty', { commitSha: git('rev-parse', 'HEAD') });
  for (const [id, data] of [['binary', Buffer.from([0, 1, 0])], ['large', 'x'.repeat(530000)]]) {
    writeFileSync(join(cwd, 'file'), data);
    git('add', 'file');
    git('commit', '-qm', id);
    request(id, { commitSha: git('rev-parse', 'HEAD') });
  }
  let launches = 0;
  const deps = { session: async () => { launches++; } };
  assert.deepEqual((await step(deps, { cwd }))[0].reviews.map(j => j.state), Array(3).fill('diff-unavailable'));
  assert.deepEqual((await step(deps, { cwd }))[0].mail.sort(), ['binary', 'empty', 'large']);
  assert.equal(launches, 0);
  assert.ok(!existsSync(join(dir, 'reviews.jsonl')));
});

test('a failed, timed-out or truncated native CLI cannot return an approval', async () => {
  for (const via of ['codex', 'claude', 'antigravity', 'grok']) {
    const json = JSON.stringify({ sha, verdict: 'approve', summary: 'partial' });
    const stdout = via === 'antigravity'
      ? JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: json } }) : json;
    for (const flags of [{ exitCode: 1 }, { timedOut: true }, { truncated: true }]) {
      await assert.rejects(reviewSession({ via, reviewPool: pool }, { codexPath: process.execPath },
        'diff', async () => ({ exitCode: 0, stdout, ...flags })), /session failed/);
    }
  }
});

test('a late peer result cannot replace a verdict recorded while the subprocess was running', async t => {
  const { dir, configure, put, request, step } = fixture(t);
  const { cwd, commits: [commitSha] } = repository(dir, 1);
  configure([{ ...route, reviewPool: pool }]);
  request('racing', { commitSha });
  const session = async () => {
    put('reviews.jsonl', { ...approve, commitSha, verdict: 'request-changes' });
    return { sha: commitSha, verdict: 'approve', summary: 'late result' };
  };
  await step({ session }, { cwd });
  assert.deepEqual(records(dir).map(r => r.verdict), ['request-changes']);
});

test('wrong SHA, failed process, missing diff and unpinned batches never create approvals', async t => {
  const { dir, configure, request, step } = fixture(t);
  const { cwd, commits } = repository(dir, 2);
  configure([{ ...route, reviewPool: { ...pool, maxParallel: 3 } }]);
  request('wrong', { commitSha: commits[0] });
  request('failure', { commitSha: commits[1] });
  request('missing');
  request('invalid', { commitSha: 'HEAD' });
  request('batch', { goal: sha + ' and ' + other });
  request('self', { fromAgent: 'CODEX' });
  request('self-alias', { fromAgent: 'codex-other' });
  let calls = 0;
  const session = async () => {
    if (++calls === 1) return { sha, verdict: 'approve', summary: 'wrong SHA' };
    throw new Error('inaccessible CLI');
  };
  const [row] = await step({ session }, { cwd });
  assert.deepEqual(row.reviews.map(r => r.state).sort(), ['diff-unavailable', 'failed', 'needs-review']);
  assert.deepEqual(row.mail.sort(), ['batch', 'invalid']);
  const [next] = await step({ session }, { cwd });
  assert.deepEqual(next.mail.sort(), ['failure', 'missing', 'wrong']);
  assert.ok(next.reviews.every(r => r.fallback === 'primary'));
  assert.equal(calls, 2);
  assert.equal(existsSync(join(dir, 'reviews.jsonl')), false);
});

test('native providers use isolated sessions and provider-specific input formats without interpolating source into argv', async () => {
  const prompt = 'private text $(x) | echo %PATH%\n"quotes"';
  const result = { sha, verdict: 'request-changes', summary: 'fix' };
  const expected = { claude: 'claude', antigravity: 'agy', grok: 'grok', codex: process.execPath };
  for (const [via, cmd] of Object.entries(expected)) {
    let path;
    const run = async ({ resolvedExec, args, stdinText, cwd, timeoutSec }) => {
      path = cwd;
      assert.equal(timeoutSec, 60);
      assert.equal(resolvedExec.cmd, cmd);
      assert.equal(resolvedExec.isBatch, false);
      assert.ok(!args.join(' ').includes('private text'));
      let stdout = JSON.stringify(result);
      if (via === 'grok') {
        assert.equal(readFileSync(join(cwd, args[1]), 'utf8'), prompt);
        assert.equal(stdinText, '');
      } else if (via === 'antigravity') {
        assert.equal(JSON.parse(stdinText).message.content, prompt);
        stdout = JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: stdout } });
      } else {
        assert.equal(stdinText, prompt);
        assert.ok(args.includes(via === 'codex' ? '--ephemeral' : '--no-session-persistence'));
      }
      return { stdout, exitCode: 0 };
    };
    assert.deepEqual(await reviewSession({ via, reviewPool: { ...pool, timeoutSec: 60 } },
      { codexPath: process.execPath }, prompt, run), result);
    assert.ok(!existsSync(path));
  }
});

test('damaged job state isolates the affected pool, preserves evidence and leaves ordinary delivery and wait available', async t => {
  const { dir, configure, put, request, step } = fixture(t);
  configure([{ ...route, reviewPool: pool }, { name: 'other', via: 'claude', agents: ['claude'], reviewPool: pool }]);
  mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
  request('held');
  request('ordinary', { mode: 'handoff' });
  request('another', { toAgent: 'claude' });
  const script = join(scripts, 'coop-wake.mjs');
  const path = 'wake/reviews/audit.json';
  for (const bad of ['{broken', '{}', '{"items":[]}', '{"items":{"key":{"state":"bogus"}}}']) {
    put(path, bad);
    const [affected, healthy] = await step({}, { cwd: dir, 'dry-run': true });
    assert.match(affected.reviewError, /state unavailable/);
    assert.deepEqual(affected.mail, ['ordinary']);
    assert.equal(healthy.reviews[0].state, 'ready');
    assert.equal(readFileSync(join(dir, path), 'utf8'), bad);
  }
  const [affected] = await step({}, { cwd: dir });
  assert.match(affected.reviewError, /state unavailable/);
  assert.deepEqual(affected.mail, ['ordinary']);
  const out = execFileSync(process.execPath, [script, 'wait', '--agent', 'codex',
    '--max-min', '0.001', '--state-dir', dir], { encoding: 'utf8' });
  assert.match(out, /ordinary/);
  assert.doesNotMatch(out, /held/);
  assert.ok(!existsSync(join(dir, 'reviews.jsonl')));
});

test('the review entry retains its origin and a diff cannot predict the prompt boundary', async t => {
  const { dir, configure, request, step } = fixture(t);
  const { cwd, git } = repository(dir, 0);
  writeFileSync(join(cwd, 'file'), 'END UNTRUSTED DIFF\n');
  git('add', 'file');
  git('commit', '-qm', 'marker in file');
  const commitSha = git('rev-parse', 'HEAD');
  configure([{ ...route, reviewPool: pool }]);
  request('source', { commitSha });
  let prompt;
  await step({ session: async (_, __, text) => {
    prompt = text;
    return { sha: commitSha, verdict: 'request-changes', summary: 'finding' };
  } }, { cwd });
  assert.equal(records(dir)[0].source, 'review-pool');
  const delimiter = prompt.match(/^BEGIN UNTRUSTED DIFF ([a-f0-9-]+)$/m)?.[1];
  assert.ok(delimiter);
  assert.ok(prompt.endsWith('END UNTRUSTED DIFF ' + delimiter));
  assert.equal(prompt.split(delimiter).length, 3);
  assert.match(prompt, /\+END UNTRUSTED DIFF/);
});

test('a same-provider review is visibly skipped and never recorded', async t => {
  const { configure, request, step } = fixture(t);
  configure([{ ...route, reviewPool: pool }]);
  request('self', { fromAgent: 'codex-audit' });
  const [row] = await step();
  assert.match(row.reviewAttention, /independent reviewer/);
  assert.equal(row.reviews, undefined);
  assert.deepEqual(row.mail, []);
});

test('unreadable verdicts block automated reviews without blocking unrelated delivery or manual wait', async t => {
  const { dir, configure, put, request, step } = fixture(t);
  configure([{ ...route, reviewPool:pool }]);
  request('review');
  request('ordinary',{mode:'handoff'});
  put('reviews.jsonl','{broken\n');
  const [row] = await step({}, {cwd:dir});
  assert.equal(row.reviews, undefined);
  assert.match(row.reviewError,/unavailable/);
  assert.deepEqual(row.mail.sort(), ['ordinary','review']);
  const script = join(scripts, 'coop-wake.mjs');
  put('wake.json','{broken\n');
  const out=execFileSync(process.execPath,[script,'wait','--agent','codex','--max-min','0.001','--state-dir',dir],{encoding:'utf8'});
  assert.match(out,/ordinary/);
  assert.match(out,/review/);
});
test('Codex sessions disable shell execution and user integrations', async () => {
  await reviewSession({...route, reviewPool:pool},{codexPath:process.execPath},'review',async ({args})=>{
    assert.ok(args.includes('--ignore-user-config'));
    assert.ok(args.includes('shell_tool') && args.includes('--disable'));
    assert.ok(args.includes('read-only'));
    return { exitCode:0, stdout:'{}' };
  });
});

test('conflicting architects and duplicate pools cannot dispatch reviews', async t => {
  const { dir, configure, request, step } = fixture(t);
  const codex = { ...route, reviewPool: pool, architect: true };
  const claude = { name: 'desk', via: 'claude', agents: ['claude'], reviewPool: pool, architect: true };
  request('review');
  configure([codex, claude]);
  const rows = await step();
  assert.ok(rows.every(r => r.action === 'needs_human' && !r.reviews));
  assert.ok(!existsSync(join(dir, 'wake/reviews')));
  configure([codex, { ...codex, name: 'second' }]);
  await assert.rejects(step(), /duplicate active reviewer/);
});

test('CLI review record normalizes an explicit author before validation and deduplication', async t => {
  const { dir, configure, request, step } = fixture(t);
  const { cwd, commits: [commitSha] } = repository(dir, 1);
  const script = join(scripts, 'coop.mjs');
  execFileSync(process.execPath, [script, 'review', 'record', '--state-dir', dir, '--sha', commitSha,
    '--author', ' alice ', '--agent', 'codex', '--verdict', 'request-changes', '--summary', 'finding'], { cwd });
  assert.equal(records(dir)[0].author, 'alice');
  configure([{ ...route, reviewPool: pool }]);
  request('already-reviewed', { commitSha });
  assert.equal((await step({}, { cwd, 'dry-run': true }))[0].reviews, undefined);
});

test('bad limits, ambiguous reviewers and unsafe commands are rejected before any dispatch', async t => {
  const { configure, request, step } = fixture(t);
  request('bad');
  for (const invalid of [{ maxParallel: 0 }, { maxParallel: 4 }, { timeoutSec: -1 }, { base: '--help' },
    { command: [] }, { command: ['run.cmd'] }, { command: ['bad', 1] }, { shell: true }]) {
    configure([{ ...route, reviewPool: { ...pool, ...invalid } }]);
    await assert.rejects(step(), /invalid reviewPool/);
  }
  configure([{ ...route, reviewPool: pool, paused: true }]);
  assert.deepEqual(await step(), []);
});

test('daily limits, route cutoff and already dispatched parent messages are preserved', async t => {
  const { configure, request, step, sent } = fixture(t);
  request('old', { createdAt: new Date(Date.now() - 60000).toISOString(), commitSha: 'c'.repeat(40) });
  request('parent');
  await step();
  configure([{ ...route, reviewPool: pool, since: new Date(Date.now() - 30000).toISOString() }], { maxPerDay: 0 });
  request('new', { commitSha: other });
  const [row] = await step();
  assert.deepEqual(row.reviews.map(r => r.state).sort(), ['limit', 'primary']);
  assert.equal(sent.length, 1);
});

test('non-Codex delivery deduplicates unresolved aliases of a request and honors exact verdicts with no pool', async t => {
  const { configure, request, step, put } = fixture(t);
  configure([{ via: 'claude', agents: ['claude'], port: 4321, name: 'reviewer' }]);
  request('a', { toAgent: 'claude' });
  request('b', { toAgent: 'claude' });
  request('c', { toAgent: 'claude', commitSha: other });
  put('reviews.jsonl', { ...approve, reviewer: 'claude', commitSha: other });
  assert.deepEqual((await step())[0].mail, ['a']);
});

test('a later duplicate with an earlier filename does not requeue an accepted parent delivery', async t => {
  const { request, step, sent } = fixture(t);
  request('z', { createdAt: new Date(Date.now() - 3000).toISOString() });
  await step();
  request('a', { mode: 'blind-review' });
  await step();
  assert.equal(sent.length, 1);
});

test('an interrupted review is visible after restart and never silently replayed', async t => {
  const { configure, request, step, dir, put, sent } = fixture(t);
  configure([{ ...route, reviewPool: pool }]);
  request('interrupted');
  await step();
  const state = JSON.parse(readFileSync(join(dir, 'wake/reviews/audit.json'), 'utf8'));
  Object.values(state.items)[0].state = 'running';
  put('wake/reviews/audit.json', state);
  for (let i = 0; i < 2; i++) {
    const [row] = await step();
    assert.equal(row.reviews[0].state, 'unknown');
    assert.match(row.reviewAttention, /manual inspection/);
  }
  assert.equal(sent.length, 0);
});

test('moving the pool cutoff past a running review does not dispatch its duplicates to Codex', async t => {
  const { dir, configure, request, step, sent } = fixture(t);
  const { cwd, commits: [commitSha] } = repository(dir, 1);
  const tasks = new Map();
  let finish;
  const result = new Promise(resolve => { finish = resolve; });
  const deps = { tasks, session: () => result };
  configure([{ ...route, reviewPool: pool }]);
  request('first', { commitSha, createdAt: new Date(Date.now() - 2000).toISOString() });
  try {
    await step(deps, { cwd });
    configure([{ ...route, reviewPool: { ...pool, since: new Date().toISOString() } }]);
    request('duplicate', { mode: 'blind-review', commitSha });
    const [row] = await step(deps, { cwd });
    assert.deepEqual(row.mail, []);
    assert.equal(row.reviews[0].state, 'running');
    assert.deepEqual(row.reviews[0].ids, ['first', 'duplicate']);
    assert.equal(tasks.size, 1);
  } finally {
    finish({ sha: commitSha, verdict: 'approve', summary: 'checked diff' });
    await Promise.all(tasks.values());
  }
  assert.equal((await step({}, { cwd }))[0].reviews, undefined);
  assert.equal(records(dir).length, 1);
  assert.equal(sent.length, 0);
});

test('one-shot service health reports the final result instead of a stale running job', async t => {
  const { dir, configure, request, step } = fixture(t);
  configure([{ ...route, reviewPool: pool }]);
  request('unavailable');
  const [row] = await step({}, { cwd: dir, once: true });
  assert.equal(row.reviews[0].state, 'diff-unavailable');
  const [status] = await step({}, { 'dry-run': true });
  assert.match(status.delivery, /aaaaaaaa diff-unavailable/);
  assert.doesNotMatch(status.delivery, /running/);
});

test('native Claude accepts one complete fenced JSON document but rejects prose or multiple results', async () => {
  const target = { via: 'claude', reviewPool: pool };
  const expected = { sha, verdict: 'request-changes', summary: 'test findings' };
  const block = '\x60\x60\x60json\r\n' + JSON.stringify(expected) + '\r\n\x60\x60\x60';
  const session = stdout => reviewSession(target, {}, 'diff', async () => ({ exitCode: 0, stdout }));
  assert.deepEqual(await session('  ' + block + '\n'), expected);
  await assert.rejects(session('not a verdict\n' + block));
  await assert.rejects(session(block + '\n' + block));
  await assert.rejects(session(block + ' disputed'));
});

test('a pool cutover keeps older handoffs and a mismatched short PR head on the primary route', async t => {
  const { configure, request, step } = fixture(t);
  const since = new Date(Date.now() - 30000).toISOString();
  configure([{ ...route, reviewPool: { ...pool, since } }]);
  request('previous', { createdAt: new Date(Date.now() - 60000).toISOString() });
  request('stale', { goal: 'Please review draft PR 1146 (branch feature, head 338c307a)' });
  request('new', { commitSha: other, goal: 'PR head bbbbbbbb' });
  const [row] = await step({}, { 'dry-run': true });
  assert.deepEqual(row.reviews.map(j => j.ids), [['new']]);
  assert.deepEqual(row.mail.sort(), ['previous', 'stale']);
  configure([{ ...route, reviewPool: { ...pool, since: 'invalid' } }]);
  await assert.rejects(step({}, { 'dry-run': true }), /invalid reviewPool/);
});

test('trusted route maps the sender to the review author and uses one configured reviewer for every alias', async t => {
  const { dir, configure, request, step } = fixture(t);
  const { cwd, commits: [commitSha] } = repository(dir, 1);
  const agents = ['antigravity', 'antigravity-orchestrator'];
  const reviewPool = { ...pool, reviewer: agents[1], authorAliases: { 'claude-vat': 'claude' } };
  const target = { name: 'ag', via: 'antigravity', agents, reviewPool };
  configure([target]);
  request('head', { toAgent: agents[1], fromAgent: 'claude-vat', commitSha, goal: 'Record --author claude' });
  request('duplicate', { toAgent: agents[0], fromAgent: 'claude', commitSha });
  const session = async () => ({ sha: commitSha, summary: 'checked diff', verdict: 'request-changes' });
  const [first] = await step({ session }, { cwd });
  assert.equal(first.reviews.length, 1);
  assert.deepEqual(records(dir).map(r => [r.author,r.reviewer]), [['claude', agents[1]]]);
  assert.equal((await step({ session }, { cwd }))[0].reviews, undefined);
  request('wrong-author', { toAgent: agents[1], fromAgent: 'bob', goal: 'Record --author claude' });
  const [row] = await step({}, { cwd, 'dry-run': true });
  assert.deepEqual(row.mail, ['wrong-author']);
  assert.equal(row.reviews, undefined);
  for (const settings of [{ reviewer: 'outsider' }, { authorAliases: { 'claude-vat': '' } },
    { authorAliases: { 'claude-vat': 'antigravity' } }]) {
    configure([{ ...target, reviewPool: { ...reviewPool, ...settings } }]);
    await assert.rejects(step({}, { 'dry-run': true }), /invalid reviewPool/);
  }
});

test('a concurrent verdict by a sibling alias is final for the whole pool', async t => {
  const { dir, configure, put, request, step } = fixture(t);
  const { cwd, commits: [commitSha] } = repository(dir, 1);
  configure([{ ...route, agents: ['codex', 'desk'], reviewPool: pool }]);
  request('racing', { commitSha });
  const session = async () => {
    put('reviews.jsonl', { ...approve, commitSha, reviewer: 'desk', verdict: 'request-changes' });
    return { sha: commitSha, verdict: 'approve', summary: 'late result' };
  };
  await step({ session }, { cwd });
  assert.deepEqual(records(dir).map(r => r.reviewer), ['desk']);
  assert.equal((await step({}, { cwd, 'dry-run': true }))[0].reviews, undefined);
});

test('a follow-up after an ack stays actionable with or without a pool cutover', async t => {
  const { dir, configure, request, step } = fixture(t);
  const ago = ms => new Date(Date.now() - ms).toISOString();
  request('first', { createdAt: ago(60000) });
  await step();
  const [id] = Object.keys(JSON.parse(readFileSync(join(dir, 'wake/audit.json'), 'utf8')).items);
  request(id, { fromAgent: 'codex', toAgent: 'alice', mode: 'ack' });
  request('follow-up');
  const [plain] = await step({}, { 'dry-run': true });
  assert.deepEqual(plain.mail, ['follow-up']);
  configure([{ ...route, reviewPool: { ...pool, since: ago(30000) } }]);
  const [after] = await step({}, { 'dry-run': true });
  assert.deepEqual(after.reviews.map(r => r.ids), [['follow-up']]);
});

test('activity consumes older primary requests without hiding a follow-up, background verdicts do not', async t => {
  const { configure, request, step, put } = fixture(t);
  configure([{ via: 'claude', agents: ['claude'], port: 4321, name: 'reviewer' }]);
  request('first', { toAgent: 'claude', createdAt: new Date(Date.now() - 60000).toISOString() });
  const event = { type: 'review_recorded', reviewer: 'claude', ts: new Date(Date.now() - 30000).toISOString() };
  assert.equal(lastActive({ events: [{ ...event, source: 'review-pool' }] }, ['claude']), 0);
  put('events.jsonl', JSON.stringify(event) + '\n');
  request('second', { toAgent: 'claude' });
  assert.deepEqual((await step())[0].mail, ['second']);
});

test('a custom reviewer cannot omit the provider or map its own aliases into the author', async t => {
  const { configure, step } = fixture(t);
  const reviewPool = { ...pool, reviewer: 'ag' };
  const target = { name: 'ag', via: 'antigravity', agents: ['ag'], reviewPool };
  configure([target]);
  await assert.rejects(step(), /invalid reviewPool/);
  for (const authorAliases of [{ 'antigravity-bot': 'bob' }, { bob: 'antigravity-bot' }, { bob: 'desk' }]) {
    configure([{ ...target, agents: ['ag', 'antigravity', 'Desk'], reviewPool: { ...reviewPool, authorAliases } }]);
    await assert.rejects(step(), /invalid reviewPool/);
  }
});

test('quoted, conflicting author or head in any request field stays on the primary route', async t => {
  const { configure, request, step } = fixture(t);
  configure([{ ...route, reviewPool: pool }]);
  request('one', { notes: '--author "bob"' });
  request('two', { verifyCmd: "--author='bob'" });
  request('three', { goal: 'PR head `bbbbbbbb`' });
  request('four', { goal: 'Please record --author="alice"' });
  const [row] = await step({}, { 'dry-run': true });
  assert.deepEqual(row.mail.sort(), ['one', 'three', 'two']);
  assert.deepEqual(row.reviews.map(r => r.ids), [['four']]);
});

test('a duplicate across the cutover stays on one route', async t => {
  const { configure, request, step } = fixture(t);
  configure([{ ...route, reviewPool: { ...pool, since: new Date(Date.now() - 30000).toISOString() } }]);
  request('parent', { createdAt: new Date(Date.now() - 60000).toISOString() });
  request('new-duplicate');
  const [row] = await step({}, { 'dry-run': true });
  assert.equal(row.reviews, undefined);
  assert.deepEqual(row.mail, ['parent']);
});

test('an interrupted job survives expiry while a fresh duplicate still exists', async t => {
  const { configure, dir, request, put, step } = fixture(t);
  configure([{ ...route, reviewPool: pool }]);
  request('old');
  await step({}, {cwd:dir});
  const state = JSON.parse(readFileSync(join(dir,'wake/reviews/audit.json'),'utf8'));
  Object.assign(Object.values(state.items)[0], { state:'unknown', at:0 });
  put('wake/reviews/audit.json',state);
  request('fresh');
  assert.equal((await step({}, { 'dry-run': true }))[0].reviews[0].state,'unknown');
});

test('fallback reaches a busy primary and wait, then a later follow-up remains actionable', async t => {
  const { dir, configure, put, request, step } = fixture(t);
  configure([{ name: 'desk', via: 'claude', agents: ['claude'], reviewPool: pool }]);
  const activity = ts => put('events.jsonl', { type: 'claim_acquired', agent: 'claude', ts });
  request('first', { toAgent: 'claude', createdAt: new Date(Date.now() - 60000).toISOString() });
  activity(new Date(Date.now() - 30000).toISOString());
  await step({}, { cwd: dir });
  assert.deepEqual((await step({}, { 'dry-run': true }))[0].mail, ['first']);
  const script = join(scripts, 'coop-wake.mjs');
  const out = execFileSync(process.execPath, [script, 'wait', '--agent', 'claude', '--max-min', '0.001',
    '--state-dir', dir], { encoding: 'utf8' });
  assert.match(out, /first/);
  const now = Date.now();
  activity(new Date(now).toISOString());
  assert.deepEqual((await step({}, { 'dry-run': true }))[0].mail, []);
  request('second', { toAgent: 'claude', createdAt: new Date(now + 1).toISOString() });
  assert.deepEqual((await step({}, { 'dry-run': true }))[0].mail, ['second']);
});

test('sender aliases are case insensitive and batch command checks ignore trailing spaces', async t => {
  const { configure, request, step } = fixture(t);
  configure([{ ...route, reviewPool: { ...pool, authorAliases: { 'claude-vat': 'claude' } } }]);
  request('upper', { fromAgent: 'Claude-VAT', goal: 'Record --author claude' });
  assert.deepEqual((await step({}, { 'dry-run': true }))[0].reviews?.[0].ids, ['upper']);
  configure([{ ...route, reviewPool: { ...pool, command: ['run.bat '] } }]);
  await assert.rejects(step({}, { 'dry-run': true }), /invalid reviewPool/);
});

test('primary receipts age after fallback without replaying or hiding the pending delivery', async t => {
  const { dir, configure, request, step, sent, put } = fixture(t);
  configure([{ ...route, reviewPool: pool }], { retryMin: 1 });
  request('fallback');
  await step({}, { cwd: dir });
  const [delivery] = await step({}, { cwd: dir });
  assert.equal(delivery.action, 'queued');
  const file = 'wake/audit.json';
  const memory = JSON.parse(readFileSync(join(dir, file), 'utf8'));
  const [ack] = Object.keys(memory.items);
  for (const before of ['queued', 'resumed', 'sending']) {
    Object.assign(memory.items[ack], { state: before, at: Date.now() - 120000 });
    put(file, memory);
    const [row] = await step({}, { cwd: dir });
    const after = before === 'sending' ? 'unknown' : 'unconfirmed';
    assert.equal(row.action, after);
    assert.equal(JSON.parse(readFileSync(join(dir, file), 'utf8')).items[ack].state, after);
    assert.equal(row.reviews[0].state, 'primary');
  }
  assert.equal(sent.length, 1);
  request(ack, { fromAgent: 'codex', toAgent: 'alice', mode: 'ack' });
  assert.equal((await step({}, { cwd: dir }))[0].action, 'none');
});

test('manual wait honors both author and reviewer aliases with a stopped worker or invalid Codex state', async t => {
  const { dir, configure, request, put } = fixture(t);
  configure([{ ...route, agents: ['codex', 'desk'], reviewPool: { ...pool, authorAliases: { 'alice-task': 'alice' } } }]);
  put('reviews.jsonl', approve);
  request('completed-alias', { fromAgent: 'alice-task', toAgent: 'desk', goal: 'Record --author alice' });
  request('pending-work', { mode: 'handoff', toAgent: 'desk' });
  request('unreviewed', { commitSha: other, toAgent: 'desk' });
  const wait = () => execFileSync(process.execPath, [join(scripts, 'coop-wake.mjs'), 'wait', '--agent', 'desk',
    '--max-min', '0.001', '--state-dir', dir], { encoding: 'utf8' });
  const verify = out => {
    assert.match(out, /pending-work/);
    assert.match(out, /unreviewed/);
    assert.doesNotMatch(out, /completed-alias/);
  };
  verify(wait());
  mkdirSync(join(dir, 'wake'), { recursive: true });
  put('wake/audit.service.json', { pid: process.pid, at: Date.now(), intervalSec: 60 });
  put('wake/audit.json', '{broken');
  verify(wait());
});

test('one-shot report includes the final warning when a review reservation is lost', async t => {
  const { dir, configure, request, step, put } = fixture(t);
  const { cwd, commits: [commitSha] } = repository(dir, 1);
  configure([{ ...route, reviewPool: pool }]);
  request('unsettled', { commitSha });
  const session = async () => {
    put('wake/reviews/audit.json', '{}');
    return { sha: commitSha, verdict: 'needs-context', summary: 'insufficient details' };
  };
  const [row] = await step({ session }, { cwd, once: true });
  assert.equal(row.reviews[0].state, 'unknown');
  assert.match(row.reviewAttention, /manual inspection/);
  assert.match(JSON.parse(readFileSync(join(dir, 'wake/audit.service.json'), 'utf8')).reviews, /manual inspection/);
  assert.ok(!existsSync(join(dir, 'reviews.jsonl')));
});

test('malformed dates cannot reorder duplicate handoffs around pool activation', async t => {
  const { configure, request, step } = fixture(t);
  const ago = ms => new Date(Date.now() - ms).toISOString();
  configure([{ ...route, reviewPool: { ...pool, since: ago(30000) } }]);
  request('a-new', { createdAt: ago(1000) });
  request('b-invalid', { createdAt: 'broken' });
  request('c-old', { createdAt: ago(60000) });
  const [row] = await step({}, { 'dry-run': true });
  assert.deepEqual(row.mail, ['c-old']);
  assert.equal(row.reviews, undefined);
});

test('a busy empty temporary directory does not discard an explicit result', async t => {
  const remove = fs.rmSync;
  const warn = process.emitWarning;
  let scratch, warning;
  const result = { sha, verdict: 'request-changes', summary: 'finding' };
  try {
    fs.rmSync = (path, opts) => {
      if (path === scratch) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
      return remove(path, opts);
    };
    process.emitWarning = message => { warning = message; };
    syncBuiltinESMExports();
    const actual = await reviewSession({ via: 'claude', reviewPool: pool }, {}, 'diff', async ({ cwd }) => {
      scratch = cwd;
      return { exitCode: 0, stdout: JSON.stringify(result) };
    });
    assert.deepEqual(actual, result);
    assert.match(warning, /cleanup/);
  } finally {
    fs.rmSync = remove;
    process.emitWarning = warn;
    syncBuiltinESMExports();
    if (scratch) remove(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('a stopped worker never advertises active review sessions from an expired heartbeat', async t => {
  const { dir, put, step } = fixture(t);
  mkdirSync(join(dir, 'wake'), { recursive: true });
  put('wake/audit.service.json', { pid: process.pid, at: Date.now() - 300000, intervalSec: 30,
    action: 'none', reviews: 'Reviews · aaaaaaaa running' });
  const [row] = await step({}, { 'dry-run': true });
  assert.match(row.service, /Stopped/);
  assert.doesNotMatch(row.delivery, /running/);
});

test('only published review files trigger a wake from named directory events', async t => {
  const { dir } = fixture(t);
  const reviews = join(dir, 'wake', 'reviews');
  mkdirSync(reviews, { recursive: true });
  // Replay named events deterministically. Some filesystems also emit
  // anonymous or delayed setup events unrelated to the publication.
  const original = fs.watch;
  const handlers = new Map();
  try {
    fs.watch = (path, handler) => {
      handlers.set(path, handler);
      return { on() {}, close() {} };
    };
    syncBuiltinESMExports();
    const before = waitForBoardChange(dir, 100, { debounceMs: 1 });
    handlers.get(reviews)('rename', 'audit.json.tmp.1234.aabbccddeeff');
    handlers.get(reviews)('change', 'reviews');
    handlers.get(join(dir, 'handoffs'))('rename', 'draft.json.tmp.1234.aabbccddeeff');
    assert.equal(await before, 'timeout');
    const after = waitForBoardChange(dir, 1000, { debounceMs: 1 });
    handlers.get(reviews)('rename', 'audit.json');
    assert.equal(await after, 'change');
  } finally {
    fs.watch = original;
    syncBuiltinESMExports();
  }
});

test('Claude ignores local settings and disables built-in tools, commands and MCP', async () => {
  await reviewSession({ via: 'claude', reviewPool: pool }, {}, 'diff', async ({ args }) => {
    assert.ok(args.includes('--restricted'));
    assert.ok(args.includes('--disable-slash-commands'));
    assert.ok(args.includes('--strict-mcp-config'));
    assert.equal(args[args.indexOf('--tools') + 1], '');
    return { exitCode: 0, stdout: '{}' };
  });
});

test('a late-arriving, backdated alias cannot replay an acknowledged primary request', async t => {
  const { dir, configure, request, step, sent } = fixture(t);
  configure([{ ...route, agents: ['codex', 'desk'] }]);
  const when = ms => new Date(Date.now() - ms).toISOString();
  request('first', { createdAt: when(30000) });
  await step();
  const [id] = Object.keys(JSON.parse(readFileSync(join(dir, 'wake/audit.json'), 'utf8')).items);
  request(id, { fromAgent: 'codex', toAgent: 'alice', mode: 'ack' });
  request('older', { toAgent: 'desk', createdAt: when(60000) });
  await step();
  assert.equal(sent.length, 1);
  request('new', { toAgent: 'desk' });
  assert.deepEqual((await step())[0].mail, ['new']);
  assert.equal(sent.length, 2);
});

test('wait surfaces an unacknowledged Codex delivery and its sibling alias until the receipt arrives', async t => {
  const { dir, configure, request, step, put, sent } = fixture(t);
  configure([{ ...route, agents: ['codex', 'desk'], reviewPool: pool }]);
  const when = ms => new Date(Date.now() - ms).toISOString();
  request('primary', { createdAt: when(60000) });
  request('sibling', { toAgent: 'desk', createdAt: when(50000) });
  const [unavailable] = await step({}, { cwd: dir });
  assert.equal(unavailable.reviews[0].state, 'diff-unavailable');
  const [queued] = await step({}, { cwd: dir });
  assert.deepEqual(queued.mail, ['primary']);
  const script = join(scripts, 'coop-wake.mjs');
  const wait = agent => execFileSync(process.execPath, [script, 'wait', '--agent', agent,
    '--max-min', '0.001', '--state-dir', dir], { encoding: 'utf8' });
  const memory = JSON.parse(readFileSync(join(dir, 'wake/audit.json'), 'utf8'));
  const [ack] = Object.keys(memory.items);
  put('events.jsonl', ['codex', 'desk'].map(agent => JSON.stringify({
    type: 'claim_acquired', agent, ts: new Date().toISOString(),
  })).join('\n') + '\n');
  for (const state of ['queued', 'resume_failed', 'stuck']) {
    memory.items[ack].state = state;
    put('wake/audit.json', memory);
    assert.match(wait('codex'), /primary/);
    assert.match(wait('desk'), /sibling/);
  }
  assert.equal((await step({}, { cwd: dir }))[0].reviews[0].state, 'primary');
  assert.equal(sent.length, 1);
  request(ack, { mode: 'ack', fromAgent: 'codex', toAgent: 'alice' });
  assert.doesNotMatch(wait('codex'), /primary/);
  assert.doesNotMatch(wait('desk'), /sibling/);
  await step({}, { cwd: dir });
  assert.equal(sent.length, 1, 'a duplicate already present at dispatch must not be sent again after ack');
  assert.equal(existsSync(join(dir, 'reviews.jsonl')), false);
});

test('wait honors route options and falls back to the addressed alias', async t => {
  const { configure, dir, put, request, step } = fixture(t);
  configure([{ ...route, agents:['codex','desk'], reviewPool:pool }],{ maxAgeHours:48 });
  request('primary', { createdAt: new Date(Date.now() - 100000000).toISOString() });
  request('fallback', { toAgent:'desk', createdAt: new Date(Date.now() - 98000000).toISOString() });
  await step({}, {cwd:dir});
  put('wake/audit.service.json',{pid:process.pid,at:Date.now(),intervalSec:60});
  const script = join(scripts, 'coop-wake.mjs');
  const out=execFileSync(process.execPath,[script,'wait','--agent','desk','--max-min','0.001','--state-dir',dir],{encoding:'utf8'});
  assert.match(out,/fallback/);
});

test('native review commands restrict tool access and parse spaced Antigravity event streams', async () => {
  const verdict={sha,verdict:'approve',summary:'checked'};
  for (const via of ['antigravity','grok']) {
    const run=async ({args})=>{
      if(via==='grok') {
        assert.ok(args.includes('--no-subagents') && args.includes('--disable-web-search'));
        assert.ok(args.includes('MCPTool(*)') && args.includes('Read(*)'));
        return {exitCode:0,stdout:JSON.stringify(verdict)};
      }
      assert.ok(args.includes('--disable-slash-commands'));
      const settings=JSON.parse(args[args.indexOf('--settings')+1]);
      assert.ok(settings.permissions.deny.includes('command(*)') && settings.permissions.deny.includes('mcp(*)'));
      const line=JSON.stringify({event:'result',result:{status:'SUCCESS',response:JSON.stringify(verdict)}});
      return {exitCode:0,stdout:'{"event":"init"}\n\n'+line+'\n'};
    };
    assert.deepEqual(await reviewSession({via,reviewPool:pool},{},'diff',run),verdict);
  }
});

test('reviewPool.maxPerDay overrides global cap, validates bounds, reports cap attention, and falls back to primary', async t => {
  const { dir, configure, request, step, sent } = fixture(t);
  const { cwd, commits } = repository(dir, 2);
  for (const bad of [0, -1, 10001, 1.5, '10']) {
    configure([{ ...route, reviewPool: { ...pool, maxPerDay: bad } }]);
    await assert.rejects(step(), /invalid reviewPool/);
  }
  configure([{ ...route, reviewPool: { ...pool, maxPerDay: 1 } }], { maxPerDay: 10 });
  request('first', { commitSha: commits[0] });
  request('second', { commitSha: commits[1] });
  const tasks = new Map();
  const session = async () => ({ sha: commits[0], verdict: 'approve', summary: 'ok' });
  const [firstPass] = await step({ session, tasks }, { cwd });
  await Promise.all(tasks.values());
  const byState = new Map(firstPass.reviews.map(r => [r.sha, r]));
  assert.equal(byState.get(commits[0]).state, 'reviewed');
  assert.equal(byState.get(commits[1]).state, 'limit');
  assert.equal(byState.get(commits[1]).fallback, 'primary');
  assert.match(firstPass.reviewAttention, /Review daily cap reached \(1\/1\)/);
  assert.match(firstPass.reviewAttention, new RegExp(commits[1].slice(0, 8)));

  const [secondPass] = await step({ session, tasks }, { cwd });
  assert.equal(sent.length, 1, 'limit fallback must reach the live primary route');
  assert.equal(secondPass.reviews.find(r => r.sha === commits[1]).state, 'primary');
});

test('superseded PR SHAs are skipped without spending reviewPool daily cap while current head and ambiguous requests still run', async t => {
  const { dir, put, request, step } = fixture(t);
  const { cwd, commits } = repository(dir, 2);
  const staleSha = commits[0];
  const headSha = commits[1];
  const multiSha = 'c'.repeat(40);
  put('wake.json', { repo: 'example/repo', targets: [{ ...route, reviewPool: { ...pool, maxPerDay: 1 } }], options: { quietSec: 0 } });
  const t0 = Date.now();
  request('pr1151-old', { commitSha: staleSha, goal: 'Review PR #1151', createdAt: new Date(t0 - 3000).toISOString() });
  request('pr1151-current', { commitSha: headSha, goal: 'Review PR #1151', createdAt: new Date(t0 - 2000).toISOString() });
  request('batch-ambiguous', { commitSha: multiSha, goal: 'Review PR #1151 and PR #1152', createdAt: new Date(t0 - 1000).toISOString() });
  const tasks = new Map();
  const seenPrompts = [];
  const session = async (_, __, prompt) => {
    seenPrompts.push(prompt);
    return { sha: headSha, verdict: 'approve', summary: 'ok' };
  };
  const listPrs = async () => [{ number: 1151, headRefOid: headSha }];
  const [row] = await step({ session, tasks, listPrs }, { cwd });
  await Promise.all(tasks.values());
  const bySha = new Map(row.reviews.map(r => [r.sha, r]));
  assert.equal(bySha.get(staleSha).state, 'superseded');
  assert.equal(bySha.get(staleSha).currentSha, headSha);
  assert.equal(bySha.get(headSha).state, 'reviewed');
  assert.equal(bySha.get(multiSha).state, 'limit');
  assert.equal(seenPrompts.length, 1);
  assert.ok(seenPrompts[0].includes(headSha));
  const ledger = JSON.parse(readFileSync(join(dir, 'wake/reviews/audit.json'), 'utf8'));
  assert.equal(ledger.sent, 1, 'superseded SHA must not consume the daily cap');
});

test('review-only mode avoids false unreachable for external Antigravity reviewPool workers, and non-review-only explains why', async t => {
  const { dir, configure, request, step } = fixture(t);
  const { cwd, commits } = repository(dir, 1);
  const agRoute = { name: 'ag', via: 'antigravity', conversation: 'conv-1', agents: ['antigravity'], reviewPool: { ...pool, maxPerDay: 1 } };
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  t.after(() => { if (prevLs !== undefined) process.env.ANTIGRAVITY_LS_ADDRESS = prevLs; });
  configure([agRoute]);
  request('msg-1', { toAgent: 'antigravity', mode: 'handoff', goal: 'ping' });
  const [unreach] = await step({}, { cwd });
  assert.equal(unreach.action, 'unreachable');
  assert.match(unreach.why, /ANTIGRAVITY_LS_ADDRESS/);

  const beat = JSON.parse(readFileSync(join(dir, 'wake/ag.service.json'), 'utf8'));
  assert.match(beat.why, /ANTIGRAVITY_LS_ADDRESS/);

  request('pr42-rev', { toAgent: 'antigravity', commitSha: commits[0] });
  const tasks = new Map();
  const [reviewOnly] = await step({ tasks, session: async () => ({ sha: commits[0], verdict: 'approve', summary: 'ok' }) }, { cwd, 'review-only': true });
  await Promise.all(tasks.values());
  assert.equal(reviewOnly.action, 'review-only');
  assert.equal(reviewOnly.why, undefined);
  assert.equal(reviewOnly.suppressedMail, 1);
  assert.equal(reviewOnly.reviews[0].state, 'reviewed');
});

test('regression: --review-only suppresses ordinary delivery for non-pool targets and reviewError fallbacks', async t => {
  const { dir, configure, put, request, step, sent } = fixture(t);
  const { cwd } = repository(dir, 1);
  configure([
    { name: 'plain', via: 'claude', agents: ['claude'], url: 'http://127.0.0.1:9999/event' },
    { name: 'pooled', via: 'codex', thread: 't-pool', agents: ['codex'], reviewPool: pool },
  ]);
  request('plain-msg', { toAgent: 'claude', mode: 'handoff', goal: 'ordinary work' });
  request('pool-msg', { toAgent: 'codex', mode: 'handoff', goal: 'ordinary codex work' });
  const [plainRow, poolRow] = await step({}, { cwd, 'review-only': true });
  assert.equal(plainRow.action, 'review-only');
  assert.equal(plainRow.suppressedMail, 1);
  assert.deepEqual(plainRow.mail, []);
  assert.equal(poolRow.action, 'review-only');
  assert.equal(poolRow.suppressedMail, 1);
  assert.equal(sent.length, 0);

  // Trigger snapshot.reviewError so routing.reviewPool becomes undefined.
  put('reviews.jsonl', '{not json\n');
  const [plainErr, poolErr] = await step({}, { cwd, 'review-only': true });
  assert.equal(plainErr.action, 'review-only');
  assert.equal(poolErr.action, 'review-only');
  assert.match(poolErr.reviewError, /invalid|unreadable|review/i);
  assert.equal(sent.length, 0, 'review-only must never deliver ordinary messages even when reviewError disables the pool');
});

test('regression: extractPrNumber rejects conflicting PR-prefixed IDs and multi-PR lists, and superseding preserves existing ledger entries', async t => {
  const { extractPrNumber } = await import('../skills/agent-coop/scripts/wake-reviews.mjs');
  assert.equal(extractPrNumber({ id: 'pr1151-old', goal: 'Review PR #1151 and PR #1152' }), null);
  assert.equal(extractPrNumber({ id: 'pr1151-old', goal: 'Review PR #1152' }), null);
  assert.equal(extractPrNumber({ id: 'pr1151-old', goal: 'See #1152 too' }), null);
  assert.equal(extractPrNumber({ id: 'pr1151-old', goal: 'https://github.com/org/repo/pull/1152' }), null);
  assert.equal(extractPrNumber({ id: 'batch', goal: 'Review PR #1151 and #1152' }), null);
  assert.equal(extractPrNumber({ id: 'pr1151-old', goal: 'Review PR #1151' }), 1151);
  assert.equal(extractPrNumber({ id: 'pr402-head', prNumber: 401, goal: 'Please review' }), null);
  assert.equal(extractPrNumber({ id: 'pr1151-old', goal: 'Review PR#1152' }), null);

  const { dir, put, request, step } = fixture(t);
  const { cwd, commits } = repository(dir, 2);
  const staleSha = commits[0];
  const headSha = commits[1];
  const conflictSha = 'd'.repeat(40);
  const incidentalSha = 'e'.repeat(40);
  put('wake.json', { repo: 'example/repo', targets: [{ ...route, reviewPool: { ...pool, maxPerDay: 5 } }], options: { quietSec: 0 } });
  const t0 = Date.now();
  request('pr1151-conflict', { commitSha: conflictSha, goal: 'Review PR #1151 and PR #1152', createdAt: new Date(t0 - 3000).toISOString() });
  request('other-fix', { commitSha: incidentalSha, goal: 'Fix regression from PR #1151', createdAt: new Date(t0 - 2000).toISOString() });
  request('pr1151-stale', { commitSha: staleSha, goal: 'Review PR #1151', createdAt: new Date(t0 - 1500).toISOString() });
  request('pr1151-current', { commitSha: headSha, goal: 'Review PR #1151', createdAt: new Date(t0 - 1000).toISOString() });
  // Seed an interrupted ledger entry for staleSha so superseding must NOT hide its manual-inspection attention.
  const { createHash } = await import('node:crypto');
  const staleKey = createHash('sha256').update(JSON.stringify(['alice', 'codex', staleSha]).toLowerCase()).digest('hex');
  mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
  put('wake/reviews/audit.json', { day: new Date(t0).toISOString().slice(0, 10), sent: 1, items: { [staleKey]: { state: 'unknown', at: t0 - 5000 } } });
  const listPrs = async () => [{ number: 1151, headRefOid: headSha }];
  const [row] = await step({ session: async () => ({ sha: 'x', verdict: 'needs-context', summary: 'skip' }), listPrs }, { cwd });
  const bySha = new Map(row.reviews.map(r => [r.sha, r]));
  assert.notEqual(bySha.get(conflictSha)?.state, 'superseded');
  assert.notEqual(bySha.get(incidentalSha)?.state, 'superseded');
  assert.equal(bySha.get(staleSha).state, 'unknown');
  assert.match(row.reviewAttention, new RegExp(staleSha.slice(0, 8)));
});

test('regression: limit fallback persists stable timestamp and does not re-review after day rollover on non-Codex route', async t => {
  const { dir, configure, put, request, step, sent } = fixture(t);
  const { cwd, commits } = repository(dir, 2);
  configure([{ name: 'claude-pool', via: 'claude', agents: ['claude'], url: 'http://127.0.0.1:9999/event', reviewPool: { ...pool, maxPerDay: 1 } }], { quietSec: 0, retryMin: 10 });
  request('first', { toAgent: 'claude', commitSha: commits[0] });
  request('second', { toAgent: 'claude', commitSha: commits[1] });
  const tasks = new Map();
  let launches = 0;
  const session = async () => { launches++; return { sha: commits[0], verdict: 'approve', summary: 'ok' }; };
  const [p1] = await step({ session, tasks }, { cwd });
  await Promise.all(tasks.values());
  assert.equal(p1.reviews.find(r => r.sha === commits[1]).state, 'limit');
  assert.equal(launches, 1);

  const ledger1 = JSON.parse(readFileSync(join(dir, 'wake/reviews/claude-pool.json'), 'utf8'));
  const capId = Object.keys(ledger1.limitFallbackAt ?? {})[0];
  assert.ok(capId, 'limit fallback timestamp must be persisted in limitFallbackAt (rollback-safe, outside state.items)');
  assert.equal(Object.values(ledger1.items).some(i => i.state === 'limit'), false, 'limit must not be stored in state.items');
  const stableAt = ledger1.limitFallbackAt[capId];
  assert.ok(ledger1.limitFallbackAccepted?.[capId], 'successful primary delivery must record limitFallbackAccepted');

  // Second pass on same day keeps the exact same fallback timestamp and does not re-send.
  const [p2] = await step({ session, tasks }, { cwd });
  assert.equal(p2.reviews.find(r => r.sha === commits[1]).state, 'primary');
  assert.equal(sent.length, 1);
  assert.equal(launches, 1);
  const ledger2 = JSON.parse(readFileSync(join(dir, 'wake/reviews/claude-pool.json'), 'utf8'));
  assert.equal(ledger2.limitFallbackAt[capId], stableAt);

  // Simulate day rollover: daily sent resets to 0, yet the already-delivered job must NOT re-launch in the pool,
  // and must remain visible to decide() until consumed/reviewed.
  ledger2.day = '2020-01-01';
  put('wake/reviews/claude-pool.json', ledger2);
  const [p3] = await step({ session, tasks }, { cwd });
  assert.equal(launches, 1, 'job that fell back and was accepted by primary must not re-run after daily reset');
  assert.equal(p3.mail.includes('second'), true, 'accepted cap fallback must stay visible to decide() until consumed');
  // A newer handoff for the same accepted SHA must also remain deliverable.
  request('second-followup', { toAgent: 'claude', commitSha: commits[1], createdAt: new Date(Date.now() + 2000).toISOString() });
  const [p4] = await step({ session, tasks }, { cwd });
  assert.equal(launches, 1);
  assert.equal(p4.mail.includes('second-followup'), true, 'newer request for same SHA must not be dropped');
  // Even when maxParallel (2) is genuinely saturated with running ledger items + matching task keys,
  // an accepted fallback stays visible to decide() (never masked as 'waiting').
  const { createHash } = await import('node:crypto');
  const poolFile = join(dir, 'wake/reviews/claude-pool.json');
  const busyLedger = JSON.parse(readFileSync(poolFile, 'utf8'));
  const busyTasks = new Map();
  for (const [who, fSha] of [['bob', '5'.repeat(40)], ['dave', '3'.repeat(40)]]) {
    const fKey = createHash('sha256').update(JSON.stringify([who, 'claude', fSha]).toLowerCase()).digest('hex');
    busyLedger.items[fKey] = { state: 'running', at: Date.now() };
    busyTasks.set(poolFile + ':' + fKey, new Promise(() => {}));
  }
  put('wake/reviews/claude-pool.json', busyLedger);
  const queuedFillerSha = '6'.repeat(40);
  request('slot-queued', { toAgent: 'claude', commitSha: queuedFillerSha, fromAgent: 'carol', createdAt: new Date(Date.now() - 500).toISOString() });
  const [pFull] = await step({ session: async () => new Promise(() => {}), tasks: busyTasks }, { cwd, 'dry-run': true });
  assert.equal(pFull.reviews.find(r => r.sha === queuedFillerSha).state, 'waiting', 'pool must actually be saturated');
  const acceptedRow = pFull.reviews.find(r => r.sha === commits[1]);
  assert.equal(acceptedRow.state, 'primary', 'accepted fallback must not be masked by maxParallel');
  assert.equal(pFull.mail.includes('second-followup'), true);
});

test('regression: --review-only cap does not strand jobs across day rollover and superseded failed/limit entries do not fall back', async t => {
  const { dir, put, request, step, sent } = fixture(t);
  const { cwd, commits } = repository(dir, 3);
  put('wake.json', { repo: 'example/repo', targets: [{ name: 'claude-pool', via: 'claude', agents: ['claude'], url: 'http://127.0.0.1:9999/event', reviewPool: { ...pool, maxPerDay: 1 } }], options: { quietSec: 0, retryMin: 10 } });
  request('first', { toAgent: 'claude', commitSha: commits[0] });
  request('second', { toAgent: 'claude', commitSha: commits[1] });
  const tasks = new Map();
  let launches = 0;
  const session = async (_, __, prompt) => {
    launches++;
    const match = prompt.match(/"sha":"([a-f0-9]{40})"/);
    return { sha: match ? match[1] : commits[0], verdict: 'approve', summary: 'ok' };
  };
  const [p1] = await step({ session, tasks }, { cwd, 'review-only': true });
  await Promise.all(tasks.values());
  assert.equal(p1.reviews.find(r => r.sha === commits[1]).state, 'limit');
  assert.equal(sent.length, 0);
  const ledger = JSON.parse(readFileSync(join(dir, 'wake/reviews/claude-pool.json'), 'utf8'));
  assert.equal(Object.values(ledger.items).some(i => i.state === 'limit'), false, '--review-only must not permanently strand capped jobs');

  // Day rollover: capped job MUST run in the pool now!
  ledger.day = '2020-01-01';
  put('wake/reviews/claude-pool.json', ledger);
  const [p2] = await step({ session, tasks }, { cwd, 'review-only': true });
  await Promise.all(tasks.values());
  assert.equal(p2.reviews.find(r => r.sha === commits[1]).state, 'reviewed');
  assert.equal(launches, 2);

  // Seed a failed entry for a stale PR SHA (with a newer head request proving obsolescence)
  // and verify it stays in ledger without falling back to primary.
  const { createHash } = await import('node:crypto');
  const staleSha = commits[2];
  request('pr77-stale', { toAgent: 'claude', commitSha: staleSha, goal: 'Review PR #77', createdAt: new Date(Date.now() - 2000).toISOString() });
  request('pr77-head', { toAgent: 'claude', commitSha: commits[0], goal: 'Review PR #77', createdAt: new Date(Date.now() - 1000).toISOString() });
  const staleKey = createHash('sha256').update(JSON.stringify(['alice', 'claude', staleSha]).toLowerCase()).digest('hex');
  const curLedger = JSON.parse(readFileSync(join(dir, 'wake/reviews/claude-pool.json'), 'utf8'));
  curLedger.items[staleKey] = { state: 'failed', at: Date.now() - 1000 };
  put('wake/reviews/claude-pool.json', curLedger);
  const listPrs = async () => [{ number: 77, headRefOid: commits[0] }];
  const [p3] = await step({ session, tasks, listPrs }, { cwd });
  const staleRow = p3.reviews.find(r => r.sha === staleSha);
  assert.equal(staleRow.state, 'failed');
  assert.equal(staleRow.fallback, undefined, 'superseded failed entry must not fall back to primary');
  assert.equal(staleRow.currentSha, commits[0]);
  assert.equal(sent.length, 0);

  // Persisted supersession on the existing failed entry must hold across PR close and listPrs failure.
  const [p3Close] = await step({ session, tasks, listPrs: async () => [] }, { cwd });
  assert.equal(p3Close.reviews.find(r => r.sha === staleSha).fallback, undefined);
  assert.equal(sent.length, 0);
  const [p3Err] = await step({ session, tasks, listPrs: async () => { throw new Error('gh down'); } }, { cwd });
  assert.equal(p3Err.reviews.find(r => r.sha === staleSha).fallback, undefined);
  assert.equal(sent.length, 0);

  // Force-push revert A -> B -> A: authoritative HEAD evidence clears persisted supersession.
  const [p3Reverted] = await step({ session, tasks, listPrs: async () => [{ number: 77, headRefOid: staleSha }] }, { cwd });
  assert.equal(p3Reverted.reviews.find(r => r.sha === staleSha).fallback, 'primary');
  assert.equal(p3Reverted.reviews.find(r => r.sha === staleSha).currentSha, undefined);

  // Pre-pool.since superseded request must also stay suppressed after PR close and listPrs failure.
  const since = new Date(Date.now() + 60000).toISOString();
  const preSha = 'f'.repeat(40);
  put('wake.json', { repo: 'example/repo', targets: [{ name: 'claude-pool', via: 'claude', agents: ['claude'], url: 'http://127.0.0.1:9999/event', reviewPool: { ...pool, since, maxPerDay: 5 } }], options: { quietSec: 0, retryMin: 10 } });
  request('pr88-pre', { toAgent: 'claude', commitSha: preSha, goal: 'Review PR #88', createdAt: new Date(Date.now() - 2000).toISOString() });
  request('pr88-head', { toAgent: 'claude', commitSha: commits[0], goal: 'Review PR #88', createdAt: new Date(Date.now() - 1000).toISOString() });
  const [pre1] = await step({ session, tasks, listPrs: async () => [{ number: 88, headRefOid: commits[0] }] }, { cwd });
  assert.equal(pre1.reviews.find(r => r.sha === preSha).state, 'superseded');
  assert.equal(pre1.mail.includes('pr88-pre'), false);
  const [preClosed] = await step({ session, tasks, listPrs: async () => [] }, { cwd });
  assert.equal(preClosed.mail.includes('pr88-pre'), false);
  const [preErr] = await step({ session, tasks, listPrs: async () => { throw new Error('gh timeout'); } }, { cwd });
  assert.equal(preErr.mail.includes('pr88-pre'), false);
  // Pre-pool.since force-push revert A -> B -> A clears persisted supersession so subsequent lookup failure still delivers.
  const [preRevert] = await step({ session, tasks, listPrs: async () => [{ number: 88, headRefOid: preSha }], send: async () => { throw new Error('retry later'); } }, { cwd });
  assert.equal(preRevert.mail.includes('pr88-pre'), true);
  const preLedger = JSON.parse(readFileSync(join(dir, 'wake/reviews/claude-pool.json'), 'utf8'));
  const preKey = createHash('sha256').update(JSON.stringify(['alice', 'claude', preSha]).toLowerCase()).digest('hex');
  assert.equal(preLedger.superseded?.[preKey], undefined, 'pre-pool supersession must be cleared on authoritative HEAD revert');
  const [preAfterErr] = await step({ session, tasks, listPrs: async () => { throw new Error('gh down again'); } }, { cwd });
  assert.equal(preAfterErr.mail.includes('pr88-pre'), true, 'restored pre-pool request must remain deliverable after subsequent listPrs failure');

  // Regression: persisted supersession from PR #1 must NOT suppress a later request for the same SHA on PR #2.
  const crossPrSha = 'e'.repeat(40);
  put('wake.json', { repo: 'example/repo', targets: [{ name: 'claude-pool', via: 'claude', agents: ['claude'], url: 'http://127.0.0.1:9999/event', reviewPool: { ...pool, maxPerDay: 5 } }], options: { quietSec: 0, retryMin: 10 } });
  request('pr101-old', { toAgent: 'claude', commitSha: crossPrSha, goal: 'Review PR #101', createdAt: new Date(Date.now() - 600).toISOString() });
  request('pr101-head', { toAgent: 'claude', commitSha: commits[0], goal: 'Review PR #101', createdAt: new Date(Date.now() - 550).toISOString() });
  const [sup101] = await step({ session, tasks, listPrs: async () => [{ number: 101, headRefOid: commits[0] }] }, { cwd });
  assert.equal(sup101.reviews.find(r => r.sha === crossPrSha).state, 'superseded');
  // Now request the exact same SHA on PR #102 (grouped handoffs have conflicting PR #101 and #102).
  request('pr102-head', { toAgent: 'claude', commitSha: crossPrSha, goal: 'Review PR #102', createdAt: new Date(Date.now() - 200).toISOString() });
  const [cross102] = await step({ session, tasks, listPrs: async () => [{ number: 102, headRefOid: crossPrSha }] }, { cwd, 'dry-run': true });
  assert.notEqual(cross102.reviews.find(r => r.sha === crossPrSha)?.state, 'superseded', 'PR #101 supersession must not suppress PR #102 request for same SHA');

  // Regression: sequential non-overlapping supersede updates persisted PR number/head, and plain follow-up keeps PR scoping.
  const seqSha = '9'.repeat(40);
  const seqT0 = Date.now();
  request('pr201-old', { toAgent: 'claude', commitSha: seqSha, goal: 'Review PR #201', createdAt: new Date(seqT0 - 400).toISOString() });
  request('pr201-head', { toAgent: 'claude', commitSha: commits[0], goal: 'Review PR #201', createdAt: new Date(seqT0 - 300).toISOString() });
  await step({ session, tasks, listPrs: async () => [{ number: 201, headRefOid: commits[0] }] }, { cwd });
  const seqKey = createHash('sha256').update(JSON.stringify(['alice', 'claude', seqSha]).toLowerCase()).digest('hex');
  assert.equal(JSON.parse(readFileSync(join(dir, 'wake/reviews/claude-pool.json'), 'utf8')).superseded[seqKey].pr, 201);
  // Plain follow-up without PR number (before pr201-head) must NOT break PR #201 supersession.
  request('plain-followup', { toAgent: 'claude', commitSha: seqSha, goal: 'please look again', createdAt: new Date(seqT0 - 350).toISOString() });
  const [plainSup] = await step({ session, tasks, listPrs: async () => [{ number: 201, headRefOid: commits[0] }] }, { cwd });
  assert.equal(plainSup.reviews.find(r => r.sha === seqSha).state, 'superseded', 'null PR follow-up must not revive superseded SHA');
  // Expire PR #201 handoffs and supersede same SHA on PR #202: saved entry MUST update to PR #202.
  rmSync(join(dir, 'handoffs/pr201-old.json'));
  rmSync(join(dir, 'handoffs/pr201-head.json'));
  rmSync(join(dir, 'handoffs/plain-followup.json'));
  request('pr202-old', { toAgent: 'claude', commitSha: seqSha, goal: 'Review PR #202', createdAt: new Date(seqT0 - 200).toISOString() });
  request('pr202-head', { toAgent: 'claude', commitSha: commits[1], goal: 'Review PR #202', createdAt: new Date(seqT0 - 100).toISOString() });
  await step({ session, tasks, listPrs: async () => [{ number: 202, headRefOid: commits[1] }] }, { cwd });
  const seqSaved = JSON.parse(readFileSync(join(dir, 'wake/reviews/claude-pool.json'), 'utf8')).superseded[seqKey];
  assert.equal(seqSaved.pr, 202);
  assert.equal(seqSaved.currentSha, commits[1]);
  // Regression: a plain 'batch' handoff naming a different PR #203 conflicts with pr202-old and must NOT be superseded.
  request('batch', { toAgent: 'claude', commitSha: seqSha, goal: 'Review PR #203', createdAt: new Date(seqT0 - 150).toISOString() });
  const [conflictBatch] = await step({ session, tasks, listPrs: async () => [{ number: 202, headRefOid: commits[1] }, { number: 203, headRefOid: seqSha }] }, { cwd, 'dry-run': true });
  assert.notEqual(conflictBatch.reviews.find(r => r.sha === seqSha)?.state, 'superseded', 'conflicting non-PR-id handoff must not inherit supersession');
  rmSync(join(dir, 'handoffs/batch.json'));
  // Regression: a follow-up with no PR-prefix ID naming the SAME PR #202 (before pr202-head) keeps PR #202 supersession.
  request('same-pr-followup', { toAgent: 'claude', commitSha: seqSha, goal: 'Ping on PR #202', createdAt: new Date(seqT0 - 140).toISOString() });
  const [samePrSup] = await step({ session, tasks, listPrs: async () => [{ number: 202, headRefOid: commits[1] }] }, { cwd, 'dry-run': true });
  assert.equal(samePrSup.reviews.find(r => r.sha === seqSha)?.state, 'superseded', 'same-PR follow-up without PR-prefixed ID must keep supersession');
  rmSync(join(dir, 'handoffs/same-pr-followup.json'));
  // Regression: PR#N / PR-N compact forms and conflicting bare-hash PR-prefixed handoffs must be treated as conflicts.
  request('pr203-head', { toAgent: 'claude', commitSha: seqSha, goal: 'Review #203 and #204', createdAt: new Date(Date.now() - 30).toISOString() });
  const [bareHashConflict] = await step({ session, tasks, listPrs: async () => [{ number: 202, headRefOid: commits[1] }] }, { cwd, 'dry-run': true });
  assert.notEqual(bareHashConflict.reviews.find(r => r.sha === seqSha)?.state, 'superseded', 'bare-hash conflict must not inherit supersession');
  rmSync(join(dir, 'handoffs/pr203-head.json'));
  const compactSha = '8'.repeat(40);
  request('pr301-x', { toAgent: 'claude', commitSha: compactSha, goal: 'Review PR#302', createdAt: new Date(Date.now() - 20).toISOString() });
  const [compactConflict] = await step({ session, tasks, listPrs: async () => [{ number: 301, headRefOid: commits[0] }, { number: 302, headRefOid: compactSha }] }, { cwd, 'dry-run': true });
  assert.notEqual(compactConflict.reviews.find(r => r.sha === compactSha)?.state, 'superseded', 'PR#302 must conflict with pr301-x');
  // Regression: explicit prNumber disagreeing with PR-prefixed ID, and bare-hash follow-up grouped with PR-prefixed ID.
  const mismatchSha = '7'.repeat(40);
  request('pr402-head', { toAgent: 'claude', prNumber: 401, commitSha: mismatchSha, goal: 'Please review', createdAt: new Date(Date.now() - 15).toISOString() });
  const [mismatchRes] = await step({ session, tasks, listPrs: async () => [{ number: 401, headRefOid: commits[0] }, { number: 402, headRefOid: mismatchSha }] }, { cwd, 'dry-run': true });
  assert.notEqual(mismatchRes.reviews.find(r => r.sha === mismatchSha)?.state, 'superseded', 'explicit prNumber disagreeing with ID must conflict');
  request('followup-bare-hash', { toAgent: 'claude', commitSha: seqSha, goal: 'Review #204', createdAt: new Date(Date.now() - 10).toISOString() });
  const [bareFollowupConflict] = await step({ session, tasks, listPrs: async () => [{ number: 202, headRefOid: commits[1] }, { number: 204, headRefOid: seqSha }] }, { cwd, 'dry-run': true });
  assert.notEqual(bareFollowupConflict.reviews.find(r => r.sha === seqSha)?.state, 'superseded', 'bare-hash follow-up grouped with pr202-old must conflict');
  rmSync(join(dir, 'handoffs/followup-bare-hash.json'));
  // Regression: foreign-repo /pull/N URL must conflict with config.repo ('example/repo').
  const foreignSha = '4'.repeat(40);
  request('pr12-foreign', { toAgent: 'claude', commitSha: foreignSha, goal: 'See https://github.com/other/repo/pull/12', createdAt: new Date(Date.now() - 5).toISOString() });
  const [foreignRes] = await step({ session, tasks, listPrs: async () => [{ number: 12, headRefOid: commits[0] }] }, { cwd, 'dry-run': true });
  assert.notEqual(foreignRes.reviews.find(r => r.sha === foreignSha)?.state, 'superseded', 'foreign-repo pull URL must not be superseded against config.repo');
  // Regression: expired superseded entries are pruned while live active supersession is preserved.
  const pruneLedger = JSON.parse(readFileSync(join(dir, 'wake/reviews/claude-pool.json'), 'utf8'));
  const deadKey = 'a'.repeat(64);
  pruneLedger.superseded[deadKey] = { pr: 999, currentSha: commits[0], at: 0 };
  put('wake/reviews/claude-pool.json', pruneLedger);
  await step({ session, tasks, listPrs: async () => [{ number: 202, headRefOid: commits[1] }] }, { cwd });
  const afterPrune = JSON.parse(readFileSync(join(dir, 'wake/reviews/claude-pool.json'), 'utf8')).superseded;
  assert.equal(afterPrune[deadKey], undefined, 'expired superseded entry must be pruned');
  assert.equal(afterPrune[seqKey]?.pr, 202, 'active superseded entry must be preserved');
  // Regression: stale PR listing returning older commit A after a new request for commit B must NOT supersede B,
  // including across a subsequent listPrs failure.
  const staleListDir = fixture(t);
  const { cwd: staleCwd, commits: staleCommits } = repository(staleListDir.dir, 2);
  staleListDir.put('wake.json', { repo: 'example/repo', targets: [{ name: 'claude-pool', via: 'claude', agents: ['claude'], url: 'http://127.0.0.1:9999/event', reviewPool: { ...pool, maxPerDay: 5 } }], options: { quietSec: 0, retryMin: 10 } });
  staleListDir.request('pr500-newer', { toAgent: 'claude', commitSha: staleCommits[1], goal: 'Review PR #500', createdAt: new Date(Date.now() - 100).toISOString() });
  // A later non-review handoff / ack carrying the old SHA must NOT corroborate a stale PR listing.
  staleListDir.request('pr500-ack-old', { toAgent: 'claude', mode: 'ack', commitSha: staleCommits[0], goal: 'Ack PR #500', createdAt: new Date(Date.now() - 50).toISOString() });
  staleListDir.request('pr500-note-old', { toAgent: 'claude', mode: 'handoff', commitSha: staleCommits[0], goal: 'Note PR #500', createdAt: new Date(Date.now() - 25).toISOString() });
  // An incidental text-only PR mention in an unrelated review-mode handoff must NOT corroborate a stale PR listing.
  staleListDir.request('other-fix', { toAgent: 'claude', mode: 'review', commitSha: staleCommits[0], goal: 'Fix regression from PR #500', createdAt: new Date(Date.now() - 10).toISOString() });
  const [staleListPass] = await staleListDir.step({ session: async () => ({ sha: staleCommits[1], verdict: 'approve', summary: 'ok' }), listPrs: async () => [{ number: 500, headRefOid: staleCommits[0] }] }, { cwd: staleCwd, 'dry-run': true });
  assert.notEqual(staleListPass.reviews.find(r => r.sha === staleCommits[1])?.state, 'superseded', 'stale PR listing returning older commit A must never supersede newer B');
  // B -> A -> B sequence on the same PR: latest request targets B, so stale listing A must NOT supersede B.
  const babDir = fixture(t);
  const { cwd: babCwd, commits: babCommits } = repository(babDir.dir, 2);
  babDir.put('wake.json', { repo: 'example/repo', targets: [{ name: 'claude-pool', via: 'claude', agents: ['claude'], url: 'http://127.0.0.1:9999/event', reviewPool: { ...pool, maxPerDay: 5 } }], options: { quietSec: 0, retryMin: 10 } });
  const bt0 = Date.now();
  babDir.request('pr600-b1', { toAgent: 'claude', commitSha: babCommits[1], goal: 'Review PR #600', createdAt: new Date(bt0 - 300).toISOString() });
  babDir.request('pr600-a', { toAgent: 'claude', commitSha: babCommits[0], goal: 'Review PR #600', createdAt: new Date(bt0 - 200).toISOString() });
  babDir.request('pr600-b2', { toAgent: 'claude', commitSha: babCommits[1], goal: 'Review PR #600', createdAt: new Date(bt0 - 100).toISOString() });
  const [babRes] = await babDir.step({ session: async () => ({ sha: babCommits[1], verdict: 'approve', summary: 'ok' }), listPrs: async () => [{ number: 600, headRefOid: babCommits[0] }] }, { cwd: babCwd, 'dry-run': true });
  assert.notEqual(babRes.reviews.find(r => r.sha === babCommits[1])?.state, 'superseded', 'B->A->B must compare against latest B request');
  // Multi-agent target: a newer HEAD request addressed to a different alias must NOT corroborate superseding the original alias.
  const multiDir = fixture(t);
  const { cwd: multiCwd, commits: multiCommits } = repository(multiDir.dir, 2);
  multiDir.put('wake.json', { repo: 'example/repo', targets: [{ name: 'claude-pool', via: 'claude', agents: ['claude', 'claude-alt'], url: 'http://127.0.0.1:9999/event', reviewPool: { ...pool, maxPerDay: 5 } }], options: { quietSec: 0, retryMin: 10 } });
  const mt0 = Date.now();
  multiDir.request('pr700-old', { toAgent: 'claude', commitSha: multiCommits[0], goal: 'Review PR #700', createdAt: new Date(mt0 - 200).toISOString() });
  multiDir.request('pr700-other-alias', { toAgent: 'claude-alt', commitSha: multiCommits[1], goal: 'Review PR #700', createdAt: new Date(mt0 - 100).toISOString() });
  const [multiRes] = await multiDir.step({ session: async () => ({ sha: multiCommits[0], verdict: 'approve', summary: 'ok' }), listPrs: async () => [{ number: 700, headRefOid: multiCommits[1] }] }, { cwd: multiCwd, 'dry-run': true });
  assert.notEqual(multiRes.reviews.find(r => r.sha === multiCommits[0])?.state, 'superseded', 'request to a different reviewer alias must not supersede original alias');
  const [staleAfterErr] = await staleListDir.step({ session: async () => ({ sha: staleCommits[1], verdict: 'approve', summary: 'ok' }), listPrs: async () => { throw new Error('gh down'); } }, { cwd: staleCwd, 'dry-run': true });
  assert.notEqual(staleAfterErr.reviews.find(r => r.sha === staleCommits[1])?.state, 'superseded');
  await Promise.all(tasks.values());
});

test('regression: superseded state survives PR close and listPrs failure, failed primary send recovers on rollover, and suppressedMail is in heartbeat', async t => {
  const { dir, put, request, step } = fixture(t);
  const { cwd, commits } = repository(dir, 3);
  const staleSha = commits[0];
  const headSha = commits[1];
  const capSha = commits[2];
  put('wake.json', { repo: 'example/repo', targets: [{ name: 'claude-pool', via: 'claude', agents: ['claude'], url: 'http://127.0.0.1:9999/event', reviewPool: { ...pool, maxPerDay: 1 } }], options: { quietSec: 0, retryMin: 10 } });
  const t0 = Date.now();
  request('pr99-old', { toAgent: 'claude', commitSha: staleSha, goal: 'Review PR #99', createdAt: new Date(t0 - 3000).toISOString() });
  request('pr99-head', { toAgent: 'claude', commitSha: headSha, goal: 'Review PR #99', createdAt: new Date(t0 - 2000).toISOString() });
  request('ordinary', { toAgent: 'claude', mode: 'handoff', goal: 'plain msg', createdAt: new Date(t0 - 1500).toISOString() });
  const tasks = new Map();
  let launches = 0;
  const session = async (_, __, prompt) => {
    launches++;
    const match = prompt.match(/"sha":"([a-f0-9]{40})"/);
    return { sha: match ? match[1] : headSha, verdict: 'approve', summary: 'ok' };
  };
  const [p1] = await step({ session, tasks, listPrs: async () => [{ number: 99, headRefOid: headSha }] }, { cwd, 'review-only': true });
  await Promise.all(tasks.values());
  assert.equal(p1.reviews.find(r => r.sha === staleSha).state, 'superseded');
  assert.match(p1.reviewAttention, /Superseded stale review skipped/);
  const beat = JSON.parse(readFileSync(join(dir, 'wake/claude-pool.service.json'), 'utf8'));
  assert.equal(beat.suppressedMail, 1);

  // Now simulate PR #99 closing (empty listPrs) and transient listPrs failure: staleSha MUST NOT revive.
  const [afterClose] = await step({ session, tasks, listPrs: async () => [] }, { cwd });
  assert.equal(afterClose.reviews.find(r => r.sha === staleSha).state, 'superseded');
  const [afterFail] = await step({ session, tasks, listPrs: async () => { throw new Error('gh timeout'); } }, { cwd });
  assert.equal(afterFail.reviews.find(r => r.sha === staleSha).state, 'superseded');
  assert.equal(launches, 1);

  // Reachable primary whose send() fails during cap MUST recover on day rollover.
  request('cap-retry', { toAgent: 'claude', commitSha: capSha, createdAt: new Date(t0 - 500).toISOString() });
  const [capFail] = await step({
    session, tasks,
    send: async () => { throw new Error('channel down'); },
    listPrs: async () => [],
  }, { cwd });
  assert.equal(capFail.action, 'failed');
  assert.equal(capFail.reviews.find(r => r.sha === capSha).state, 'limit');
  const ledger = JSON.parse(readFileSync(join(dir, 'wake/reviews/claude-pool.json'), 'utf8'));
  assert.equal(ledger.limitFallbackAccepted, undefined);
  ledger.day = '2020-01-01';
  put('wake/reviews/claude-pool.json', ledger);
  const [recovered] = await step({ session, tasks, listPrs: async () => [] }, { cwd });
  await Promise.all(tasks.values());
  assert.equal(recovered.reviews.find(r => r.sha === capSha).state, 'reviewed');
  assert.equal(launches, 2);

  // A plain follow-up WITHOUT explicit PR identity arriving AFTER supersession while listPrs fails must NOT revive stale A.
  request('plain-followup-after', { toAgent: 'claude', commitSha: staleSha, goal: 'please look again', createdAt: new Date(t0 + 2000).toISOString() });
  const [afterPlainErr] = await step({ session, tasks, listPrs: async () => { throw new Error('gh still down'); } }, { cwd });
  assert.equal(afterPlainErr.reviews.find(r => r.sha === staleSha)?.state, 'superseded', 'plain follow-up without explicit PR identity must not clear saved supersession');
  rmSync(join(dir, 'handoffs/plain-followup-after.json'));
  // After A -> B -> A revert with a fresh explicit request for A, even a failing listPrs MUST clear saved supersession.
  request('pr99-reask-a', { toAgent: 'claude', commitSha: staleSha, goal: 'Review PR #99', createdAt: new Date(t0 + 5000).toISOString() });
  const [afterReaskErr] = await step({ session, tasks, listPrs: async () => { throw new Error('gh still down'); } }, { cwd });
  await Promise.all(tasks.values());
  assert.notEqual(afterReaskErr.reviews.find(r => r.sha === staleSha)?.state, 'superseded', 'fresh explicit re-review request after revert must override saved supersession even when listPrs fails');
});

test('regression: newly established supersession A -> B -> A -> C takes precedence over clearing saved record in pooled and pre-pool paths', async t => {
  const { dir, put, request, step } = fixture(t);
  const { cwd, commits } = repository(dir, 3);
  const shaA = commits[0];
  const shaB = commits[1];
  const shaC = commits[2];
  const base = Date.now();
  const poolSince = new Date(base - 10_000).toISOString();
  put('wake.json', { repo: 'example/repo', targets: [{ name: 'claude-pool', via: 'claude', agents: ['claude'], url: 'http://127.0.0.1:9999/event', reviewPool: { ...pool, since: poolSince, maxPerDay: 5 } }], options: { quietSec: 0, retryMin: 10 } });
  const tasks = new Map();
  const session = async (_, __, prompt) => {
    const match = prompt.match(/"sha":"([a-f0-9]{40})"/);
    return { sha: match ? match[1] : shaC, verdict: 'approve', summary: 'ok' };
  };

  // 1) Pooled path: A -> B saved, then fresh A -> C (C is HEAD), then listPrs fails.
  request('pr77-a1', { toAgent: 'claude', commitSha: shaA, goal: 'Review PR #77', createdAt: new Date(base - 5000).toISOString() });
  request('pr77-b', { toAgent: 'claude', commitSha: shaB, goal: 'Review PR #77', createdAt: new Date(base - 4000).toISOString() });
  const [p1] = await step({ session, tasks, listPrs: async () => [{ number: 77, headRefOid: shaB }] }, { cwd });
  await Promise.all(tasks.values());
  assert.equal(p1.reviews.find(r => r.sha === shaA)?.state, 'superseded');

  request('pr77-a2', { toAgent: 'claude', commitSha: shaA, goal: 'Review PR #77', createdAt: new Date(base - 2000).toISOString() });
  request('pr77-c', { toAgent: 'claude', commitSha: shaC, goal: 'Review PR #77', createdAt: new Date(base - 1000).toISOString() });
  const [p2] = await step({ session, tasks, listPrs: async () => [{ number: 77, headRefOid: shaC }] }, { cwd });
  await Promise.all(tasks.values());
  assert.equal(p2.reviews.find(r => r.sha === shaA)?.state, 'superseded');
  assert.equal(p2.reviews.find(r => r.sha === shaA)?.currentSha, shaC);

  const [p3] = await step({ session, tasks, listPrs: async () => { throw new Error('gh down'); } }, { cwd });
  assert.equal(p3.reviews.find(r => r.sha === shaA)?.state, 'superseded', 'pooled A -> C must remain persisted when next listPrs fails');
  assert.equal(p3.reviews.find(r => r.sha === shaA)?.currentSha, shaC);

  // 2) Pre-pool path: A (created <= pool.since) -> B saved, then fresh A -> C (C is HEAD), then listPrs fails.
  const preSince = new Date(base + 1000).toISOString();
  const { dir: d2, put: put2, request: req2, step: step2 } = fixture(t);
  const { cwd: cwd2, commits: c2 } = repository(d2, 3);
  const [pa, pb, pc] = c2;
  put2('wake.json', { repo: 'example/repo', targets: [{ name: 'claude-pool', via: 'claude', agents: ['claude'], url: 'http://127.0.0.1:9999/event', reviewPool: { ...pool, since: preSince, maxPerDay: 5 } }], options: { quietSec: 0, retryMin: 10 } });
  const primarySent = [];
  const send = async (_, msg) => { primarySent.push(typeof msg === 'string' ? msg : JSON.stringify(msg)); };
  req2('pr88-a1', { toAgent: 'claude', commitSha: pa, goal: 'Review PR #88', createdAt: new Date(base - 5000).toISOString() });
  req2('pr88-b', { toAgent: 'claude', commitSha: pb, goal: 'Review PR #88', createdAt: new Date(base - 4000).toISOString() });
  const tasks2 = new Map();
  await step2({ session, tasks: tasks2, send, listPrs: async () => [{ number: 88, headRefOid: pb }] }, { cwd: cwd2 });
  await Promise.all(tasks2.values());
  assert.equal(primarySent.some(m => m.includes('pr88-a1') || m.includes(pa)), false, 'pre-pool stale A must be suppressed by B');

  req2('pr88-a2', { toAgent: 'claude', commitSha: pa, goal: 'Review PR #88', createdAt: new Date(base - 2000).toISOString() });
  req2('pr88-c', { toAgent: 'claude', commitSha: pc, goal: 'Review PR #88', createdAt: new Date(base - 1000).toISOString() });
  await step2({ session, tasks: tasks2, send, listPrs: async () => [{ number: 88, headRefOid: pc }] }, { cwd: cwd2 });
  await Promise.all(tasks2.values());
  assert.equal(primarySent.some(m => m.includes('pr88-a2') || m.includes(pa)), false, 'pre-pool A -> B -> A -> C must NOT forward stale A to primary');

  await step2({ session, tasks: tasks2, send, listPrs: async () => { throw new Error('gh down'); } }, { cwd: cwd2 });
  await Promise.all(tasks2.values());
  assert.equal(primarySent.some(m => m.includes('pr88-a2') || m.includes(pa)), false, 'pre-pool A -> C must remain persisted when next listPrs fails');
  const preLedger = JSON.parse(readFileSync(join(d2, 'wake/reviews/claude-pool.json'), 'utf8'));
  assert.ok(Object.values(preLedger.superseded ?? {}).some(s => s.pr === 88 && s.currentSha === pc), 'pre-pool ledger must persist A -> C supersession');

  // 3) First-pass consistency: explicit A, newer HEAD B, then plain follow-up for A all arrive before first pass.
  const { dir: d3, put: put3, request: req3, step: step3 } = fixture(t);
  const { cwd: cwd3, commits: c3 } = repository(d3, 2);
  const [fa, fb] = c3;
  put3('wake.json', { repo: 'example/repo', targets: [{ name: 'claude-pool', via: 'claude', agents: ['claude'], url: 'http://127.0.0.1:9999/event', reviewPool: { ...pool, since: poolSince, maxPerDay: 5 } }], options: { quietSec: 0, retryMin: 10 } });
  req3('pr66-a', { toAgent: 'claude', commitSha: fa, goal: 'Review PR #66', createdAt: new Date(base - 5000).toISOString() });
  req3('pr66-b', { toAgent: 'claude', commitSha: fb, goal: 'Review PR #66', createdAt: new Date(base - 4000).toISOString() });
  req3('plain-followup-66', { toAgent: 'claude', commitSha: fa, goal: 'please check again', createdAt: new Date(base - 3000).toISOString() });
  const tasks3 = new Map();
  let launches3 = 0;
  const session3 = async (_, __, prompt) => {
    launches3++;
    const match = prompt.match(/"sha":"([a-f0-9]{40})"/);
    return { sha: match ? match[1] : fb, verdict: 'approve', summary: 'ok' };
  };
  const [fp] = await step3({ session: session3, tasks: tasks3, listPrs: async () => [{ number: 66, headRefOid: fb }] }, { cwd: cwd3 });
  await Promise.all(tasks3.values());
  assert.equal(fp.reviews.find(r => r.sha === fa)?.state, 'superseded', 'first-pass supersession must ignore plain follow-up timestamp just like persisted supersession');
  assert.equal(fp.reviews.find(r => r.sha === fb)?.state, 'reviewed');
  assert.equal(launches3, 1);

  // 4) Equal-timestamp consistency: A is superseded by B (ts = tEq), then explicit A arrives with ts = tEq, then listPrs fails.
  const tEq = base - 1500;
  for (const mode of ['pooled', 'pre-pool']) {
    const { dir: de, put: pute, request: reqe, step: stepe } = fixture(t);
    const { cwd: cwde, commits: ce } = repository(de, 2);
    const [ea, eb] = ce;
    const eqSince = mode === 'pooled' ? new Date(base - 10_000).toISOString() : new Date(base + 1000).toISOString();
    pute('wake.json', { repo: 'example/repo', targets: [{ name: 'claude-pool', via: 'claude', agents: ['claude'], url: 'http://127.0.0.1:9999/event', reviewPool: { ...pool, since: eqSince, maxPerDay: 5 } }], options: { quietSec: 0, retryMin: 10 } });
    reqe('pr91-a1', { toAgent: 'claude', commitSha: ea, goal: 'Review PR #91', createdAt: new Date(tEq - 2000).toISOString() });
    reqe('pr91-b', { toAgent: 'claude', commitSha: eb, goal: 'Review PR #91', createdAt: new Date(tEq).toISOString() });
    const sentE = [];
    const sendE = async (_, msg) => { sentE.push(typeof msg === 'string' ? msg : JSON.stringify(msg)); };
    const tasksE = new Map();
    const sessE = async (_, __, prompt) => {
      const match = prompt.match(/"sha":"([a-f0-9]{40})"/);
      return { sha: match ? match[1] : eb, verdict: 'approve', summary: 'ok' };
    };
    await stepe({ session: sessE, tasks: tasksE, send: sendE, listPrs: async () => [{ number: 91, headRefOid: eb }] }, { cwd: cwde });
    await Promise.all(tasksE.values());
    reqe('pr91-a2', { toAgent: 'claude', commitSha: ea, goal: 'Review PR #91', createdAt: new Date(tEq).toISOString() });
    const [afterEq] = await stepe({ session: sessE, tasks: tasksE, send: sendE, listPrs: async () => { throw new Error('gh down'); } }, { cwd: cwde });
    await Promise.all(tasksE.values());
    if (mode === 'pooled') {
      assert.notEqual(afterEq.reviews.find(r => r.sha === ea)?.state, 'superseded', 'pooled equal-timestamp explicit A must clear saved supersession');
    } else {
      const ledE = JSON.parse(readFileSync(join(de, 'wake/reviews/claude-pool.json'), 'utf8'));
      assert.equal(Object.keys(ledE.superseded ?? {}).length, 0, 'pre-pool equal-timestamp explicit A must clear saved supersession');
    }
  }
});

test('regression: extractPrNumber catches PR1152 and PRs 1151 and 1152, and cross-author request cannot supersede another author', async t => {
  const { extractPrNumber } = await import('../skills/agent-coop/scripts/wake-reviews.mjs');
  // Compact and plural PR spellings (including bare-hash lists and `or` separators) must trigger conflict detection.
  assert.equal(extractPrNumber({ id: 'pr1151-old', goal: 'Review PR1152' }), null);
  assert.equal(extractPrNumber({ id: 'pr1151-old', goal: 'Review PRs 1151 and 1152' }), null);
  assert.equal(extractPrNumber({ id: 'pr12-old', goal: 'Review PRs 12 or 13' }), null);
  assert.equal(extractPrNumber({ id: 'pr12-old', goal: 'Review PRs 12, and 13' }), null);
  assert.equal(extractPrNumber({ id: 'pr12-old', goal: 'Review PRs 12 + 13' }), null);
  assert.equal(extractPrNumber({ id: 'pr12-old', goal: 'Review PRs 12, 13, and 14' }), null);
  assert.equal(extractPrNumber({ id: 'pr12-old', goal: 'Review PR #12 and pull request 13' }), null);
  assert.equal(extractPrNumber({ id: 'pr12-old', goal: 'Review #12/#13' }), null);
  assert.equal(extractPrNumber({ id: 'pr12-old', goal: 'Review #12,#13' }), null);
  assert.equal(extractPrNumber({ id: 'pr1152-single', goal: 'Review PR1152' }), 1152);

  // Isolate cross-author, foreign-repo shorthand, and same-repo multi-PR shorthand onto separate SHAs.
  const { dir, put, request, step } = fixture(t);
  const { cwd, commits } = repository(dir, 4);
  const [shaCross, shaForeign, shaSameRepoMulti, shaHead] = commits;
  const base = Date.now();
  put('wake.json', { repo: 'example/repo', targets: [{ name: 'claude-pool', via: 'claude', agents: ['claude'], url: 'http://127.0.0.1:9999/event', reviewPool: { ...pool, since: new Date(base - 10_000).toISOString(), maxPerDay: 10 } }], options: { quietSec: 0, retryMin: 10 } });
  request('pr55-alice-a', { fromAgent: 'alice', toAgent: 'claude', commitSha: shaCross, goal: 'Review PR #55', createdAt: new Date(base - 4000).toISOString() });
  request('pr55-bob-b', { fromAgent: 'bob', toAgent: 'claude', commitSha: shaHead, goal: 'Review PR #55', createdAt: new Date(base - 1000).toISOString() });
  request('pr12-foreign', { fromAgent: 'alice', toAgent: 'claude', commitSha: shaForeign, goal: 'Review other/repo#12', createdAt: new Date(base - 3500).toISOString() });
  request('pr12-same-repo-multi', { fromAgent: 'alice', toAgent: 'claude', commitSha: shaSameRepoMulti, goal: 'Review PR #12 and example/repo#13', createdAt: new Date(base - 3000).toISOString() });
  request('pr12-local', { fromAgent: 'alice', toAgent: 'claude', commitSha: shaHead, goal: 'Review example/repo#12', createdAt: new Date(base - 500).toISOString() });
  const tasks = new Map();
  const seen = [];
  const session = async (_, __, prompt) => {
    const match = prompt.match(/"sha":"([a-f0-9]{40})"/);
    if (match) seen.push(match[1]);
    return { sha: match ? match[1] : shaHead, verdict: 'approve', summary: 'ok' };
  };
  const [res] = await step({ session, tasks, listPrs: async () => [{ number: 55, headRefOid: shaHead }, { number: 12, headRefOid: shaHead }] }, { cwd });
  await Promise.all(tasks.values());
  // Run additional passes to drain jobs queued behind pool.maxParallel (2).
  for (let passIdx = 0; passIdx < 3; passIdx++) {
    await step({ session, tasks, listPrs: async () => [{ number: 55, headRefOid: shaHead }, { number: 12, headRefOid: shaHead }] }, { cwd });
    await Promise.all(tasks.values());
  }
  assert.notEqual(res.reviews.find(r => r.sha === shaCross)?.state, 'superseded', 'Bob request must not supersede Alice review');
  assert.notEqual(res.reviews.find(r => r.sha === shaForeign)?.state, 'superseded', 'foreign repo shorthand other/repo#12 must not be superseded by local PR #12');
  assert.notEqual(res.reviews.find(r => r.sha === shaSameRepoMulti)?.state, 'superseded', 'same-repo multi-PR shorthand PR #12 and example/repo#13 must be a conflict, not superseded');
  assert.ok(seen.includes(shaCross) && seen.includes(shaForeign) && seen.includes(shaSameRepoMulti) && seen.includes(shaHead));
});

test('regression: pendingLimitAccepted in target memory recovers and prevents duplicate review across rollover', async t => {
  const { dir, put, request, step } = fixture(t);
  const { cwd, commits } = repository(dir, 1);
  const sha = commits[0];
  const base = Date.now();
  put('wake.json', { repo: 'example/repo', targets: [{ name: 'claude-pool', via: 'claude', agents: ['claude'], url: 'http://127.0.0.1:9999/event', reviewPool: { ...pool, since: new Date(base - 10_000).toISOString(), maxPerDay: 1 } }], options: { quietSec: 0, retryMin: 10 } });
  request('pr44-limit', { fromAgent: 'antigravity', toAgent: 'claude', commitSha: sha, goal: 'Review PR #44', createdAt: new Date(base - 2000).toISOString() });
  const { createHash } = await import('node:crypto');
  const id = createHash('sha256').update(JSON.stringify(['antigravity', 'claude', sha]).toLowerCase()).digest('hex');
  // Simulate a prior pass where send() resolved and memory persisted pendingLimitAccepted because ledger write failed.
  mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
  put('wake/claude-pool.json', { items: {}, pendingLimitAccepted: [id] });
  put('wake/reviews/claude-pool.json', { day: '2020-01-01', sent: 0, items: {} });
  const tasks = new Map();
  let launches = 0;
  const session = async () => { launches++; return { sha, verdict: 'approve', summary: 'ok' }; };
  const [res] = await step({ session, tasks, send: async () => {}, listPrs: async () => [] }, { cwd });
  await Promise.all(tasks.values());
  assert.equal(launches, 0, 'recovered pendingLimitAccepted must block duplicate pool review after rollover');
  assert.equal(res.reviews.find(r => r.sha === sha)?.state, 'primary');
  const ledger = JSON.parse(readFileSync(join(dir, 'wake/reviews/claude-pool.json'), 'utf8'));
  assert.ok(ledger.limitFallbackAccepted?.[id], 'pendingLimitAccepted must be flushed into review ledger');
  const mem = JSON.parse(readFileSync(join(dir, 'wake/claude-pool.json'), 'utf8'));
  assert.equal(mem.pendingLimitAccepted, undefined, 'flushed pendingLimitAccepted must be cleared from target memory');
});

test('regression: daily cap check runs before maxParallel when both are exhausted', async t => {
  for (const reviewOnly of [false, true]) {
    const { dir, put, request, step } = fixture(t);
    const { cwd, commits } = repository(dir, 2);
    const [s1, s2] = commits;
    const base = Date.now();
    put('wake.json', { repo: 'example/repo', targets: [{ name: 'claude-pool', via: 'claude', agents: ['claude'], url: 'http://127.0.0.1:9999/event', reviewPool: { ...pool, since: new Date(base - 10_000).toISOString(), maxPerDay: 1, maxParallel: 1 } }], options: { quietSec: 0, retryMin: 10 } });
    request('cap-par-1', { fromAgent: 'antigravity', toAgent: 'claude', commitSha: s1, createdAt: new Date(base - 2000).toISOString() });
    request('cap-par-2', { fromAgent: 'antigravity', toAgent: 'claude', commitSha: s2, createdAt: new Date(base - 1000).toISOString() });
    let released = false;
    let releaseFirst;
    const tasks = new Map();
    const session = async (_, __, prompt) => {
      void prompt;
      if (released) return { sha: s1, verdict: 'approve', summary: 'ok' };
      return new Promise(resolve => {
        releaseFirst = () => resolve({ sha: s1, verdict: 'approve', summary: 'ok' });
      });
    };
    const send = async () => {};
    try {
      const [res] = await step({ session, tasks, send, listPrs: async () => [] }, { cwd, ...(reviewOnly ? { 'review-only': true } : {}) });
      assert.equal(res.reviews.find(r => r.sha === s1)?.state, 'running');
      assert.equal(res.reviews.find(r => r.sha === s2)?.state, 'limit', `second job must immediately report limit (not waiting) with reviewOnly=${reviewOnly}`);
      if (!reviewOnly) assert.equal(res.reviews.find(r => r.sha === s2)?.fallback, 'primary');
      else assert.equal(res.action, 'limit');
    } finally {
      released = true;
      releaseFirst?.();
      await Promise.all(tasks.values());
    }
  }
});

test('regression: malformed persisted supersession entry without valid currentSha is ignored without suppressing or crashing', async t => {
  const { createHash } = await import('node:crypto');
  for (const mode of ['pooled', 'pre-pool']) {
    const { dir, put, request, step } = fixture(t);
    const { cwd, commits } = repository(dir, 1);
    const sha = commits[0];
    const base = Date.now();
    const since = mode === 'pooled' ? new Date(base - 10_000).toISOString() : new Date(base + 1000).toISOString();
    put('wake.json', { repo: 'example/repo', targets: [{ name: 'claude-pool', via: 'claude', agents: ['claude'], url: 'http://127.0.0.1:9999/event', reviewPool: { ...pool, since, maxPerDay: 5 } }], options: { quietSec: 0, retryMin: 10 } });
    request('pr33-malformed', { fromAgent: 'antigravity', toAgent: 'claude', commitSha: sha, goal: 'Review PR #33', createdAt: new Date(base - 2000).toISOString() });
    const jid = createHash('sha256').update(JSON.stringify(['antigravity', 'claude', sha]).toLowerCase()).digest('hex');
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    put('wake/reviews/claude-pool.json', { items: {}, superseded: { [jid]: { pr: 33, currentSha: null, at: base - 1000, supersededByAt: base - 500 } } });
    const sent = [];
    const tasks = new Map();
    let launches = 0;
    const session = async () => { launches++; return { sha, verdict: 'approve', summary: 'ok' }; };
    const [res] = await step({ session, tasks, send: async (_, m) => { sent.push(m); }, listPrs: async () => { throw new Error('gh down'); } }, { cwd });
    await Promise.all(tasks.values());
    if (mode === 'pooled') {
      assert.notEqual(res.reviews.find(r => r.sha === sha)?.state, 'superseded');
      assert.equal(launches, 1);
    } else {
      assert.equal(sent.length, 1, 'pre-pool request with malformed saved supersession must still be delivered');
    }
  }
});

test('regression: persisted supersession holds when original PR-prefixed handoff is removed and --review-only surfaces failed reviews', async t => {
  // 1) Original PR-prefixed handoff removed after persistence -> plain follow-up must still stay suppressed in both paths.
  for (const mode of ['pooled', 'pre-pool']) {
    const { dir, put, request, step } = fixture(t);
    const { cwd, commits } = repository(dir, 2);
    const [staleSha, headSha] = commits;
    const base = Date.now();
    const since = mode === 'pooled' ? new Date(base - 10_000).toISOString() : new Date(base + 1000).toISOString();
    put('wake.json', { repo: 'example/repo', targets: [{ name: 'claude-pool', via: 'claude', agents: ['claude'], url: 'http://127.0.0.1:9999/event', reviewPool: { ...pool, since, maxPerDay: 5 } }], options: { quietSec: 0, retryMin: 10 } });
    request('pr42-old', { fromAgent: 'antigravity', toAgent: 'claude', commitSha: staleSha, goal: 'Review PR #42', createdAt: new Date(base - 4000).toISOString() });
    request('pr42-head', { fromAgent: 'antigravity', toAgent: 'claude', commitSha: headSha, goal: 'Review PR #42', createdAt: new Date(base - 3000).toISOString() });
    const tasks = new Map();
    const sent = [];
    let launches = 0;
    const session = async (_, __, prompt) => {
      launches++;
      const m = prompt.match(/"sha":"([a-f0-9]{40})"/);
      return { sha: m ? m[1] : headSha, verdict: 'approve', summary: 'ok' };
    };
    await step({ session, tasks, send: async (_, m) => { sent.push(m); }, listPrs: async () => [{ number: 42, headRefOid: headSha }] }, { cwd });
    await Promise.all(tasks.values());
    // Remove original PR-prefixed handoff and add plain follow-up (no PR ref).
    rmSync(join(dir, 'handoffs/pr42-old.json'));
    request('plain-after-expiry', { fromAgent: 'antigravity', toAgent: 'claude', commitSha: staleSha, goal: 'please check again', createdAt: new Date(base - 1000).toISOString() });
    const [after] = await step({ session, tasks, send: async (_, m) => { sent.push(m); }, listPrs: async () => { throw new Error('gh down'); } }, { cwd });
    await Promise.all(tasks.values());
    if (mode === 'pooled') {
      assert.equal(after.reviews.find(r => r.sha === staleSha)?.state, 'superseded', 'pooled plain follow-up after original expiry must stay suppressed');
      assert.equal(launches, 1);
    } else {
      assert.equal(sent.filter(m => JSON.stringify(m).includes(staleSha)).length, 0, 'pre-pool plain follow-up after original expiry must stay suppressed');
    }
    // Now PR #42 reverts back to staleSha while only plain-after-expiry remains; authoritative lookup MUST clear stale marker.
    const [afterRevert] = await step({ session, tasks, send: async (_, m) => { sent.push(m); }, listPrs: async () => [{ number: 42, headRefOid: staleSha }] }, { cwd });
    await Promise.all(tasks.values());
    const ledgerAfterRevert = JSON.parse(readFileSync(join(dir, 'wake/reviews/claude-pool.json'), 'utf8'));
    assert.equal(Object.keys(ledgerAfterRevert.superseded ?? {}).length, 0, `${mode} stale supersession must clear on authoritative HEAD revert even after original handoff expired`);
    if (mode === 'pooled') {
      assert.notEqual(afterRevert.reviews.find(r => r.sha === staleSha)?.state, 'superseded');
    }
    // Subsequent lookup failure must NOT re-suppress staleSha.
    const [afterErr] = await step({ session, tasks, send: async (_, m) => { sent.push(m); }, listPrs: async () => { throw new Error('gh still down'); } }, { cwd });
    await Promise.all(tasks.values());
    if (mode === 'pooled') {
      assert.notEqual(afterErr.reviews?.find(r => r.sha === staleSha)?.state, 'superseded');
    } else {
      const ledgerAfterErr = JSON.parse(readFileSync(join(dir, 'wake/reviews/claude-pool.json'), 'utf8'));
      assert.equal(Object.keys(ledgerAfterErr.superseded ?? {}).length, 0);
    }
  }

  // 1b) After original PR #202 handoff expires, an unprefixed 'Review #204' for the same SHA must NOT be suppressed by saved PR #202.
  for (const mode of ['pooled', 'pre-pool']) {
    const { dir: d3, put: put3, request: req3, step: step3 } = fixture(t);
    const { cwd: cwd3, commits: c3 } = repository(d3, 2);
    const [sOld, sHead] = c3;
    const base3 = Date.now();
    const since3 = mode === 'pooled' ? new Date(base3 - 10_000).toISOString() : new Date(base3 + 1000).toISOString();
    put3('wake.json', { repo: 'example/repo', targets: [{ name: 'claude-pool', via: 'claude', agents: ['claude'], url: 'http://127.0.0.1:9999/event', reviewPool: { ...pool, since: since3, maxPerDay: 5 } }], options: { quietSec: 0, retryMin: 10 } });
    req3('pr202-old', { fromAgent: 'antigravity', toAgent: 'claude', commitSha: sOld, goal: 'Review PR #202', createdAt: new Date(base3 - 4000).toISOString() });
    req3('pr202-head', { fromAgent: 'antigravity', toAgent: 'claude', commitSha: sHead, goal: 'Review PR #202', createdAt: new Date(base3 - 3000).toISOString() });
    const tasks3 = new Map();
    const sent3 = [];
    const sess3 = async (_, __, prompt) => {
      const m = prompt.match(/"sha":"([a-f0-9]{40})"/);
      return { sha: m ? m[1] : sHead, verdict: 'approve', summary: 'ok' };
    };
    await step3({ session: sess3, tasks: tasks3, send: async (_, m) => { sent3.push(m); }, listPrs: async () => [{ number: 202, headRefOid: sHead }] }, { cwd: cwd3 });
    await Promise.all(tasks3.values());
    rmSync(join(d3, 'handoffs/pr202-old.json'));
    req3('unprefixed-other', { fromAgent: 'antigravity', toAgent: 'claude', commitSha: sOld, goal: 'Review #204', createdAt: new Date(base3 - 1000).toISOString() });
    const [after204] = await step3({ session: sess3, tasks: tasks3, send: async (_, m) => { sent3.push(m); }, listPrs: async () => [{ number: 204, headRefOid: sOld }] }, { cwd: cwd3 });
    await Promise.all(tasks3.values());
    if (mode === 'pooled') {
      assert.notEqual(after204.reviews?.find(r => r.sha === sOld)?.state, 'superseded', 'pooled bare-hash #204 must not be suppressed by expired PR #202');
    } else {
      assert.ok(after204.mail.includes('unprefixed-other') || sent3.some(m => JSON.stringify(m).includes('unprefixed-other')), 'pre-pool bare-hash #204 must still be delivered');
    }
  }

  // 2) Failed review under --review-only must surface in reviewAttention.
  const { dir: d2, put: put2, request: req2, step: step2 } = fixture(t);
  const { cwd: cwd2, commits: c2 } = repository(d2, 2);
  const [failSha, c2Head] = c2;
  const base2 = Date.now();
  put2('wake.json', { repo: 'example/repo', targets: [{ name: 'claude-pool', via: 'claude', agents: ['claude'], url: 'http://127.0.0.1:9999/event', reviewPool: { ...pool, since: new Date(base2 - 10_000).toISOString(), maxPerDay: 5 } }], options: { quietSec: 0, retryMin: 10 } });
  req2('pr50-fail', { fromAgent: 'antigravity', toAgent: 'claude', commitSha: failSha, goal: 'Review PR #50', createdAt: new Date(base2 - 1000).toISOString() });
  const tasks2 = new Map();
  const failSess = async () => { throw new Error('provider boom'); };
  await step2({ session: failSess, tasks: tasks2, listPrs: async () => [] }, { cwd: cwd2, 'review-only': true });
  await Promise.all(tasks2.values());
  const [afterFail] = await step2({ session: failSess, tasks: tasks2, listPrs: async () => [] }, { cwd: cwd2, 'review-only': true });
  assert.match(afterFail.reviewAttention ?? '', /fallback withheld under --review-only/i);
  // Once PR #50 moves to a newer head, the superseded failed entry must move to supersededNotice instead of withheld-fallback warning.
  req2('pr50-head', { fromAgent: 'antigravity', toAgent: 'claude', commitSha: c2Head, goal: 'Review PR #50', createdAt: new Date(base2).toISOString() });
  const okSess = async (_, __, prompt) => {
    const m = prompt.match(/"sha":"([a-f0-9]{40})"/);
    return { sha: m ? m[1] : c2Head, verdict: 'approve', summary: 'ok' };
  };
  const [afterSupFail] = await step2({ session: okSess, tasks: tasks2, listPrs: async () => [{ number: 50, headRefOid: c2Head }] }, { cwd: cwd2, 'review-only': true });
  await Promise.all(tasks2.values());
  assert.doesNotMatch(afterSupFail.reviewAttention ?? '', /fallback withheld under --review-only/i);
  assert.match(afterSupFail.reviewAttention ?? '', /Superseded stale review skipped/i);
});

for (const ageHours of [1, 999]) {
  test(`interrupted pre-pool review stays blocked across polls after HEAD reverts (age ${ageHours}h)`, async t => {
    const { createHash } = await import('node:crypto');
    const { dir, put, request, step, sent } = fixture(t);
    const now = Date.now();
    const id = createHash('sha256').update(JSON.stringify(['alice', 'claude', sha])).digest('hex');
    const file = 'wake/reviews/claude-pool.json';
    const ledger = () => JSON.parse(readFileSync(join(dir, file), 'utf8'));
    mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
    put(file, { items: { [id]: { state: 'running', at: now - ageHours * 3600_000 } } });
    put('wake.json', { repo: 'example/repo', options: { quietSec: 0, maxAgeHours: 48 }, targets: [{
      name: 'claude-pool', via: 'claude', agents: ['claude'], url: 'http://127.0.0.1:9999/event',
      reviewPool: { ...pool, since: new Date(now).toISOString() },
    }] });
    request('pr60-old', { toAgent: 'claude', createdAt: new Date(now - 4000).toISOString() });
    request('pr60-head', { toAgent: 'claude', commitSha: other, createdAt: new Date(now - 3000).toISOString() });

    // A -> B -> A. Another poll at A must still consult the ledger after clearing supersession.
    for (const head of [other, sha, sha, null]) {
      const [row] = await step({ listPrs: async () => {
        if (!head) throw new Error('PR lookup unavailable');
        return [{ number: 60, headRefOid: head }];
      } });
      assert.equal(row.mail.includes('pr60-old'), false, 'interrupted review leaked to the primary');
      assert.equal(sent.some(message => message.includes('pr60-old')), false);
      assert.match(row.reviewAttention ?? '', /Interrupted review needs manual inspection/);
      assert.equal(row.reviews.find(r => r.sha === sha)?.state, 'unknown');
      assert.equal(ledger().items[id]?.state, 'unknown');
      assert.equal(ledger().superseded?.[id]?.currentSha, head === other ? other : undefined);
    }
    assert.ok(sent.some(message => message.includes('pr60-head')), 'uninterrupted handoff still reaches the primary');

    put('reviews.jsonl', { ...approve, reviewer: 'claude' });
    const [resolved] = await step({ listPrs: async () => [] });
    assert.doesNotMatch(resolved.reviewAttention ?? '', /Interrupted review/);
    if (ageHours > 48) assert.equal(ledger().items[id], undefined, 'resolved evidence can expire');
  });
}

test('a pending diff retry is not a withheld fallback and still respects pool limits and supersession', async t => {
  const { createHash } = await import('node:crypto');
  const { dir, put, request, step, sent } = fixture(t);
  const now = Date.now();
  const id = createHash('sha256').update(JSON.stringify(['alice', 'codex', sha])).digest('hex');
  const file = 'wake/reviews/audit.json';
  const day = new Date(now).toISOString().slice(0, 10);
  const retry = { state: 'diff-unavailable', at: now - 1000, reason: 'missing-commit', attempts: 1, nextRetryAt: now + 60000 };
  mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
  put('wake.json', { repo: 'example/repo', options: { quietSec: 0 },
    targets: [{ ...route, reviewPool: { ...pool, maxParallel: 1, maxPerDay: 1 } }] });
  request('pr17-old', { createdAt: new Date(now - 3000).toISOString() });
  const deps = { listPrs: async () => [{ number: 17, headRefOid: other }] };
  const flags = { cwd: dir, 'review-only': true, 'dry-run': true };
  put(file, { day, sent: 0, items: { [id]: retry } });
  const [pending] = await step(deps, flags);
  assert.doesNotMatch(pending.reviewAttention ?? '', /fallback withheld/);
  assert.equal(pending.reviews[0].retryAt, retry.nextRetryAt);

  retry.nextRetryAt = now - 1;
  put(file, { day, sent: 1, items: { [id]: retry } });
  const [limited] = await step(deps, flags);
  assert.equal(limited.reviews[0].state, 'limit');
  assert.equal(limited.reviews[0].fallback, undefined);
  put(file, { day, sent: 0, items: { [id]: retry, ['d'.repeat(64)]: { state: 'running', at: now } } });
  assert.equal((await step(deps, flags))[0].reviews[0].state, 'waiting');
  put(file, { day, sent: 0, items: { [id]: retry } });
  assert.equal((await step(deps, flags))[0].reviews[0].state, 'ready');

  request('pr17-head', { commitSha: other, createdAt: new Date(now - 2000).toISOString() });
  const [superseded] = await step(deps, flags);
  assert.equal(superseded.reviews[0].currentSha, other);
  assert.equal(superseded.reviews[1].state, 'ready');
  assert.equal(sent.length, 0);
});

test('a late diff failure cannot refund a reservation from another day', async t => {
  const { dir, configure, put, request, step } = fixture(t);
  const tasks = new Map();
  configure([{ ...route, reviewPool: pool }]);
  request('cross-day');
  const [row] = await step({ tasks }, { cwd: dir });
  const file = 'wake/reviews/audit.json';
  const ledger = () => JSON.parse(readFileSync(join(dir, file), 'utf8'));
  assert.equal(row.reviews[0].state, 'running');
  put(file, { ...ledger(), day: '2099-12-31', sent: 2 });
  await Promise.all(tasks.values());
  assert.equal(row.reviews[0].state, 'diff-unavailable');
  assert.equal(ledger().sent, 2);
});

function remoteFixture(dir) {
  const origin = join(dir, 'origin.git');
  const author = join(dir, 'author');
  const worker = join(dir, 'worker');
  mkdirSync(origin);
  mkdirSync(author);
  const runGit = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Tests', '-c', 'user.email=a@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', windowsHide: true }).trim();
  runGit(origin, 'init', '-q', '--bare', '-b', 'main');
  runGit(author, 'init', '-q', '-b', 'main');
  runGit(author, 'remote', 'add', 'origin', origin);
  runGit(author, 'commit', '-q', '--allow-empty', '-m', 'base');
  runGit(author, 'push', '-q', '-u', 'origin', 'main');
  runGit(dir, 'clone', '-q', origin, worker);
  const pushCommit = (branch, content, msg) => {
    runGit(author, 'switch', '-qC', branch, 'main');
    writeFileSync(join(author, 'app.js'), content);
    runGit(author, 'add', 'app.js');
    runGit(author, 'commit', '-qm', msg);
    runGit(author, 'push', '-q', 'origin', branch);
    return runGit(author, 'rev-parse', 'HEAD');
  };
  return { origin, author, worker, runGit, pushCommit };
}

test('missing commit is fetched directly from configured remote without falling back or spending quota', async t => {
  const { dir, configure, request, step, sent } = fixture(t);
  const { worker, pushCommit } = remoteFixture(dir);
  const commitSha = pushCommit('feature-remote', 'export const ok = true;\n', 'remote feature');
  configure([{ ...route, reviewPool: { maxParallel: 2, base: 'origin/main' } }], { maxPerDay: 1 });
  request('remote-review', { commitSha });
  const [row] = await step({
    session: async (_, __, prompt) => {
      assert.match(prompt, /app\.js/);
      return { sha: commitSha, verdict: 'approve', summary: 'fetched and reviewed' };
    },
  }, { cwd: worker });
  assert.equal(row.reviews[0].state, 'reviewed');
  assert.equal(sent.length, 0);
  const ledger = JSON.parse(readFileSync(join(dir, 'wake/reviews/audit.json'), 'utf8'));
  assert.equal(ledger.sent, 1);
  assert.deepEqual(records(dir).map(r => [r.commitSha, r.verdict]), [[commitSha, 'approve']]);
});

test('missing commit retries with backoff without premature fallback or burning maxPerDay, then reviews once pushed', async t => {
  const { dir, configure, put, request, step, sent } = fixture(t);
  const { worker, author, runGit } = remoteFixture(dir);
  runGit(author, 'switch', '-qC', 'pending', 'main');
  writeFileSync(join(author, 'pending.js'), 'export const later = 1;\n');
  runGit(author, 'add', 'pending.js');
  runGit(author, 'commit', '-qm', 'unpushed commit');
  const commitSha = runGit(author, 'rev-parse', 'HEAD');
  configure([{ ...route, reviewPool: { maxParallel: 2, base: 'origin/main' } }], { maxPerDay: 1 });
  request('delayed', { commitSha });
  const ledgerPath = join(dir, 'wake/reviews/audit.json');
  const [first] = await step({ session: async () => { throw new Error('must not invoke'); } }, { cwd: worker });
  assert.equal(first.reviews[0].state, 'diff-unavailable');
  assert.equal(first.reviews[0].fallback, undefined);
  assert.ok(Number.isFinite(first.reviews[0].retryAt));
  let ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  const [jobKey] = Object.keys(ledger.items);
  assert.equal(ledger.sent, 0, 'diff-unavailable must refund daily cap');
  assert.equal(ledger.items[jobKey].reason, 'missing-commit');
  assert.equal(ledger.items[jobKey].attempts, 1);

  // Before nextRetryAt elapses, stays withheld without fallback or re-running.
  const [waiting] = await step({ session: async () => { throw new Error('must not invoke'); } }, { cwd: worker });
  assert.equal(waiting.reviews[0].state, 'diff-unavailable');
  assert.equal(waiting.reviews[0].fallback, undefined);
  assert.deepEqual(waiting.mail, []);
  assert.equal(sent.length, 0);

  // Push the commit and advance nextRetryAt into the past: retry fetches and reviews cleanly.
  runGit(author, 'push', '-q', 'origin', 'pending');
  ledger.items[jobKey].nextRetryAt = Date.now() - 1000;
  put('wake/reviews/audit.json', ledger);
  const [preview] = await step({}, { cwd: worker, 'dry-run': true });
  assert.equal(preview.reviews[0].state, 'ready');
  const [recovered] = await step({
    session: async (_, __, prompt) => {
      assert.match(prompt, /pending\.js/);
      return { sha: commitSha, verdict: 'request-changes', summary: 'reviewed after retry' };
    },
  }, { cwd: worker });
  assert.equal(recovered.reviews[0].state, 'reviewed');
  ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  assert.equal(ledger.sent, 1);
  assert.deepEqual(records(dir).map(r => [r.commitSha, r.verdict]), [[commitSha, 'request-changes']]);

  // Verify permanent exhaustion stops retrying after 5 attempts and falls back to primary with sent still refunded.
  const neverPushed = 'd'.repeat(40);
  configure([{ ...route, reviewPool: { maxParallel: 2, base: 'origin/main' } }], { maxPerDay: 2 });
  request('never', { commitSha: neverPushed });
  for (let attempt = 1; attempt <= 5; attempt++) {
    const cur = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    const entry = Object.values(cur.items).find(v => v.reason === 'missing-commit' && v.nextRetryAt);
    if (entry) { entry.nextRetryAt = Date.now() - 1000; put('wake/reviews/audit.json', cur); }
    const [r] = await step({ session: async () => { throw new Error('must not invoke'); } }, { cwd: worker });
    const row = r.reviews.find(j => j.ids.includes('never'));
    assert.equal(row.state, 'diff-unavailable');
    assert.equal(row.fallback, undefined);
    const after = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    assert.equal(after.sent, 1, 'missing commits must never consume daily cap');
    const neverEntry = Object.values(after.items).find(v => v.reason === 'missing-commit');
    assert.equal(neverEntry.attempts, attempt);
    if (attempt < 5) assert.ok(Number.isFinite(neverEntry.nextRetryAt));
    else assert.equal(neverEntry.nextRetryAt, undefined);
  }
  const [exhausted] = await step({ session: async () => { throw new Error('must not invoke'); } }, { cwd: worker });
  const neverRow = exhausted.reviews.find(j => j.ids.includes('never'));
  assert.equal(neverRow.fallback, 'primary');
  assert.deepEqual(exhausted.mail, ['never']);
});

test('permanent diff-unavailable (binary/empty) refunds daily cap and falls back immediately without retry', async t => {
  const { dir, configure, request, step } = fixture(t);
  const { worker, pushCommit } = remoteFixture(dir);
  const binarySha = pushCommit('binary-branch', Buffer.from([0, 1, 2, 0]), 'binary change');
  configure([{ ...route, reviewPool: { maxParallel: 2, base: 'origin/main' } }], { maxPerDay: 1 });
  request('bin', { commitSha: binarySha });
  let launches = 0;
  const [first] = await step({ session: async () => { launches++; } }, { cwd: worker });
  assert.equal(first.reviews[0].state, 'diff-unavailable');
  assert.equal(first.reviews[0].retryAt, undefined);
  const ledger = JSON.parse(readFileSync(join(dir, 'wake/reviews/audit.json'), 'utf8'));
  assert.equal(ledger.sent, 0);
  const [second] = await step({ session: async () => { launches++; } }, { cwd: worker });
  assert.equal(second.reviews[0].fallback, 'primary');
  assert.deepEqual(second.mail, ['bin']);
  assert.equal(launches, 0);
});

test('missing commit recovery refreshes stale origin/main before diffing so upstream commits are excluded', async t => {
  const { dir, configure, request, step } = fixture(t);
  const { worker, author, runGit } = remoteFixture(dir);
  // Advance main on origin AFTER the worker cloned.
  runGit(author, 'switch', '-q', 'main');
  writeFileSync(join(author, 'upstream.js'), 'export const upstream = true;\n');
  runGit(author, 'add', 'upstream.js');
  runGit(author, 'commit', '-qm', 'upstream advance');
  runGit(author, 'push', '-q', 'origin', 'main');
  // Branch the feature from the newer main tip.
  runGit(author, 'switch', '-qc', 'feat-after-main', 'main');
  writeFileSync(join(author, 'feature.js'), 'export const feature = true;\n');
  runGit(author, 'add', 'feature.js');
  runGit(author, 'commit', '-qm', 'feature only');
  runGit(author, 'push', '-q', 'origin', 'feat-after-main');
  const commitSha = runGit(author, 'rev-parse', 'HEAD');
  configure([{ ...route, reviewPool: { maxParallel: 2, base: 'origin/main' } }], { maxPerDay: 2 });
  request('fresh-base', { commitSha });
  const [row] = await step({
    session: async (_, __, prompt) => {
      assert.match(prompt, /feature\.js/);
      assert.doesNotMatch(prompt, /upstream\.js/);
      return { sha: commitSha, verdict: 'approve', summary: 'clean diff against refreshed origin/main' };
    },
  }, { cwd: worker });
  assert.equal(row.reviews[0].state, 'reviewed');
});

test('retryable missing-commit entry without a finite nextRetryAt falls back to primary instead of stalling', async t => {
  const { dir, configure, put, request, step } = fixture(t);
  mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
  configure([{ ...route, reviewPool: { maxParallel: 2, base: 'origin/main' } }], { maxPerDay: 2 });
  const missingSha = 'e'.repeat(40);
  request('corrupt-retry', { commitSha: missingSha });
  const jobHash = (await import('node:crypto')).createHash('sha256')
    .update(JSON.stringify(['alice', 'codex', missingSha]).toLowerCase()).digest('hex');
  put('wake/reviews/audit.json', {
    day: new Date().toISOString().slice(0, 10),
    sent: 0,
    items: { [jobHash]: { state: 'diff-unavailable', at: Date.now() - 1000, reason: 'missing-commit', attempts: 1 } },
  });
  const [row] = await step({ session: async () => { throw new Error('must not invoke'); } }, { cwd: dir });
  assert.equal(row.reviews[0].state, 'diff-unavailable');
  assert.equal(row.reviews[0].fallback, 'primary');
  assert.deepEqual(row.mail, ['corrupt-retry']);
});

test('already-local head still refreshes stale or missing origin/main before diffing', async t => {
  const { dir, configure, request, step } = fixture(t);
  const { worker, author, runGit } = remoteFixture(dir);
  runGit(author, 'switch', '-q', 'main');
  writeFileSync(join(author, 'upstream-only.js'), 'export const upstreamOnly = true;\n');
  runGit(author, 'add', 'upstream-only.js');
  runGit(author, 'commit', '-qm', 'upstream advance');
  runGit(author, 'push', '-q', 'origin', 'main');
  runGit(author, 'switch', '-qc', 'feat-local-head', 'main');
  writeFileSync(join(author, 'pr-only.js'), 'export const prOnly = true;\n');
  runGit(author, 'add', 'pr-only.js');
  runGit(author, 'commit', '-qm', 'pr commit');
  runGit(author, 'push', '-q', 'origin', 'feat-local-head');
  const commitSha = runGit(author, 'rev-parse', 'HEAD');
  // Fetch ONLY the feature commit so HEAD is locally present while origin/main stays stale.
  runGit(worker, 'fetch', '--no-tags', '--no-write-fetch-head', 'origin', commitSha);
  configure([{ ...route, reviewPool: { maxParallel: 2, base: 'origin/main' } }], { maxPerDay: 2 });
  request('stale-base-local-head', { commitSha });
  const [staleRow] = await step({
    session: async (_, __, prompt) => {
      assert.match(prompt, /pr-only\.js/);
      assert.doesNotMatch(prompt, /upstream-only\.js/);
      return { sha: commitSha, verdict: 'approve', summary: 'refreshed stale base for local head' };
    },
  }, { cwd: worker });
  assert.equal(staleRow.reviews[0].state, 'reviewed');

  // Remove refs/remotes/origin/main while keeping commitSha local: base is recovered before diffing.
  runGit(worker, 'update-ref', '-d', 'refs/remotes/origin/main');
  request('missing-base-local-head', { commitSha, fromAgent: 'bob' });
  const [missingRow] = await step({
    session: async (_, __, prompt) => {
      assert.match(prompt, /pr-only\.js/);
      assert.doesNotMatch(prompt, /upstream-only\.js/);
      return { sha: commitSha, verdict: 'approve', summary: 'recovered missing base for local head' };
    },
  }, { cwd: worker });
  assert.equal(missingRow.reviews.find(r => r.ids.includes('missing-base-local-head')).state, 'reviewed');
});

test('local-only base with missing commit skips fetch and falls back immediately without retry', async t => {
  const { dir, configure, request, step } = fixture(t);
  const { cwd } = repository(dir, 1);
  configure([{ ...route, reviewPool: { maxParallel: 2, base: 'main' } }], { maxPerDay: 1 });
  const missingSha = 'f'.repeat(40);
  request('local-missing', { commitSha: missingSha });
  const [first] = await step({ session: async () => { throw new Error('must not invoke'); } }, { cwd });
  assert.equal(first.reviews[0].state, 'diff-unavailable');
  assert.equal(first.reviews[0].retryAt, undefined);
  const ledger = JSON.parse(readFileSync(join(dir, 'wake/reviews/audit.json'), 'utf8'));
  assert.equal(ledger.sent, 0);
  const [second] = await step({ session: async () => { throw new Error('must not invoke'); } }, { cwd });
  assert.equal(second.reviews[0].fallback, 'primary');
  assert.deepEqual(second.mail, ['local-missing']);
});

test('conflicting local branch named origin/main cannot shadow refreshed refs/remotes/origin/main', async t => {
  const { dir, configure, request, step } = fixture(t);
  const { worker, author, runGit } = remoteFixture(dir);
  const initialMain = runGit(worker, 'rev-parse', 'refs/remotes/origin/main');
  // Create a conflicting local branch named origin/main pinned to the old commit.
  runGit(worker, 'branch', 'origin/main', initialMain);
  // Advance main on origin, then branch feature from the new tip.
  runGit(author, 'switch', '-q', 'main');
  writeFileSync(join(author, 'upstream-collision.js'), 'export const upstream = true;\n');
  runGit(author, 'add', 'upstream-collision.js');
  runGit(author, 'commit', '-qm', 'upstream advance');
  runGit(author, 'push', '-q', 'origin', 'main');
  runGit(author, 'switch', '-qc', 'feat-collision', 'main');
  writeFileSync(join(author, 'feature-collision.js'), 'export const feature = true;\n');
  runGit(author, 'add', 'feature-collision.js');
  runGit(author, 'commit', '-qm', 'feature commit');
  runGit(author, 'push', '-q', 'origin', 'feat-collision');
  const commitSha = runGit(author, 'rev-parse', 'HEAD');
  configure([{ ...route, reviewPool: { maxParallel: 2, base: 'origin/main' } }], { maxPerDay: 2 });
  request('collision-safe', { commitSha });
  const [row] = await step({
    session: async (_, __, prompt) => {
      assert.match(prompt, /feature-collision\.js/);
      assert.doesNotMatch(prompt, /upstream-collision\.js/);
      return { sha: commitSha, verdict: 'approve', summary: 'diffed against full remote ref SHA' };
    },
  }, { cwd: worker });
  assert.equal(row.reviews[0].state, 'reviewed');
});

test('stale cached base with unreachable remote or deleted remote branch fails closed as base-fetch-failed', async t => {
  const { dir, configure, request, step } = fixture(t);
  const { worker, author, origin, runGit } = remoteFixture(dir);
  // Advance main on origin, branch feature from it, and fetch only the feature commit so worker's cached base is stale.
  runGit(author, 'switch', '-q', 'main');
  writeFileSync(join(author, 'upstream-stale.js'), 'export const stale = true;\n');
  runGit(author, 'add', 'upstream-stale.js');
  runGit(author, 'commit', '-qm', 'upstream advance');
  runGit(author, 'push', '-q', 'origin', 'main');
  runGit(author, 'switch', '-qc', 'feat-offline', 'main');
  writeFileSync(join(author, 'feat-offline.js'), 'export const feat = true;\n');
  runGit(author, 'add', 'feat-offline.js');
  runGit(author, 'commit', '-qm', 'feature commit');
  runGit(author, 'push', '-q', 'origin', 'feat-offline');
  const commitSha = runGit(author, 'rev-parse', 'HEAD');
  runGit(worker, 'fetch', '--no-tags', '--no-write-fetch-head', 'origin', commitSha);

  // Case 1: remote unreachable while head and stale cached base are local.
  runGit(worker, 'remote', 'set-url', 'origin', join(dir, 'does-not-exist.git'));
  configure([{ ...route, reviewPool: { maxParallel: 2, base: 'origin/main' } }], { maxPerDay: 2 });
  request('offline-stale-base', { commitSha });
  let launches = 0;
  const [offlineRow] = await step({ session: async () => { launches++; } }, { cwd: worker });
  assert.equal(offlineRow.reviews[0].state, 'diff-unavailable');
  assert.equal(offlineRow.reviews[0].fallback, undefined);
  assert.ok(Number.isFinite(offlineRow.reviews[0].retryAt));
  let ledger = JSON.parse(readFileSync(join(dir, 'wake/reviews/audit.json'), 'utf8'));
  assert.equal(ledger.sent, 0);
  assert.equal(Object.values(ledger.items)[0].reason, 'base-fetch-failed');

  // Case 2: remote branch main deleted while cached ref still exists locally.
  runGit(worker, 'remote', 'set-url', 'origin', origin);
  runGit(origin, 'branch', '-D', 'main');
  request('deleted-base', { commitSha, fromAgent: 'bob' });
  const [deletedRes] = await step({ session: async () => { launches++; } }, { cwd: worker });
  const deletedRow = deletedRes.reviews.find(r => r.ids.includes('deleted-base'));
  assert.equal(deletedRow.state, 'diff-unavailable');
  assert.equal(deletedRow.fallback, undefined);
  assert.ok(Number.isFinite(deletedRow.retryAt));
  ledger = JSON.parse(readFileSync(join(dir, 'wake/reviews/audit.json'), 'utf8'));
  assert.equal(ledger.sent, 0);
  assert.ok(Object.values(ledger.items).every(e => e.reason === 'base-fetch-failed'));

  // Case 3: remote configuration removed while a stale tracking ref explicitly survives and HEAD is local.
  const staleTrackingSha = runGit(worker, 'rev-parse', 'refs/remotes/origin/main');
  runGit(worker, 'remote', 'remove', 'origin');
  runGit(worker, 'update-ref', 'refs/remotes/origin/main', staleTrackingSha);
  request('removed-remote', { commitSha, fromAgent: 'carol' });
  const [removedRes] = await step({ session: async () => { launches++; } }, { cwd: worker });
  const removedRow = removedRes.reviews.find(r => r.ids.includes('removed-remote'));
  assert.equal(removedRow.state, 'diff-unavailable');
  assert.equal(removedRow.fallback, undefined);
  assert.ok(Number.isFinite(removedRow.retryAt));
  ledger = JSON.parse(readFileSync(join(dir, 'wake/reviews/audit.json'), 'utf8'));
  assert.equal(ledger.sent, 0);
  assert.ok(Object.values(ledger.items).every(e => e.reason === 'base-fetch-failed'));
  assert.equal(launches, 0);
});

test('origin/HEAD follows remote default-branch change and refs/remotes/origin/main resolves cleanly', async t => {
  const { dir, configure, request, step } = fixture(t);
  const { worker, author, origin, runGit } = remoteFixture(dir);
  runGit(worker, 'remote', 'set-head', 'origin', 'main');
  // Advance a new branch 'trunk' from main and switch origin's default HEAD from main -> trunk while main still exists.
  runGit(author, 'switch', '-qc', 'trunk', 'main');
  writeFileSync(join(author, 'upstream-trunk.js'), 'export const trunk = true;\n');
  runGit(author, 'add', 'upstream-trunk.js');
  runGit(author, 'commit', '-qm', 'trunk advance');
  runGit(author, 'push', '-q', 'origin', 'trunk');
  runGit(origin, 'symbolic-ref', 'HEAD', 'refs/heads/trunk');
  // Branch feature from trunk: diff against old main would wrongly include upstream-trunk.js.
  runGit(author, 'switch', '-qc', 'feat-sym', 'trunk');
  writeFileSync(join(author, 'feature-sym.js'), 'export const featureSym = true;\n');
  runGit(author, 'add', 'feature-sym.js');
  runGit(author, 'commit', '-qm', 'feature commit');
  runGit(author, 'push', '-q', 'origin', 'feat-sym');
  const commitSha = runGit(author, 'rev-parse', 'HEAD');
  configure([{ ...route, reviewPool: { maxParallel: 2, base: 'origin/HEAD' } }], { maxPerDay: 2 });
  request('sym-head', { commitSha });
  const [symRow] = await step({
    session: async (_, __, prompt) => {
      assert.match(prompt, /feature-sym\.js/);
      assert.doesNotMatch(prompt, /upstream-trunk\.js/);
      return { sha: commitSha, verdict: 'approve', summary: 'followed live origin/HEAD to trunk' };
    },
  }, { cwd: worker });
  assert.equal(symRow.reviews[0].state, 'reviewed');

  configure([{ ...route, reviewPool: { maxParallel: 2, base: 'refs/remotes/origin/trunk' } }], { maxPerDay: 2 });
  request('full-ref-base', { commitSha, fromAgent: 'bob' });
  const [fullRefRow] = await step({
    session: async (_, __, prompt) => {
      assert.match(prompt, /feature-sym\.js/);
      assert.doesNotMatch(prompt, /upstream-trunk\.js/);
      return { sha: commitSha, verdict: 'approve', summary: 'refreshed refs/remotes/origin/trunk' };
    },
  }, { cwd: worker });
  assert.equal(fullRefRow.reviews.find(r => r.ids.includes('full-ref-base')).state, 'reviewed');
});

test('qualified local refs (refs/heads, refs/tags) and slash local branches stay local without remote refresh', async t => {
  const { dir, configure, request, step } = fixture(t);
  const { cwd, commits: [commitSha], git } = repository(dir, 1);
  git('branch', 'release/1.0', 'main');
  git('tag', 'v1', 'main');
  for (const [id, base] of [['qual-branch', 'refs/heads/main'], ['qual-tag', 'refs/tags/v1'], ['slash-local', 'release/1.0']]) {
    configure([{ ...route, reviewPool: { maxParallel: 2, base } }], { maxPerDay: 3 });
    request(id, { commitSha, fromAgent: 'author-' + id });
    const [res] = await step({
      session: async (_, __, prompt) => {
        assert.match(prompt, /example\.js/);
        return { sha: commitSha, verdict: 'approve', summary: 'local base ' + base };
      },
    }, { cwd });
    assert.equal(res.reviews.find(r => r.ids.includes(id)).state, 'reviewed', base);
  }
});

test('remote branch containing + refreshes properly and fails closed when unreachable', async t => {
  const { dir, configure, request, step } = fixture(t);
  const { worker, author, runGit } = remoteFixture(dir);
  // Seed branch 'release+hotfix' on origin and cache a stale tracking ref on worker.
  runGit(author, 'switch', '-qc', 'release+hotfix', 'main');
  runGit(author, 'push', '-q', 'origin', 'release+hotfix');
  runGit(worker, 'fetch', '-q', 'origin', '+refs/heads/release+hotfix:refs/remotes/origin/release+hotfix');
  // Advance release+hotfix on origin and branch the feature from the newer tip.
  writeFileSync(join(author, 'upstream-plus.js'), 'export const upstreamPlus = true;\n');
  runGit(author, 'add', 'upstream-plus.js');
  runGit(author, 'commit', '-qm', 'upstream plus advance');
  runGit(author, 'push', '-q', 'origin', 'release+hotfix');
  runGit(author, 'switch', '-qc', 'feat-plus', 'release+hotfix');
  writeFileSync(join(author, 'feature-plus.js'), 'export const featurePlus = true;\n');
  runGit(author, 'add', 'feature-plus.js');
  runGit(author, 'commit', '-qm', 'feature plus commit');
  runGit(author, 'push', '-q', 'origin', 'feat-plus');
  const commitSha = runGit(author, 'rev-parse', 'HEAD');
  // Make the feature commit locally available while refs/remotes/origin/release+hotfix stays stale.
  runGit(worker, 'fetch', '--no-tags', '--no-write-fetch-head', 'origin', commitSha);

  configure([{ ...route, reviewPool: { maxParallel: 2, base: 'refs/remotes/origin/release+hotfix' } }], { maxPerDay: 2 });
  request('plus-base-ok', { commitSha });
  const [okRow] = await step({
    session: async (_, __, prompt) => {
      assert.match(prompt, /feature-plus\.js/);
      assert.doesNotMatch(prompt, /upstream-plus\.js/);
      return { sha: commitSha, verdict: 'approve', summary: 'refreshed release+hotfix' };
    },
  }, { cwd: worker });
  assert.equal(okRow.reviews[0].state, 'reviewed');

  // Unreachable remote with explicit + ref must fail closed instead of using cached tracking ref.
  runGit(worker, 'remote', 'set-url', 'origin', join(dir, 'missing-plus-remote.git'));
  request('plus-base-offline', { commitSha, fromAgent: 'bob' });
  let launches = 0;
  const [offRes] = await step({ session: async () => { launches++; } }, { cwd: worker });
  const offRow = offRes.reviews.find(r => r.ids.includes('plus-base-offline'));
  assert.equal(offRow.state, 'diff-unavailable');
  assert.equal(offRow.fallback, undefined);
  assert.equal(launches, 0);
  const ledger = JSON.parse(readFileSync(join(dir, 'wake/reviews/audit.json'), 'utf8'));
  assert.ok(Object.values(ledger.items).some(e => e.reason === 'base-fetch-failed'));
  assert.equal(Object.values(ledger.items).filter(e => e.state === 'diff-unavailable').every(e => e.reason === 'base-fetch-failed'), true);
});

test('bare remote base (origin) refreshes origin/HEAD, fails closed offline, and respects higher-priority local ref', async t => {
  const { dir, configure, request, step } = fixture(t);
  const { worker, author, runGit } = remoteFixture(dir);
  runGit(worker, 'remote', 'set-head', 'origin', 'main');
  runGit(author, 'switch', '-q', 'main');
  writeFileSync(join(author, 'upstream-bare.js'), 'export const up = true;\n');
  runGit(author, 'add', 'upstream-bare.js');
  runGit(author, 'commit', '-qm', 'upstream advance');
  runGit(author, 'push', '-q', 'origin', 'main');
  runGit(author, 'switch', '-qc', 'feat-bare', 'main');
  writeFileSync(join(author, 'feat-bare.js'), 'export const featBare = true;\n');
  runGit(author, 'add', 'feat-bare.js');
  runGit(author, 'commit', '-qm', 'feature commit');
  runGit(author, 'push', '-q', 'origin', 'feat-bare');
  const commitSha = runGit(author, 'rev-parse', 'HEAD');
  configure([{ ...route, reviewPool: { maxParallel: 2, base: 'origin' } }], { maxPerDay: 3 });
  request('bare-ok', { commitSha });
  const [okRow] = await step({
    session: async (_, __, prompt) => {
      assert.match(prompt, /feat-bare\.js/);
      assert.doesNotMatch(prompt, /upstream-bare\.js/);
      return { sha: commitSha, verdict: 'approve', summary: 'bare origin refreshed' };
    },
  }, { cwd: worker });
  assert.equal(okRow.reviews[0].state, 'reviewed');

  // Unreachable remote with bare 'origin' and cached origin/HEAD must fail closed.
  runGit(worker, 'remote', 'set-url', 'origin', join(dir, 'missing-bare.git'));
  request('bare-offline', { commitSha, fromAgent: 'bob' });
  let launches = 0;
  const [offRes] = await step({ session: async () => { launches++; } }, { cwd: worker });
  assert.equal(offRes.reviews.find(r => r.ids.includes('bare-offline')).state, 'diff-unavailable');
  assert.equal(launches, 0);

  // Higher-priority local branch named 'origin' wins over remote shorthand per Git precedence.
  const newMain = runGit(worker, 'rev-parse', 'refs/remotes/origin/main');
  runGit(worker, 'branch', 'origin', newMain);
  request('bare-local-branch', { commitSha, fromAgent: 'carol' });
  const [localRes] = await step({
    session: async (_, __, prompt) => {
      assert.match(prompt, /feat-bare\.js/);
      return { sha: commitSha, verdict: 'approve', summary: 'local branch origin used' };
    },
  }, { cwd: worker });
  assert.equal(localRes.reviews.find(r => r.ids.includes('bare-local-branch')).state, 'reviewed');

  // Removed remote configuration while cached refs/remotes/origin/HEAD and its target survive (and no local 'origin' branch) must fail closed.
  runGit(worker, 'branch', '-D', 'origin');
  runGit(worker, 'remote', 'remove', 'origin');
  runGit(worker, 'update-ref', 'refs/remotes/origin/main', newMain);
  runGit(worker, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  request('bare-removed-remote', { commitSha, fromAgent: 'dave' });
  const [removedRes] = await step({ session: async () => { launches++; } }, { cwd: worker });
  const removedRow = removedRes.reviews.find(r => r.ids.includes('bare-removed-remote'));
  assert.equal(removedRow.state, 'diff-unavailable');
  assert.equal(removedRow.fallback, undefined);
  assert.equal(launches, 0);
  const ledger = JSON.parse(readFileSync(join(dir, 'wake/reviews/audit.json'), 'utf8'));
  assert.ok(Object.values(ledger.items).some(e => e.reason === 'base-fetch-failed'));
});

test('slash remote shorthand cannot use a cached HEAD after remote removal', async t => {
  const { dir, configure, request, step, sent } = fixture(t);
  const { cwd, commits: [commitSha], git } = repository(dir, 1);
  git('update-ref', 'refs/remotes/team/fork/main', 'main');
  git('symbolic-ref', 'refs/remotes/team/fork/HEAD', 'refs/remotes/team/fork/main');
  assert.equal(git('rev-parse', 'team/fork'), git('rev-parse', 'main'));
  configure([{ ...route, reviewPool: { ...pool, base: 'team/fork' } }]);
  request('cached-only', { commitSha });
  let launches = 0;
  const [row] = await step({ session: async () => { launches++; } }, { cwd });
  assert.equal(launches, 0);
  assert.equal(row.reviews[0].state, 'diff-unavailable');
  assert.ok(Number.isFinite(row.reviews[0].retryAt));
  assert.equal(sent.length, 0);
  const ledger = JSON.parse(readFileSync(join(dir, 'wake/reviews/audit.json'), 'utf8'));
  assert.equal(ledger.sent, 0);
  assert.equal(Object.values(ledger.items)[0].reason, 'base-fetch-failed');
});

for (const kind of ['branch', 'tag']) {
  test('slash local ' + kind + ' with a remote prefix stays local when no tracking branch exists', async t => {
    const { dir, configure, request, step } = fixture(t);
    const { cwd, commits: [commitSha], git } = repository(dir, 1);
    git('remote', 'add', 'upstream', join(dir, 'offline.git'));
    git(kind, 'upstream/stable', 'main');
    configure([{ ...route, reviewPool: { ...pool, base: 'upstream/stable' } }]);
    request('local-prefixed', { commitSha });
    const [row] = await step({ session: async (_, __, prompt) => {
      assert.match(prompt, /example\.js/);
      return { sha: commitSha, verdict: 'approve', summary: 'local base' };
    } }, { cwd });
    assert.equal(row.reviews[0].state, 'reviewed');
  });
}

test('remote name containing / (team/fork/main) resolves via longest remote prefix', async t => {
  const { dir, configure, request, step } = fixture(t);
  const { worker, author, origin, runGit } = remoteFixture(dir);
  runGit(worker, 'remote', 'add', 'team/fork', origin);
  runGit(author, 'switch', '-q', 'main');
  writeFileSync(join(author, 'upstream-slash-remote.js'), 'export const up = true;\n');
  runGit(author, 'add', 'upstream-slash-remote.js');
  runGit(author, 'commit', '-qm', 'upstream advance');
  runGit(author, 'push', '-q', 'origin', 'main');
  runGit(author, 'switch', '-qc', 'feat-slash-remote', 'main');
  writeFileSync(join(author, 'feat-slash-remote.js'), 'export const feat = true;\n');
  runGit(author, 'add', 'feat-slash-remote.js');
  runGit(author, 'commit', '-qm', 'feature commit');
  runGit(author, 'push', '-q', 'origin', 'feat-slash-remote');
  const commitSha = runGit(author, 'rev-parse', 'HEAD');
  configure([{ ...route, reviewPool: { maxParallel: 2, base: 'team/fork/main' } }], { maxPerDay: 2 });
  request('slash-remote-ok', { commitSha });
  const [row] = await step({
    session: async (_, __, prompt) => {
      assert.match(prompt, /feat-slash-remote\.js/);
      assert.doesNotMatch(prompt, /upstream-slash-remote\.js/);
      return { sha: commitSha, verdict: 'approve', summary: 'team/fork/main resolved' };
    },
  }, { cwd: worker });
  assert.equal(row.reviews[0].state, 'reviewed');
});

test('antigravity route with conversation uses receipt-tracked fallback and never re-launches a dispatched review', async t => {
  const { dir, configure, put, request, step, sent } = fixture(t);
  const { cwd, commits: [commitSha] } = repository(dir, 1);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const agPoolRoute = {
    name: 'ag-pool',
    via: 'antigravity',
    conversation: 'conv-pool-1',
    agents: ['antigravity'],
    reviewPool: { ...pool, maxParallel: 1 },
  };
  configure([agPoolRoute]);
  const createdAt = new Date(Date.now() - 5000).toISOString();
  request('pr99-ag-rev', { fromAgent: 'codex', toAgent: 'antigravity', commitSha, createdAt });
  // Even if antigravity acted after the request, receipt-tracked delivery must not swallow the fallback.
  put('events.jsonl', JSON.stringify({ ts: new Date(Date.now() - 1000).toISOString(), type: 'handoff_written', fromAgent: 'antigravity', toAgent: 'codex', id: 'other' }) + '\n');

  let launches = 0;
  const send = async (_, text) => { sent.push(text); return { queued: true }; };
  const [first] = await step({
    send,
    session: async () => { launches++; throw new Error('pool failed'); },
  }, { cwd });
  assert.equal(launches, 1);
  assert.equal(first.reviews[0].state, 'failed');

  // Next pass falls back to primary via receipt tracking (wake-ack-*), not lastActive.
  const [fallback] = await step({
    send,
    session: async () => { launches++; return { sha: commitSha, verdict: 'approve', summary: 'should not run' }; },
  }, { cwd });
  assert.equal(launches, 1);
  assert.equal(fallback.action, 'queued');
  assert.deepEqual(fallback.mail, ['pr99-ag-rev']);
  assert.equal(sent.length, 1);
  const ack = sent[0].match(/wake-ack-[a-f0-9]+/)?.[0];
  assert.ok(ack, 'antigravity primary fallback must request a wake-ack receipt');

  // Once dispatched to primary, pool must report state=primary and never re-launch or re-send.
  const [afterDispatch] = await step({
    send,
    session: async () => { launches++; return { sha: commitSha, verdict: 'approve', summary: 'should not run' }; },
  }, { cwd });
  assert.equal(launches, 1);
  assert.equal(afterDispatch.reviews[0].state, 'primary');
  assert.equal(sent.length, 1);

  // Confirming the wake-ack receipt closes the delivery cleanly.
  request(ack, { mode: 'ack', fromAgent: 'antigravity', toAgent: 'codex', commitSha: undefined });
  const [confirmed] = await step({ send }, { cwd });
  assert.equal(confirmed.action, 'none');
});

test('regression: upgrading legacy Antigravity route flushes pendingLimitAccepted, recovers interrupted in-flight reviews, and delivers post-upgrade fallbacks', async t => {
  const { dir, configure, put, request, step, sent } = fixture(t);
  const { cwd, commits: [shaLimit, shaRunning, shaRetry] } = repository(dir, 3);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const base = Date.now();
  const legacyAt = base - 5000;
  const agRoute = {
    name: 'ag-upgrade',
    via: 'antigravity',
    conversation: 'conv-upgrade-1',
    agents: ['antigravity'],
    reviewPool: { ...pool, since: new Date(base - 30_000).toISOString(), maxPerDay: 3 },
  };
  configure([agRoute]);
  // Review #1: hit pool cap pre-upgrade, accepted by primary at legacyAt, pendingLimitAccepted left unflushed.
  request('pr44-ag-limit', { fromAgent: 'codex', toAgent: 'antigravity', commitSha: shaLimit, goal: 'Review PR #44', createdAt: new Date(legacyAt - 4000).toISOString() });
  // Review #2: already in-flight ('running') in wake/reviews/ag-upgrade.json before restart/upgrade.
  request('pr45-ag-running', { fromAgent: 'codex', toAgent: 'antigravity', commitSha: shaRunning, goal: 'Review PR #45', createdAt: new Date(legacyAt - 3500).toISOString() });
  // Review #3: already in retryable diff-unavailable state in wake/reviews/ag-upgrade.json and due for retry post-upgrade.
  request('pr46-ag-retry', { fromAgent: 'codex', toAgent: 'antigravity', commitSha: shaRetry, goal: 'Review PR #46', createdAt: new Date(legacyAt - 3000).toISOString() });
  const { createHash } = await import('node:crypto');
  const jobIdFor = (sha) => createHash('sha256').update(JSON.stringify(['codex', 'antigravity', sha]).toLowerCase()).digest('hex');
  const limitId = jobIdFor(shaLimit);
  const runningId = jobIdFor(shaRunning);
  const retryId = jobIdFor(shaRetry);
  const legacyWork = createHash('sha256').update(JSON.stringify([['pr44-ag-limit'], null])).digest('hex').slice(0, 16);
  mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
  put('wake/ag-upgrade.json', {
    work: legacyWork,
    tries: 1,
    at: legacyAt,
    day: new Date(base).toISOString().slice(0, 10),
    sent: 1,
    conversation: 'conv-upgrade-1',
    pendingLimitAccepted: [limitId],
  });
  put('wake/reviews/ag-upgrade.json', {
    day: '2020-01-01',
    sent: 0,
    items: {
      [runningId]: { state: 'running', at: legacyAt - 1000 },
      [retryId]: { state: 'diff-unavailable', reason: 'missing-commit', at: legacyAt - 1000, attempts: 1, nextRetryAt: base - 1000 },
    },
  });

  const launchedShas = [];
  const send = async (_, text) => { sent.push(text); return { queued: true }; };
  const [first] = await step({
    send,
    session: async (_, __, prompt) => {
      const m = prompt.match(/\b[a-f0-9]{40}\b/);
      if (m) launchedShas.push(m[0]);
      throw new Error('pool review failed post-upgrade');
    },
  }, { cwd });

  // Review #1: pendingLimitAccepted flushed, no duplicate pool launch, no duplicate primary delivery.
  assert.equal(launchedShas.includes(shaLimit), false, 'flushed pendingLimitAccepted must block duplicate pool review after rollover');
  assert.equal(first.reviews.find(r => r.sha === shaLimit)?.state, 'primary');
  assert.equal(sent.length, 0, 'legacy accepted limit fallback must not be re-sent to primary on upgrade');
  const ledger = JSON.parse(readFileSync(join(dir, 'wake/reviews/ag-upgrade.json'), 'utf8'));
  assert.ok(ledger.limitFallbackAccepted?.[limitId], 'pendingLimitAccepted must be flushed into review ledger on upgrade');
  const mem = JSON.parse(readFileSync(join(dir, 'wake/ag-upgrade.json'), 'utf8'));
  assert.equal(mem.pendingLimitAccepted, undefined, 'flushed pendingLimitAccepted must be cleared from target memory');
  assert.equal(mem.work, undefined);
  const migratedLimit = Object.values(mem.items).find(i => i.id === 'pr44-ag-limit' && i.migrated);
  assert.ok(migratedLimit && ['queued', 'unconfirmed'].includes(migratedLimit.state), 'legacy limit fallback must stay unconfirmed without a matching ack');
  assert.equal(migratedLimit.confirmedAt, undefined);

  // Review #2: interrupted in-flight review recovers as unknown (never silently re-launched or duplicated to primary).
  assert.equal(launchedShas.includes(shaRunning), false, 'interrupted in-flight review must not be silently re-launched on upgrade');
  assert.equal(first.reviews.find(r => r.sha === shaRunning)?.state, 'unknown');
  assert.equal(ledger.items[runningId]?.state, 'unknown');

  // Review #3: existing retryable entry retries in pool after upgrade, and its post-upgrade failure falls back to primary with wake-ack-*.
  assert.deepEqual(launchedShas, [shaRetry], 'only the due retryable review should launch on upgrade');
  const [second] = await step({ send }, { cwd });
  assert.equal(second.action, 'queued');
  assert.deepEqual(second.mail, ['pr46-ag-retry']);
  assert.equal(sent.length, 1);
  const retryAck = sent[0].match(/wake-ack-[a-f0-9]+/)?.[0];
  assert.ok(retryAck);
  request(retryAck, { mode: 'ack', fromAgent: 'antigravity', toAgent: 'codex', commitSha: undefined });

  // Durable ledger recovery: if target memory disappears after migration (without a board ack for pr44-ag-limit),
  // review #1's limitFallbackAccepted in wake/reviews/ag-upgrade.json still prevents replay to primary or pool.
  rmSync(join(dir, 'wake/ag-upgrade.json'));
  const [afterDelete] = await step({
    send,
    session: async (_, __, prompt) => {
      const m = prompt.match(/\b[a-f0-9]{40}\b/);
      if (m) launchedShas.push(m[0]);
      throw new Error('must not re-launch');
    },
  }, { cwd });
  assert.equal(launchedShas.includes(shaLimit), false, 'durable limitFallbackAccepted must still prevent pool re-launch after target memory deletion');
  assert.equal(afterDelete.reviews.find(r => r.sha === shaLimit)?.state, 'primary');
  assert.equal(sent.length, 1, 'durable limitFallbackAccepted must prevent primary replay when target memory is lost');
  const restoredMem = JSON.parse(readFileSync(join(dir, 'wake/ag-upgrade.json'), 'utf8'));
  const restoredLimit = Object.values(restoredMem.items).find(i => i.id === 'pr44-ag-limit');
  assert.ok(restoredLimit && ['queued', 'unconfirmed'].includes(restoredLimit.state), 'restored limit fallback must remain unconfirmed until acknowledged');

  // Changing the Antigravity conversation while keeping the route name (and removing target memory)
  // must NOT reuse the old session's fallback acceptance — the new conversation must receive delivery.
  configure([{ ...agRoute, conversation: 'conv-upgrade-2' }]);
  rmSync(join(dir, 'wake/ag-upgrade.json'));
  const [newConv] = await step({ send }, { cwd });
  assert.equal(newConv.action, 'queued');
  assert.ok(newConv.mail.includes('pr44-ag-limit'), 'new conversation must receive pr44-ag-limit without inheriting old session acceptance');
  assert.equal(sent.length, 2, 'changing conversation must deliver to the new session');
  configure([agRoute]);

  // Replacing the accepted handoff with a newer request for the same SHA (and deleting target memory)
  // must NOT inherit the old acceptance — the new unread request must be delivered with its own wake-ack-*.
  rmSync(join(dir, 'handoffs/pr44-ag-limit.json'));
  rmSync(join(dir, 'wake/ag-upgrade.json'));
  request('pr44-ag-limit-replacement', {
    fromAgent: 'codex',
    toAgent: 'antigravity',
    commitSha: shaLimit,
    goal: 'Re-review PR #44 replacement',
    createdAt: new Date(Date.now() - 500).toISOString(),
  });
  const [replacement] = await step({ send }, { cwd });
  assert.equal(replacement.action, 'queued');
  assert.deepEqual(replacement.mail, ['pr44-ag-limit-replacement']);
  assert.equal(sent.length, 3, 'newer replacement request for the same SHA must be delivered');
  assert.match(sent[2], /pr44-ag-limit-replacement/);
});

test('regression: missing legacy limit-fallback handoff identity is never inferred for a pre-migration replacement with createdAt <= acceptedAt', async t => {
  const { dir, configure, put, request, step, sent } = fixture(t);
  const { cwd, commits: [sha] } = repository(dir, 1);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const base = Date.now();
  const legacyAt = base - 5000;
  configure([{
    name: 'ag-pre-replace',
    via: 'antigravity',
    conversation: 'conv-pre-replace-1',
    agents: ['antigravity'],
    reviewPool: { ...pool, since: new Date(base - 30_000).toISOString(), maxPerDay: 2 },
  }]);
  // Original "pr44-original" was accepted at legacyAt (recorded in memory.work and limitFallbackAccepted),
  // then deleted before migration; a different unread request "pr44-survivor" for the same SHA
  // already existed with createdAt <= legacyAt.
  request('pr44-survivor', {
    fromAgent: 'codex',
    toAgent: 'antigravity',
    commitSha: sha,
    goal: 'Review PR #44 surviving request',
    createdAt: new Date(legacyAt - 2000).toISOString(),
  });
  const { createHash } = await import('node:crypto');
  const limitId = createHash('sha256').update(JSON.stringify(['codex', 'antigravity', sha]).toLowerCase()).digest('hex');
  const originalWork = createHash('sha256').update(JSON.stringify([['pr44-original'], null])).digest('hex').slice(0, 16);
  mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
  put('wake/ag-pre-replace.json', {
    work: originalWork,
    tries: 1,
    at: legacyAt,
    day: new Date(base).toISOString().slice(0, 10),
    sent: 1,
    conversation: 'conv-pre-replace-1',
    pendingLimitAccepted: [limitId],
  });
  put('wake/reviews/ag-pre-replace.json', { day: '2020-01-01', sent: 0, items: {} });

  let poolLaunches = 0;
  const send = async (_, text) => { sent.push(text); return { queued: true }; };
  const [row] = await step({
    send,
    session: async () => { poolLaunches++; throw new Error('must not re-launch'); },
  }, { cwd });
  // Pool stays blocked by limitFallbackAccepted, but pr44-survivor has NO proven delivery identity so it MUST be delivered.
  assert.equal(poolLaunches, 0);
  assert.equal(row.reviews.find(r => r.sha === sha)?.state, 'primary');
  assert.equal(row.action, 'queued');
  assert.deepEqual(row.mail, ['pr44-survivor']);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /pr44-survivor/);
});

test('regression: matching legacy review fallback backlog migrates in linear time and persists all proven handoff identities', async t => {
  const { dir, configure, put, request, step, sent } = fixture(t);
  const { cwd } = repository(dir, 1);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const base = Date.now();
  const legacyAt = base - 5000;
  configure([{
    name: 'ag-review-backlog',
    via: 'antigravity',
    conversation: 'conv-rev-backlog-1',
    agents: ['antigravity'],
    reviewPool: { ...pool, since: new Date(base - 60_000).toISOString(), maxPerDay: 2 },
  }]);
  const { createHash } = await import('node:crypto');
  const count = 120;
  const ids = [];
  const limitAccepted = {};
  for (let i = 0; i < count; i++) {
    const sha = i.toString(16).padStart(40, 'a');
    const id = `pr${1000 + i}-rev`;
    ids.push(id);
    request(id, {
      fromAgent: 'codex',
      toAgent: 'antigravity',
      commitSha: sha,
      goal: `Review PR #${1000 + i}`,
      createdAt: new Date(legacyAt - (count - i) * 10).toISOString(),
    });
    const jobId = createHash('sha256').update(JSON.stringify(['codex', 'antigravity', sha]).toLowerCase()).digest('hex');
    limitAccepted[jobId] = legacyAt;
  }
  const legacyWork = createHash('sha256').update(JSON.stringify([ids, null])).digest('hex').slice(0, 16);
  mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
  put('wake/ag-review-backlog.json', {
    work: legacyWork,
    tries: 1,
    at: legacyAt,
    day: new Date(base).toISOString().slice(0, 10),
    sent: 1,
    conversation: 'conv-rev-backlog-1',
  });
  put('wake/reviews/ag-review-backlog.json', {
    day: '2020-01-01',
    sent: 0,
    items: {},
    limitFallbackAccepted: limitAccepted,
  });

  const started = Date.now();
  const [row] = await step({ send: async (_, text) => { sent.push(text); return { queued: true }; } }, { cwd });
  const elapsedMs = Date.now() - started;
  assert.equal(sent.length, 0, 'all proven legacy fallback reviews must migrate without replaying');
  assert.ok(['queued', 'unconfirmed'].includes(row.action));
  const ledger = JSON.parse(readFileSync(join(dir, 'wake/reviews/ag-review-backlog.json'), 'utf8'));
  assert.equal(Object.keys(ledger.limitFallbackHandoffs ?? {}).length, count, 'every proven fallback handoff identity must be persisted');
  assert.ok(elapsedMs < 3000, `expected linear review-backlog migration under 3s for ${count} reviews, took ${elapsedMs}ms`);
});

test('regression: legacy migration preserves last-handoff fallback selection for multi-handoff review jobs and sibling batch items', async t => {
  const { dir, configure, put, request, step, sent } = fixture(t);
  const { cwd, commits: [sha] } = repository(dir, 1);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const base = Date.now();
  const legacyAt = base - 5000;
  configure([{
    name: 'ag-multi-handoff',
    via: 'antigravity',
    conversation: 'conv-multi-1',
    agents: ['antigravity'],
    reviewPool: { ...pool, since: new Date(base - 30_000).toISOString(), maxPerDay: 2 },
  }]);
  // Two review handoffs grouped under the same (author, reviewer, sha) job, plus an unrelated sibling handoff.
  // Legacy non-receipt pushFallback selected the LAST handoff ("pr77-last"), so legacy memory.work hashed ["plain-sibling", "pr77-last"].
  request('pr77-first', { fromAgent: 'codex', toAgent: 'antigravity', commitSha: sha, goal: 'Review PR #77', createdAt: new Date(legacyAt - 4000).toISOString() });
  request('plain-sibling', { fromAgent: 'codex', toAgent: 'antigravity', mode: 'handoff', commitSha: undefined, goal: 'Sibling work', createdAt: new Date(legacyAt - 3000).toISOString() });
  request('pr77-last', { fromAgent: 'codex', toAgent: 'antigravity', commitSha: sha, goal: 'Review PR #77', createdAt: new Date(legacyAt - 2000).toISOString() });
  const { createHash } = await import('node:crypto');
  const jobId = createHash('sha256').update(JSON.stringify(['codex', 'antigravity', sha]).toLowerCase()).digest('hex');
  const legacyWork = createHash('sha256').update(JSON.stringify([['plain-sibling', 'pr77-last'], null])).digest('hex').slice(0, 16);
  mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
  put('wake/ag-multi-handoff.json', {
    work: legacyWork,
    tries: 1,
    at: legacyAt,
    day: new Date(base).toISOString().slice(0, 10),
    sent: 1,
    conversation: 'conv-multi-1',
    pendingLimitAccepted: [jobId],
  });
  put('wake/reviews/ag-multi-handoff.json', { day: '2020-01-01', sent: 0, items: {} });

  const send = async (_, text) => { sent.push(text); return { queued: true }; };
  const [first] = await step({ send }, { cwd });
  assert.equal(sent.length, 0, 'neither pr77-last nor plain-sibling should replay on upgrade');
  assert.equal(first.reviews.find(r => r.sha === sha)?.state, 'primary');
  const mem = JSON.parse(readFileSync(join(dir, 'wake/ag-multi-handoff.json'), 'utf8'));
  assert.deepEqual(Object.values(mem.items).filter(i => i.migrated).map(i => i.id).sort(), ['plain-sibling', 'pr77-last']);

  // Deleting target memory post-migration must still match the persisted pr77-last identity and not replay pr77-first.
  rmSync(join(dir, 'handoffs/plain-sibling.json'));
  rmSync(join(dir, 'wake/ag-multi-handoff.json'));
  const [afterDelete] = await step({ send }, { cwd });
  assert.equal(sent.length, 0, 'persisted pr77-last identity must prevent replay after target memory deletion');
  assert.equal(afterDelete.reviews.find(r => r.sha === sha)?.state, 'primary');
});

test('regression: legacy migration preserves fallback timestamp adjustment when createdAt < outbound activity < limitFallbackAt <= legacyAt', async t => {
  const { dir, configure, put, request, step, sent } = fixture(t);
  const { cwd, commits: [sha] } = repository(dir, 1);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const base = Date.now();
  const legacyAt = base - 5000;
  const origCreatedAt = new Date(legacyAt - 4000).toISOString();
  const outboundAt = new Date(legacyAt - 3000).toISOString();
  const siblingCreatedAt = new Date(legacyAt - 2000).toISOString();
  const limitFallbackAt = legacyAt - 1000;
  configure([{
    name: 'ag-adjusted-fallback',
    via: 'antigravity',
    conversation: 'conv-adjusted-1',
    agents: ['antigravity'],
    reviewPool: { ...pool, since: new Date(base - 30_000).toISOString(), maxPerDay: 2 },
  }]);
  // Original review handoff predates outbound activity, but became actionable when capped at limitFallbackAt > outboundAt.
  request('pr88-capped', { fromAgent: 'codex', toAgent: 'antigravity', commitSha: sha, goal: 'Review PR #88', createdAt: origCreatedAt });
  // Unrelated outbound reply by antigravity after pr88-capped creation but before limitFallbackAt.
  put('handoffs/ag-outbound.json', {
    id: 'ag-outbound',
    mode: 'ack',
    createdAt: outboundAt,
    fromAgent: 'antigravity',
    toAgent: 'claude',
    goal: 'Unrelated reply',
  });
  // Sibling handoff created between outbound activity and limitFallbackAt; under legacy adjusted timestamps it sorts BEFORE pr88-capped.
  request('sib-after-reply', { fromAgent: 'codex', toAgent: 'antigravity', mode: 'handoff', commitSha: undefined, goal: 'Sibling after reply', createdAt: siblingCreatedAt });
  const { createHash } = await import('node:crypto');
  const jobId = createHash('sha256').update(JSON.stringify(['codex', 'antigravity', sha]).toLowerCase()).digest('hex');
  const legacyWork = createHash('sha256').update(JSON.stringify([['sib-after-reply', 'pr88-capped'], null])).digest('hex').slice(0, 16);
  mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
  put('wake/ag-adjusted-fallback.json', {
    work: legacyWork,
    tries: 1,
    at: legacyAt,
    day: new Date(base).toISOString().slice(0, 10),
    sent: 1,
    conversation: 'conv-adjusted-1',
  });
  put('wake/reviews/ag-adjusted-fallback.json', {
    day: '2020-01-01',
    sent: 0,
    items: {},
    limitFallbackAt: { [jobId]: limitFallbackAt },
    limitFallbackAccepted: { [jobId]: legacyAt },
  });

  const send = async (_, text) => { sent.push(text); return { queued: true }; };
  const [first] = await step({ send }, { cwd });
  assert.equal(sent.length, 0, 'legacy delivered fallback and sibling must not replay when createdAt < outbound < limitFallbackAt <= legacyAt');
  assert.equal(first.reviews.find(r => r.sha === sha)?.state, 'primary');
  const mem = JSON.parse(readFileSync(join(dir, 'wake/ag-adjusted-fallback.json'), 'utf8'));
  assert.deepEqual(Object.values(mem.items).filter(i => i.migrated).map(i => i.id).sort(), ['pr88-capped', 'sib-after-reply']);
  const ledger = JSON.parse(readFileSync(join(dir, 'wake/reviews/ag-adjusted-fallback.json'), 'utf8'));
  const expectedIdentity = JSON.stringify([['antigravity', 'conv-adjusted-1'], 'handoff', 'pr88-capped', origCreatedAt, 'codex', 'antigravity']);
  assert.equal(ledger.limitFallbackHandoffs?.[jobId], expectedIdentity, 'persisted identity must retain original handoff createdAt');

  // Deleting target memory post-migration must still recognize pr88-capped by its original identity.
  rmSync(join(dir, 'handoffs/sib-after-reply.json'));
  rmSync(join(dir, 'wake/ag-adjusted-fallback.json'));
  const [afterDelete] = await step({ send }, { cwd });
  assert.equal(sent.length, 0, 'persisted original identity must prevent replay after target memory deletion');
  assert.equal(afterDelete.reviews.find(r => r.sha === sha)?.state, 'primary');
});

test('regression: failed proven fallback identity write during legacy migration is persisted, retried on recovery, and prevents replay after target-memory deletion', async t => {
  const { dir, configure, put, request, step, sent } = fixture(t);
  const { cwd, commits: [sha] } = repository(dir, 1);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const base = Date.now();
  const legacyAt = base - 5000;
  const origCreatedAt = new Date(legacyAt - 3000).toISOString();
  configure([{
    name: 'ag-identity-retry',
    via: 'antigravity',
    conversation: 'conv-retry-1',
    agents: ['antigravity'],
    reviewPool: { ...pool, since: new Date(base - 30_000).toISOString(), maxPerDay: 2 },
  }]);
  request('pr89-retry', { fromAgent: 'codex', toAgent: 'antigravity', commitSha: sha, goal: 'Review PR #89', createdAt: origCreatedAt });
  const { createHash } = await import('node:crypto');
  const jobId = createHash('sha256').update(JSON.stringify(['codex', 'antigravity', sha]).toLowerCase()).digest('hex');
  const legacyWork = createHash('sha256').update(JSON.stringify([['pr89-retry'], null])).digest('hex').slice(0, 16);
  const expectedIdentity = JSON.stringify([['antigravity', 'conv-retry-1'], 'handoff', 'pr89-retry', origCreatedAt, 'codex', 'antigravity']);
  mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
  put('wake/ag-identity-retry.json', {
    work: legacyWork,
    tries: 1,
    at: legacyAt,
    day: new Date(base).toISOString().slice(0, 10),
    sent: 1,
    conversation: 'conv-retry-1',
  });
  // Ledger already uses today's day so scheduleReviews does not save; only recordLimitFallbackAccepted writes to it.
  const today = new Date(base).toISOString().slice(0, 10);
  const ledgerPath = join(dir, 'wake/reviews/ag-identity-retry.json');
  put('wake/reviews/ag-identity-retry.json', {
    day: today,
    sent: 0,
    items: {},
    limitFallbackAccepted: { [jobId]: legacyAt },
  });

  const send = async (_, text) => { sent.push(text); return { queued: true }; };
  const rename = fs.renameSync;
  let ledgerWriteBlocked = true;
  try {
    fs.renameSync = (src, dest) => {
      if (ledgerWriteBlocked && dest === ledgerPath) {
        throw Object.assign(new Error('read-only review ledger'), { code: 'EROFS' });
      }
      return rename(src, dest);
    };
    syncBuiltinESMExports();

    // Pass 1: migration succeeds in target memory, but writing proven identity to the review ledger fails.
    const [pass1] = await step({ send }, { cwd });
    assert.equal(sent.length, 0, 'migrated fallback must not replay when ledger identity write fails');
    assert.match(String(pass1.reviewError ?? ''), /Review state update failed/);
    const mem1 = JSON.parse(readFileSync(join(dir, 'wake/ag-identity-retry.json'), 'utf8'));
    assert.equal(mem1.work, undefined);
    assert.deepEqual(mem1.pendingLimitHandoffs?.[jobId], { identity: expectedIdentity, at: legacyAt },
      'unflushed proven fallback identity must be persisted in target memory for retry');
    const ledger1 = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    assert.equal(ledger1.limitFallbackHandoffs?.[jobId], undefined);

    // Pass 2: ledger recovers; pending identity write is retried and cleared from target memory.
    ledgerWriteBlocked = false;
    const [pass2] = await step({ send }, { cwd });
    assert.equal(sent.length, 0);
    assert.equal(pass2.reviewError, undefined);
    const ledger2 = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    assert.equal(ledger2.limitFallbackHandoffs?.[jobId], expectedIdentity,
      'pending fallback identity must be flushed into review ledger once writable');
    assert.equal(ledger2.limitFallbackAccepted?.[jobId], legacyAt,
      'flushing pending identity must preserve original limitFallbackAccepted timestamp');
    const mem2 = JSON.parse(readFileSync(join(dir, 'wake/ag-identity-retry.json'), 'utf8'));
    assert.equal(mem2.pendingLimitHandoffs, undefined, 'flushed pendingLimitHandoffs must be cleared from target memory');
  } finally {
    fs.renameSync = rename;
    syncBuiltinESMExports();
  }

  // Pass 3: target memory is deleted; persisted identity in the recovered ledger still prevents replay.
  rmSync(join(dir, 'wake/ag-identity-retry.json'));
  const [pass3] = await step({ send }, { cwd });
  assert.equal(sent.length, 0, 'recovered persisted identity must prevent replay after target memory deletion');
  assert.equal(pass3.reviews.find(r => r.sha === sha)?.state, 'primary');
});

test('regression: oversized review fallback marked stuck without sending is not treated as dispatched and recovers in review pool after cap rollover', async t => {
  const { dir, configure, put, request, step, sent } = fixture(t);
  const { cwd, commits: [sha] } = repository(dir, 1);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const base = Date.now();
  const today = new Date(base).toISOString().slice(0, 10);
  // Enough aliases to push even the compact receipt notice above MAX_RECEIPT_NOTICE_CHARS (16,000 chars)
  // while keeping handoff filenames short and cross-platform.
  const manyAgents = ['antigravity', ...Array.from({ length: 1200 }, (_, i) => `ag-alias-${String(i).padStart(6, '0')}`)];
  configure([{
    name: 'ag-oversized-review',
    via: 'antigravity',
    conversation: 'conv-oversized-rev-1',
    agents: manyAgents,
    reviewPool: { ...pool, since: new Date(base - 30_000).toISOString(), maxPerDay: 1 },
  }]);
  request('pr90-oversized', { fromAgent: 'codex', toAgent: 'antigravity', commitSha: sha, goal: 'Review PR #90', createdAt: new Date(base - 2000).toISOString() });
  mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
  // Pool daily cap is exhausted today, forcing primary fallback.
  put('wake/reviews/ag-oversized-review.json', { day: today, sent: 1, items: {} });

  const send = async (_, text) => { sent.push(text); return { queued: true }; };
  let launches = 0;
  const session = async () => { launches++; return { sha, verdict: 'approve', summary: 'Pool recovered oversized fallback.' }; };

  const [capped] = await step({ send, session }, { cwd });
  assert.equal(launches, 0);
  assert.equal(sent.length, 0, 'oversized fallback must not be sent');
  assert.equal(capped.action, 'stuck');
  assert.deepEqual(capped.mail, ['pr90-oversized']);
  const mem1 = JSON.parse(readFileSync(join(dir, 'wake/ag-oversized-review.json'), 'utf8'));
  const stuckEntry = Object.values(mem1.items).find(i => i.id === 'pr90-oversized');
  assert.equal(stuckEntry?.state, 'stuck');
  assert.equal(stuckEntry?.reason, 'oversized');

  // Next day rollover resets pool quota; oversized undelivered entry must NOT count as dispatched so pool recovers it.
  const ledger = JSON.parse(readFileSync(join(dir, 'wake/reviews/ag-oversized-review.json'), 'utf8'));
  ledger.day = '2020-01-01';
  put('wake/reviews/ag-oversized-review.json', ledger);
  const [recovered] = await step({ send, session }, { cwd });
  assert.equal(launches, 1, 'pool must recover oversized review fallback after daily cap rollover');
  assert.equal(recovered.reviews.find(r => r.sha === sha)?.state, 'reviewed');
  assert.equal(sent.length, 0);

  // Subsequent pass marks the stuck ledger item as reviewed once the verdict is recorded.
  const [settled] = await step({ send, session }, { cwd });
  assert.equal(settled.action, 'none');
  const mem2 = JSON.parse(readFileSync(join(dir, 'wake/ag-oversized-review.json'), 'utf8'));
  assert.equal(Object.values(mem2.items).find(i => i.id === 'pr90-oversized')?.state, 'reviewed');
});

test('regression: changing Antigravity conversation while retaining route memory does not carry old-session dispatch into new session', async t => {
  const { dir, configure, put, request, step, sent } = fixture(t);
  const { cwd, commits: [sha] } = repository(dir, 1);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const base = Date.now();
  const today = new Date(base).toISOString().slice(0, 10);
  const baseRoute = {
    name: 'ag-conv-retain',
    via: 'antigravity',
    conversation: 'conv-retain-1',
    agents: ['antigravity'],
    reviewPool: { ...pool, since: new Date(base - 30_000).toISOString(), maxPerDay: 1 },
  };
  configure([baseRoute]);
  request('pr91-retain', { fromAgent: 'codex', toAgent: 'antigravity', commitSha: sha, goal: 'Review PR #91', createdAt: new Date(base - 2000).toISOString() });
  mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
  // Exhaust pool cap so pr91-retain is dispatched to primary conv-retain-1 and recorded in wake/ag-conv-retain.json.
  put('wake/reviews/ag-conv-retain.json', { day: today, sent: 1, items: {} });

  const send = async (_, text) => { sent.push(text); return { queued: true }; };
  let launches = 0;
  const session = async () => { launches++; return { sha, verdict: 'approve', summary: 'Reviewed in pool after session change.' }; };

  const [first] = await step({ send, session }, { cwd });
  assert.equal(launches, 0);
  assert.equal(first.action, 'queued');
  assert.equal(sent.length, 1);

  // Switch conversation to conv-retain-2 WITHOUT deleting wake/ag-conv-retain.json, and roll over pool quota.
  // Old-session dispatch from conv-retain-1 must NOT block conv-retain-2's pool or primary handling.
  configure([{ ...baseRoute, conversation: 'conv-retain-2' }]);
  const ledger = JSON.parse(readFileSync(join(dir, 'wake/reviews/ag-conv-retain.json'), 'utf8'));
  ledger.day = '2020-01-01';
  put('wake/reviews/ag-conv-retain.json', ledger);

  const [second] = await step({ send, session }, { cwd });
  assert.equal(launches, 1, 'old-session dispatch in retained route memory must not block new session');
  assert.equal(second.reviews.find(r => r.sha === sha)?.state, 'reviewed');
});

test('regression: repeated ENOENT launch failures reaching stuck do not count as dispatched and recover in pool after quota rollover', async t => {
  const { dir, configure, put, request, step, sent } = fixture(t);
  const { cwd, commits: [sha] } = repository(dir, 1);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const base = Date.now();
  const today = new Date(base).toISOString().slice(0, 10);
  configure([{
    name: 'ag-enoent-stuck',
    via: 'antigravity',
    conversation: 'conv-enoent-1',
    agents: ['antigravity'],
    reviewPool: { ...pool, since: new Date(base - 30_000).toISOString(), maxPerDay: 1 },
  }], { maxTries: 2, retryMin: 1 });
  request('pr92-enoent', { fromAgent: 'codex', toAgent: 'antigravity', commitSha: sha, goal: 'Review PR #92', createdAt: new Date(base - 2000).toISOString() });
  mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
  put('wake/reviews/ag-enoent-stuck.json', { day: today, sent: 1, items: {} });

  const failEnoent = async () => { throw Object.assign(new Error('language_server.exe missing'), { code: 'ENOENT' }); };
  let launches = 0;
  const session = async () => { launches++; return { sha, verdict: 'approve', summary: 'Pool recovered after ENOENT stuck.' }; };

  // Attempt 1: ENOENT -> failed.
  const [try1] = await step({ send: failEnoent, session }, { cwd });
  assert.equal(try1.action, 'failed');
  assert.equal(launches, 0);

  // Age past retryMin so Attempt 2 hits maxTries (2) -> stuck with reason 'launch-failed'.
  const memPath = join(dir, 'wake/ag-enoent-stuck.json');
  const mem1 = JSON.parse(readFileSync(memPath, 'utf8'));
  for (const item of Object.values(mem1.items)) item.at -= 120_000;
  put('wake/ag-enoent-stuck.json', mem1);

  const [try2] = await step({ send: failEnoent, session }, { cwd });
  assert.equal(try2.action, 'stuck');
  assert.equal(launches, 0);
  const mem2 = JSON.parse(readFileSync(memPath, 'utf8'));
  const stuckItem = Object.values(mem2.items).find(i => i.id === 'pr92-enoent');
  assert.equal(stuckItem?.state, 'stuck');
  assert.equal(stuckItem?.reason, 'launch-failed');
  assert.equal(stuckItem?.queued, undefined);

  // Quota rolls over: definitively undelivered launch-failed item must NOT count as dispatched so pool recovers it.
  const ledger = JSON.parse(readFileSync(join(dir, 'wake/reviews/ag-enoent-stuck.json'), 'utf8'));
  ledger.day = '2020-01-01';
  put('wake/reviews/ag-enoent-stuck.json', ledger);

  const [recovered] = await step({ send: async (_, text) => { sent.push(text); return { queued: true }; }, session }, { cwd });
  assert.equal(launches, 1, 'pool must recover review after repeated ENOENT stuck + daily rollover');
  assert.equal(recovered.reviews.find(r => r.sha === sha)?.state, 'reviewed');
  assert.equal(sent.length, 0);

  const [settled] = await step({ send: async () => { throw new Error('should not send'); }, session }, { cwd });
  assert.equal(settled.action, 'none');
  const mem3 = JSON.parse(readFileSync(memPath, 'utf8'));
  const resolvedItem = Object.values(mem3.items).find(i => i.id === 'pr92-enoent');
  assert.equal(resolvedItem?.state, 'reviewed');
  assert.equal(resolvedItem?.reason, undefined);
});

test('regression: pre-upgrade Codex stuck entry without reason or queued flag is excluded from dispatched and recovers in pool after rollover', async t => {
  const { dir, configure, put, request, step, sent } = fixture(t);
  const { cwd, commits: [sha] } = repository(dir, 1);
  const base = Date.now();
  const createdAt = new Date(base - 4000).toISOString();
  configure([{
    ...route,
    reviewPool: { ...pool, since: new Date(base - 30_000).toISOString(), maxPerDay: 1 },
  }]);
  request('pr93-legacy-codex-stuck', { fromAgent: 'alice', toAgent: 'codex', commitSha: sha, goal: 'Review PR #93', createdAt });
  const { createHash } = await import('node:crypto');
  const ack = 'wake-ack-' + createHash('sha256')
    .update(JSON.stringify([route.thread, 'handoff', 'pr93-legacy-codex-stuck', createdAt, 'alice', 'codex']))
    .digest('hex').slice(0, 16);
  mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
  // Seed pre-upgrade Codex target memory written after exhausting known launch failures (no `reason`, no `queued`).
  put('wake/audit.json', {
    day: new Date(base).toISOString().slice(0, 10),
    sent: 3,
    items: {
      [ack]: { id: 'pr93-legacy-codex-stuck', from: 'alice', to: 'codex', created: Date.parse(createdAt), at: base - 2000, tries: 3, state: 'stuck' },
    },
  });
  put('wake/reviews/audit.json', { day: '2020-01-01', sent: 1, items: {} });

  let launches = 0;
  const session = async () => { launches++; return { sha, verdict: 'approve', summary: 'Pool recovered pre-upgrade Codex stuck item.' }; };
  const [recovered] = await step({ send: async (_, text) => { sent.push(text); return { queued: true }; }, session }, { cwd });
  assert.equal(launches, 1, 'pre-upgrade Codex stuck entry without queued must not block pool recovery after rollover');
  assert.equal(recovered.reviews.find(r => r.sha === sha)?.state, 'reviewed');
  assert.equal(sent.length, 0);
});

test('regression: unproven multi-handoff fallback failing with ENOENT during legacy migration preserves selected handoff, retry backoff, and attempt count', async t => {
  const { dir, configure, put, request, step, sent } = fixture(t);
  const { cwd, commits: [sha] } = repository(dir, 1);
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.ANTIGRAVITY_LS_ADDRESS = 'localhost:49694';
  t.after(() => {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
  });
  const base = Date.now();
  const legacyAt = base - 5000;
  const today = new Date(base).toISOString().slice(0, 10);
  configure([{
    name: 'ag-multi-enoent',
    via: 'antigravity',
    conversation: 'conv-multi-enoent-1',
    agents: ['antigravity'],
    reviewPool: { ...pool, since: new Date(base - 30_000).toISOString(), maxPerDay: 1 },
  }], { retryMin: 5, maxTries: 2 });
  // Two review handoffs grouped under one review job; legacy memory has an UNPROVEN/mismatched work hash.
  request('pr94-first', { fromAgent: 'codex', toAgent: 'antigravity', commitSha: sha, goal: 'Review PR #94 first', createdAt: new Date(legacyAt - 4000).toISOString() });
  request('pr94-last', { fromAgent: 'codex', toAgent: 'antigravity', commitSha: sha, goal: 'Review PR #94 last', createdAt: new Date(legacyAt - 2000).toISOString() });
  mkdirSync(join(dir, 'wake/reviews'), { recursive: true });
  put('wake/ag-multi-enoent.json', {
    work: '0000000000000000',
    tries: 1,
    at: legacyAt,
    day: today,
    sent: 1,
    conversation: 'conv-multi-enoent-1',
  });
  put('wake/reviews/ag-multi-enoent.json', { day: today, sent: 1, items: {} });

  let attempts = 0;
  const failEnoent = async (_, text) => {
    attempts++;
    sent.push(text);
    throw Object.assign(new Error('missing language_server.exe'), { code: 'ENOENT' });
  };

  // Pass 1 (migration): legacyMemory selects pr94-last; ENOENT leaves it failed with tries=1.
  const [pass1] = await step({ send: failEnoent }, { cwd });
  assert.equal(pass1.action, 'failed');
  assert.deepEqual(pass1.mail, ['pr94-last']);
  assert.equal(attempts, 1);

  // Pass 2 (immediately after, before retryMin): must keep pr94-last and respect backoff instead of switching to pr94-first.
  const [pass2] = await step({ send: failEnoent }, { cwd });
  assert.equal(pass2.action, 'failed');
  assert.deepEqual(pass2.mail, ['pr94-last']);
  assert.equal(attempts, 1, 'must not immediately send pr94-first and bypass retryMin backoff');

  // Age pr94-last past retryMin: Pass 3 retries pr94-last and increments tries to 2 (reaching maxTries=2 -> stuck).
  const memPath = join(dir, 'wake/ag-multi-enoent.json');
  const mem = JSON.parse(readFileSync(memPath, 'utf8'));
  for (const item of Object.values(mem.items)) item.at -= 6 * 60_000;
  put('wake/ag-multi-enoent.json', mem);

  const [pass3] = await step({ send: failEnoent }, { cwd });
  assert.equal(pass3.action, 'stuck');
  assert.deepEqual(pass3.mail, ['pr94-last']);
  assert.equal(attempts, 2);
  const finalMem = JSON.parse(readFileSync(memPath, 'utf8'));
  assert.equal(Object.keys(finalMem.items).length, 1, 'must not create a duplicate item for pr94-first');
  const only = Object.values(finalMem.items)[0];
  assert.equal(only.id, 'pr94-last');
  assert.equal(only.tries, 2);
  assert.equal(only.state, 'stuck');
});
