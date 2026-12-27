// Per-agent wake delivery adapters for agent-coop.
// Delivers short board wake-up notices to already-open local sessions.
// Never copies another application's token, never enables shell interpolation,
// and never allows non-loopback HTTP targets for local session channels.
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const HOUR = 3_600_000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** Resolve the Codex desktop CLI binary (MSIX folder changes on every update on Windows). */
export async function codexPath(config = {}) {
  if (config.codexPath && existsSync(config.codexPath)) return config.codexPath;
  if (process.platform !== 'win32') return 'codex';
  const { stdout } = await run('powershell', [
    '-NoProfile',
    '-Command',
    '(Get-AppxPackage OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation',
  ], { windowsHide: true, timeout: 15000 });
  const bin = join(stdout.trim(), 'app', 'resources', 'codex.exe');
  return stdout.trim() && existsSync(bin) ? bin : 'codex';
}

/** Last write time of a Codex thread log. Reads only file mtime, never session contents. */
export function codexActivity(thread) {
  if (!thread) return 0;
  const root = join(homedir(), '.codex', 'sessions');
  let last = 0;
  for (let back = 0; back < 10; back++) {
    const d = new Date(Date.now() - back * 24 * HOUR);
    const dir = join(
      root,
      String(d.getFullYear()),
      String(d.getMonth() + 1).padStart(2, '0'),
      String(d.getDate()).padStart(2, '0'),
    );
    try {
      for (const f of readdirSync(dir)) {
        if (f.includes(thread)) last = Math.max(last, statSync(join(dir, f)).mtimeMs);
      }
    } catch { /* No sessions that day. */ }
  }
  return last;
}

