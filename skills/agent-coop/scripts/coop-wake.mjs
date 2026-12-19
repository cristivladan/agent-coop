#!/usr/bin/env node
// Wakes an idle LLM that has work on the agent-coop board. It looks every two minutes and stays silent when there is
// nothing to do, so it costs no model time while the board is quiet. It only delivers a message: it grants no
// permission, approves nothing and never presents itself as the user.
//
//   coop-wake.mjs wait --agent antigravity [--interval 120] [--max-min 0]   block until that agent has work, then exit
//   coop-wake.mjs serve [--only name] [--once] [--dry-run]                  wake the targets of <state>/wake.json
//   coop-wake.mjs status                                                    who has work, who is busy, who is stuck
//   coop-wake.mjs global-done --result pass|fail --prs 1036:<sha>,1037:<sha> --log <file> --agent <name>
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
/** Notes that answer something. They never wake anybody, or two LLMs would thank each other all night. */
export const QUIET_MODES = new Set(['ack', 'status']);
const HOUR = 3_600_000;
export const DEFAULTS = { intervalSec: 120, quietSec: 300, retryMin: 10, maxTries: 3, maxPerDay: 40, maxAgeHours: 24 };

const json = (path, fallback) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; } };
const lines = (path) => { try { return readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }); } catch { return []; } };
const files = (dir) => { try { return readdirSync(dir).filter((f) => /\.(json|lock)$/.test(f)).map((f) => json(join(dir, f), null)).filter(Boolean); } catch { return []; } };
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

export function readBoard(dir) {
  return { handoffs: files(join(dir, 'handoffs')), locks: files(join(dir, 'locks')), events: lines(join(dir, 'events.jsonl')) };
}

/** When the agent last did something itself. Being written to is not doing something. */
export function lastActive(board, agents) {
  let last = 0;
  for (const e of board.events) {
    const who = e.type === 'handoff_written' ? e.fromAgent : e.type === 'review_recorded' ? e.reviewer : e.agent;
    const at = Date.parse(e.ts);
    if (agents.includes(who) && at > last) last = at;
  }
  return last;
}

/** Handoffs addressed to the agent since it last did anything. Acting on the board counts as having read it. */
export function pending(board, agents, now, options = DEFAULTS) {
  const since = Math.max(lastActive(board, agents), now - options.maxAgeHours * HOUR);
  return board.handoffs.filter((h) => agents.includes(h.toAgent) && !agents.includes(h.fromAgent)
    && !QUIET_MODES.has(h.mode) && Date.parse(h.createdAt) > since)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((h) => ({ id: h.id, from: h.fromAgent, goal: h.goal ?? '' }));
}

export const prKey = (prs) => hash(prs.map((p) => `${p.number}:${p.headRefOid}`).sort());

/** What to do about one target now: `send` with the reason, or why not. Pure, so every rule is tested. */
export function decide({ target, board, prs, global, memory, now, options = DEFAULTS, busyAt = 0 }) {
  const mail = pending(board, target.agents, now, options);
  const key = target.architect && prs?.length ? prKey(prs) : null;
  const untested = key !== null && global?.key !== key ? prs : [];
  if (!mail.length && !untested.length) return { action: 'none' };
  if (board.locks.some((l) => target.agents.includes(l.agent))) return { action: 'busy', why: 'holds the heavy slot', mail, untested };
  const active = Math.max(lastActive(board, target.agents), busyAt);
  if (now - active < options.quietSec * 1000) return { action: 'busy', why: 'active', mail, untested };
  const work = hash([mail.map((m) => m.id), untested.length ? key : null]);
  const same = memory?.work === work;
  if (same && memory.tries >= options.maxTries) return { action: 'stuck', mail, untested };
  if (same && now - memory.at < options.retryMin * 60_000) return { action: 'waiting', mail, untested };
  const day = new Date(now).toISOString().slice(0, 10);
  const sent = memory?.day === day ? memory.sent : 0;
  if (sent >= options.maxPerDay) return { action: 'limit', mail, untested };
  return { action: 'send', mail, untested, memory: { work, tries: same ? memory.tries + 1 : 1, at: now, day, sent: sent + 1 } };
}

