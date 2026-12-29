// Local configuration, worker ownership and sanitized dashboard diagnostics.
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmdirSync, statSync, truncateSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';

const VALID_WAL_STATES = new Set(['sending', 'queued', 'resumed', 'resume_failed', 'failed', 'unknown', 'unconfirmed', 'stuck', 'confirmed', 'reviewed']);
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isTransientWinFs = (e) => e && ['EPERM', 'EBUSY', 'EACCES'].includes(e.code);

function retryFs(fn, maxRetries = 12) {
  let lastErr;
  for (let i = 0; i < maxRetries; i++) {
    try { return fn(); }
    catch (err) {
      lastErr = err;
      if (!isTransientWinFs(err) || i === maxRetries - 1) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    }
  }
  throw lastErr;
}

function writeAllSync(fd, text) {
  const buf = Buffer.from(text, 'utf8');
  let offset = 0;
  while (offset < buf.length) {
    offset += writeSync(fd, buf, offset, buf.length - offset);
  }
}

function syncDirectory(dir) {
  let fd;
  try {
    fd = openSync(dir, 'r');
    fsyncSync(fd);
  } catch (e) {
    if (!['EISDIR', 'EPERM', 'EACCES', 'EINVAL', 'EBADF'].includes(e.code)) throw e;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function durableAtomicWriteJson(filePath, data) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const content = JSON.stringify(data, null, 2) + '\n';
  try {
    const fd = openSync(tmpPath, 'wx');
    try {
      writeAllSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    retryFs(() => renameSync(tmpPath, filePath));
    syncDirectory(dir);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

const RECEIPT_ACK_RE = /^wake-ack-[0-9a-f]{16}$/;
const RECEIPT_TOKEN_RE = /^\S+$/;

export function isValidReceiptSession(s) {
  return typeof s === 'string' && /^(?:codex|antigravity):\S+$/.test(s);
}

function validateReceiptItem(ack, item, errName, { requireAt = false } = {}) {
  if (isPlainObject(item) && item.pr === null && item.prRepo === undefined) {
    delete item.pr;
  }
  if (!RECEIPT_ACK_RE.test(ack) || !isPlainObject(item)
      || typeof item.id !== 'string' || !item.id
      || typeof item.state !== 'string' || !VALID_WAL_STATES.has(item.state)
      || (requireAt || item.state !== 'confirmed'
        ? !Number.isFinite(item.at)
        : ((item.at !== undefined && !Number.isFinite(item.at))
          || (item.confirmedAt !== undefined && !Number.isFinite(item.confirmedAt))
          || (!Number.isFinite(item.at) && !Number.isFinite(item.confirmedAt))))
      || (item.created !== undefined && !Number.isFinite(item.created))
      || (item.tries !== undefined && (!Number.isSafeInteger(item.tries) || item.tries < 0))
      || (item.from !== undefined && typeof item.from !== 'string')
      || (item.to !== undefined && typeof item.to !== 'string')
      || (item.session !== undefined && !isValidReceiptSession(item.session))
      || (item.queued !== undefined && typeof item.queued !== 'boolean')
      || (item.reason !== undefined && typeof item.reason !== 'string')
      || (item.resume !== undefined && typeof item.resume !== 'string' && typeof item.resume !== 'boolean')
      || (item.pr !== undefined && (!Number.isSafeInteger(item.pr) || item.pr <= 0 || item.pr > 2147483647 || typeof item.prRepo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(item.prRepo)))
      || (item.prRepo !== undefined && (typeof item.prRepo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(item.prRepo) || !Number.isSafeInteger(item.pr) || item.pr <= 0 || item.pr > 2147483647))
      || (item.limitFallbackId !== undefined && (typeof item.limitFallbackId !== 'string' || !/^[0-9a-f]{64}$/.test(item.limitFallbackId) || !isValidReceiptSession(item.session)))) {
    throw new Error(errName);
  }
}

function validateArchitectPrEntry(val, errName) {
  if (!isPlainObject(val)) throw new Error(errName);
  for (const k of Object.keys(val)) {
    if (!['work', 'tries', 'at'].includes(k)) throw new Error(errName);
  }
  if (typeof val.work !== 'string' || !val.work
      || !Number.isSafeInteger(val.tries) || val.tries < 1
      || !Number.isFinite(val.at)) {
    throw new Error(errName);
  }
}

function validateArchitectPrs(val, errName) {
  if (!isPlainObject(val)) throw new Error(errName);
  const entries = Object.entries(val);
  if (!entries.length) throw new Error(errName);
  for (const [session, entry] of entries) {
    if (!isValidReceiptSession(session)) throw new Error(errName);
    validateArchitectPrEntry(entry, errName);
  }
}

function validatePendingLimitMeta(val, errName) {
  if (!isPlainObject(val)) throw new Error(errName);
  for (const [id, meta] of Object.entries(val)) {
    if (!id || !isPlainObject(meta)) throw new Error(errName);
    for (const k of Object.keys(meta)) {
      if (!['at', 'sessions'].includes(k)) throw new Error(errName);
    }
    const hasAt = meta.at !== undefined;
    const hasSessions = meta.sessions !== undefined;
    if (!hasAt && !hasSessions) throw new Error(errName);
    if (hasAt && (!Number.isFinite(meta.at) || meta.at <= 0)) throw new Error(errName);
    if (hasSessions) {
      if (!isPlainObject(meta.sessions)) throw new Error(errName);
      const entries = Object.entries(meta.sessions);
      if (!entries.length) throw new Error(errName);
      for (const [s, t] of entries) {
        if (!isValidReceiptSession(s) || !Number.isFinite(t) || t <= 0) throw new Error(errName);
      }
    }
  }
}

function validateWakeMemory(mem, fileName) {
  const errName = fileName + ': invalid memory';
  if (!isPlainObject(mem)) throw new Error(errName);
  if (mem.walGen !== undefined && (!Number.isSafeInteger(mem.walGen) || mem.walGen < 0)) {
    throw new Error(errName);
  }
  if (mem.day !== undefined && (typeof mem.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(mem.day))) {
    throw new Error(errName);
  }
  if (mem.sent !== undefined && (!Number.isSafeInteger(mem.sent) || mem.sent < 0)) {
    throw new Error(errName);
  }
  if (mem.work !== undefined && (typeof mem.work !== 'string' || !mem.work)) {
    throw new Error(errName);
  }
  if (mem.tries !== undefined && (!Number.isSafeInteger(mem.tries) || mem.tries < 0)) {
    throw new Error(errName);
  }
  if (mem.at !== undefined && !Number.isFinite(mem.at)) {
    throw new Error(errName);
  }
  if (mem.architectPrs !== undefined) {
    validateArchitectPrs(mem.architectPrs, errName);
  }
  if (mem.pendingLimitAccepted !== undefined
      && (!Array.isArray(mem.pendingLimitAccepted) || !mem.pendingLimitAccepted.every(s => typeof s === 'string' && s))) {
    throw new Error(errName);
  }
  if (mem.pendingLimitAcceptedAt !== undefined && (!Number.isFinite(mem.pendingLimitAcceptedAt) || mem.pendingLimitAcceptedAt <= 0)) {
    throw new Error(errName);
  }
  if (mem.pendingLimitAcceptedMeta !== undefined) {
    validatePendingLimitMeta(mem.pendingLimitAcceptedMeta, errName);
  }
  if (mem.items !== undefined) {
    if (!isPlainObject(mem.items)) throw new Error(errName);
    for (const [ack, item] of Object.entries(mem.items)) {
      validateReceiptItem(ack, item, errName);
    }
  }
}

function validateWalRecord(rec, walName) {
  const errName = walName + ': invalid record';
  if (!isPlainObject(rec)) throw new Error(errName);
  for (const k of Object.keys(rec)) {
    if (!['gen', 'day', 'sent', 'items', 'architectPrs', 'pendingLimitAccepted', 'pendingLimitAcceptedAt', 'pendingLimitAcceptedMeta'].includes(k)) {
      throw new Error(errName);
    }
  }
  if (rec.gen !== undefined && (!Number.isSafeInteger(rec.gen) || rec.gen < 1)) {
    throw new Error(errName);
  }
  if (rec.day !== undefined && (typeof rec.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(rec.day))) {
    throw new Error(errName);
  }
  if (rec.sent !== undefined && (!Number.isSafeInteger(rec.sent) || rec.sent < 0)) {
    throw new Error(errName);
  }
  if (rec.architectPrs !== undefined) {
    validateArchitectPrs(rec.architectPrs, errName);
  }
  if (rec.pendingLimitAccepted !== undefined
      && (!Array.isArray(rec.pendingLimitAccepted) || !rec.pendingLimitAccepted.length
        || !rec.pendingLimitAccepted.every(s => typeof s === 'string' && s))) {
    throw new Error(errName);
  }
  if (rec.pendingLimitAcceptedAt !== undefined && (!Number.isFinite(rec.pendingLimitAcceptedAt) || rec.pendingLimitAcceptedAt <= 0)) {
    throw new Error(errName);
  }
  if (rec.pendingLimitAcceptedMeta !== undefined) {
    validatePendingLimitMeta(rec.pendingLimitAcceptedMeta, errName);
  }
  if (rec.items !== undefined) {
    if (!isPlainObject(rec.items)) throw new Error(errName);
    const entries = Object.entries(rec.items);
    if (!entries.length) throw new Error(errName);
    for (const [ack, item] of entries) {
      validateReceiptItem(ack, item, errName, { requireAt: true });
    }
  } else if (rec.architectPrs === undefined) {
    throw new Error(errName);
  }
}

export function readJson(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch (error) {
    if (error.code === 'ENOENT' && arguments.length > 1) return fallback;
    const why = error.code === 'ENOENT' ? 'missing' : error instanceof SyntaxError ? 'invalid JSON' : 'unreadable';
    throw new Error(file.split(/[\\/]/).pop() + ': ' + why);
  }
}

const MISSING = Symbol('missing');

/** Read target wake memory, replaying any uncompacted incremental WAL entries after a mid-batch crash. */
export function readWakeMemory(path, fallback) {
  const hasFallback = arguments.length > 1;
  const rawBase = hasFallback ? readJson(path, MISSING) : readJson(path);
  const fileName = path.split(/[\\/]/).pop();
  let base = rawBase === MISSING ? null : rawBase;
  if (rawBase !== MISSING) {
    validateWakeMemory(base, fileName);
  }
  let rawWal = '';
  try {
    rawWal = readFileSync(path + '.wal', 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  if (!rawWal) return base ?? fallback;
  const walName = path.split(/[\\/]/).pop() + '.wal';
  const baseGen = Number.isSafeInteger(base?.walGen) && base.walGen >= 0 ? base.walGen : 0;
  let hadLegacyBase = isLegacyDeliveryMemory(base);
  let maxReplayedGen = 0;
  const lines = rawWal.split('\n');
  let applied = false;
  // Every complete WAL record written by appendWakeJournal is newline-terminated ('\n').
  // Ignore any unterminated trailing fragment after the final '\n' (including valid JSON torn immediately
  // before '\n' prior to fsync/send), and fail closed on any malformed newline-terminated record.
  for (let idx = 0; idx < lines.length - 1; idx++) {
    const line = lines[idx].trim();
    if (!line) continue;
    let rec;
    try { rec = JSON.parse(line); }
    catch {
      throw new Error(walName + ': invalid JSON');
    }
    validateWalRecord(rec, walName);
    // Skip WAL entries already checkpointed in the compacted snapshot (e.g. crash between rename and WAL unlink).
    if (rec.gen !== undefined ? rec.gen <= baseGen : baseGen > 0) continue;
    if (rec.gen !== undefined && rec.gen > maxReplayedGen) maxReplayedGen = rec.gen;
    if (!isPlainObject(base)) base = {};
    if (rec.day !== undefined) base.day = rec.day;
    if (rec.sent !== undefined) base.sent = rec.sent;
    if (rec.items !== undefined) {
      if (!isPlainObject(base.items)) base.items = {};
      Object.assign(base.items, rec.items);
    }
    if (rec.pendingLimitAccepted !== undefined) {
      base.pendingLimitAccepted = [...new Set([...(base.pendingLimitAccepted ?? []), ...rec.pendingLimitAccepted])];
    }
    if (rec.pendingLimitAcceptedAt !== undefined) {
      base.pendingLimitAcceptedAt ??= rec.pendingLimitAcceptedAt;
    }
    if (rec.pendingLimitAcceptedMeta !== undefined) {
      if (!isPlainObject(base.pendingLimitAcceptedMeta)) base.pendingLimitAcceptedMeta = {};
      for (const [id, meta] of Object.entries(rec.pendingLimitAcceptedMeta)) {
        const cur = isPlainObject(base.pendingLimitAcceptedMeta[id]) ? { ...base.pendingLimitAcceptedMeta[id] } : {};
        if (Number.isFinite(meta.at) && !Number.isFinite(cur.at)) cur.at = meta.at;
        if (isPlainObject(meta.sessions)) {
          cur.sessions = isPlainObject(cur.sessions) ? { ...cur.sessions } : {};
          for (const [s, t] of Object.entries(meta.sessions)) {
            if (!Number.isFinite(cur.sessions[s]) || t > cur.sessions[s]) cur.sessions[s] = t;
          }
        }
        base.pendingLimitAcceptedMeta[id] = cur;
      }
    }
    if (rec.architectPrs !== undefined) {
      if (!isPlainObject(base.architectPrs)) base.architectPrs = {};
      Object.assign(base.architectPrs, rec.architectPrs);
    }
    if (hadLegacyBase) {
      if (base.pendingLimitAccepted?.length && Number.isFinite(base.at) && base.at > 0) {
        base.pendingLimitAcceptedAt ??= base.at;
      }
      delete base.work;
      delete base.tries;
      delete base.at;
      hadLegacyBase = false;
    }
    applied = true;
  }
  if (maxReplayedGen > baseGen && isPlainObject(base)) base.walGen = maxReplayedGen;
  return applied ? base : (base ?? fallback);
}

/** Next monotonic WAL generation number strictly greater than `memory`'s checkpointed `walGen`. */
export function nextWakeWalGen(memory) {
  return (Number.isSafeInteger(memory?.walGen) && memory.walGen >= 0 ? memory.walGen : 0) + 1;
}

/** Append and fsync an O(batch) durable record to the per-target WAL journal before or after send(). */
export function appendWakeJournal(path, record) {
  const walPath = path + '.wal';
  validateWalRecord(record, walPath.split(/[\\/]/).pop());
  const dir = dirname(walPath);
  mkdirSync(dir, { recursive: true });
  let existed = false;
  let priorSize = 0;
  try { priorSize = statSync(walPath).size; existed = true; }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  let synced = false;
  try {
    const fd = openSync(walPath, 'a');
    try {
      writeAllSync(fd, JSON.stringify(record) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (!existed) syncDirectory(dir);
    synced = true;
  } finally {
    if (!synced) {
      // Roll back uncommitted bytes if write, file fsync, or directory fsync failed before send()
      // so restart cannot treat unsent work as sending or consume quota.
      try {
        if (!existed && priorSize === 0) retryFs(() => unlinkSync(walPath));
        else retryFs(() => truncateSync(walPath, priorSize));
      } catch {}
    }
  }
}

/** Atomically write and fsync target wake memory with an incremented `walGen` checkpoint, then remove the superseded WAL. */
export function commitWakeMemory(path, memory, writeFn = null) {
  const fileName = path.split(/[\\/]/).pop();
  validateWakeMemory(memory, fileName);
  const nextGen = nextWakeWalGen(memory);
  const snapshot = { ...memory, walGen: nextGen };
  if (typeof writeFn === 'function') {
    writeFn(path, snapshot);
    const fd = openSync(path, 'r+');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    syncDirectory(dirname(path));
  } else {
    durableAtomicWriteJson(path, snapshot);
  }
  memory.walGen = nextGen;
  const walPath = path + '.wal';
  try {
    retryFs(() => unlinkSync(walPath));
    syncDirectory(dirname(walPath));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
}

export const hasWakeJournal = (path) => existsSync(path + '.wal');

/** Underlying receipt-capable route identity (preserving Codex thread / Antigravity conversation even when temporarily in `architect: true` mode). */
export function receiptIdentityTarget(target) {
  if (!target) return null;
  if (target.via === 'codex' && typeof target.thread === 'string' && RECEIPT_TOKEN_RE.test(target.thread)) {
    return target.architect ? { ...target, architect: false } : target;
  }
  if (target.via === 'antigravity' && typeof target.conversation === 'string' && RECEIPT_TOKEN_RE.test(target.conversation)) {
    return target.architect ? { ...target, architect: false } : target;
  }
  return null;
}

/** Durable adapter-scoped session ID for receipt routes (`codex:<thread>` or `antigravity:<conversation>`). */
export function receiptSessionId(target) {
  if (!target || target.architect) return null;
  if (target.via === 'codex' && typeof target.thread === 'string' && RECEIPT_TOKEN_RE.test(target.thread)) {
    return 'codex:' + target.thread;
  }
  if (target.via === 'antigravity' && typeof target.conversation === 'string' && RECEIPT_TOKEN_RE.test(target.conversation)) {
    return 'antigravity:' + target.conversation;
  }
  return null;
}

/** Hash namespace: raw thread string for Codex (preserving existing keys), array tuple for Antigravity (disjoint from any string). */
export function receiptNamespace(target) {
  if (!target || target.architect) return null;
  if (target.via === 'codex' && typeof target.thread === 'string' && RECEIPT_TOKEN_RE.test(target.thread)) return target.thread;
  if (target.via === 'antigravity' && typeof target.conversation === 'string' && RECEIPT_TOKEN_RE.test(target.conversation)) {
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
    && !Number.isSafeInteger(memory.walGen)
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
        || (t.via === 'codex' && (typeof t.thread !== 'string' || !RECEIPT_TOKEN_RE.test(t.thread)))
        || (t.via === 'antigravity' && t.conversation !== undefined && (typeof t.conversation !== 'string' || !RECEIPT_TOKEN_RE.test(t.conversation)))) {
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
          || (pool.sessionTtlHours !== undefined && (!Number.isInteger(pool.sessionTtlHours) || pool.sessionTtlHours < 1 || pool.sessionTtlHours > 8760))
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
    const hasTarget = target !== null && target !== undefined;
    const sessionId = hasTarget ? receiptSessionId(target) : null;
    const receiptOnlyActions = new Set(['sending', 'resumed', 'resume_failed', 'unknown', 'unconfirmed']);
    const beatMatchesSession = !hasTarget || (beat?.session === undefined
      ? !receiptOnlyActions.has(beat?.action)
      : beat.session === sessionId);
    if (beat?.action && beatMatchesSession
        && !['none', 'queued', 'waiting', 'send', 'review-only'].includes(beat.action)
        && !pending.some(i => i.state === beat.action)) {
      states.unshift(beat.why ? `${beat.action} (${beat.why})` : beat.action);
    }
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
