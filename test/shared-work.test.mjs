import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createBatch, runBatch } from '../skills/agent-coop/scripts/batch.mjs';
import { atomicWriteJson, withTxnLock } from '../skills/agent-coop/scripts/coop.mjs';

const script = fileURLToPath(new URL('../skills/agent-coop/scripts/coop.mjs', import.meta.url));
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'shared-work-'));
  t.after(() => rmSync(root, { force: true, recursive: true, maxRetries: 5 }));
  const cwd = join(root, 'repo');
  const env = { ...process.env, AGENT_COOP_DIR: '', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.org',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.org' };
  function run(bin, args, code = 0, dir = cwd) {
    const r = spawnSync(bin, args, { cwd: dir, env, encoding: 'utf8', windowsHide: true });
    assert.equal(r.status, code, [args.join(' '), r.stderr, r.stdout].join('\n'));
    return (code && r.stderr ? r.stderr : r.stdout).trim();
  }
  run('git', ['init', '-b', 'main', cwd], 0, root);
  const git = (...args) => run('git', args);
  const coop = (args, code, dir) => run(process.execPath, [script, ...args], code, dir);
  const commit = (name, value) => {
    writeFileSync(join(cwd, name), value);
    git('add', name);
    git('commit', '-m', value);
  };
  commit('base', 'initial');
  coop(['init', '--team']);
  function runGit(args, dir = cwd, input) {
    const r = spawnSync('git', args, { cwd: dir, env, input, encoding: 'utf8', windowsHide: true });
    return { status: r.status, stdout: r.stdout.trim(), stderr: r.stderr, error: r.error };
  }
  return { root, cwd, coop, git, commit, runGit };
}

test('team work is visible across worktrees and cannot be overwritten by a second session', t => {
  const { root, git, coop } = fixture(t);
  const peer = join(root, 'peer');
  git('worktree', 'add', '-b', 'other', peer);
  const claim = ['claim', '--agent', 'a', '--files', 'src', '--branch', 'main'];
  coop(claim, 64);
  coop([...claim, '--feature', 'tax']);
  coop([...claim, '--feature', 'tax']);
  const collision = JSON.parse(coop([...claim, '--branch', 'other', '--feature', 'cash', '--json'], 2, peer));
  assert.equal(collision.code, 'SESSION_COLLISION');
  assert.equal(collision.needsHuman, true);
  coop(['claim', '--agent', 'b', '--branch', 'other', '--files', 'other', '--feature', 'tax'], 2, peer);
  const status = JSON.parse(coop(['status', '--json'], 0, peer));
  assert.equal(status.claims[0].feature, 'tax');
  assert.equal(status.updates.length, 3);
  assert.equal(status.escalationCount, 2);
  assert.match(status.updates[0].text, /NEEDS_HUMAN feature_overlap/);
  coop(['release', '--agent', 'a']);
  const mail = JSON.parse(coopMailbox(peer));
  assert.deepEqual(mail.events.map(e => e.to), ['all', 'all', 'all', 'all']);
  assert.match(mail.events[0].text, /tax.*main.*src/);
  assert.match(mail.events.at(-1).text, /Released/);
  coop([...claim, '--feature', 'tax', '--role', 'architect', '--human-approved=true'], 2);
});

function coopMailbox(cwd) {
  return spawnSync(process.execPath, [join(script, '..', 'mailbox.mjs'), 'read', 'b'], {
    cwd, env: { ...process.env, AGENT_COOP_DIR: '' }, encoding: 'utf8', windowsHide: true
  }).stdout;
}