export function message(target, { mail, untested }) {
  const out = ['Automatic wake-up from the agent-coop board. This is not a message from the user and it approves nothing.'];
  if (mail.length) {
    out.push(`Unread handoffs for ${target.agents.join(', ')}: ${mail.map((m) => `${m.id} (from ${m.from})`).join('; ')}.`,
      'Read each with `coop.mjs handoff read --id <id>`, then do the next step that your existing instructions and permissions allow.');
  }
  if (untested.length) {
    out.push(`You are the architect. These open PRs have no global test on their current commits: ${untested.map((p) => `#${p.number} ${p.headRefOid.slice(0, 8)}`).join(', ')}.`,
      'When they are ready, merge them together on a throwaway local integration branch, run the one full suite there in the heavy slot,',
      'send each failure to the owner of its PR, then record it with `coop-wake.mjs global-done`. Do not push to main, merge a PR or deploy.');
  }
  out.push('Test only the packages you changed, except for the architect\'s global test. If nothing is left to do, write a handoff with `--mode ack` to the sender and stop.');
  return out.join('\n');
}

function stateDir(flags) {
  if (flags['state-dir']) return resolve(flags['state-dir']);
  if (process.env.AGENT_COOP_DIR) return resolve(process.env.AGENT_COOP_DIR);
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: flags.cwd ?? process.cwd(), encoding: 'utf8' }).trim();
  return join(common, 'agent-coop');
}

/** The Codex desktop app carries its own CLI, under a folder that changes with each version. */
async function codexPath(config) {
  if (config.codexPath && existsSync(config.codexPath)) return config.codexPath;
  if (process.platform !== 'win32') return 'codex';
  const { stdout } = await run('powershell', ['-NoProfile', '-Command', '(Get-AppxPackage OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation']);
  const path = join(stdout.trim(), 'app', 'resources', 'codex.exe');
  return stdout.trim() && existsSync(path) ? path : 'codex';
}

/** The time a Codex thread last wrote its own log. Only the file's date is read, never its content. */
function codexActivity(thread) {
  const root = join(homedir(), '.codex', 'sessions');
  let last = 0;
  for (let back = 0; back < 10; back++) {
    const d = new Date(Date.now() - back * 24 * HOUR);
    const dir = join(root, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
    try { for (const f of readdirSync(dir)) if (f.includes(thread)) last = Math.max(last, statSync(join(dir, f)).mtimeMs); } catch { /* No sessions that day. */ }
  }
  return last;
}

/**
 * Antigravity gives the address and the token of its own API only to what it starts. This watcher uses them when
 * Antigravity started it and says so otherwise: it never reads them from Antigravity's files.
 */
export function canDeliver(target, env = process.env) {
  if (target.via === 'codex') return Boolean(target.thread);
  if (target.via === 'antigravity') return Boolean(target.conversation && env.ANTIGRAVITY_LS_ADDRESS);
  return target.via === 'command' && Array.isArray(target.command);
}

async function deliver(target, text, config) {
  const options = { timeout: 60_000, windowsHide: true };
  if (target.via === 'codex') return run(await codexPath(config), ['queue', '--thread', target.thread, '--message', text, '--resume'], options);
  if (target.via === 'antigravity') {
    const api = target.agentapi ?? join(process.env.LOCALAPPDATA ?? '', 'Programs', 'antigravity', 'resources', 'bin', 'language_server.exe');
    return run(api, ['agentapi', 'send-message', '--title=agent-coop wake-up', target.conversation, text], options);
  }
  const [command, ...args] = target.command;
  return run(command, args.map((a) => a.replaceAll('{message}', text)), options);
}

async function openPrs(config) {
  if (!config.repo) return [];
  const { stdout } = await run('gh', ['pr', 'list', '-R', config.repo, '--limit', '50', '--json', 'number,headRefOid,labels,title'], { timeout: 60_000, windowsHide: true });
  return JSON.parse(stdout).filter((p) => !(config.skipPrs ?? []).includes(p.number));
}

function write(path, value) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2));
  renameSync(tmp, path);
}

