#!/usr/bin/env node
// One status of every agent on the board: what it finished, what it is doing, and how long it still needs. It reads the
// board and git, so it costs no model time. An estimate is only ever the agent's own; without one it says so.
//
//   coop-status.mjs progress --agent <name> --doing "<text>" --eta <minutes> [--done "<text>"]   an agent says where it is
//   coop-status.mjs report [--json]                                                              print the status once
//   coop-status.mjs serve [--every 5] [--watch] [--port 4317] [--host 127.0.0.1]                 write STATUS.md/STATUS.html & optional live SSE
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, watch, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { getNodeId, sanitizeNodeId } from './coop-sync.mjs';
import { readBoard } from './coop-wake.mjs';

const MIN = 60_000;
/** An agent is listed while it holds something or did something in this time. */
export const LISTED_MIN = 180;
const IDLE_MIN = 10;
const NODE_ONLINE_MIN = 5;
export const DEFAULT_PORT = 4317;
export const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const WATCH_IGNORE_RE = /(?:^|[\\/])(?:STATUS\.(?:md|html)|.*\.tmp)$/i;
const WATCH_ROOT_NAMES = new Set(['handoffs', 'claims', 'locks', 'progress', 'nodes', 'events.jsonl', 'mail.jsonl', 'wake.json', 'sync-state.json']);

const json = (path, fallback = null) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; } };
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
  for (const e of board.events ?? []) {
    const name = actor(e);
    const at = Date.parse(e.ts);
    if (!name || !Number.isFinite(at) || now - at > LISTED_MIN * MIN) continue;
    const a = of(name);
    a.last = Math.max(a.last, at);
    const what = now - at <= windowMin * MIN ? result(e) : null;
    if (what) a.done.push(what);
  }
  for (const m of board.mail ?? []) {
    const name = m.from;
    const at = Number(m.at);
    if (!name || !Number.isFinite(at) || now - at > LISTED_MIN * MIN) continue;
    const a = of(name);
    a.last = Math.max(a.last, at);
    if (now - at <= windowMin * MIN && m.kind !== 'capacity') a.done.push(`mail ${m.kind ?? 'msg'} ${m.id} to ${m.to}`);
  }
  for (const c of claims) if (Date.parse(c.expiresAt) > now) Object.assign(of(c.agent), { branch: c.branch, files: c.paths?.length ?? 0, ...(c.nodeId ? { nodeId: c.nodeId } : {}) });
  for (const l of board.locks ?? []) if (l.agent) Object.assign(of(l.agent), { heavySince: Date.parse(l.startedAt), last: now });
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

/** Merge recent handoffs and mailbox rows newest-first for the live dashboard. */
export function recentMessages(board, { limit = 20 } = {}) {
  const handoffs = (board.handoffs ?? []).map((h) => ({
    id: clean(h.id, 80),
    channel: 'handoff',
    kind: clean(h.mode ?? 'handoff', 32),
    from: clean(h.fromAgent ?? '', 64),
    to: clean(h.toAgent ?? '', 64),
    topic: '',
    text: clean(h.goal ?? '', 220),
    at: Date.parse(h.createdAt) || 0,
    sha: h.commitSha ? String(h.commitSha).slice(0, 8) : '',
  }));
  const mail = (board.mail ?? []).map((m) => ({
    id: clean(m.id, 80),
    channel: 'mail',
    kind: clean(m.kind ?? 'message', 32),
    from: clean(m.from ?? '', 64),
    to: clean(m.to ?? '', 64),
    topic: clean(m.topic ?? '', 64),
    text: clean(m.kind === 'capacity' ? `${m.pool}: ${m.band}` : m.text ?? '', 220),
    at: Number(m.at) || 0,
    sha: '',
  }));
  return [...handoffs, ...mail].sort((a, b) => b.at - a.at).slice(0, limit);
}

const SAFE_LINK_SCHEMES = new Set(['https:', 'http:', 'codex:', 'claude:', 'antigravity:']);

/** Validate an optional user-facing thread link; rejects javascript:, data:, file:, etc. */
export function safeThreadLink(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  try {
    const parsed = new URL(raw.trim());
    return SAFE_LINK_SCHEMES.has(parsed.protocol) ? parsed.toString() : '';
  } catch {
    return '';
  }
}

