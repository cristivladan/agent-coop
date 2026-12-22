import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { buildStatus, markdown, page } from '../skills/agent-coop/scripts/coop-status.mjs';

const now = Date.parse('2026-12-19T08:00:00Z');
const at = (min) => new Date(now - min * 60_000).toISOString();
const board = (events = [], locks = []) => ({ events, locks, handoffs: [] });
const one = (over) => buildStatus({ board: board(), now, ...over });

test('each agent shows its recent results, its work and its own estimate counted down', () => {
  const [a] = one({
    board: board([{ ts: at(2), type: 'review_recorded', reviewer: 'a', verdict: 'approve', commitSha: 'abcdef1234' }, { ts: at(30), type: 'handoff_written', fromAgent: 'a', toAgent: 'b', id: 'old', mode: 'plan' }]),
    claims: [{ agent: 'a', branch: 'x', expiresAt: at(-30), paths: ['p'] }],
    commits: { x: { at: now - 60_000, sha: '1234567', subject: 'Fix it' } },
    progress: [{ agent: 'a', doing: 'Tests', etaMin: 20, at: at(5) }],
  });
  assert.equal(a.state, 'working');
  assert.deepEqual(a.done, ['commit 1234567 Fix it', 'review approve abcdef12']);
  assert.equal(a.doing, 'Tests');
  assert.equal(a.left, 'about 15 min');
});

test('no estimate is invented, and a passed one says so', () => {
  assert.equal(one({ board: board([{ ts: at(1), type: 'claim_acquired', agent: 'a' }]) })[0].left, 'no estimate given');
  assert.equal(one({ progress: [{ agent: 'a', doing: 'x', etaMin: 5, at: at(20) }] })[0].left, 'past its estimate by 15 min');
  assert.equal(one({ progress: [{ agent: 'a', doing: 'x', etaMin: 0, at: at(1) }] })[0].state, 'done');
});

test('an agent in the heavy slot is working, one silent with a claim is quiet, an old one is left out', () => {
  const rows = one({
    board: board([{ ts: at(40), type: 'claim_acquired', agent: 'q' }, { ts: at(400), type: 'claim_acquired', agent: 'old' }], [{ agent: 'h', startedAt: at(12) }]),
    claims: [{ agent: 'q', branch: 'b', expiresAt: at(-5) }],
  });
  assert.deepEqual(rows.map((r) => [r.agent, r.state]), [['h', 'working'], ['q', 'quiet']]);
  assert.equal(rows[0].heavy, '12 min');
});

test('text from an agent cannot break the table or the page', () => {
  const rows = one({ progress: [{ agent: 'a', doing: 'x | <img src=x onerror=1>', etaMin: 5, at: at(1) }] });
  assert.equal(markdown(rows, now).split('\n').find((l) => l.startsWith('| a ')).split(' | ').length, 5);
  assert.doesNotMatch(page(rows, now), /<img/);
});

test('multi-node status shows each nodeId while keeping the 5-column table', () => {
  const rows = one({
    claims: [
      { agent: 'codex', nodeId: 'win-laptop', branch: 'feat/a', expiresAt: at(-30), paths: ['a'] },
      { agent: 'claude', nodeId: 'mac-mini', branch: 'feat/b', expiresAt: at(-30), paths: ['b'] },
    ],
  });
  const md = markdown(rows, now);
  assert.match(md, /codex \(win-laptop\)/);
  assert.match(md, /claude \(mac-mini\)/);
  assert.equal(md.split('\n').find((l) => l.includes('win-laptop')).split(' | ').length, 5);
  assert.match(page(rows, now), /win-laptop/);
});

test('the command line keeps the last progress of an agent and refuses one without an estimate', () => {
  const dir = mkdtempSync(join(tmpdir(), 'coop-status-'));
  const cli = (...args) => execFileSync(process.execPath, [join(import.meta.dirname, '../skills/agent-coop/scripts/coop-status.mjs'), ...args, '--state-dir', dir], { encoding: 'utf8', stdio: 'pipe' });
  try {
    cli('progress', '--agent', 'a', '--doing', 'first', '--eta', '30');
    cli('progress', '--agent', 'a', '--doing', 'second', '--eta', '10', '--done', 'first');
    const [row] = JSON.parse(cli('report', '--json'));
    assert.deepEqual([row.doing, row.left, row.done], ['second', 'about 10 min', ['first']]);
    assert.throws(() => cli('progress', '--agent', 'a', '--doing', 'x'));
    assert.throws(() => cli('progress', '--agent', '../x', '--doing', 'x', '--eta', '1'));
    cli('serve', '--once');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
