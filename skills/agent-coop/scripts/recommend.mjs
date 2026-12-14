#!/usr/bin/env node
// Offline, advisory recommendations. No dispatch, provider API, or persistent profile.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const check = (v, why) => { if (!v) throw new Error(why); };
const amount = (n) => Number.isFinite(n) && n >= 0;
const label = (v) => typeof v === 'string' && /^[a-z0-9._-]{1,80}$/i.test(v);

export function recommend(plan, now = Date.now()) {
  const { task, agents, pools = {}, strictBudget = false } = plan;
  check(label(task?.role) && Array.isArray(task.requires) && task.requires.every(label), 'Invalid role or capabilities');
  check(Array.isArray(agents) && new Set(agents.map(a => a.id)).size === agents.length, 'Supply unique agents');
  const excluded = [], choices = [];
  for (const agent of agents) {
    const { id, pool, capabilities, evidence = {} } = agent;
    check(label(id) && label(pool) && Array.isArray(capabilities), 'Invalid agent');
    const reject = reason => excluded.push({ id, reason });
    if (agent.allowed !== true) { reject('not authorized'); continue; }
    if (agent.busy === true) { reject('busy'); continue; }
    if (task.independentOf?.includes(id)) { reject('needs independent review'); continue; }
    if (!task.requires.every(c => capabilities.includes(c))) { reject('missing capability'); continue; }
    const p = Object.hasOwn(pools, pool) ? pools[pool] : null;
    if (p?.blocked === true) { reject('usage blocked'); continue; }
    const valid = p && Array.isArray(p.windows) && p.windows.length &&
      Date.parse(p.asOf) <= now && now < Date.parse(p.validUntil);
    let known = !!valid;
    let low = false;
    if (valid) for (const w of p.windows) {
      check(label(w.unit) && amount(w.remaining) && amount(w.reserve) && amount(w.committed), 'Invalid budget window');
      if (w.reset && !(Date.parse(w.reset) > now)) { known = false; continue; }
      const cost = agent.estimate?.[w.unit];
      const available = w.remaining - w.reserve - w.committed;
      if (available <= 0 || (amount(cost) && cost > available)) low = true;
      if (!amount(cost)) known = false;
    }
    if (low) { reject('would use reserved capacity'); continue; }
    if (!known && strictBudget) { reject('unknown budget'); continue; }
    const sample = Object.hasOwn(evidence, task.role) ? evidence[task.role] : [0, 0];
    const [passed, tried] = sample;
    check(Number.isSafeInteger(tried) && Number.isSafeInteger(passed) && tried >= passed && passed >= 0,
      'Evidence must be [first pass successes, comparable attempts]');
    choices.push({ id, pool, budget: known ? 'fits' : 'unknown', evidence: [passed, tried],
      score: (passed + 1) / (tried + 2), familiar: agent.familiar === true });
  }
  choices.sort((a,b) => a.budget.localeCompare(b.budget) || b.score-a.score ||
    Number(b.familiar)-Number(a.familiar) || a.id.localeCompare(b.id));
  return { role: task.role, recommendation: choices[0]?.id ?? null, choices, excluded };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const plan = JSON.parse(readFileSync(process.argv[2] ?? 0, 'utf8').replace(/^\uFEFF/, ''));
    const result = recommend(plan);
    console.log(JSON.stringify(result, null, 2));
    if (!result.recommendation) process.exitCode = 2;
  } catch (error) {
    console.error('Cannot produce a routing recommendation. Check the input against the role guide.');
    process.exitCode = 1;
  }
}
