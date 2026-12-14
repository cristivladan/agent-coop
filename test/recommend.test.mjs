import test from 'node:test';
import assert from 'node:assert/strict';
import { recommend } from '../skills/agent-coop/scripts/recommend.mjs';

const now = Date.parse('2026-01-02T00:00:00Z');
const agent = (id, passed) => ({ id, allowed: true, pool: 'shared', capabilities: ['git'],
  estimate: { weekly: 4, daily: 2 }, evidence: { review: [passed, 8] } });
function plan() {
  return {
    task: { role: 'review', requires: ['git'] },
    agents: [agent('first', 4), agent('second', 7)],
    pools: { shared: {
      asOf: '2026-01-01T23:59:00Z', validUntil: '2026-01-02T00:05:00Z',
      windows: [{unit:'weekly', remaining: 15, committed: 5, reserve: 6},
        {unit:'daily', remaining: 10, committed: 1, reserve: 2}]
    }}
  };
}

test('favor role evidence and separate author from reviewer', () => {
  const p = plan();
  assert.equal(recommend(p, now).recommendation, 'second');
  p.task.independentOf = ['second'];
  assert.equal(recommend(p, now).recommendation, 'first');
  p.agents[0].allowed = false;
  assert.equal(recommend(p, now).recommendation, null);
});
test('one reservation changes capacity for all sessions on the account', () => {
  const p = plan();
  p.pools.shared.windows[0].committed += 4;
  assert.equal(recommend(p, now).choices.length, 0);
  p.agents.push({...agent('third', 2), pool:'another'});
  assert.equal(recommend(p, now).recommendation, 'third');
  assert.equal(recommend(p, now).choices[0].budget, 'unknown');
});
test('any insufficient window blocks, even when another has room', () => {
  const p = plan();
  p.pools.shared.windows[1].remaining = 4;
  assert.equal(recommend(p, now).recommendation, null);
});
test('never interpret missing, stale or reset usage as free credits', () => {
  const p = plan();
  p.strictBudget = true;
  assert.equal(recommend(p, now + 600000).recommendation, null);
  p.pools.shared.windows[0].reset = '2026-01-01T23:59:59Z';
  assert.equal(recommend(p, now).recommendation, null);
  delete p.pools.shared;
  assert.equal(recommend(p, now).recommendation, null);
});
test('busy and incapable agents never win on past performance', () => {
  const p = plan();
  p.agents[0].busy = true;
  p.agents[1].capabilities = [];
  assert.equal(recommend(p, now).recommendation, null);
});
test('invalid success evidence and negative reservations are rejected', () => {
  const p = plan();
  p.agents[0].evidence.review = [12, 8];
  assert.throws(() => recommend(p, now));
  const other = plan();
  other.pools.shared.windows[1].committed = -1;
  assert.throws(() => recommend(other, now));
});
