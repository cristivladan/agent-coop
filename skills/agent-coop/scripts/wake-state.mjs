// Local configuration, worker ownership and sanitized dashboard diagnostics.
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function readJson(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch (error) {
    if (error.code === 'ENOENT' && arguments.length > 1) return fallback;
    const why = error.code === 'ENOENT' ? 'missing' : error instanceof SyntaxError ? 'invalid JSON' : 'unreadable';
    throw new Error(file.split(/[\\/]/).pop() + ': ' + why);
  }
}

/** Read target wake memory, replaying any uncompacted incremental WAL entries after a mid-batch crash. */
export function readWakeMemory(path, fallback) {
  const hasFallback = arguments.length > 1;
  let base = hasFallback ? readJson(path, null) : readJson(path);
  let rawWal = '';
  try {
    rawWal = readFileSync(path + '.wal', 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  if (!rawWal) return base ?? fallback;
  const lines = rawWal.split('\n');
  let applied = false;
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx].trim();
    if (!line) continue;
    let rec;
    try { rec = JSON.parse(line); }
    catch {
      // Ignore only an unterminated trailing fragment from a crash mid-append before send();
      // fail closed on any complete (newline-terminated) or mid-file corrupted record.
      if (idx === lines.length - 1) break;
      throw new Error(path.split(/[\\/]/).pop() + '.wal: invalid JSON');
    }
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
      throw new Error(path.split(/[\\/]/).pop() + '.wal: invalid JSON');
    }
    if (!base || typeof base !== 'object') base = {};
    if (typeof rec.day === 'string') base.day = rec.day;
    if (Number.isSafeInteger(rec.sent)) base.sent = rec.sent;
    if (rec.items && typeof rec.items === 'object' && !Array.isArray(rec.items)) {
      base.items ??= {};
      Object.assign(base.items, rec.items);
      if (base.pendingLimitAccepted?.length && Number.isFinite(base.at) && base.at > 0) {
        base.pendingLimitAcceptedAt ??= base.at;
      }
      delete base.work;
      delete base.tries;
      delete base.at;
    }
    applied = true;
  }
  return applied ? base : (base ?? fallback);
}

/** Append an O(batch) durable record to the per-target WAL journal before or after send(). */
export function appendWakeJournal(path, record) {
  appendFileSync(path + '.wal', JSON.stringify(record) + '\n', 'utf8');
}

