#!/usr/bin/env node
// Local preview only. Never read project files or transmit an offer.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { recommend } from './recommend.mjs';

const check = ok => { if (!ok) throw new Error('Rejected input'); };
const roles = ['review', 'reproduce', 'implement', 'test'];
const idPattern = /^sample-[a-f0-9]{16}$/;
const safe = value => typeof value === 'string' && value.trim() &&
  /^[a-zA-Z0-9 ,.()_+=><!?-]{1,240}$/.test(value) &&
  !/(?:password|bearer|auth|api.?key|token|secret|cookie|private.?key|[a-z0-9_-]{26}|[0-9]{7}|\.{2}|\w+\.[a-z]{2,}\b)/i.test(value);

export function preview(input) {
  const keys = ['id','role','contract','example','accept','synthetic','reviewed'];
  check(input && Object.keys(input).length === keys.length && keys.every(k => Object.hasOwn(input,k)));
  const { id, role, contract, example, accept, synthetic, reviewed } = input;
  check(synthetic === true && reviewed === true && typeof id === 'string' && idPattern.test(id));
  check(roles.includes(role) && [contract,example,accept].every(safe));
  return { id, role, contract, example, accept };
}

// Offers are voluntary. A tie-break for recent helpers is local and unrelated to public points.
export function match(plan, now = Date.now()) {
  const { task, agents, pools, ownerPool } = plan;
  check(typeof ownerPool === 'string' && ownerPool.length && roles.includes(task.role));
  check(Number.isSafeInteger(task.minutes) && task.minutes > 0 && task.minutes <= 60);
  const end = now + task.minutes * 60000;
  const { choices } = recommend({ task, agents, pools, strictBudget: true }, now);
  const offers = [];
  for (const { id, pool, score } of choices) {
    const agent = agents.find(a => a.id === id);
    const p = pools[pool];
    if (pool === ownerPool || agent.volunteer !== true || agent.busy !== false ||
        p.spare !== true || p.paid !== false || Date.parse(p.validUntil) < end) continue;
    if (new Set(p.windows.map(w => w.unit)).size !== p.windows.length) continue;
    if (!p.windows.every(w => agent.estimate[w.unit] > 0 &&
      (w.reset === undefined || Date.parse(w.reset) > end))) continue;
    const soon = p.windows.filter(w => ['limit_reset','credit_expiry'].includes(w.kind) &&
      Date.parse(w.reset) <= now + 3600000 && Date.parse(w.reset) > end)
      .sort((a,b) => Date.parse(a.reset) - Date.parse(b.reset))[0];
    if (soon) offers.push({ id, score, kind: soon.kind, until: soon.reset });
  }
  offers.sort((a,b) => b.score - a.score || Date.parse(a.until) - Date.parse(b.until) ||
    a.id.localeCompare(b.id));
  const offer = offers[0];
  return { suggestion: offer?.id ?? null, reason: offer?.kind ?? null };
}

export function nextRequest(queue, now = Date.now()) {
  check(Array.isArray(queue) && new Set(queue.map(q => q.id)).size === queue.length);
  const requests = queue.map(({id, queuedAt, verifiedHelpAt}) => {
    const since = Date.parse(queuedAt), helped = Date.parse(verifiedHelpAt);
    check(typeof id === 'string' && idPattern.test(id) && since <= now);
    const bonus = helped <= now && now - helped < 7 * 86400000 ? 5 * 60000 : 0;
    return { id, since, order: since - bonus };
  });
  requests.sort((a,b) => a.order - b.order || a.since - b.since || a.id.localeCompare(b.id));
  return { next: requests[0]?.id ?? null };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const action = new Map([['preview',preview],['match',match],['next',nextRequest]]).get(process.argv[2]);
    check(action);
    const input = JSON.parse(readFileSync(0,'utf8').replace(/^\uFEFF/,''));
    console.log(JSON.stringify(action(input)));
  } catch {
    console.error('Cannot prepare a help suggestion. Review the local input.');
    process.exitCode = 1;
  }
}