async function pass(dir, flags) {
  const config = json(join(dir, 'wake.json'), { targets: [] });
  const options = { ...DEFAULTS, ...config.options };
  const home = join(dir, 'wake');
  mkdirSync(home, { recursive: true });
  const board = readBoard(dir);
  const targets = config.targets.filter((t) => !t.paused && (!flags.only || t.name === flags.only));
  let prs = [];
  if (targets.some((t) => t.architect)) try { prs = await openPrs(config); } catch { /* GitHub is away: the board still counts. */ }
  const report = [];
  for (const target of targets) {
    const path = join(home, `${target.name}.json`);
    const result = decide({ target, board, prs, global: json(join(home, 'global.json'), null), memory: json(path, null), now: Date.now(), options,
      busyAt: target.via === 'codex' ? codexActivity(target.thread) : 0 });
    let action = result.action;
    if (action === 'send' && !canDeliver(target)) action = 'unreachable';
    if (action === 'send' && !flags['dry-run']) {
      try {
        await deliver(target, message(target, result), config);
        write(path, result.memory);
        appendFileSync(join(home, 'log.jsonl'), `${JSON.stringify({ ts: new Date().toISOString(), target: target.name, mail: result.mail.map((m) => m.id), prs: result.untested.map((p) => p.number), try: result.memory.tries })}\n`);
      } catch (e) { action = `failed: ${String(e.stderr || e.message).trim().split('\n')[0].slice(0, 200)}`; }
    }
    report.push({ target: target.name, action, ...(result.why ? { why: result.why } : {}), mail: (result.mail ?? []).map((m) => m.id), prs: (result.untested ?? []).map((p) => p.number) });
  }
  return { report, intervalSec: options.intervalSec };
}

const sleep = (sec) => new Promise((done) => setTimeout(done, sec * 1000));

async function main(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i++) if (rest[i].startsWith('--')) flags[rest[i].slice(2)] = rest[i + 1] === undefined || rest[i + 1].startsWith('--') ? true : rest[++i];
  const dir = stateDir(flags);
  if (command === 'wait') {
    const agents = String(flags.agent ?? '').split(',').filter(Boolean);
    if (!agents.length) throw new Error('--agent is required');
    const until = Number(flags['max-min'] ?? 0) > 0 ? Date.now() + Number(flags['max-min']) * 60_000 : Infinity;
    for (;;) {
      const mail = pending(readBoard(dir), agents, Date.now());
      if (mail.length) { console.log(message({ agents }, { mail, untested: [] })); return; }
      if (Date.now() >= until) { console.log('Nothing new on the board.'); return; }
      await sleep(Number(flags.interval ?? DEFAULTS.intervalSec));
    }
  }
  if (command === 'serve') {
    let before = '';
    for (;;) {
      const { report, intervalSec } = await pass(dir, flags);
      const now = JSON.stringify(report);
      if (now !== before || flags.once) console.log(`${new Date().toISOString()} ${now}`);
      before = now;
      if (flags.once) return;
      await sleep(intervalSec);
    }
  }
  if (command === 'status') { console.log(JSON.stringify((await pass(dir, { ...flags, 'dry-run': true })).report, null, 2)); return; }
  if (command === 'global-done') {
    const prs = String(flags.prs ?? '').split(',').filter(Boolean).map((p) => { const [number, headRefOid] = p.split(':'); return { number: Number(number), headRefOid }; });
    if (!['pass', 'fail'].includes(flags.result) || !flags.agent || !flags.log || !prs.length || prs.some((p) => !p.number || !/^[0-9a-f]{40}$/.test(p.headRefOid ?? ''))) {
      throw new Error('--agent, --log, --result pass|fail and --prs number:fullsha,... are required');
    }
    mkdirSync(join(dir, 'wake'), { recursive: true });
    write(join(dir, 'wake', 'global.json'), { key: prKey(prs), prs, result: flags.result, agent: flags.agent, log: flags.log, at: new Date().toISOString() });
    console.log(`Global test recorded: ${flags.result}, ${prs.length} PRs`);
    return;
  }
  throw new Error('Use wait, serve, status or global-done');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exitCode = 1; });
}
