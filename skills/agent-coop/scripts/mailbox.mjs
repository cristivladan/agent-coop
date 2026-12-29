#!/usr/bin/env node
// Trusted local peers only. No process control, network connection or implicit execution.
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, readFileSync, appendFileSync, mkdirSync, realpathSync, renameSync, statSync, unlinkSync, watch, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveStateDir, withTxnLock } from './coop.mjs';
import { assertNotInsideStateDir } from './council.mjs';

const valid = value => typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,79}$/i.test(value);
const requireThat = (ok, detail) => { if (!ok) throw new Error(detail); };
const logPath = dir => join(dir, 'mail.jsonl');
const LARGE_MAIL_INLINE_BYTES = 512;
const MAX_MAIL_BODY_BYTES = 512 * 1024;
export const SAFE_MAIL_BODY_RE = /^messages\/[a-z0-9][a-z0-9._-]{0,79}\.md$/i;
export const isSafeMailBodyFile = relPath => typeof relPath === 'string' && SAFE_MAIL_BODY_RE.test(relPath);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export function readVerifiedMessageBody(dir, row) {
  const hasFile = row?.bodyFile !== undefined;
  const hasSha = row?.bodySha256 !== undefined;
  if (!hasFile && !hasSha) return null;
  if (hasFile !== hasSha) {
    throw new Error(`ARTIFACT_INTEGRITY_ERROR: Message "${row?.id ?? 'unknown'}" has unpaired bodyFile/bodySha256 metadata.`);
  }
  if (!isSafeMailBodyFile(row.bodyFile)) {
    throw new Error(`ARTIFACT_INTEGRITY_ERROR: Invalid message bodyFile "${row.bodyFile}".`);
  }
  if (typeof row.bodySha256 !== 'string' || !SHA256_HEX_RE.test(row.bodySha256)) {
    throw new Error(`ARTIFACT_INTEGRITY_ERROR: Malformed message bodySha256 for "${row.bodyFile}".`);
  }
  const fullPath = join(dir, row.bodyFile);
  let st;
  try {
    st = lstatSync(fullPath);
  } catch {
    throw new Error(`ARTIFACT_INTEGRITY_ERROR: Missing message body file "${row.bodyFile}".`);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`ARTIFACT_INTEGRITY_ERROR: Message body "${row.bodyFile}" must be a regular non-symlink file.`);
  }
  const realRoot = realpathSync(dir);
  const realFile = realpathSync(fullPath);
  const rel = relative(realRoot, realFile);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`ARTIFACT_INTEGRITY_ERROR: Message body "${row.bodyFile}" escapes state directory.`);
  }
  const rawBuf = readFileSync(fullPath);
  const actual = createHash('sha256').update(rawBuf).digest('hex');
  if (actual !== row.bodySha256.toLowerCase()) {
    throw new Error(`ARTIFACT_INTEGRITY_ERROR: Digest mismatch for "${row.bodyFile}" (expected ${row.bodySha256}, got ${actual}).`);
  }
  const body = rawBuf.toString('utf8');
  return { bodyPath: fullPath, body };
}

function truncateUtf8Bytes(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString('utf8').trimEnd();
}