/** Atomically compact target wake memory and remove the superseded WAL journal. */
export function commitWakeMemory(path, memory, writeFn) {
  writeFn(path, memory);
  try { unlinkSync(path + '.wal'); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
}

export const hasWakeJournal = (path) => existsSync(path + '.wal');

/** Durable adapter-scoped session ID for receipt routes (`codex:<thread>` or `antigravity:<conversation>`). */
export function receiptSessionId(target) {
  if (!target || target.architect) return null;
  if (target.via === 'codex' && typeof target.thread === 'string' && target.thread.trim()) {
    return 'codex:' + target.thread;
  }
  if (target.via === 'antigravity' && typeof target.conversation === 'string' && target.conversation.trim()) {
    return 'antigravity:' + target.conversation;
  }
  return null;
}

/** Hash namespace: raw thread string for Codex (preserving existing keys), array tuple for Antigravity (disjoint from any string). */
export function receiptNamespace(target) {
  if (!target || target.architect) return null;
  if (target.via === 'codex' && typeof target.thread === 'string' && target.thread.trim()) return target.thread;
  if (target.via === 'antigravity' && typeof target.conversation === 'string' && target.conversation.trim()) {
    return ['antigravity', target.conversation];
  }
  return null;
}

/** Canonical JSON identity tuple for a receipt-tracked item on `target`. */
export function receiptIdentity(target, kind, id, createdAt, from, to) {
  const ns = receiptNamespace(target);
  return ns === null ? null : JSON.stringify([ns, kind, id, createdAt, from, to]);
}

/** Canonical per-ID `wake-ack-*` receipt key for a target route and board item. */
export function receiptAckId(target, kind, id, createdAt, from, to) {
  const identity = receiptIdentity(target, kind, id, createdAt, from, to);
  if (identity === null) return null;
  return 'wake-ack-' + createHash('sha256').update(identity).digest('hex').slice(0, 16);
}

/** True when a stored receipt entry belongs to `target`'s current session (explicit session field or legacy hash match).
 * When `target` is omitted (`null`/`undefined`), matches any receipt entry for legacy callers;
 * when an explicit non-receipt target is provided, returns false so stale receipt diagnostics are suppressed. */
export function receiptMatchesSession(ack, item, target) {
  if (target === null || target === undefined) return true;
  const sessionId = receiptSessionId(target);
  if (!sessionId) return false;
  if (typeof item?.session === 'string') return item.session === sessionId;
  if (!Number.isFinite(item?.created)) return false;
  const createdAt = new Date(item.created).toISOString();
  return ack === receiptAckId(target, 'handoff', item.id, createdAt, item.from, item.to)
    || ack === receiptAckId(target, 'mail', item.id, createdAt, item.from, item.to);
}

/** True when a wake state file still holds pre-receipt activity-based delivery memory. */
export function isLegacyDeliveryMemory(memory) {
  return Boolean(memory && typeof memory === 'object' && !memory.items
    && (typeof memory.work === 'string' || Number.isFinite(memory.at)));
}

export function loadWakeConfig(dir, flags = {}) {
  const config = readJson(join(dir, 'wake.json'));
  if (!Array.isArray(config?.targets) || !config.targets.length) throw new Error('wake.json: no routes configured');
  const names = new Set();
  const aliases = new Set();
  const reviewers = new Set();
  for (const t of config.targets) {
    if (typeof t?.name !== 'string' || !/^[\w-][\w.-]{0,79}$/.test(t.name) || /^(global$)|\.service$/i.test(t.name)
        || names.has(t.name.toLowerCase()) || !Array.isArray(t.agents) || !t.agents.length
        || (t.paused !== undefined && typeof t.paused !== 'boolean')
        || (t.since !== undefined && !Number.isFinite(Date.parse(t.since)))
        || (t.via === 'codex' && (typeof t.thread !== 'string' || !t.thread.trim()))
        || (t.via === 'antigravity' && t.conversation !== undefined && (typeof t.conversation !== 'string' || !t.conversation.trim()))) {
      throw new Error('wake.json: invalid or duplicate route');
    }
    names.add(t.name.toLowerCase());
    if (t.reviewPool !== undefined) {
      const pool = t.reviewPool;
      const reviewer = pool?.reviewer ?? (t.via === 'command' ? undefined : t.via);
      const provider = t.via === 'command' ? reviewer : t.via;
      const authorNames = pool?.authorAliases;
      const isReviewer = name => name.startsWith(provider + '-')
        || t.agents.some(alias => typeof alias === 'string' && alias.toLowerCase() === name);
      const validName = s => typeof s === 'string' && /^[a-z0-9][a-z0-9._-]{0,79}$/.test(s);
      if (!pool || typeof pool !== 'object' || Array.isArray(pool)
          || !['codex', 'claude', 'antigravity', 'grok', 'command'].includes(t.via)
          || !validName(reviewer) || !t.agents.includes(reviewer) || !t.agents.includes(provider)
          || (!t.paused && (reviewers.has(provider) || reviewers.has(reviewer)))
          || (authorNames !== undefined && (!authorNames || typeof authorNames !== 'object'
            || Array.isArray(authorNames) || Object.entries(authorNames).some(([sender, author]) =>
              !validName(sender) || !validName(author) || isReviewer(sender) || isReviewer(author)
              || Object.hasOwn(authorNames, author))))
          || !Number.isInteger(pool.maxParallel) || pool.maxParallel < 1 || pool.maxParallel > 3
          || (pool.since !== undefined && (typeof pool.since !== 'string' || !Number.isFinite(Date.parse(pool.since))))
          || typeof pool.base !== 'string' || !/^[\w][\w./+@-]*$/.test(pool.base) || pool.base.includes('..') || pool.base.includes('@{')
          || (pool.timeoutSec !== undefined && (!Number.isInteger(pool.timeoutSec) || pool.timeoutSec < 1 || pool.timeoutSec > 3600))
          || (pool.maxPerDay !== undefined && (!Number.isInteger(pool.maxPerDay) || pool.maxPerDay < 1 || pool.maxPerDay > 10000))
          || pool.shell !== undefined || (t.via === 'command' && !pool.command)
          || (pool.command !== undefined && (!Array.isArray(pool.command) || !pool.command.length
            || !pool.command.every(s => typeof s === 'string' && !s.includes('\0'))
            || !pool.command[0].trim() || /\.(?:cmd|bat)$/i.test(pool.command[0].trim())))) {
        throw new Error('wake.json: invalid reviewPool or duplicate active reviewer');
      }
      if (!t.paused) { reviewers.add(reviewer); reviewers.add(provider); }
    }
    for (const agent of t.agents) {
      if (typeof agent !== 'string' || !agent.trim() || (!t.paused && aliases.has(agent))) {
        throw new Error('wake.json: invalid or duplicate active alias');
      }
      if (!t.paused) aliases.add(agent);
    }
  }
  const route = config.targets.find(t => t.name === flags.only);
  if (flags.only && !route) throw new Error('wake.json: unknown route for --only');
  if (route?.paused) throw new Error('wake.json: selected route is paused');
  if (flags['expect-agent'] || flags['expect-thread']) {
    if (!route || route.via !== 'codex' || route.architect || route.agents.length !== 1
        || route.agents[0] !== flags['expect-agent'] || route.thread !== flags['expect-thread']) {
      throw new Error('wake.json: route does not match pinned Codex alias and thread');
    }
  }
  return config;
}

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; }
}