test('a counter cannot be settled by timeout, scope, explicit override or a later agreement', t => {
  const { coop } = fixture(t);
  const topic = ['--topic', 'format', '--agent', 'a'];
  coop(['debate', 'open', ...topic, '--summary', 'file format', '--proposal', 'json', '--tier', 'contract']);
  coop(['debate', 'resolve', ...topic, '--decision', 'json'], 2);
  coop(['debate', 'timeout', ...topic, '--force'], 2);
  coop(['debate', 'reply', ...topic, '--agent', 'b', '--stance', 'counter', '--proposal', 'csv']);
  coop(['debate', 'open', ...topic, '--summary', 'file format', '--proposal', 'json', '--new-evidence', 'try again'], 2);
  for (const invalid of ['', 'true', 'false']) coop(['debate', 'resolve', ...topic, '--human-approved=' + invalid], 2);
  coop(['debate', 'resolve', ...topic, '--scope-owner', 'a', '--decision', 'json'], 2);
  coop(['debate', 'timeout', ...topic, '--force'], 2);
  coop(['debate', 'reply', ...topic, '--stance', 'agree'], 2);
  assert.equal(JSON.parse(coop(['status', '--json'])).debates[0].status, 'NEEDS_HUMAN');
  const result = JSON.parse(coop(['debate', 'resolve', ...topic, '--human-approved', 'Use csv', '--json']));
  assert.equal(result.resolution.decision, 'Use csv');
  assert.equal(result.resolution.winnerAgent, null);
});

test('upgrading a legacy claim keeps previous paths reserved', t => {
  const { coop } = fixture(t);
  const claim = ['claim', '--agent', 'a', '--branch', 'main'];
  coop(['init', '--no-team']);
  coop(['claim', '--agent', 'a', '--files', 'existing']);
  coop(['init', '--team']);
  coop([...claim, '--feature', 'tax', '--files', 'extra,Existing']);
  const status = JSON.parse(coop(['status', '--json']));
  assert.deepEqual(status.claims[0].paths.map(p => p.toLowerCase()).sort(), ['existing', 'extra']);
  assert.equal(status.updates.length, 1);
  coop(['release', '--agent', 'a', '--files', 'EXTRA']);
  assert.match(JSON.parse(coop(['status', '--json'])).updates[0].text, /remaining \[existing\]/i);
});

test('a council majority with dissent escalates instead of settling the decision', t => {
  const { coop, root } = fixture(t);
  const council = (action, agent, ...args) => coop(['council', action, '--topic', 'format', '--agent', agent, ...args]);
  council('open', 'a', '--summary', 'file format', '--proposal', 'json', '--peers', 'b,c');
  for (const agent of ['b', 'c']) council('critique', agent, '--stance', 'concern', '--body', 'consider size');
  for (const agent of ['a', 'b']) council('vote', agent, '--verdict', 'approve');
  coop(['council', 'resolve', '--topic', 'format', '--agent', 'a', '--force'], 4);
  council('vote', 'c', '--verdict', 'dissent', '--note', 'csv is smaller');
  coop(['council', 'resolve', '--topic', 'format', '--agent', 'a', '--decision', 'json'], 2);
  const body = join(root, 'proposal.md');
  writeFileSync(body, 'replacement proposal');
  coop(['council', 'resolve', '--topic', 'format', '--agent', 'a', '--body-file', body], 2);
  const result = JSON.parse(council('resolve', 'a', '--mode', 'majority-with-dissent', '--json'));
  assert.equal(result.status, 'NEEDS_HUMAN');
});

test('a human vote cannot be overridden by a forced majority', t => {
  const { coop } = fixture(t);
  const council = (action, agent, ...args) => coop(['council', action, '--topic', 'value', '--agent', agent, ...args]);
  council('open', 'a', '--summary', 'boundary', '--proposal', 'one', '--peers', 'b,c');
  for (const agent of ['b', 'c']) council('critique', agent, '--stance', 'concern', '--body', 'consider zero');
  council('vote', 'b', '--verdict', 'needs-human', '--note', 'product decision');
  const result = JSON.parse(council('resolve', 'a', '--mode', 'majority-with-dissent', '--force', '--json'));
  assert.equal(result.status, 'NEEDS_HUMAN');
});