function writeMessageBodyAtomic(dir, id, bodyText) {
  const relPath = `messages/${id}.md`;
  const messagesDir = join(dir, 'messages');
  mkdirSync(messagesDir, { recursive: true });
  const target = join(messagesDir, `${id}.md`);
  const tmp = `${target}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(tmp, bodyText, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, target);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
  const bodySha256 = createHash('sha256').update(bodyText, 'utf8').digest('hex');
  return { bodyFile: relPath, bodySha256 };
}

function deriveShortLine(bodyText, relPath) {
  const firstLine = bodyText
    .split('\n')
    .map(l => l.replace(/^#+\s*/, '').trim())
    .find(Boolean) || 'Message body';
  const suffix = ` [file: ${relPath}]`;
  const clean = firstLine.replace(/[\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim();
  const maxPrefixBytes = Math.max(16, LARGE_MAIL_INLINE_BYTES - Buffer.byteLength(suffix, 'utf8'));
  const prefix = truncateUtf8Bytes(clean, maxPrefixBytes) || 'Message';
  return `${prefix}${suffix}`;
}

function history(dir) {
  let text;
  try { text = readFileSync(logPath(dir), 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  // Refuse to silently skip a truncated record and lose the audit trail.
  if (text && !text.endsWith('\n')) throw new Error('Incomplete mailbox record. Inspect mail.jsonl.');
  return text.split('\n').filter(Boolean).map(line => JSON.parse(line));
}

export function post(dir, input, now = Date.now()) {
  const { id, topic, from, to = 'all', kind, text, body: rawBody, pool, band, ttlSec } = input;
  requireThat([id, topic, from, to].every(valid) && from !== 'all', 'Invalid message labels');
  const body = { id, topic, from, to, kind };
  let normalizedBody = null;
  if (kind === 'capacity') {
    requireThat(!text && !rawBody && valid(pool) && ['available','limited','blocked','unknown'].includes(band),
      'Use only a pool alias and a capacity band');
    requireThat(Number.isInteger(ttlSec) && ttlSec >= 1 && ttlSec <= 3600, 'Invalid TTL');
    Object.assign(body, { pool, band, ttlSec });
  } else {
    requireThat(['question','answer','decision','status'].includes(kind), 'Invalid message type');
    const hasRawBody = rawBody !== undefined && rawBody !== null && rawBody !== '';
    const hasText = text !== undefined && text !== null && text !== '';
    if (hasRawBody) {
      requireThat(typeof rawBody === 'string' && rawBody.trim() && !rawBody.includes('\x00')
        && Buffer.byteLength(rawBody, 'utf8') <= MAX_MAIL_BODY_BYTES,
        'Invalid message body (must be non-empty UTF-8 <= 512 KiB without NUL bytes)');
    }
    if (hasText) {
      requireThat(typeof text === 'string' && text.trim() && !text.includes('\x00'),
        'Use one short, non-sensitive line (<= 512 UTF-8 bytes)');
    }
    const textLarge = hasText && Buffer.byteLength(text, 'utf8') > LARGE_MAIL_INLINE_BYTES;
    if (textLarge) {
      requireThat(Buffer.byteLength(text, 'utf8') <= MAX_MAIL_BODY_BYTES && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text),
        'Invalid message body (must be non-empty UTF-8 <= 512 KiB without control bytes)');
    }
    if (hasRawBody || textLarge) {
      const combined = hasRawBody && textLarge
        ? `${text.replace(/\r\n/g, '\n').trimEnd()}\n\n${rawBody.replace(/\r\n/g, '\n').trimEnd()}`
        : (hasRawBody ? rawBody : text).replace(/\r\n/g, '\n').trimEnd();
      normalizedBody = `${combined}\n`;
      requireThat(Buffer.byteLength(normalizedBody, 'utf8') <= MAX_MAIL_BODY_BYTES,
        'Invalid message body (must be non-empty UTF-8 <= 512 KiB without NUL bytes)');
      body.bodyFile = `messages/${id}.md`;
      body.bodySha256 = createHash('sha256').update(normalizedBody, 'utf8').digest('hex');
    }
    const effectiveText = textLarge
      ? deriveShortLine(text, body.bodyFile)
      : (!hasText && normalizedBody
        ? deriveShortLine(normalizedBody, body.bodyFile)
        : text);
    requireThat(
      typeof effectiveText === 'string'
        && effectiveText.trim()
        && Buffer.byteLength(effectiveText, 'utf8') <= LARGE_MAIL_INLINE_BYTES
        && !/[\x00-\x1f]/.test(effectiveText),
      'Use one short, non-sensitive line (<= 512 UTF-8 bytes)'
    );
    body.text = effectiveText;
  }
  return withTxnLock(dir, () => {
    const rows = history(dir);
    const old = rows.find(row => row.id === id);
    if (old) {
      requireThat(Object.keys(body).every(key => body[key] === old[key])
        && old.bodyFile === body.bodyFile && old.bodySha256 === body.bodySha256, 'Message ID already used');
      return old;
    }
    const thread = rows.filter(row => row.topic === topic);
    if (kind === 'question' || kind === 'answer' || kind === 'decision') {
      requireThat(!thread.some(r => r.kind === 'decision'), 'Closed topic. Cite new evidence under a new ID.');
      const question = thread.find(r => r.kind === 'question');
      if (kind === 'question') requireThat(!question, 'Existing question. Read the thread.');
      if (kind === 'answer') {
        requireThat(question && question.from !== from && [from, 'all'].includes(question.to)
          && [question.from, 'all'].includes(to), 'Answer the original question');
        requireThat(!thread.some(r => r.kind === 'answer' && r.from === from), 'One answer per agent');
      }
      if (kind === 'decision') {
        requireThat(question?.from === from && thread.some(r => r.kind === 'answer'),
          'Only the proposer closes after receiving a response');
      }
    }
    if (normalizedBody) {
      writeMessageBodyAtomic(dir, id, normalizedBody);
    }
    const row = { ...body, seq: rows.length + 1, at: now };
    appendFileSync(logPath(dir), JSON.stringify(row) + '\n', { encoding:'utf8', mode:0o600 });
    return row;
  });
}

export function inbox(dir, agent, after = 0, now = Date.now()) {
  requireThat(valid(agent) && Number.isSafeInteger(after) && after >= 0, 'Invalid agent or cursor');
  return withTxnLock(dir, () => {
    const rows = history(dir);
    requireThat(after <= rows.length, 'Cursor beyond journal');
    const events = [], capacity = new Map();
    for (const row of rows) {
      if (row.to !== 'all' && row.to !== agent && row.from !== agent) continue;
      if (row.kind === 'capacity') {
        capacity.set(row.pool, { pool:row.pool, band:now >= row.at && now < row.at + row.ttlSec * 1000
          ? row.band : 'unknown', seq:row.seq });
      } else if (row.seq > after) {
        if (row.bodyFile !== undefined || row.bodySha256 !== undefined) {
          const { bodyPath } = readVerifiedMessageBody(dir, row);
          events.push({ ...row, bodyPath });
        } else {
          events.push(row);
        }
      }
    }
    return { cursor:rows.length, events, capacity:[...capacity.values()] };
  });
}

// Subscribe before the second read so an update during setup cannot be missed.
export async function receive(dir, agent, after, seconds) {
  const current = inbox(dir, agent, after);
  const ready = view => view.events.length || view.capacity.some(item => item.seq > after);
  if (seconds === 0 || ready(current)) return current;
  requireThat(Number.isInteger(seconds) && seconds > 0 && seconds <= 300, 'Wait limit is 300 seconds');
  return new Promise((accept, reject) => {
    let watcher, timer, tick;
    const finish = (err, data) => {
      clearTimeout(timer);
      clearInterval(tick);
      watcher?.close();
      if (err) reject(err); else accept(data);
    };
    function check(timeout = false) {
      try {
        const view = inbox(dir, agent, after);
        if (timeout || ready(view)) finish(null, view);
      } catch (e) { finish(e); }
    }
    try {
      watcher = watch(dir, (_, name) => { if (!name || name === 'mail.jsonl') check(); });
      watcher.on('error', () => watcher.close());
    } catch { /* Poll only if notifications are unavailable. */ }
    timer = setTimeout(() => check(true), seconds * 1000);
    tick = setInterval(check, 3000);
    check();
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , action, ...rest] = process.argv;
  try {
    const dir = resolveStateDir();
    requireThat(['post','read'].includes(action), 'Use post [--body-file <path>] with JSON on stdin or read AGENT [CURSOR] [WAIT_SECONDS]');
    let value;
    if (action === 'post') {
      let bodyFile = null;
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === '--body-file' && rest[i + 1]) {
          bodyFile = rest[++i];
        } else {
          throw new Error('Unknown argument for post: ' + rest[i]);
        }
      }
      const payload = JSON.parse(readFileSync(0, 'utf8').replace(/^\uFEFF/, ''));
      if (bodyFile) {
        class MailboxErr extends Error {}
        assertNotInsideStateDir(bodyFile, dir, '--body-file', MailboxErr);
        const resolvedBody = resolve(process.cwd(), bodyFile);
        assertNotInsideStateDir(resolvedBody, dir, '--body-file', MailboxErr);
        const st = statSync(resolvedBody);
        requireThat(st.isFile() && st.size <= MAX_MAIL_BODY_BYTES, 'Invalid --body-file (must be a regular file <= 512 KiB)');
        payload.body = readFileSync(resolvedBody, 'utf8');
      }
      value = post(dir, payload);
    } else {
      const [agent, cursor = '0', wait = '0'] = rest;
      value = await receive(dir, agent, Number(cursor), Number(wait));
    }
    console.log(JSON.stringify(value));
  } catch (e) {
    console.error(e instanceof SyntaxError ? 'Invalid message JSON' : e.message);
    process.exitCode = 1;
  }
}
