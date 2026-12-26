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