test('batch execution requires a heavy slot, an owner, an environment and direct argv', t => {
  const { coop } = fixture(t);
  const args = ['run', '--batch', 'a'.repeat(64), '--agent', 'a', '--context', 'env'];
  const job = ['--', process.execPath, '--version'];
  coop([...args, '--slot', 'light', ...job], 64);
  coop([...args, '--shell', 'node --version'], 64);
  coop([...args, '--context=', ...job], 64);
  coop([...args, '--agent=', ...job], 64);
  coop(['run', '--no-batch', ...job]);
});

test('one combined candidate, one run, changed refs and dirty worktrees block reuse', async t => {
  const { root, cwd, coop, git, commit, runGit } = fixture(t);
  git('switch', '-c', 'first');
  commit('x', 'one');
  git('switch', '-c', 'second', 'main');
  commit('y', 'two');
  const create = ['batch', '--agent', 'runner', '--base', 'refs/heads/main', '--json', '--refs'];
  const batch = JSON.parse(coop([...create, 'refs/heads/first,refs/heads/second']));
  const again = [...create, 'refs/heads/first,refs/heads/second'];
  coop([...again, '--agent', 'other'], 2);
  assert.equal(JSON.parse(coop(['status', '--json'])).escalationCount, 1);
  // Simulate interruption between writing the manifest and anchoring the object.
  git('update-ref', '-d', 'refs/coop/batches/' + batch.id);
  assert.equal(JSON.parse(coop([...create, 'refs/heads/second,refs/heads/first'])).head, batch.head);
  assert.equal(git('branch', '--show-current'), 'second');
  const dir = join(root, 'integration');
  git('worktree', 'add', '--detach', dir, batch.head);
  assert.equal(readFileSync(join(dir, 'x'), 'utf8'), 'one');
  assert.equal(readFileSync(join(dir, 'y'), 'utf8'), 'two');
  const count = join(root, 'count');
  const args = ['run', '--agent', 'runner', '--batch', batch.id, '--context', 'env1'];
  const job = ['--', process.execPath, '-e', "require('node:fs').appendFileSync(process.argv[1], 'x')", count];
  coop(['init', '--max-heavy-slots', '2']);
  assert.match(coop([...args, ...job], 2, dir), /single heavy slot/);
  coop(['init', '--max-heavy-slots', '1']);
  const stateDir = join(cwd, '.git', 'agent-coop');
  const tools = { CliError: Error, withTxnLock, atomicWriteJson, announce: () => {}, runGit };
  await assert.rejects(runBatch(tools, { cwd: dir, stateDir, agent: 'runner', id: batch.id,
    context: 'lease', command: job, ownsSlot: () => false, execute: () => assert.fail('lost lease') }), /lease lost/);
  coop([...args, ...job], 2, cwd);
  const launch = () => promisify(execFile)(process.execPath, [script, ...args, ...job], {
    cwd: dir, windowsHide: true, env: { ...process.env, AGENT_COOP_DIR: '' }
  });
  const runs = await Promise.all([launch(), launch()]);
  assert.equal(runs.filter(r => r.stderr.includes('Reusing passed batch')).length, 1);
  coop([...args, ...job], 0, dir);
  assert.equal(readFileSync(count, 'utf8'), 'x');
  coop([...args, '--context', 'env2', ...job], 0, dir);
  assert.equal(readFileSync(count, 'utf8'), 'xx');
  const failed = ['--', process.execPath, '-e', "const fs=require('node:fs'); if(fs.readFileSync(process.argv[1], 'utf8')==='xx'){fs.appendFileSync(process.argv[1],'f'); fs.writeFileSync('report','failed'); process.exit(7)}", count];
  coop([...args, ...failed], 7, dir);
  assert.match(JSON.parse(coop(['status', '--json'])).updates[0].text, /failed/);
  unlinkSync(join(dir, 'report'));
  coop([...args, ...failed], 2, dir);
  coop([...args, '--retry', ...failed], 0, dir);
  coop([...args, ...failed], 0, dir);
  assert.equal(readFileSync(count, 'utf8'), 'xxf');
  const stale = ['--', process.execPath, '-e', "require('node:fs').writeFileSync('report', 'dirty')"];
  coop([...args, ...stale], 2, dir);
  assert.match(JSON.parse(coop(['status', '--json'])).updates[0].text, /invalid/);
  unlinkSync(join(dir, 'report'));
  writeFileSync(join(dir, 'x'), 'changed');
  coop([...args, ...job], 2, dir);
  writeFileSync(join(dir, 'x'), 'one');
  commit('y', 'new');
  coop([...args, ...job], 2, dir);
  assert.equal(readFileSync(count, 'utf8'), 'xxf');
});

