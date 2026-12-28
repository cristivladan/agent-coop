#!/usr/bin/env node
// One status of every agent on the board: what it finished, what it is doing, and how long it still needs. It reads the
// board and git, so it costs no model time. An estimate is only ever the agent's own; without one it says so.
//
//   coop-status.mjs progress --agent <name> --doing "<text>" --eta <minutes> [--done "<text>"]   an agent says where it is
//   coop-status.mjs report [--json]                                                              print the status once
//   coop-status.mjs serve [--every 5] [--watch] [--port 4317] [--host 127.0.0.1]                 write STATUS.md/STATUS.html & optional live SSE
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, watch, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { getNodeId, sanitizeNodeId } from './coop-sync.mjs';
import { readBoard } from './coop-wake.mjs';
import { loadWakeConfig, wakeHealth } from './wake-state.mjs';

const MIN = 60_000;
/** An agent is listed while it holds something or did something in this time. */
export const LISTED_MIN = 180;
const IDLE_MIN = 10;
const NODE_ONLINE_MIN = 5;
export const DEFAULT_PORT = 4317;
export const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const WATCH_IGNORE_RE = /(?:^|[\\/])(?:STATUS\.(?:md|html)|.*\.tmp)$/i;
const WATCH_ROOT_NAMES = new Set(['handoffs', 'claims', 'locks', 'progress', 'nodes', 'wake', 'events.jsonl', 'mail.jsonl', 'wake.json', 'sync-state.json']);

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
  if (extra.wakeConfig) out.push(cell(extra.wakeConfig), '');
  if (targets.length) {
    out.push('## Threads', '', '| Thread | Agent IDs | Via | Thread ID | Status |', '|---|---|---|---|---|');
    for (const t of targets) {
      const nameCell = mdLink(t.title || t.name, t.link);
      const idCell = t.threadId ? `\`${t.threadId}\`` : '—';
      const statusCell = `${t.paused ? 'paused' : 'active'}${t.architect ? ' (architect)' : ''}`;
      out.push(`| ${[nameCell, (t.agents ?? []).join(', ') || '—', t.via, idCell, [statusCell, t.service, t.delivery, t.receipt].filter(Boolean).join(' · ')].map(cell).join(' | ')} |`);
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
  var root=document.documentElement;
  var saved='';try{saved=localStorage.getItem('agent-coop-theme')||'';}catch(_){}
  if(saved==='light'||saved==='dark')root.dataset.theme=saved;
  var tbtn=document.getElementById('theme-toggle');
  function syncThemeBtn(){if(tbtn)tbtn.textContent=root.dataset.theme==='light'?'\\u263E Dark':'\\u2600 Light';}
  if(tbtn){syncThemeBtn();tbtn.addEventListener('click',function(){
    var next=root.dataset.theme==='light'?'dark':'light';
    root.dataset.theme=next;try{localStorage.setItem('agent-coop-theme',next);}catch(_){}
    syncThemeBtn();
  });}
  var savedSec={};try{savedSec=JSON.parse(localStorage.getItem('agent-coop-sections')||'{}')||{};}catch(_){}
  document.querySelectorAll('details[data-section]').forEach(function(d){
    var k=d.getAttribute('data-section');
    if(Object.prototype.hasOwnProperty.call(savedSec,k))d.open=Boolean(savedSec[k]);
    d.addEventListener('toggle',function(){
      savedSec[k]=d.open;try{localStorage.setItem('agent-coop-sections',JSON.stringify(savedSec));}catch(_){}
    });
  });
  var setCount=function(id,n){var e=document.getElementById(id);if(e)e.textContent=String(n);};
  if(location.protocol!=='http:'&&location.protocol!=='https:')return;
  var dot=document.getElementById('live-dot'),lbl=document.getElementById('live-label');
  var el=function(t,c,txt){var n=document.createElement(t);if(c)n.className=c;if(txt!==undefined)n.textContent=txt;return n;};
  var clear=function(n){while(n&&n.firstChild)n.removeChild(n.firstChild);};
  function fmt(ms){return ms>0?new Date(ms).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',second:'2-digit'}):'—';}
  function pillClass(m){if(m.channel==='mail')return 'pill pill-mail';if(m.kind==='contract'||m.kind==='ack')return 'pill pill-active';return 'pill pill-handoff';}
  function render(s){
    var u=document.getElementById('updated');if(u)u.textContent='Updated '+new Date(s.updatedAt).toLocaleTimeString('en-GB')+" · Estimates are each agent's own";
    var ab=document.getElementById('agents-body');clear(ab);
    var rows=(s.agents||[]).filter(function(r){return r.state!=='idle';});
    var multi=new Set((s.agents||[]).map(function(r){return r.nodeId;}).filter(Boolean)).size>1;
    rows.forEach(function(r){
      var tr=el('tr'),tdA=el('td'),b=el('b','',r.agent);tdA.appendChild(b);
      if(multi&&r.nodeId)tdA.appendChild(el('small','mono',r.nodeId));
      var tdS=el('td',r.state+' nowrap',r.state);tdS.appendChild(el('small','','seen '+r.lastSeen+' ago'));
      var tdD=el('td');if(r.done&&r.done.length){r.done.forEach(function(d,i){if(i)tdD.appendChild(el('br'));tdD.appendChild(document.createTextNode(d));});}else{tdD.className='muted';tdD.textContent='—';}
      var tdN=el('td');if(r.doing){tdN.textContent=r.doing;}else{var dash=el('span','muted','—');tdN.appendChild(dash);}
      if(r.heavy)tdN.appendChild(el('small','accent','heavy slot for '+r.heavy));
      var tdL=el('td','nowrap',r.left);
      tr.append(tdA,tdS,tdD,tdN,tdL);ab.appendChild(tr);
    });
    if(!rows.length){var tr0=el('tr'),td0=el('td','muted','No active agents right now.');td0.colSpan=5;tr0.appendChild(td0);ab.appendChild(tr0);}
    setCount('count-agents',rows.length);
    var idleNames=(s.agents||[]).filter(function(r){return r.state==='idle';}).map(function(r){return r.agent;}).join(', ');
    var il=document.getElementById('idle-line');if(il)il.textContent=idleNames?'Idle: '+idleNames+'.':'';
    var cb=document.getElementById('claims-body');if(cb){clear(cb);(s.claims||[]).forEach(function(c){
      var tr=el('tr');tr.append(el('td','strong',c.agent),el('td','mono accent',c.branch||'—'),el('td','mono',String(c.files||0)),el('td','mono muted',fmt(c.expiresAt)));cb.appendChild(tr);
    });if(!(s.claims||[]).length){var trc=el('tr'),tdc=el('td','muted','No active claims.');tdc.colSpan=4;trc.appendChild(tdc);cb.appendChild(trc);}setCount('count-claims',(s.claims||[]).length);}
    var mb=document.getElementById('messages-body');if(mb){clear(mb);(s.messages||[]).forEach(function(m){
      var tr=el('tr'),tdK=el('td','nowrap');tdK.appendChild(el('span',pillClass(m),m.channel+':'+m.kind));
      var tdR=el('td','nowrap',m.from+' → '+m.to);
      var tdI=el('td','mono',m.id);if(m.topic)tdI.appendChild(el('small','',m.topic));
      var tdT=el('td','',m.text||'—');if(m.sha)tdT.appendChild(el('small','mono',m.sha));
      tr.append(el('td','mono muted',fmt(m.at)),tdK,tdR,tdI,tdT);mb.appendChild(tr);
    });if(!(s.messages||[]).length){var trm=el('tr'),tdm=el('td','muted','No recent messages.');tdm.colSpan=5;trm.appendChild(tdm);mb.appendChild(trm);}setCount('count-messages',(s.messages||[]).length);}
    var nb=document.getElementById('nodes-body');if(nb){clear(nb);(s.nodes||[]).forEach(function(n){
      var tr=el('tr'),tdM=el('td','nowrap'),tdH=el('td','nowrap');
      tdM.appendChild(el('span','pill '+(n.scope==='local'?'pill-active':'pill-arch'),n.scope));
      tdH.appendChild(el('span','pill '+(n.online?'pill-active':'pill-paused'),n.online?'online':'stale'));
      tdH.appendChild(document.createTextNode(' '+n.lastSeen+' ago'));
      tr.append(el('td','strong',n.nodeId),tdM,el('td','mono muted',n.arch?n.platform+'/'+n.arch:n.platform),el('td',n.heavyBusy?'accent':'muted',n.heavyBusy?'busy':'free'),el('td','mono',String(n.agentsCount||0)),tdH);
      nb.appendChild(tr);
    });if(!(s.nodes||[]).length){var trn=el('tr'),tdn=el('td','muted','No node heartbeats yet (run coop sync to populate nodes/).');tdn.colSpan=6;trn.appendChild(tdn);nb.appendChild(trn);}setCount('count-nodes',(s.nodes||[]).length);}
    var config=document.getElementById('wake-config');if(config)config.textContent=s.wakeConfig||'';
    var tb=document.getElementById('targets-body');if(tb){clear(tb);(s.targets||[]).forEach(function(t){
      var tr=el('tr'),tdSt=el('td','nowrap');tdSt.appendChild(el('span','pill '+(t.paused?'pill-paused':'pill-active'),t.paused?'paused':'active'));
      if(t.architect)tdSt.appendChild(el('span','pill pill-arch','architect'));
      [t.service,t.delivery,t.receipt].forEach(function(v){if(v)tdSt.appendChild(el('small','',v));});
      var tdN=el('td');if(t.link){var a=el('a','tlink',t.title||t.name);a.href=t.link;a.rel='noopener noreferrer';a.target='_blank';tdN.appendChild(a);}else{tdN.appendChild(el('span','strong',t.title||t.name));}
      if(t.threadId)tdN.appendChild(el('small','mono',t.threadId));
      if(t.note)tdN.appendChild(el('small','',t.note));
      tr.append(tdN,el('td','muted',t.via),el('td','muted',t.agents.join(', ')),tdSt);tb.appendChild(tr);
    });if(!(s.targets||[]).length){var trt=el('tr'),tdt=el('td','muted','No targets configured in wake.json.');tdt.colSpan=4;trt.appendChild(tdt);tb.appendChild(trt);}setCount('count-targets',(s.targets||[]).length);}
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

const LOGO_SVG = '<svg viewBox="0 0 128 128" width="28" height="28" aria-hidden="true"><rect x="10" y="10" width="108" height="108" rx="24" fill="#0F172A" stroke="#334155" stroke-width="4"/><path d="M46 46 H72 C82 46 88 52 88 62" fill="none" stroke="#38BDF8" stroke-width="7" stroke-linecap="round"/><path d="M82 82 H56 C46 82 40 76 40 66" fill="none" stroke="#34D399" stroke-width="7" stroke-linecap="round"/><circle cx="44" cy="46" r="13" fill="#38BDF8" stroke="#E0F2FE" stroke-width="3"/><circle cx="84" cy="82" r="13" fill="#34D399" stroke="#D1FAE5" stroke-width="3"/><circle cx="64" cy="64" r="7" fill="#F8FAFC"/></svg>';

const PAGE_CSS = `
:root,[data-theme="dark"]{
  color-scheme:dark;
  --bg0:#0b1120;--bg1:#0f172a;--card:#111827;--thead:#1e293b;--border:#1e293b;--border-strong:#334155;
  --text:#f8fafc;--text-2:#e2e8f0;--text-3:#cbd5e1;--muted:#94a3b8;--subtle:#64748b;
  --ok-fg:#34d399;--ok-txt:#a7f3d0;--ok-bg:#064e3b;--ok-bd:#10b981;
  --warn-fg:#fbbf24;--warn-txt:#fde68a;--warn-bg:#451a03;--warn-bd:#f59e0b;
  --sky-fg:#38bdf8;--sky-txt:#7dd3fc;--sky-bg:#0c4a6e;--sky-bd:#38bdf8;
  --arch-txt:#bfdbfe;--arch-bg:#172554;--arch-bd:#60a5fa;
  --mail-txt:#ddd6fe;--mail-bg:#2e1065;--mail-bd:#a78bfa;
  --hover:rgba(30,41,59,.45);--shadow:0 16px 36px rgba(2,6,23,.48);
}
[data-theme="light"]{
  color-scheme:light;
  --bg0:#f1f5f9;--bg1:#f8fafc;--card:#ffffff;--thead:#f1f5f9;--border:#e2e8f0;--border-strong:#cbd5e1;
  --text:#0f172a;--text-2:#1e293b;--text-3:#334155;--muted:#475569;--subtle:#64748b;
  --ok-fg:#059669;--ok-txt:#065f46;--ok-bg:#ecfdf5;--ok-bd:#10b981;
  --warn-fg:#b45309;--warn-txt:#92400e;--warn-bg:#fffbeb;--warn-bd:#f59e0b;
  --sky-fg:#0284c7;--sky-txt:#075985;--sky-bg:#e0f2fe;--sky-bd:#38bdf8;
  --arch-txt:#1e40af;--arch-bg:#eff6ff;--arch-bd:#60a5fa;
  --mail-txt:#5b21b6;--mail-bg:#f5f3ff;--mail-bd:#a78bfa;
  --hover:rgba(241,245,249,.8);--shadow:0 8px 24px rgba(15,23,42,.06);
}
*{box-sizing:border-box}
html,body{margin:0;padding:0;min-height:100%}
body{
  font:13.5px/1.45 "Segoe UI",system-ui,-apple-system,sans-serif;
  background:radial-gradient(1200px 560px at 10% -10%,color-mix(in srgb,var(--sky-fg) 9%,transparent),transparent 60%),linear-gradient(180deg,var(--bg0),var(--bg1));
  color:var(--text-2);
  padding:24px 20px 44px;
}
.shell{max-width:1240px;margin:0 auto}
header{display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;margin-bottom:18px}
.brand{display:flex;align-items:center;gap:12px}
.brand svg{flex:0 0 auto;border-radius:8px;box-shadow:var(--shadow)}
h1{margin:0;font-size:23px;font-weight:700;letter-spacing:-.02em;color:var(--text)}
.subtitle{margin:2px 0 0;font-size:12px;color:var(--muted)}
.badges{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.badge{display:inline-flex;align-items:center;gap:6px;font-size:11.5px;font-weight:600;padding:5px 11px;border-radius:999px;border:1px solid var(--border-strong);background:var(--card);color:var(--text-3);white-space:nowrap}
.badge-zero{background:var(--ok-bg);border-color:color-mix(in srgb,var(--ok-bd) 70%,transparent);color:var(--ok-txt)}
.badge-live{background:var(--ok-bg);border-color:var(--ok-bd);color:var(--ok-txt)}
.btn{cursor:pointer;font:inherit;font-size:11.5px;font-weight:600;padding:5px 11px;border-radius:999px;border:1px solid var(--border-strong);background:var(--card);color:var(--text-2);transition:border-color .15s}
.btn:hover{border-color:var(--sky-fg)}
.dot{width:8px;height:8px;border-radius:50%;background:var(--subtle)}
.dot.ok{background:var(--ok-fg);box-shadow:0 0 0 3px color-mix(in srgb,var(--ok-fg) 24%,transparent)}
.dot.warn{background:var(--warn-fg)}
h2{margin:22px 0 8px;font-size:14.5px;font-weight:700;color:var(--text);letter-spacing:-.01em;display:flex;align-items:center;gap:8px}
h2 .hint{font-weight:500;font-size:11.5px;color:var(--subtle)}
details.sec{margin-top:18px}
details.sec:first-of-type{margin-top:0}
details.sec>summary{list-style:none;cursor:pointer;display:flex;align-items:center;gap:8px;padding:4px 2px 8px;font-size:14.5px;font-weight:700;color:var(--text);letter-spacing:-.01em;user-select:none}
details.sec>summary::-webkit-details-marker{display:none}
details.sec>summary:hover{color:var(--sky-fg)}
.chev{display:inline-block;width:12px;color:var(--subtle);font-size:11px;transition:transform .16s ease}
details.sec[open]>summary .chev{transform:rotate(90deg)}
.count{font-size:11px;font-weight:600;padding:1px 7px;border-radius:999px;background:var(--thead);color:var(--muted);border:1px solid var(--border-strong);font-family:Consolas,ui-monospace,monospace}
summary .hint{font-weight:500;font-size:11.5px;color:var(--subtle)}
.grid-2 details.sec{margin-top:18px}
.card{background:var(--card);border:1px solid var(--border);border-radius:12px;overflow:hidden;box-shadow:var(--shadow)}
.scroll{overflow-x:auto}
table{border-collapse:collapse;width:100%}
thead th{
  background:var(--thead);color:var(--muted);
  font-size:10.5px;font-weight:600;letter-spacing:.05em;text-transform:uppercase;
  text-align:left;padding:9px 14px;border-bottom:1px solid var(--border);white-space:nowrap;
}
tbody td{padding:10px 14px;vertical-align:top;border-bottom:1px solid var(--border);color:var(--text-2)}
tbody tr:last-child td{border-bottom:none}
tbody tr:hover{background:var(--hover)}
.strong,td b{color:var(--text);font-weight:600}
.working{color:var(--ok-fg);font-weight:600}
.quiet{color:var(--warn-fg);font-weight:600}
.done{color:var(--text-3);font-weight:500}
.muted{color:var(--subtle)}
.accent{color:var(--sky-fg)}
.nowrap{white-space:nowrap}
.mono{font-family:Consolas,"JetBrains Mono",ui-monospace,monospace;font-size:11.5px}
.pill{display:inline-block;padding:2px 8px;border-radius:999px;font-size:10.5px;font-weight:600;margin-right:4px;white-space:nowrap;border:1px solid transparent}
.pill-active{background:var(--ok-bg);border-color:color-mix(in srgb,var(--ok-bd) 70%,transparent);color:var(--ok-txt)}
.pill-paused{background:var(--warn-bg);border-color:color-mix(in srgb,var(--warn-bd) 70%,transparent);color:var(--warn-txt)}
.pill-arch{background:var(--arch-bg);border-color:color-mix(in srgb,var(--arch-bd) 70%,transparent);color:var(--arch-txt)}
.pill-handoff{background:var(--sky-bg);border-color:color-mix(in srgb,var(--sky-bd) 70%,transparent);color:var(--sky-txt)}
.pill-mail{background:var(--mail-bg);border-color:color-mix(in srgb,var(--mail-bd) 70%,transparent);color:var(--mail-txt)}
a.tlink{color:var(--sky-fg);font-weight:600;text-decoration:none}
a.tlink:hover{text-decoration:underline}
small{display:block;font-size:10.5px;font-weight:400;color:var(--subtle);margin-top:2px}
#idle-line{margin:10px 4px 0;font-size:12px;color:var(--subtle)}
.grid-2{display:grid;grid-template-columns:1fr 1.25fr;gap:16px;margin-top:4px}
@media(max-width:960px){.grid-2{grid-template-columns:1fr}body{padding:16px 12px 32px}}
`;

const msgPillClass = (m) => (m.channel === 'mail' ? 'pill-mail' : (m.kind === 'contract' || m.kind === 'ack') ? 'pill-active' : 'pill-handoff');

export function page(rows, now, extra = {}) {
  const multiNode = new Set(rows.map((r) => r.nodeId).filter(Boolean)).size > 1;
  const claims = extra.claims ?? [];
  const messages = extra.messages ?? [];
  const targets = extra.targets ?? [];
  const nodes = extra.nodes ?? [];
  const hasExtended = Boolean(extra.live || extra.claims || extra.messages || extra.targets || extra.nodes);
  const metaRefresh = extra.live ? '' : '<meta http-equiv="refresh" content="5">';
  const agentsRows = shown(rows).length
    ? shown(rows).map((r) => `<tr><td><b>${esc(r.agent)}</b>${multiNode && r.nodeId ? `<small class="mono">${esc(r.nodeId)}</small>` : ''}</td><td class="${r.state} nowrap">${r.state}<small>seen ${esc(r.lastSeen)} ago</small></td><td${r.done.length ? '' : ' class="muted"'}>${r.done.map(esc).join('<br>') || '—'}</td><td>${r.doing ? esc(r.doing) : '<span class="muted">—</span>'}${r.heavy ? `<small class="accent">heavy slot for ${esc(r.heavy)}</small>` : ''}</td><td class="nowrap">${esc(r.left)}</td></tr>`).join('\n')
    : '<tr><td colspan="5" class="muted">No active agents right now.</td></tr>';
  return `<!doctype html><html lang="en" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${metaRefresh}<title>Agents · agent-coop</title><style>${PAGE_CSS}</style></head>
<body><main class="shell">
<header>
  <div class="brand">${LOGO_SVG}<div><h1>Agents</h1><p id="updated" class="subtitle">Updated ${esc(new Date(now).toLocaleTimeString('en-GB'))} · Estimates are each agent's own</p></div></div>
  <div class="badges">
    <span class="badge badge-zero">0 LLM tokens · read-only</span>
    <span class="badge${extra.live ? ' badge-live' : ''}"><span id="live-dot" class="dot"></span><span id="live-label">${extra.live ? 'Connecting…' : 'Static (5s refresh)'}</span></span>
    <button id="theme-toggle" class="btn" type="button" aria-label="Toggle color theme">☀ Light</button>
  </div>
</header>
<details class="sec" data-section="agents" open>
  <summary><span class="chev">▸</span>Agents <span id="count-agents" class="count">${shown(rows).length}</span></summary>
  <div class="card"><div class="scroll"><table><thead><tr><th>Agent</th><th>State</th><th>Done (last 5 min)</th><th>Doing now</th><th>Still needs</th></tr></thead>
  <tbody id="agents-body">${agentsRows}</tbody></table></div></div>
  <p id="idle-line">${idle(rows) ? `Idle: ${esc(idle(rows))}.` : ''}</p>
</details>${hasExtended ? `
<details class="sec" data-section="messages" open>
  <summary><span class="chev">▸</span>Recent messages <span class="hint">handoffs &amp; mail</span> <span id="count-messages" class="count">${messages.length}</span></summary>
  <div class="card"><div class="scroll"><table><thead><tr><th>Time</th><th>Type</th><th>From → To</th><th>ID / Topic</th><th>Summary</th></tr></thead>
  <tbody id="messages-body">${messages.length ? messages.map((m) => `<tr><td class="mono muted">${esc(fmtTime(m.at))}</td><td class="nowrap"><span class="pill ${msgPillClass(m)}">${esc(`${m.channel}:${m.kind}`)}</span></td><td class="nowrap">${esc(`${m.from} → ${m.to}`)}</td><td class="mono">${esc(m.id)}${m.topic ? `<small>${esc(m.topic)}</small>` : ''}</td><td>${esc(m.text || '—')}${m.sha ? `<small class="mono">${esc(m.sha)}</small>` : ''}</td></tr>`).join('\n') : '<tr><td colspan="5" class="muted">No recent messages.</td></tr>'}</tbody></table></div></div>
</details>
<div class="grid-2">
  <details class="sec" data-section="claims" open>
    <summary><span class="chev">▸</span>Active claims <span id="count-claims" class="count">${claims.length}</span></summary>
    <div class="card"><div class="scroll"><table><thead><tr><th>Agent</th><th>Branch</th><th>Files</th><th>Expires</th></tr></thead>
    <tbody id="claims-body">${claims.length ? claims.map((c) => `<tr><td class="strong">${esc(c.agent)}</td><td class="mono accent">${esc(c.branch || '—')}</td><td class="mono">${esc(c.files)}</td><td class="mono muted">${esc(fmtTime(c.expiresAt))}</td></tr>`).join('\n') : '<tr><td colspan="4" class="muted">No active claims.</td></tr>'}</tbody></table></div></div>
  </details>
  <details class="sec" data-section="nodes" open>
    <summary><span class="chev">▸</span>Connected nodes (local &amp; remote) <span id="count-nodes" class="count">${nodes.length}</span></summary>
    <div class="card"><div class="scroll"><table><thead><tr><th>Node</th><th>Mode</th><th>Platform</th><th>Heavy</th><th>Agents</th><th>Heartbeat</th></tr></thead>
    <tbody id="nodes-body">${nodes.length ? nodes.map((n) => `<tr><td class="strong">${esc(n.nodeId)}</td><td class="nowrap"><span class="pill ${n.scope === 'local' ? 'pill-active' : 'pill-arch'}">${esc(n.scope)}</span></td><td class="mono muted">${esc(n.arch ? `${n.platform}/${n.arch}` : n.platform)}</td><td class="${n.heavyBusy ? 'accent' : 'muted'}">${n.heavyBusy ? 'busy' : 'free'}</td><td class="mono">${esc(n.agentsCount)}</td><td class="nowrap"><span class="pill ${n.online ? 'pill-active' : 'pill-paused'}">${n.online ? 'online' : 'stale'}</span> ${esc(n.lastSeen)} ago</td></tr>`).join('\n') : '<tr><td colspan="6" class="muted">No node heartbeats yet (run coop sync to populate nodes/).</td></tr>'}</tbody></table></div></div>
  </details>
</div>
<details class="sec" data-section="targets" open>
  <summary><span class="chev">▸</span>Wake targets <span class="hint">sanitized · safe links</span> <span id="count-targets" class="count">${targets.length}</span></summary>
  <p id="wake-config" class="muted" role="status">${esc(extra.wakeConfig ?? '')}</p>
  <div class="card"><div class="scroll"><table><thead><tr><th>Thread (title + ID)</th><th>Via</th><th>Agents</th><th>Status</th></tr></thead>
  <tbody id="targets-body">${targets.length ? targets.map((t) => `<tr><td>${t.link ? `<a class="tlink" href="${esc(t.link)}" rel="noopener noreferrer" target="_blank">${esc(t.title || t.name)}</a>` : `<span class="strong">${esc(t.title || t.name)}</span>`}${t.threadId ? `<small class="mono">${esc(t.threadId)}</small>` : ''}${t.note ? `<small>${esc(t.note)}</small>` : ''}</td><td class="muted">${esc(t.via)}</td><td class="muted">${esc(t.agents.join(', '))}</td><td class="nowrap"><span class="pill ${t.paused ? 'pill-paused' : 'pill-active'}">${t.paused ? 'paused' : 'active'}</span>${t.architect ? '<span class="pill pill-arch">architect</span>' : ''}${[t.service, t.delivery, t.receipt].filter(Boolean).map(v => `<small>${esc(v)}</small>`).join('')}</td></tr>`).join('\n') : '<tr><td colspan="4" class="muted">No targets configured in wake.json.</td></tr>'}</tbody></table></div></div>
</details>` : ''}
</main>${LIVE_CLIENT_SCRIPT}</body></html>`;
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
  let targets = [];
  let wakeConfig;
  try {
    const config = loadWakeConfig(dir);
    wakeConfig = 'wake.json · ' + config.targets.length + ' routes';
    targets = summarizeWakeTargets(config).map((t, i) => {
      const health = wakeHealth(dir, config.targets[i].name, now, config.targets[i]);
      return { ...t, service: clean(health.service, 100), delivery: clean(health.delivery, 320), receipt: clean(health.receipt, 150) };
    });
  } catch (e) { wakeConfig = e.message; }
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
    targets, wakeConfig,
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
  for (const sub of ['handoffs', 'claims', 'locks', 'progress', 'nodes', 'wake']) watchTarget(join(dir, sub));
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

function isDirectInvocation(metaUrl, argvPath) {
  if (!argvPath) return false;
  const target = fileURLToPath(metaUrl);
  try {
    return realpathSync.native(argvPath) === realpathSync.native(target);
  } catch {
    return resolve(argvPath) === resolve(target);
  }
}

if (isDirectInvocation(import.meta.url, process.argv[1])) {
  main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exitCode = 1; });
}
