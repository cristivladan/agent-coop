#!/usr/bin/env node
// Trusted local peers only. No process control, network connection or implicit execution.
import { readFileSync, appendFileSync, watch } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveStateDir, withTxnLock } from './coop.mjs';

const valid = value => typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,79}$/i.test(value);
const requireThat = (ok, detail) => { if (!ok) throw new Error(detail); };
const logPath = dir => join(dir, 'mail.jsonl');

function history(dir) {
  let text;
  try { text = readFileSync(logPath(dir), 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  // Refuse to silently skip a truncated record and lose the audit trail.
  if (text && !text.endsWith('\n')) throw new Error('Incomplete mailbox record. Inspect mail.jsonl.');
  return text.split('\n').filter(Boolean).map(line => JSON.parse(line));
}

export function post(dir, input, now = Date.now()) {
  const { id, topic, from, to = 'all', kind, text, pool, band, ttlSec } = input;
  requireThat([id, topic, from, to].every(valid) && from !== 'all', 'Invalid message labels');
  const body = { id, topic, from, to, kind };
  if (kind === 'capacity') {
    requireThat(!text && valid(pool) && ['available','limited','blocked','unknown'].includes(band),
      'Use only a pool alias and a capacity band');
    requireThat(Number.isInteger(ttlSec) && ttlSec >= 1 && ttlSec <= 3600, 'Invalid TTL');
    Object.assign(body, { pool, band, ttlSec });
  } else {
    requireThat(['question','answer','decision','status'].includes(kind), 'Invalid message type');
    requireThat(typeof text === 'string' && text.trim() && text.length <= 640 && !/[\x00-\x1f]/.test(text),
      'Use one short, non-sensitive line');
    body.text = text;
  }
  return withTxnLock(dir, () => {
    const rows = history(dir);
    const old = rows.find(row => row.id === id);
    if (old) {
      requireThat(Object.keys(body).every(key => body[key] === old[key]), 'Message ID already used');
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
      } else if (row.seq > after) events.push(row);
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
  const [, , action, agent, cursor = '0', wait = '0'] = process.argv;
  try {
    const dir = resolveStateDir();
    requireThat(['post','read'].includes(action), 'Use post with JSON on stdin or read AGENT [CURSOR] [WAIT_SECONDS]');
    const value = action === 'post'
      ? post(dir, JSON.parse(readFileSync(0,'utf8').replace(/^\uFEFF/,'')))
      : await receive(dir, agent, Number(cursor), Number(wait));
    console.log(JSON.stringify(value));
  } catch (e) {
    console.error(e instanceof SyntaxError ? 'Invalid message JSON' : e.message);
    process.exitCode = 1;
  }
}