test('a conflicting batch escalates without modifying refs or working files', t => {
  const { git, coop, commit } = fixture(t);
  git('switch', '-c', 'left');
  commit('base', 'left');
  git('switch', '-c', 'right', 'main');
  commit('base', 'right');
  const refs = git('show-ref');
  const diagnostic = coop(['batch', '--agent', 'runner', '--base', 'refs/heads/main', '--refs', 'refs/heads/left,refs/heads/right'], 2);
  assert.match(diagnostic, /CONFLICT.*base/i);
  assert.equal(git('show-ref'), refs);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(JSON.parse(coop(['status', '--json'])).escalationCount, 1);
});

test('a concurrent ref move at publication leaves no stale anchor', t => {
  const { cwd, git, commit, runGit } = fixture(t);
  git('switch', '-c', 'left');
  commit('x', 'one');
  git('switch', '-c', 'right', 'main');
  commit('y', 'two');
  const tools = {
    CliError: Error, announce: () => {}, withTxnLock, runGit, retryFs: fn => fn(),
    atomicWriteJson(path, data) {
      atomicWriteJson(path, data);
      git('update-ref', 'refs/heads/left', 'main');
    }
  };
  assert.throws(() => createBatch(tools, {
    cwd, stateDir: join(cwd, '.git', 'agent-coop'), agent: 'runner', base: 'refs/heads/main',
    refs: ['refs/heads/left', 'refs/heads/right']
  }), /Cannot pin batch/);
  assert.equal(git('for-each-ref', 'refs/coop/batches'), '');
  assert.deepEqual(readdirSync(join(cwd, '.git', 'agent-coop', 'batches')), []);
});

test('a pruned unpublished candidate can be rebuilt after interruption', t => {
  const { cwd, git, coop, commit } = fixture(t);
  git('switch', '-c', 'left');
  commit('x', 'one');
  git('switch', '-c', 'right', 'main');
  commit('y', 'two');
  const args = ['batch', '--agent', 'runner', '--base', 'refs/heads/main', '--refs', 'refs/heads/left,refs/heads/right', '--json'];
  const batch = JSON.parse(coop(args));
  git('update-ref', '-d', 'refs/coop/batches/' + batch.id);
  const file = join(cwd, '.git', 'agent-coop', 'batches', batch.id + '.json');
  atomicWriteJson(file, { ...batch, head: 'a'.repeat(batch.head.length) });
  const rebuilt = JSON.parse(coop(args));
  assert.equal(git('rev-parse', 'refs/coop/batches/' + batch.id), rebuilt.head);
  git('update-ref', '-d', 'refs/coop/batches/' + batch.id);
  assert.equal(JSON.parse(coop([...args, '--agent', 'other'])).agent, 'other');
});

test('a malformed mailbox does not hide active claims or silently discard the error', t => {
  const { cwd, coop } = fixture(t);
  coop(['claim', '--agent', 'a', '--feature', 'tax', '--branch', 'main', '--files', 'src']);
  writeFileSync(join(cwd, '.git', 'agent-coop', 'mail.jsonl'), '{broken\n', { flag: 'a' });
  const status = JSON.parse(coop(['status', '--json']));
  assert.equal(status.claims[0].agent, 'a');
  assert.match(status.mailError, /mail.jsonl/);
  assert.equal(status.updates.length, 1);
  writeFileSync(join(cwd, '.git', 'agent-coop', 'mail.jsonl'), '{"id":"unfinished"}');
  assert.match(JSON.parse(coop(['status', '--json'])).mailError, /mail.jsonl/);
});