// Publish only a non-empty directory. A stale owner can only remove its own unique file.
// Concurrent cleaners cannot remove a successor's non-empty directory.
export function claimWorker(home, name) {
  const lock = join(home, name + '.worker');
  const id = process.pid + '-' + randomUUID();
  const stage = join(home, '.' + id);
  mkdirSync(stage);
  writeFileSync(join(stage, id), '');
  const release = (dir, owner) => {
    try { unlinkSync(join(dir, owner)); rmdirSync(dir); }
    catch (e) { if (!['ENOENT', 'ENOTEMPTY'].includes(e.code)) throw e; }
  };
  try {
    try { renameSync(stage, lock); }
    catch (e) {
      if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(e.code)) throw e;
      const [owner] = readdirSync(lock);
      if (owner && alive(Number(owner.split('-')[0]))) throw new Error(name + ': worker already running');
      if (owner) release(lock, owner);
      else rmdirSync(lock);
      renameSync(stage, lock);
    }
    return () => release(lock, id);
  } catch (e) { release(stage, id); throw e; }
}

export function wakeHealth(dir, name, now, target = null) {
  const home = join(dir, 'wake');
  try {
    const beat = readJson(join(home, name + '.service.json'), null);
    const memory = readWakeMemory(join(home, name + '.json'), null);
    const running = beat && alive(beat.pid) && now - beat.at < 2 * beat.intervalSec * 1000 + 30000;
    const service = beat ? (running ? 'Running' : 'Stopped') + ' · ' + new Date(beat.at).toISOString() : 'No heartbeat';
    const pending = Object.entries(memory?.items ?? {})
      .filter(([ack, i]) => receiptMatchesSession(ack, i, target) && !['confirmed', 'reviewed'].includes(i.state))
      .map(([, i]) => i);
    const states = pending.slice(0, 4).map(i => (i.state === 'resume_failed' ? 'queued · ' : '') + i.state + ' · ' + i.id);
    if (pending.length > 4) states.push('+' + (pending.length - 4));
    if (running && beat.reviews) states.push(beat.reviews);
    if (running && Number.isInteger(beat.suppressedMail) && beat.suppressedMail > 0) {
      states.unshift(`review-only · ${beat.suppressedMail} held`);
    }
    if (beat?.action && !['none', 'queued', 'waiting', 'send', 'review-only'].includes(beat.action)
        && !pending.some(i => i.state === beat.action)) {
      states.unshift(beat.why ? `${beat.action} (${beat.why})` : beat.action);
    }
    const hasTarget = target !== null && target !== undefined;
    const sessionId = hasTarget ? receiptSessionId(target) : null;
    let last = null;
    if (!hasTarget) {
      last = memory?.lastReceipt ?? null;
    } else if (sessionId) {
      const scoped = memory?.lastReceipts?.[sessionId] ?? null;
      let fallback = null;
      if (memory?.lastReceipt) {
        const legacyLast = memory.lastReceipt;
        if (typeof legacyLast.session === 'string') {
          if (legacyLast.session === sessionId) fallback = legacyLast;
        } else if (memory.items && Object.entries(memory.items).some(([ack, i]) =>
          receiptMatchesSession(ack, i, target)
          && i.id === legacyLast.id && i.state === 'confirmed' && i.confirmedAt === legacyLast.at)) {
          fallback = legacyLast;
        }
      }
      last = scoped && fallback ? (fallback.at > scoped.at ? fallback : scoped) : (scoped ?? fallback);
    }
    return { service, delivery: [...new Set(states)].join(' / '),
      receipt: last ? 'Last receipt · ' + last.id + ' · ' + new Date(last.at).toISOString() : '' };
  } catch { return { service: 'Invalid worker state', delivery: '', receipt: '' }; }
}