/** Sanitized overview of `wake.json` targets — never exposes tokens, webhook URLs, or command args. */
export function summarizeWakeTargets(wakeConfig) {
  const targets = Array.isArray(wakeConfig?.targets) ? wakeConfig.targets : [];
  return targets.map((t) => ({
    name: clean(t.name ?? 'unnamed', 64),
    title: clean(t.title ?? t.name ?? 'unnamed', 120),
    via: clean(t.via ?? 'unknown', 32),
    threadId: clean(t.thread ?? t.conversation ?? '', 80),
    link: safeThreadLink(t.link),
    agents: Array.isArray(t.agents) ? t.agents.map((a) => clean(a, 64)) : [],
    paused: Boolean(t.paused),
    architect: Boolean(t.architect),
    note: t.note ? clean(t.note, 140) : '',
  }));
}

/** Summarize local and synced remote machine heartbeats from `nodes/*.json`. */
export function summarizeNodes(nodes, { localNodeId = '', now = Date.now(), onlineMin = NODE_ONLINE_MIN } = {}) {
  const localNorm = localNodeId ? sanitizeNodeId(localNodeId) : '';
  return (nodes ?? []).filter((n) => n && n.nodeId).map((n) => {
    const id = sanitizeNodeId(n.nodeId);
    const heartbeatAt = Date.parse(n.heartbeatAt) || 0;
    const online = heartbeatAt > 0 && now - heartbeatAt <= onlineMin * MIN;
    return {
      nodeId: clean(n.nodeId, 64),
      scope: localNorm && id === localNorm ? 'local' : 'remote',
      platform: clean(n.platform ?? 'unknown', 24),
      arch: clean(n.arch ?? '', 24),
      heavyBusy: Boolean(n.heavyBusy),
      agentsCount: Array.isArray(n.agents) ? n.agents.length : 0,
      heartbeatAt,
      lastSeen: heartbeatAt > 0 ? ago(now - heartbeatAt) : 'never',
      online,
    };
  }).sort((a, b) => (a.scope === 'local' ? -1 : 1) - (b.scope === 'local' ? -1 : 1) || b.heartbeatAt - a.heartbeatAt);
}

const shown = (rows) => rows.filter((r) => r.state !== 'idle');
const idle = (rows) => rows.filter((r) => r.state === 'idle').map((r) => r.agent).join(', ');
const mdLink = (label, link) => (link ? `[${String(label).replace(/[[\]|]/g, ' ')}](${link.replaceAll(')', '%29')})` : String(label));

export function markdown(rows, now, extra = {}) {
  const cell = (t) => String(t).replaceAll('|', '/');
  const time = new Date(now).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const multiNode = new Set(rows.map((r) => r.nodeId).filter(Boolean)).size > 1;
  const label = (r) => (multiNode && r.nodeId ? `${r.agent} (${r.nodeId})` : r.agent);
  const targetByAgent = new Map();
  for (const t of extra.targets ?? []) {
    for (const a of t.agents ?? []) if (!targetByAgent.has(a)) targetByAgent.set(a, t);
  }
  const agentCell = (r) => {
    const t = targetByAgent.get(r.agent);
    return t?.link ? mdLink(label(r), t.link) : label(r);
  };
  const out = [`# Agents at ${time}`, '', '| Agent | State | Done in the last 5 minutes | Doing now | Still needs |', '|---|---|---|---|---|',
    ...shown(rows).map((r) => `| ${[agentCell(r), `${r.state}, seen ${r.lastSeen} ago`, r.done.join('; ') || '—', `${r.doing ?? '—'}${r.heavy ? ` (heavy slot for ${r.heavy})` : ''}`, r.left].map(cell).join(' | ')} |`),
    '', ...(idle(rows) ? [`Idle: ${cell(idle(rows))}.`, ''] : []), rows.length ? 'Estimates are each agent\'s own.' : 'No agent was active in the last three hours.', ''];
  const targets = extra.targets ?? [];
  if (targets.length) {
    out.push('## Threads', '', '| Thread | Agent IDs | Via | Thread ID | Status |', '|---|---|---|---|---|');
    for (const t of targets) {
      const nameCell = mdLink(t.title || t.name, t.link);
      const idCell = t.threadId ? `\`${t.threadId}\`` : '—';
      const statusCell = `${t.paused ? 'paused' : 'active'}${t.architect ? ' (architect)' : ''}`;
      out.push(`| ${[nameCell, (t.agents ?? []).join(', ') || '—', t.via, idCell, statusCell].map(cell).join(' | ')} |`);
    }
    out.push('');
  }
  const nodes = extra.nodes ?? [];
  if (nodes.length) {
    out.push('## Connected nodes', '', '| Node | Mode | Platform | Heavy slot | Agents | Heartbeat |', '|---|---|---|---|---|---|');
    for (const n of nodes) {
      const plat = n.arch ? `${n.platform}/${n.arch}` : n.platform;
      const hb = `${n.online ? 'online' : 'stale'}, ${n.lastSeen} ago`;
      out.push(`| ${[n.nodeId, n.scope, plat, n.heavyBusy ? 'busy' : 'free', String(n.agentsCount), hb].map(cell).join(' | ')} |`);
    }
    out.push('');
  }
  const messages = extra.messages ?? [];
  if (messages.length) {
    out.push('## Recent messages', '', '| Time | Type | From → To | ID | Summary |', '|---|---|---|---|---|');
    for (const m of messages) {
      out.push(`| ${[fmtTime(m.at), `${m.channel}:${m.kind}`, `${m.from} → ${m.to}`, m.id, m.text || '—'].map(cell).join(' | ')} |`);
    }
    out.push('');
  }
  return out.join('\n');
}

