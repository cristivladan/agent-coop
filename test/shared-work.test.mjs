import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';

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
    return r.stdout.trim();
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
  return { root, cwd, coop, git, commit };
}

test('team work is visible across worktrees and cannot be overwritten by a second session', t => {
  const { root, git, coop } = fixture(t);
  const peer = join(root, 'peer');
  git('worktree', 'add', '-b', 'other', peer);
  const claim = ['claim', '--agent', 'a', '--files', 'src', '--branch', 'main'];
  coop(claim, 64);
  coop([...claim, '--feature', 'tax']);
  coop([...claim, '--feature', 'tax']);
  coop([...claim, '--branch', 'other', '--feature', 'cash'], 2, peer);
  coop(['claim', '--agent', 'b', '--branch', 'other', '--files', 'other', '--feature', 'tax'], 2, peer);
  const status = JSON.parse(coop(['status', '--json'], 0, peer));
  assert.equal(status.claims[0].feature, 'tax');
  assert.equal(status.updates.length, 3);
  assert.match(status.updates[0].text, /NEEDS_HUMAN feature_overlap/);
  coop(['release', '--agent', 'a']);
  const mail = JSON.parse(coopMailbox(peer));
  assert.deepEqual(mail.events.map(e => e.to), ['all', 'all', 'all', 'all']);
  assert.match(mail.events[0].text, /tax.*main.*src/);
  assert.match(mail.events.at(-1).text, /Released/);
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
  coop(['debate', 'reply', ...topic, '--agent', 'b', '--stance', 'counter', '--proposal', 'csv']);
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
  coop([...claim, '--files', 'existing']);
  coop(['init', '--team']);
  coop([...claim, '--feature', 'tax', '--files', 'extra']);
  const status = JSON.parse(coop(['status', '--json']));
  assert.deepEqual(status.claims[0].paths.sort(), ['existing', 'extra']);
  assert.equal(status.updates.length, 1);
});

test('a council majority with dissent escalates instead of settling the decision', t => {
  const { coop } = fixture(t);
  const council = (action, agent, ...args) => coop(['council', action, '--topic', 'format', '--agent', agent, ...args]);
  council('open', 'a', '--summary', 'file format', '--proposal', 'json', '--peers', 'b,c');
  for (const agent of ['b', 'c']) council('critique', agent, '--stance', 'concern', '--body', 'consider size');
  for (const agent of ['a', 'b']) council('vote', agent, '--verdict', 'approve');
  council('vote', 'c', '--verdict', 'dissent', '--note', 'csv is smaller');
  const result = JSON.parse(council('resolve', 'a', '--mode', 'majority-with-dissent', '--json'));
  assert.equal(result.status, 'NEEDS_HUMAN');
});

test('one combined candidate, one run, changed refs and dirty worktrees block reuse', async t => {
  const { root, cwd, coop, git, commit } = fixture(t);
  git('switch', '-c', 'first');
  commit('x', 'one');
  git('switch', '-c', 'second', 'main');
  commit('y', 'two');
  const create = ['batch', '--agent', 'runner', '--base', 'refs/heads/main', '--json', '--refs'];
  const batch = JSON.parse(coop([...create, 'refs/heads/first,refs/heads/second']));
  assert.equal(JSON.parse(coop([...create, 'refs/heads/second,refs/heads/first'])).head, batch.head);
  assert.equal(git('branch', '--show-current'), 'second');
  const dir = join(root, 'integration');
  git('worktree', 'add', '--detach', dir, batch.head);
  assert.equal(readFileSync(join(dir, 'x'), 'utf8'), 'one');
  assert.equal(readFileSync(join(dir, 'y'), 'utf8'), 'two');
  const count = join(root, 'count');
  const args = ['run', '--agent', 'runner', '--batch', batch.id, '--context', 'env1'];
  const job = ['--', process.execPath, '-e', "require('node:fs').appendFileSync(process.argv[1], 'x')", count];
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
  const failed = ['--', process.execPath, '-e', "require('node:fs').appendFileSync(process.argv[1], 'f');process.exit(7)", count];
  coop([...args, ...failed], 7, dir);
  coop([...args, ...failed], 2, dir);
  assert.equal(readFileSync(count, 'utf8'), 'xxf');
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
  coop(['batch', '--agent', 'runner', '--base', 'refs/heads/main', '--refs', 'refs/heads/left,refs/heads/right'], 2);
  assert.equal(git('show-ref'), refs);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(JSON.parse(coop(['status', '--json'])).escalationCount, 1);
});