test('damaged mail falls back to quiet handoffs without changing claims, debates or batch outcomes', t => {
  const { root, cwd, coop, git, commit } = fixture(t);
  const mail = join(cwd, '.git', 'agent-coop', 'mail.jsonl');
  writeFileSync(mail, '{incomplete');
  const claim = ['claim', '--agent', 'a', '--feature', 'tax', '--branch', 'main', '--files', 'src'];
  assert.equal(JSON.parse(coop([...claim, '--json'])).claimed, true);
  assert.equal(JSON.parse(coop(['release', '--agent', 'a', '--json'])).released, true);
  const topic = ['--topic', 'format', '--agent', 'a'];
  coop(['debate', 'open', ...topic, '--summary', 'file format', '--proposal', 'json']);
  coop(['debate', 'reply', ...topic, '--agent', 'b', '--stance', 'counter', '--proposal', 'csv']);
  assert.equal(JSON.parse(coop(['status', '--json'])).debates[0].status, 'NEEDS_HUMAN');
  coop(['debate', 'resolve', ...topic, '--human-approved', 'Use csv']);
  git('switch', '-c', 'left');
  commit('x', 'one');
  git('switch', '-c', 'right', 'main');
  commit('y', 'two');
  const batch = JSON.parse(coop(['batch', '--agent', 'a', '--base', 'refs/heads/main',
    '--refs', 'refs/heads/left,refs/heads/right', '--json']));
  const dir = join(root, 'merged');
  git('worktree', 'add', '--detach', dir, batch.head);
  const count = join(root, 'count');
  const run = ['run', '--agent', 'a', '--batch', batch.id, '--context', 'test', '--',
    process.execPath, '-e', "require('node:fs').appendFileSync(process.argv[1], 'x')", count];
  coop(run, 0, dir);
  coop(run, 0, dir);
  assert.equal(readFileSync(count, 'utf8'), 'x');
  assert.equal(readFileSync(mail, 'utf8'), '{incomplete');
  const handoffs = JSON.parse(coop(['handoff', 'list', '--json'])).handoffs;
  assert.equal(handoffs.length, 7);
  assert.ok(handoffs.every(h => h.mode === 'status' && h.toAgent === 'all'));
  assert.ok(handoffs.some(h => h.goal.includes('passed')));
});

test('Git operational failures preserve diagnostics and never fabricate a conflict', t => {
  const { cwd, git, coop, commit, runGit } = fixture(t);
  git('switch', '-c', 'left');
  commit('x', 'one');
  git('switch', '-c', 'right', 'main');
  commit('y', 'two');
  const stateDir = join(cwd, '.git', 'agent-coop');
  const options = { cwd, stateDir, agent: 'runner', base: 'refs/heads/main',
    refs: ['refs/heads/left', 'refs/heads/right'] };
  for (const command of ['merge-tree', 'update-ref']) {
    const tools = {
      CliError: Error, withTxnLock, atomicWriteJson, retryFs: fn => fn(),
      announce: () => assert.fail('unexpected announcement'),
      appendJsonLineAtomic: () => assert.fail('false escalation'),
      runGit: (args, dir, input) => args[0] === command
        ? { status: 127, error: new Error('test Git unavailable') } : runGit(args, dir, input)
    };
    assert.throws(() => createBatch(tools, options), /test Git unavailable/);
    assert.equal(JSON.parse(coop(['status', '--json'])).escalationCount, 0);
    assert.equal(git('for-each-ref', 'refs/coop/batches'), '');
  }
});
