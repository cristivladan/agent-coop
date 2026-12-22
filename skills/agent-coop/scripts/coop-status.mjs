#!/usr/bin/env node
// One status of every agent on the board: what it finished, what it is doing, and how long it still needs. It reads the
// board and git, so it costs no model time. An estimate is only ever the agent's own; without one it says so.
//
//   coop-status.mjs progress --agent <name> --doing "<text>" --eta <minutes> [--done "<text>"]   an agent says where it is
//   coop-status.mjs report [--json]                                                              print the status once
//   coop-status.mjs serve [--every 5]                                                            write STATUS.md and STATUS.html
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { readBoard } from './coop-wake.mjs';

const MIN = 60_000;
/** An agent is listed while it holds something or did something in this time. */
export const LISTED_MIN = 180;
const IDLE_MIN = 10;

const json = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };
const all = (dir) => { try { return readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => json(join(dir, f))).filter(Boolean); } catch { return []; } };
const ago = (ms) => { const m = Math.max(0, Math.round(ms / MIN)); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
const clean = (text, max = 160) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** What an event says was finished. Claims, waiting and releases are not results. */
export function result(e) {
  if (e.type === 'review_recorded') return `review ${e.verdict ?? ''} ${String(e.commitSha ?? '').slice(0, 8)}`.replace(/\s+/g, ' ').trim();
  if (e.type === 'handoff_written' && !['ack', 'status'].includes(e.mode)) return `message ${e.id} to ${e.toAgent}`;
  return null;
}
const actor = (e) => (e.type === 'handoff_written' ? e.fromAgent : e.type === 'review_recorded' ? e.reviewer : e.agent);

/** `commits` maps a branch to its last commit: { at, subject, sha }. Pure, so the wording and the sums are tested. */
export function buildStatus({ board, claims = [], progress = [], commits = {}, now, windowMin = 5 }) {
  const names = new Map();
  const of = (name) => names.get(name) ?? names.set(name, { name, last: 0, done: [] }).get(name);
  for (const e of board.events) {
    const name = actor(e);
    const at = Date.parse(e.ts);
    if (!name || !Number.isFinite(at) || now - at > LISTED_MIN * MIN) continue;
    const a = of(name);
    a.last = Math.max(a.last, at);
    const what = now - at <= windowMin * MIN ? result(e) : null;
    if (what) a.done.push(what);
  }
  for (const c of claims) if (Date.parse(c.expiresAt) > now) Object.assign(of(c.agent), { branch: c.branch, files: c.paths?.length ?? 0, ...(c.nodeId ? { nodeId: c.nodeId } : {}) });
  for (const l of board.locks) if (l.agent) Object.assign(of(l.agent), { heavySince: Date.parse(l.startedAt), last: now });
  for (const p of progress) if (names.has(p.agent) || now - Date.parse(p.at) < LISTED_MIN * MIN) Object.assign(of(p.agent), { progress: p, last: Math.max(of(p.agent).last, Date.parse(p.at)) });

  return [...names.values()].map((a) => {
    const commit = a.branch ? commits[a.branch] : null;
    if (commit) {
      a.last = Math.max(a.last, commit.at);
      if (now - commit.at <= windowMin * MIN) a.done.unshift(`commit ${commit.sha} ${clean(commit.subject, 90)}`);
    }
    const p = a.progress;
    const said = p ? Date.parse(p.at) : 0;
    if (p?.done && now - said <= windowMin * MIN) a.done.unshift(clean(p.done));
    const working = Boolean(a.heavySince) || now - a.last <= IDLE_MIN * MIN;
    const left = p && Number.isFinite(p.etaMin) ? Math.round(p.etaMin - (now - said) / MIN) : null;
    const finished = p?.etaMin === 0;
    return {
      agent: a.name,
      ...(a.nodeId ? { nodeId: a.nodeId } : {}),
      state: finished && !a.heavySince ? 'done' : working ? 'working' : a.branch ? 'quiet' : 'idle',
      done: [...new Set(a.done)].slice(0, 4),
      doing: finished ? null : p ? clean(p.doing) : a.heavySince ? 'running a heavy test or build' : a.branch ? `work on ${a.branch}` : null,
      heavy: a.heavySince ? ago(now - a.heavySince) : null,
      left: finished ? 'done' : left === null ? 'no estimate given' : left > 0 ? `about ${left} min` : `past its estimate by ${ago(-left * MIN)}`,
      lastSeen: ago(now - a.last),
    };
  }).sort((x, y) => ['working', 'quiet', 'done', 'idle'].indexOf(x.state) - ['working', 'quiet', 'done', 'idle'].indexOf(y.state) || x.agent.localeCompare(y.agent));
}

const shown = (rows) => rows.filter((r) => r.state !== 'idle');
const idle = (rows) => rows.filter((r) => r.state === 'idle').map((r) => r.agent).join(', ');

export function markdown(rows, now) {
  const cell = (t) => String(t).replaceAll('|', '/');
  const time = new Date(now).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const multiNode = new Set(rows.map((r) => r.nodeId).filter(Boolean)).size > 1;
  const label = (r) => (multiNode && r.nodeId ? `${r.agent} (${r.nodeId})` : r.agent);
  return [`# Agents at ${time}`, '', '| Agent | State | Done in the last 5 minutes | Doing now | Still needs |', '|---|---|---|---|---|',
    ...shown(rows).map((r) => `| ${[label(r), `${r.state}, seen ${r.lastSeen} ago`, r.done.join('; ') || '—', `${r.doing ?? '—'}${r.heavy ? ` (heavy slot for ${r.heavy})` : ''}`, r.left].map(cell).join(' | ')} |`),
    '', ...(idle(rows) ? [`Idle: ${cell(idle(rows))}.`, ''] : []), rows.length ? 'Estimates are each agent\'s own.' : 'No agent was active in the last three hours.', ''].join('\n');
}

const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
export function page(rows, now) {
  const multiNode = new Set(rows.map((r) => r.nodeId).filter(Boolean)).size > 1;
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta http-equiv="refresh" content="60"><title>Agents</title>
<style>:root{color-scheme:light dark}body{font:15px/1.5 "Segoe UI",system-ui,sans-serif;margin:24px auto;max-width:1200px;padding:0 16px}table{border-collapse:collapse;width:100%}td,th{text-align:left;vertical-align:top;padding:10px 12px;border-bottom:1px solid color-mix(in srgb,currentColor 18%,transparent)}.working{color:light-dark(#05704f,#7fe0b8);font-weight:600}.quiet{color:light-dark(#8a5200,#ffcf87);font-weight:600}small{opacity:.7;display:block}</style>
<h1>Agents</h1><p>Updated ${esc(new Date(now).toLocaleString('en-GB'))}. Estimates are each agent's own.</p>
<table><tr><th>Agent</th><th>State</th><th>Done in the last 5 minutes</th><th>Doing now</th><th>Still needs</th></tr>
${shown(rows).map((r) => `<tr><td><b>${esc(r.agent)}</b>${multiNode && r.nodeId ? `<small>${esc(r.nodeId)}</small>` : ''}</td><td class="${r.state}">${r.state}<small>seen ${esc(r.lastSeen)} ago</small></td><td>${r.done.map(esc).join('<br>') || '—'}</td><td>${esc(r.doing ?? '—')}${r.heavy ? `<small>heavy slot for ${esc(r.heavy)}</small>` : ''}</td><td>${esc(r.left)}</td></tr>`).join('\n')}
</table>${idle(rows) ? `<p>Idle: ${esc(idle(rows))}.</p>` : ''}</html>`;
}

const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
function stateDir(flags) {
  if (flags['state-dir']) return resolve(flags['state-dir']);
  if (process.env.AGENT_COOP_DIR) return resolve(process.env.AGENT_COOP_DIR);
  return join(git(['rev-parse', '--path-format=absolute', '--git-common-dir'], flags.cwd ?? process.cwd()), 'agent-coop');
}
function write(path, text) { const tmp = `${path}.${process.pid}.tmp`; writeFileSync(tmp, text); renameSync(tmp, path); }

function gather(dir, flags, now = Date.now()) {
  const claims = all(join(dir, 'claims'));
  const commits = {};
  for (const { branch } of claims) {
    if (!branch || branch.startsWith('-')) continue;
    try { const [at, sha, subject] = git(['log', '-1', '--format=%ct%x09%h%x09%s', branch, '--'], flags.cwd ?? process.cwd()).split('\t'); commits[branch] = { at: Number(at) * 1000, sha, subject }; } catch { /* Not a branch here. */ }
  }
  return buildStatus({ board: readBoard(dir), claims, progress: all(join(dir, 'progress')), commits, now });
}

async function main([command, ...rest]) {
  const flags = {};
  for (let i = 0; i < rest.length; i++) if (rest[i].startsWith('--')) flags[rest[i].slice(2)] = rest[i + 1] === undefined || rest[i + 1].startsWith('--') ? true : rest[++i];
  const dir = stateDir(flags);
  if (command === 'progress') {
    const etaMin = Number(flags.eta);
    if (!/^[\w.-]{1,80}$/.test(String(flags.agent ?? '')) || typeof flags.doing !== 'string' || flags.eta === undefined || !Number.isFinite(etaMin) || etaMin < 0 || etaMin > 1440) {
      throw new Error('--agent, --doing and --eta <minutes, 0 when finished> are required');
    }
    mkdirSync(join(dir, 'progress'), { recursive: true });
    write(join(dir, 'progress', `${flags.agent}.json`), JSON.stringify({ agent: flags.agent, doing: clean(flags.doing), ...(typeof flags.done === 'string' ? { done: clean(flags.done) } : {}), etaMin, at: new Date().toISOString() }));
    console.log('Progress saved');
    return;
  }
  if (command === 'report') { const now = Date.now(); const rows = gather(dir, flags, now); console.log(flags.json ? JSON.stringify(rows, null, 2) : markdown(rows, now)); return; }
  if (command === 'serve') {
    const every = Math.max(1, Number(flags.every ?? 5));
    for (;;) {
      const now = Date.now();
      const rows = gather(dir, flags, now);
      write(join(dir, 'STATUS.md'), markdown(rows, now));
      write(join(dir, 'STATUS.html'), page(rows, now));
      if (flags.once) return;
      await new Promise((done) => setTimeout(done, every * MIN));
    }
  }
  throw new Error('Use progress, report or serve');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exitCode = 1; });
}