const esc = (t) => String(t ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const fmtTime = (ms) => (ms > 0 ? new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—');

const LIVE_CLIENT_SCRIPT = `<script>
(function(){
  if(location.protocol!=='http:'&&location.protocol!=='https:')return;
  var dot=document.getElementById('live-dot'),lbl=document.getElementById('live-label');
  var el=function(t,c,txt){var n=document.createElement(t);if(c)n.className=c;if(txt!==undefined)n.textContent=txt;return n;};
  var clear=function(n){while(n&&n.firstChild)n.removeChild(n.firstChild);};
  function fmt(ms){return ms>0?new Date(ms).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',second:'2-digit'}):'—';}
  function render(s){
    document.getElementById('updated').textContent='Updated '+new Date(s.updatedAt).toLocaleString('en-GB')+". Estimates are each agent's own.";
    var ab=document.getElementById('agents-body');clear(ab);
    var rows=(s.agents||[]).filter(function(r){return r.state!=='idle';});
    var multi=new Set((s.agents||[]).map(function(r){return r.nodeId;}).filter(Boolean)).size>1;
    rows.forEach(function(r){
      var tr=el('tr'),tdA=el('td'),b=el('b','',r.agent);tdA.appendChild(b);
      if(multi&&r.nodeId)tdA.appendChild(el('small','',r.nodeId));
      var tdS=el('td',r.state,r.state);tdS.appendChild(el('small','','seen '+r.lastSeen+' ago'));
      var tdD=el('td');if(r.done&&r.done.length){r.done.forEach(function(d,i){if(i)tdD.appendChild(el('br'));tdD.appendChild(document.createTextNode(d));});}else tdD.textContent='—';
      var tdN=el('td','',r.doing||'—');if(r.heavy)tdN.appendChild(el('small','','heavy slot for '+r.heavy));
      tr.append(tdA,tdS,tdD,tdN,el('td','',r.left));ab.appendChild(tr);
    });
    if(!rows.length){var tr0=el('tr'),td0=el('td','muted','No active agents right now.');td0.colSpan=5;tr0.appendChild(td0);ab.appendChild(tr0);}
    var idleNames=(s.agents||[]).filter(function(r){return r.state==='idle';}).map(function(r){return r.agent;}).join(', ');
    document.getElementById('idle-line').textContent=idleNames?'Idle: '+idleNames+'.':'';
    var cb=document.getElementById('claims-body');if(cb){clear(cb);(s.claims||[]).forEach(function(c){
      var tr=el('tr');tr.append(el('td','',c.agent),el('td','',c.branch||'—'),el('td','',String(c.files||0)),el('td','',fmt(c.expiresAt)));cb.appendChild(tr);
    });if(!(s.claims||[]).length){var trc=el('tr'),tdc=el('td','muted','No active claims.');tdc.colSpan=4;trc.appendChild(tdc);cb.appendChild(trc);}}
    var mb=document.getElementById('messages-body');if(mb){clear(mb);(s.messages||[]).forEach(function(m){
      var tr=el('tr'),tdK=el('td');tdK.appendChild(el('span','pill pill-'+m.channel,m.channel+':'+m.kind));
      var tdR=el('td','',m.from+' → '+m.to);
      var tdI=el('td','',m.id);if(m.topic)tdI.appendChild(el('small','',m.topic));
      var tdT=el('td','',m.text||'—');if(m.sha)tdT.appendChild(el('small','',m.sha));
      tr.append(el('td','mono',fmt(m.at)),tdK,tdR,tdI,tdT);mb.appendChild(tr);
    });if(!(s.messages||[]).length){var trm=el('tr'),tdm=el('td','muted','No recent messages.');tdm.colSpan=5;trm.appendChild(tdm);mb.appendChild(trm);}}
    var nb=document.getElementById('nodes-body');if(nb){clear(nb);(s.nodes||[]).forEach(function(n){
      var tr=el('tr'),tdM=el('td'),tdH=el('td');
      tdM.appendChild(el('span','pill '+(n.scope==='local'?'pill-active':'pill-arch'),n.scope));
      tdH.appendChild(el('span','pill '+(n.online?'pill-active':'pill-paused'),n.online?'online':'stale'));
      tdH.appendChild(document.createTextNode(' '+n.lastSeen+' ago'));
      tr.append(el('td','',n.nodeId),tdM,el('td','',n.arch?n.platform+'/'+n.arch:n.platform),el('td','',n.heavyBusy?'busy':'free'),el('td','',String(n.agentsCount||0)),tdH);
      nb.appendChild(tr);
    });if(!(s.nodes||[]).length){var trn=el('tr'),tdn=el('td','muted','No node heartbeats yet (run coop sync to populate nodes/).');tdn.colSpan=6;trn.appendChild(tdn);nb.appendChild(trn);}}
    var tb=document.getElementById('targets-body');if(tb){clear(tb);(s.targets||[]).forEach(function(t){
      var tr=el('tr'),tdSt=el('td');tdSt.appendChild(el('span','pill '+(t.paused?'pill-paused':'pill-active'),t.paused?'paused':'active'));
      if(t.architect)tdSt.appendChild(el('span','pill pill-arch','architect'));
      var tdN=el('td');if(t.link){var a=el('a','',t.title||t.name);a.href=t.link;a.rel='noopener noreferrer';a.target='_blank';tdN.appendChild(a);}else{tdN.textContent=t.title||t.name;}
      if(t.threadId)tdN.appendChild(el('small','mono',t.threadId));
      if(t.note)tdN.appendChild(el('small','',t.note));
      tr.append(tdN,el('td','',t.via),el('td','',t.agents.join(', ')),tdSt);tb.appendChild(tr);
    });if(!(s.targets||[]).length){var trt=el('tr'),tdt=el('td','muted','No targets configured in wake.json.');tdt.colSpan=4;trt.appendChild(tdt);tb.appendChild(trt);}}
  }
  function connect(){
    var es=new EventSource('/events');
    es.onopen=function(){dot.className='dot ok';lbl.textContent='Live SSE';};
    es.addEventListener('status',function(e){try{render(JSON.parse(e.data));}catch(_){}});
    es.onerror=function(){dot.className='dot warn';lbl.textContent='Reconnecting…';};
  }
  connect();
})();
</script>`;

export function page(rows, now, extra = {}) {
  const multiNode = new Set(rows.map((r) => r.nodeId).filter(Boolean)).size > 1;
  const claims = extra.claims ?? [];
  const messages = extra.messages ?? [];
  const targets = extra.targets ?? [];
  const nodes = extra.nodes ?? [];
  const hasExtended = Boolean(extra.live || extra.claims || extra.messages || extra.targets || extra.nodes);
  const metaRefresh = extra.live ? '' : '<meta http-equiv="refresh" content="5">';
  return `<!doctype html><html lang="en"><meta charset="utf-8">${metaRefresh}<title>Agents · agent-coop</title>
<style>:root{color-scheme:light dark}body{font:14px/1.5 "Segoe UI",system-ui,sans-serif;margin:24px auto;max-width:1280px;padding:0 16px}header{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}h1{margin:0;font-size:24px}h2{margin:28px 0 10px;font-size:16px}.badge{display:inline-flex;align-items:center;gap:6px;font-size:12px;padding:4px 10px;border-radius:999px;border:1px solid color-mix(in srgb,currentColor 20%,transparent)}.dot{width:8px;height:8px;border-radius:50%;background:#888}.dot.ok{background:#12a16b}.dot.warn{background:#c97b18}table{border-collapse:collapse;width:100%}td,th{text-align:left;vertical-align:top;padding:8px 10px;border-bottom:1px solid color-mix(in srgb,currentColor 16%,transparent)}.working{color:light-dark(#05704f,#7fe0b8);font-weight:600}.quiet{color:light-dark(#8a5200,#ffcf87);font-weight:600}.muted{opacity:.65}.mono{font-family:ui-monospace,Consolas,monospace;white-space:nowrap;font-size:12px}.pill{display:inline-block;padding:1px 7px;border-radius:999px;font-size:11px;margin-right:4px;border:1px solid color-mix(in srgb,currentColor 22%,transparent)}.pill-active{color:light-dark(#05704f,#7fe0b8)}.pill-paused{color:light-dark(#8a5200,#ffcf87)}.pill-arch{color:light-dark(#1d4ed8,#93c5fd)}.pill-mail{color:light-dark(#6d28d9,#c4b5fd)}small{opacity:.7;display:block}</style>
<header><h1>Agents</h1><span class="badge"><span id="live-dot" class="dot"></span><span id="live-label">${extra.live ? 'Connecting…' : 'Static (5s refresh)'}</span></span></header>
<p id="updated">Updated ${esc(new Date(now).toLocaleString('en-GB'))}. Estimates are each agent's own.</p>
<table><thead><tr><th>Agent</th><th>State</th><th>Done in the last 5 minutes</th><th>Doing now</th><th>Still needs</th></tr></thead>
<tbody id="agents-body">${shown(rows).map((r) => `<tr><td><b>${esc(r.agent)}</b>${multiNode && r.nodeId ? `<small>${esc(r.nodeId)}</small>` : ''}</td><td class="${r.state}">${r.state}<small>seen ${esc(r.lastSeen)} ago</small></td><td>${r.done.map(esc).join('<br>') || '—'}</td><td>${esc(r.doing ?? '—')}${r.heavy ? `<small>heavy slot for ${esc(r.heavy)}</small>` : ''}</td><td>${esc(r.left)}</td></tr>`).join('\n')}</tbody>
</table><p id="idle-line">${idle(rows) ? `Idle: ${esc(idle(rows))}.` : ''}</p>${hasExtended ? `
<h2>Recent messages (handoffs &amp; mail)</h2>
<table><thead><tr><th>Time</th><th>Type</th><th>From → To</th><th>ID / Topic</th><th>Summary</th></tr></thead>
<tbody id="messages-body">${messages.length ? messages.map((m) => `<tr><td class="mono">${esc(fmtTime(m.at))}</td><td><span class="pill pill-${esc(m.channel)}">${esc(`${m.channel}:${m.kind}`)}</span></td><td>${esc(`${m.from} → ${m.to}`)}</td><td>${esc(m.id)}${m.topic ? `<small>${esc(m.topic)}</small>` : ''}</td><td>${esc(m.text || '—')}${m.sha ? `<small>${esc(m.sha)}</small>` : ''}</td></tr>`).join('\n') : '<tr><td colspan="5" class="muted">No recent messages.</td></tr>'}</tbody></table>
<h2>Active claims</h2>
<table><thead><tr><th>Agent</th><th>Branch</th><th>Files</th><th>Expires</th></tr></thead>
<tbody id="claims-body">${claims.length ? claims.map((c) => `<tr><td>${esc(c.agent)}</td><td>${esc(c.branch || '—')}</td><td>${esc(c.files)}</td><td>${esc(fmtTime(c.expiresAt))}</td></tr>`).join('\n') : '<tr><td colspan="4" class="muted">No active claims.</td></tr>'}</tbody></table>
<h2>Connected nodes (local &amp; remote)</h2>
<table><thead><tr><th>Node</th><th>Mode</th><th>Platform</th><th>Heavy slot</th><th>Agents</th><th>Heartbeat</th></tr></thead>
<tbody id="nodes-body">${nodes.length ? nodes.map((n) => `<tr><td>${esc(n.nodeId)}</td><td><span class="pill ${n.scope === 'local' ? 'pill-active' : 'pill-arch'}">${esc(n.scope)}</span></td><td>${esc(n.arch ? `${n.platform}/${n.arch}` : n.platform)}</td><td>${n.heavyBusy ? 'busy' : 'free'}</td><td>${esc(n.agentsCount)}</td><td><span class="pill ${n.online ? 'pill-active' : 'pill-paused'}">${n.online ? 'online' : 'stale'}</span> ${esc(n.lastSeen)} ago</td></tr>`).join('\n') : '<tr><td colspan="6" class="muted">No node heartbeats yet (run coop sync to populate nodes/).</td></tr>'}</tbody></table>
<h2>Wake targets</h2>
<table><thead><tr><th>Target</th><th>Via</th><th>Agents</th><th>Status</th></tr></thead>
<tbody id="targets-body">${targets.length ? targets.map((t) => `<tr><td>${t.link ? `<a href="${esc(t.link)}" rel="noopener noreferrer" target="_blank">${esc(t.title || t.name)}</a>` : esc(t.title || t.name)}${t.threadId ? `<small class="mono">${esc(t.threadId)}</small>` : ''}${t.note ? `<small>${esc(t.note)}</small>` : ''}</td><td>${esc(t.via)}</td><td>${esc(t.agents.join(', '))}</td><td><span class="pill ${t.paused ? 'pill-paused' : 'pill-active'}">${t.paused ? 'paused' : 'active'}</span>${t.architect ? '<span class="pill pill-arch">architect</span>' : ''}</td></tr>`).join('\n') : '<tr><td colspan="4" class="muted">No targets configured in wake.json.</td></tr>'}</tbody></table>` : ''}${extra.live ? LIVE_CLIENT_SCRIPT : ''}</html>`;
}

const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
function stateDir(flags) {
  if (flags['state-dir']) return resolve(flags['state-dir']);
  if (process.env.AGENT_COOP_DIR) return resolve(process.env.AGENT_COOP_DIR);
  return join(git(['rev-parse', '--path-format=absolute', '--git-common-dir'], flags.cwd ?? process.cwd()), 'agent-coop');
}
function write(path, text) { const tmp = `${path}.${process.pid}.tmp`; writeFileSync(tmp, text); renameSync(tmp, path); }

function resolveLocalNodeId(dir, explicitNode) {
  if (typeof explicitNode === 'string' && explicitNode.trim()) return sanitizeNodeId(explicitNode);
  const syncState = json(join(dir, 'sync-state.json'), null);
  if (syncState?.nodeId) return sanitizeNodeId(syncState.nodeId);
  return getNodeId();
}

function gather(dir, flags, now = Date.now()) {
  const claims = all(join(dir, 'claims'));
  const commits = {};
  for (const { branch } of claims) {
    if (!branch || branch.startsWith('-')) continue;
    try { const [at, sha, subject] = git(['log', '-1', '--format=%ct%x09%h%x09%s', branch, '--'], flags.cwd ?? process.cwd()).split('\t'); commits[branch] = { at: Number(at) * 1000, sha, subject }; } catch { /* Not a branch here. */ }
  }
  const board = readBoard(dir);
  const localNodeId = resolveLocalNodeId(dir, flags.node);
  const rows = buildStatus({ board, claims, progress: all(join(dir, 'progress')), commits, now });
  const activeClaims = claims
    .filter((c) => Date.parse(c.expiresAt) > now)
    .map((c) => ({ agent: clean(c.agent, 64), branch: clean(c.branch ?? '', 120), files: Array.isArray(c.paths) ? c.paths.length : 0, expiresAt: Date.parse(c.expiresAt) }));
  return {
    updatedAt: now,
    localNodeId,
    agents: rows,
    claims: activeClaims,
    nodes: summarizeNodes(all(join(dir, 'nodes')), { localNodeId, now }),
    messages: recentMessages(board, { limit: 20 }),
    targets: summarizeWakeTargets(json(join(dir, 'wake.json'), { targets: [] })),
    heavy: (board.locks ?? []).map((l) => ({ agent: clean(l.agent ?? '', 64), startedAt: Date.parse(l.startedAt) || 0 })),
  };
}

/** Watch coordination files on disk with debounce and a safety fallback timer; ignores STATUS.* writes to avoid loops. */
export function watchBoard(dir, onChange, { debounceMs = 200, fallbackMs = 5000 } = {}) {
  const watchers = [];
  let debounce = null;
  let closed = false;
  const trigger = (name) => {
    if (closed) return;
    if (name && WATCH_IGNORE_RE.test(String(name))) return;
    clearTimeout(debounce);
    debounce = setTimeout(() => { if (!closed) onChange(); }, debounceMs);
  };
  const watchTarget = (targetPath, filterFn) => {
    try {
      if (!existsSync(targetPath)) return;
      const w = watch(targetPath, (_, name) => { if (!filterFn || filterFn(name)) trigger(name); });
      w.on('error', () => { try { w.close(); } catch { /* Ignore. */ } });
      watchers.push(w);
    } catch { /* Fallback timer keeps dashboard fresh. */ }
  };
  watchTarget(dir, (name) => !name || WATCH_ROOT_NAMES.has(String(name)));
  for (const sub of ['handoffs', 'claims', 'locks', 'progress', 'nodes']) watchTarget(join(dir, sub));
  const timer = setInterval(() => { if (!closed) onChange(); }, Math.max(500, fallbackMs));
  return () => {
    closed = true;
    clearTimeout(debounce);
    clearInterval(timer);
    for (const w of watchers) { try { w.close(); } catch { /* Ignore. */ } }
  };
}

/**
 * Ensure one pinned `agent-coop · Live Status` thread exists in Antigravity (idempotent).
 * Safe no-op outside Antigravity (never reads tokens from disk).
 */
export async function ensureAntigravityStatusThread(url, { env = process.env, fetchImpl = fetch, stateDir: dir } = {}) {
  if (!env.ANTIGRAVITY_LS_ADDRESS || !env.ANTIGRAVITY_CSRF_TOKEN) {
    return { status: 'skipped', reason: 'not-in-antigravity' };
  }
  const base = env.ANTIGRAVITY_LS_ADDRESS.startsWith('http') ? env.ANTIGRAVITY_LS_ADDRESS : `http://${env.ANTIGRAVITY_LS_ADDRESS}`;
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'connect-protocol-version': '1',
    'x-antigravity-csrf-token': env.ANTIGRAVITY_CSRF_TOKEN,
  };
  const call = async (method, body) => {
    const res = await fetchImpl(`${base}/product.v1.ConversationService/${method}`, {
      method: 'POST', headers, body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`ConversationService/${method} returned HTTP ${res.status}`);
    return res.json();
  };
  const title = 'agent-coop · Live Status';
  const listed = await call('ListConversations', { pageSize: 50, includeArchived: false });
  const existing = (listed.conversations ?? []).find((c) => c.annotations?.title === title || c.metadata?.tags?.includes('agent-coop-status'));
  if (existing) {
    if (!existing.annotations?.pinned) {
      await call('UpdateConversation', { conversationId: existing.id, annotations: { title, pinned: true } });
      return { status: 'pinned', id: existing.id };
    }
    return { status: 'exists', id: existing.id };
  }
  const statusMd = dir ? join(dir, 'STATUS.md') : 'STATUS.md';
  const body = {
    title,
    model: 'flash_lite',
    tags: ['agent-coop', 'agent-coop-status'],
    prompt: [{ text: `Pinned agent-coop status thread.\n- Live SSE dashboard (0 tokens): ${url}\n- Markdown report: ${statusMd}\nReply with just those links.` }],
  };
  if (env.ANTIGRAVITY_PROJECT_ID) body.projectId = env.ANTIGRAVITY_PROJECT_ID;
  const created = await call('CreateConversation', body);
  const id = created.conversation?.id;
  if (id) await call('UpdateConversation', { conversationId: id, annotations: { title, pinned: true } });
  return { status: 'created', id };
}

function openBrowser(url) {
  const cmd = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  try {
    const child = spawn(cmd, [url], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch { /* Opening the browser is strictly best-effort. */ }
}

/** Format startup guidance so every user knows how to pin the dashboard & coordinator threads. */
export function startupNotice(url, dir) {
  return [
    `agent-coop live board: ${url}  (STATUS.md: ${join(dir, 'STATUS.md')})`,
    '  Pin this tab in your browser (0 LLM tokens, live SSE updates).',
    '  Antigravity: pass --pin-antigravity to auto-pin one status thread. Claude & Codex: pin manually (no external pin API).',
  ].join('\n');
}

/** Start a read-only strict-loopback HTTP + SSE live board server. */
export async function startLiveServer({ dir, cwd, node, port = DEFAULT_PORT, host = '127.0.0.1', debounceMs = 200, fallbackMs = 5000, keepAliveMs = 15_000 }) {
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(`Refusing to bind non-loopback host "${host}". Use 127.0.0.1, localhost, or ::1.`);
  }
  const clients = new Set();
  const flags = { cwd, node };
  let snapshot = gather(dir, flags, Date.now());
  const persist = (s) => {
    write(join(dir, 'STATUS.md'), markdown(s.agents, s.updatedAt, s));
    write(join(dir, 'STATUS.html'), page(s.agents, s.updatedAt, { ...s, live: false }));
  };
  const refresh = () => {
    snapshot = gather(dir, flags, Date.now());
    persist(snapshot);
    const payload = `event: status\ndata: ${JSON.stringify(snapshot)}\n\n`;
    for (const res of clients) {
      try { res.write(payload); } catch { clients.delete(res); }
    }
  };
  persist(snapshot);

  const server = createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname === '/' || pathname === '/STATUS.html') {
      const html = page(snapshot.agents, snapshot.updatedAt, { ...snapshot, live: true });
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : html);
      return;
    }
    if (pathname === '/STATUS.md') {
      res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : markdown(snapshot.agents, snapshot.updatedAt, snapshot));
      return;
    }
    if (pathname === '/api/status') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify(snapshot));
      return;
    }
    if (pathname === '/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      });
      res.write(`event: status\ndata: ${JSON.stringify(snapshot)}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  });

  await new Promise((accept, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.removeListener('error', reject); accept(); });
  });
  const stopWatch = watchBoard(dir, refresh, { debounceMs, fallbackMs });
  const keepAlive = setInterval(() => {
    for (const res of clients) {
      try { res.write(': keepalive\n\n'); } catch { clients.delete(res); }
    }
  }, keepAliveMs);
  keepAlive.unref?.();

  const addr = server.address();
  const url = `http://${host === '::1' ? '[::1]' : host}:${addr.port}/`;
  const close = () => new Promise((done) => {
    clearInterval(keepAlive);
    stopWatch();
    for (const res of clients) { try { res.end(); } catch { /* Ignore. */ } }
    clients.clear();
    server.close(() => done());
  });
  return { server, url, port: addr.port, close, refresh, getSnapshot: () => snapshot };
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
  if (command === 'report') {
    const snap = gather(dir, flags, Date.now());
    console.log(flags.json ? JSON.stringify(snap.agents, null, 2) : markdown(snap.agents, snap.updatedAt, snap));
    return;
  }
  if (command === 'serve') {
    if (flags.once) {
      const snap = gather(dir, flags, Date.now());
      write(join(dir, 'STATUS.md'), markdown(snap.agents, snap.updatedAt, snap));
      write(join(dir, 'STATUS.html'), page(snap.agents, snap.updatedAt, { ...snap, live: false }));
      return;
    }
    if (flags.port !== undefined || flags.http) {
      const port = flags.port === true || flags.port === undefined ? DEFAULT_PORT : Number(flags.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port must be an integer 0..65535');
      const host = typeof flags.host === 'string' ? flags.host : '127.0.0.1';
      const fallbackMs = flags.watch ? 5000 : Math.max(1, Number(flags.every ?? 5)) * MIN;
      const live = await startLiveServer({ dir, cwd: flags.cwd, node: flags.node, port, host, fallbackMs });
      console.log(startupNotice(live.url, dir));
      if (flags['pin-antigravity']) {
        try {
          const pin = await ensureAntigravityStatusThread(live.url, { stateDir: dir });
          console.log(`  Antigravity status thread: ${pin.status}${pin.id ? ` (${pin.id})` : pin.reason ? ` (${pin.reason})` : ''}`);
        } catch (e) { console.log(`  Antigravity auto-pin skipped: ${e.message}`); }
      }
      if (flags.open) openBrowser(live.url);
      const shutdown = async () => { await live.close(); process.exit(0); };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
      return;
    }
    if (flags.watch) {
      const emit = () => {
        const snap = gather(dir, flags, Date.now());
        write(join(dir, 'STATUS.md'), markdown(snap.agents, snap.updatedAt, snap));
        write(join(dir, 'STATUS.html'), page(snap.agents, snap.updatedAt, { ...snap, live: false }));
      };
      emit();
      const stop = watchBoard(dir, emit, { debounceMs: 200, fallbackMs: 5000 });
      process.once('SIGINT', () => { stop(); process.exit(0); });
      process.once('SIGTERM', () => { stop(); process.exit(0); });
      return;
    }
    const every = Math.max(1, Number(flags.every ?? 5));
    for (;;) {
      const snap = gather(dir, flags, Date.now());
      write(join(dir, 'STATUS.md'), markdown(snap.agents, snap.updatedAt, snap));
      write(join(dir, 'STATUS.html'), page(snap.agents, snap.updatedAt, { ...snap, live: false }));
      await new Promise((done) => setTimeout(done, every * MIN));
    }
  }
  throw new Error('Use progress, report or serve');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exitCode = 1; });
}