/** Validate that a local channel URL strictly points to loopback HTTP. */
export function isLoopbackUrl(raw) {
  if (typeof raw !== 'string' || !raw) return false;
  try {
    const url = new URL(raw);
    return (url.protocol === 'http:' || url.protocol === 'https:') && LOOPBACK_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

function resolveClaudeChannelUrl(target) {
  if (target.url) return isLoopbackUrl(target.url) ? target.url : null;
  if (Number.isInteger(target.port) && target.port >= 1 && target.port <= 65535) {
    return `http://127.0.0.1:${target.port}/event`;
  }
  return null;
}

function validCommand(target) {
  return (
    target.shell !== true
    && Array.isArray(target.command)
    && target.command.length > 0
    && target.command.every((a) => typeof a === 'string')
  );
}

/**
 * Check whether this running process can reach the configured agent target.
 * Antigravity exposes its API address/token only to processes it started itself;
 * we never read tokens from Antigravity's files.
 */
export function canDeliver(target, env = process.env) {
  if (!target || typeof target !== 'object') return false;
  if (target.via === 'codex') return Boolean(target.thread);
  if (target.via === 'antigravity') return Boolean(target.conversation && env.ANTIGRAVITY_LS_ADDRESS);
  if (target.via === 'claude') return Boolean(resolveClaudeChannelUrl(target));
  if (target.via === 'grok') return Boolean(isLoopbackUrl(target.url) || validCommand(target));
  return target.via === 'command' && validCommand(target);
}

/** Explain why a target cannot be reached from this running process. */
export function unreachableReason(target, env = process.env) {
  if (!target || typeof target !== 'object') return 'invalid route';
  if (target.via === 'antigravity') {
    if (!target.conversation) return 'missing conversation ID';
    if (!env.ANTIGRAVITY_LS_ADDRESS) return 'no ANTIGRAVITY_LS_ADDRESS (start inside Antigravity or use --review-only)';
  }
  if (target.via === 'codex' && !target.thread) return 'missing thread ID';
  if (target.via === 'claude' && !resolveClaudeChannelUrl(target)) return 'missing loopback channel URL or port';
  if (target.via === 'grok' && !isLoopbackUrl(target.url) && !validCommand(target)) return 'missing loopback URL or command';
  if (target.via === 'command' && !validCommand(target)) return 'missing valid command';
  return 'unreachable from this process';
}

async function postLoopbackJson(url, payload, { token, timeoutMs = 15_000, fetchImpl = fetch } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Loopback channel returned HTTP ${res.status}`);
    }
    return res;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Deliver a wake-up text to a configured local agent target.
 * Accepts optional `env` and `fetchImpl` overrides for deterministic unit testing.
 */
export async function deliver(target, text, config = {}, { env = process.env, fetchImpl = fetch, runImpl = run } = {}) {
  if (!canDeliver(target, env)) {
    throw new Error(`Target "${target?.name ?? target?.via ?? 'unknown'}" is unreachable from this process`);
  }
  const options = { timeout: 60_000, windowsHide: true };

  if (target.via === 'codex') {
    const { stdout, stderr } = await runImpl(await codexPath(config),
      ['queue', '--thread', target.thread, '--message', text, '--resume'], options);
    // CLI queue exits successfully even when its separate resume request failed.
    const warning = /(?:warn|fail|error|unable|could not|cannot|couldn't).*resum|resum.*(?:warn|fail|error|unable|could not|cannot|couldn't)/i;
    const output = [stdout, stderr].join('\n');
    const resume = warning.test(output) ? 'failed' : /\bresumed\b/i.test(output) ? 'resumed' : 'requested';
    return { queued: true, resume };
  }

  if (target.via === 'antigravity') {
    const api = target.agentapi ?? env.ANTIGRAVITY_AGENTAPI_EXE ?? join(env.LOCALAPPDATA ?? '', 'Programs', 'antigravity', 'resources', 'bin', 'language_server.exe');
    await runImpl(api, ['agentapi', 'send-message', '--title=agent-coop wake-up', target.conversation, text], options);
    return { queued: true };
  }

  if (target.via === 'claude') {
    const url = resolveClaudeChannelUrl(target);
    const token = target.tokenEnv ? env[target.tokenEnv] : undefined;
    return postLoopbackJson(
      url,
      { source: 'agent-coop', target: target.name ?? null, agents: target.agents ?? [], message: text },
      { token, fetchImpl },
    );
  }

  if (target.via === 'grok') {
    if (target.url) {
      const token = target.tokenEnv ? env[target.tokenEnv] : undefined;
      return postLoopbackJson(
        target.url,
        { jsonrpc: '2.0', method: 'agent_coop/wake', params: { target: target.name ?? null, agents: target.agents ?? [], message: text } },
        { token, fetchImpl },
      );
    }
    const [command, ...args] = target.command;
    return run(command, args.map((a) => a.replaceAll('{message}', text)), options);
  }

  const [command, ...args] = target.command;
  return run(command, args.map((a) => a.replaceAll('{message}', text)), options);
}

/** Human-readable matrix of connection / remote-control modes per agent type. */
export function describeAdapters() {
  return [
    {
      via: 'antigravity',
      humanRemoteControl: 'agy remote-control start (or App settings)',
      wakeDefault: 'agentapi send-message (must be started inside Antigravity) or coop-wake.mjs wait',
      headlessOptIn: 'agy -p "<prompt>"',
    },
    {
      via: 'claude',
      humanRemoteControl: 'claude remote-control (live session / tmux)',
      wakeDefault: 'Local loopback Channels HTTP POST (127.0.0.1) or coop-wake.mjs wait',
      headlessOptIn: 'claude -p --output-format json --allowedTools "..."',
    },
    {
      via: 'codex',
      humanRemoteControl: '/rc or codex app-server',
      wakeDefault: 'codex queue --thread <id> --message <text> --resume',
      headlessOptIn: 'codex exec --ephemeral --skip-git-repo-check',
    },
    {
      via: 'grok',
      humanRemoteControl: 'tmux / VM (no native vendor mobile relay)',
      wakeDefault: 'Local loopback JSON-RPC bridge, allowlisted command, or coop-wake.mjs wait',
      headlessOptIn: 'grok -p "<prompt>" (requires grok login --device-auth)',
    },
  ];
}
