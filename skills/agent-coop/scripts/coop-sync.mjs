#!/usr/bin/env node
// Git-native multi-computer state sync for agent-coop (zero dependencies, zero extra infra).
// Syncs coordination metadata only through an orphan Git ref (`refs/coop/state`) using
// pure Git plumbing + `--force-with-lease` CAS, so it never touches the working tree,
// index, HEAD, or any `refs/heads/*` branch.
//
// Machine-local files (`locks/`, `wake.json`, `wake/`, `config.json`, `STATUS.*`,
// `sync-state.json`) are NEVER synced.
//
//   coop-sync.mjs pull [--remote origin] [--node <id>]
//   coop-sync.mjs push [--remote origin] [--node <id>]
//   coop-sync.mjs sync [--remote origin] [--node <id>] [--dry-run] [--json]
//   coop-sync.mjs watch [--interval 60] [--remote origin] [--node <id>]
//   coop-sync.mjs status [--json]
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  normalizeClaimPath,
  pathsOverlap,
  resolveStateDir,
  withTxnLock,
} from './coop.mjs';

export const STATE_REF = 'refs/coop/state';
export const REMOTE_TRACKING_REF = 'refs/coop/remote-state';
const MAX_CAS_RETRIES = 5;
const SYNC_JSONL_FILES = new Set([
  'reviews.jsonl',
  'dead-ends.jsonl',
  'debates.jsonl',
  'councils.jsonl',
  'mail.jsonl',
  'escalations.jsonl',
  'events.jsonl',
]);
const SAFE_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,160}$/;

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

export function sanitizeNodeId(raw) {
  const cleaned = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .slice(0, 64);
  return cleaned || 'node';
}

export function getNodeId(explicit, env = process.env) {
  if (explicit && typeof explicit === 'string') return sanitizeNodeId(explicit);
  if (env.AGENT_COOP_NODE) return sanitizeNodeId(env.AGENT_COOP_NODE);
  return sanitizeNodeId(hostname());
}

/** Strict allowlist of repo-relative state paths allowed onto `refs/coop/state`. */
export function isSyncedRelPath(relPath) {
  if (typeof relPath !== 'string' || !relPath) return false;
  const norm = relPath.replaceAll('\\', '/');
  if (norm.startsWith('/') || norm.includes('..') || norm.includes('\0')) return false;
  if (SYNC_JSONL_FILES.has(norm)) return true;
  const parts = norm.split('/');
  if (parts.some((p) => !SAFE_SEGMENT_RE.test(p))) return false;
  if (parts.length === 2 && ['claims', 'progress', 'nodes'].includes(parts[0]) && parts[1].endsWith('.json')) {
    return true;
  }
  if (parts.length === 2 && parts[0] === 'handoffs' && /\.(json|md)$/i.test(parts[1])) {
    return true;
  }
  if (parts.length === 2 && ['reviews', 'messages'].includes(parts[0]) && parts[1].endsWith('.md')) {
    return true;
  }
  if (parts.length === 4 && parts[0] === 'councils' && /^rev-\d+$/.test(parts[2]) && /\.(md|json)$/i.test(parts[3])) {
    return true;
  }
  return false;
}

function parseJsonSafe(bufOrStr) {
  try {
    return JSON.parse(typeof bufOrStr === 'string' ? bufOrStr : bufOrStr.toString('utf8'));
  } catch {
    return null;
  }
}

function timestampOf(obj, keys) {
  if (!obj || typeof obj !== 'object') return 0;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (typeof val === 'string') {
      const parsed = Date.parse(val);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return 0;
}

function jsonlKey(kind, obj, rawLine) {
  if (kind === 'reviews.jsonl' && obj?.reviewId) return `review:${obj.reviewId}`;
  if (kind === 'dead-ends.jsonl' && obj?.id) return `deadend:${obj.id}`;
  if (kind === 'debates.jsonl' && obj?.eventId) return `debate:${obj.eventId}`;
  if (kind === 'councils.jsonl' && obj?.eventId) return `council:${obj.eventId}`;
  if (kind === 'mail.jsonl' && obj?.id) return `mail:${obj.id}`;
  if (kind === 'escalations.jsonl' && obj?.id) return `escalation:${obj.id}`;
  return `line:${sha256(rawLine)}`;
}

/** Deterministic set union for append-only JSONL logs; fails closed on malformed lines. */
export function mergeJsonl(kind, localBuf, remoteBuf) {
  const entries = new Map();
  const sources = [
    { label: 'remote', buf: remoteBuf },
    { label: 'local', buf: localBuf },
  ];
  for (const { label, buf } of sources) {
    if (!buf || buf.length === 0) continue;
    const text = buf.toString('utf8');
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      let obj;
      try {
        obj = JSON.parse(trimmed);
      } catch (err) {
        throw new Error(`Corrupted JSONL in ${label} ${kind} at line ${i + 1}: ${err.message}`);
      }
      const canonical = JSON.stringify(obj);
      const key = jsonlKey(kind, obj, canonical);
      const at = timestampOf(obj, ['ts', 'createdAt', 'at']);
      if (!entries.has(key)) {
        entries.set(key, { key, at, line: canonical });
      }
    }
  }
  if (entries.size === 0) return null;
  const sorted = [...entries.values()].sort((a, b) => a.at - b.at || a.key.localeCompare(b.key));
  return Buffer.from(sorted.map((e) => e.line).join('\n') + '\n', 'utf8');
}

function lwwTimestamp(relPath, obj) {
  if (relPath.startsWith('claims/')) return timestampOf(obj, ['updatedAt', 'expiresAt']);
  if (relPath.startsWith('handoffs/')) return timestampOf(obj, ['createdAt']);
  if (relPath.startsWith('progress/')) return timestampOf(obj, ['at']);
  if (relPath.startsWith('nodes/')) return timestampOf(obj, ['heartbeatAt']);
  return 0;
}

/** Deterministic merge for a single synced JSON/Markdown file. */
export function mergeFile(relPath, localBuf, remoteBuf) {
  if (!localBuf) return remoteBuf;
  if (!remoteBuf) return localBuf;
  if (localBuf.equals(remoteBuf)) return localBuf;
  if (SYNC_JSONL_FILES.has(relPath)) return mergeJsonl(relPath, localBuf, remoteBuf);
  if (relPath.endsWith('.json')) {
    const localObj = parseJsonSafe(localBuf);
    const remoteObj = parseJsonSafe(remoteBuf);
    if (!localObj && remoteObj) return remoteBuf;
    if (localObj && !remoteObj) return localBuf;
    if (localObj && remoteObj) {
      const localTs = lwwTimestamp(relPath, localObj);
      const remoteTs = lwwTimestamp(relPath, remoteObj);
      if (localTs !== remoteTs) return localTs > remoteTs ? localBuf : remoteBuf;
      return sha256(localBuf) >= sha256(remoteBuf) ? localBuf : remoteBuf;
    }
  }
  // Council artifacts are immutable once written; prefer deterministic digest on rare mismatch.
  return sha256(localBuf) >= sha256(remoteBuf) ? localBuf : remoteBuf;
}

export function remoteClaimPath(claim, fallbackName) {
  if (claim && typeof claim.nodeId === 'string' && claim.nodeId && typeof claim.agent === 'string' && claim.agent) {
    return `claims/${sanitizeNodeId(claim.nodeId)}--${claim.agent}.json`;
  }
  return `claims/${fallbackName}`;
}

export function localClaimPath(claim, remoteFileName, myNodeId) {
  if (claim && claim.nodeId && sanitizeNodeId(claim.nodeId) === myNodeId && claim.agent) {
    return `claims/${claim.agent}.json`;
  }
  return `claims/${remoteFileName}`;
}

/** Detect active overlapping paths, overlapping features, and architect role collisions across distinct (nodeId, agent) owners. */
export function findClaimConflicts(filesMap, nowMs = Date.now(), caseInsensitive = true) {
  const active = [];
  for (const [relPath, buf] of filesMap.entries()) {
    if (!relPath.startsWith('claims/') || !relPath.endsWith('.json')) continue;
    const claim = parseJsonSafe(buf);
    if (!claim || !claim.agent || !Array.isArray(claim.paths)) continue;
    const expMs = Date.parse(claim.expiresAt || '');
    if (Number.isFinite(expMs) && expMs <= nowMs) continue;
    active.push(claim);
  }
  const conflicts = [];
  for (let i = 0; i < active.length; i++) {
    for (let j = i + 1; j < active.length; j++) {
      const a = active[i];
      const b = active[j];
      const aNode = a.nodeId || 'local';
      const bNode = b.nodeId || 'local';
      if (a.agent === b.agent && aNode === bNode) continue;
      if (a.role && b.role && String(a.role).toLowerCase() === 'architect' && String(b.role).toLowerCase() === 'architect') {
        conflicts.push({
          type: 'architect_conflict',
          needsHuman: true,
          ownerA: `${aNode}/${a.agent}`,
          ownerB: `${bNode}/${b.agent}`,
        });
      }
      if (a.feature && b.feature && String(a.feature).trim().toLowerCase() === String(b.feature).trim().toLowerCase()) {
        conflicts.push({
          type: 'feature_overlap',
          needsHuman: true,
          feature: String(a.feature).trim().toLowerCase(),
          ownerA: `${aNode}/${a.agent}`,
          ownerB: `${bNode}/${b.agent}`,
        });
      }
      for (const ap of a.paths) {
        let normA;
        try { normA = normalizeClaimPath(ap); } catch { continue; }
        for (const bp of b.paths) {
          let normB;
          try { normB = normalizeClaimPath(bp); } catch { continue; }
          if (pathsOverlap(normA, normB, caseInsensitive)) {
            conflicts.push({
              type: 'path_overlap',
              needsHuman: true,
              pathA: normA,
              ownerA: `${aNode}/${a.agent}`,
              pathB: normB,
              ownerB: `${bNode}/${b.agent}`,
            });
          }
        }
      }
    }
  }
  return conflicts;
}

/**
 * Pure merge of local synced snapshot and remote tree snapshot.
 * `myNodeId` is authoritative for claims & progress belonging to this machine so
 * released claims never resurrect from `refs/coop/state`.
 */
export function mergeSnapshots({ localFiles, remoteFiles, myNodeId }) {
  const merged = new Map();
  const allKeys = new Set([...localFiles.keys(), ...remoteFiles.keys()]);

  for (const key of [...allKeys].sort()) {
    if (!isSyncedRelPath(key)) continue;
    const localBuf = localFiles.get(key) ?? null;
    const remoteBuf = remoteFiles.get(key) ?? null;

    if (key.startsWith('claims/')) {
      const obj = parseJsonSafe(localBuf ?? remoteBuf);
      const ownerNode = obj?.nodeId ? sanitizeNodeId(obj.nodeId) : null;
      // Local machine is authoritative for its own released claims.
      if (!localBuf && remoteBuf && ownerNode === myNodeId) continue;
      // Remote is authoritative for other machines' released claims.
      if (localBuf && !remoteBuf && ownerNode && ownerNode !== myNodeId) continue;
    }

    const next = mergeFile(key, localBuf, remoteBuf);
    if (next && next.length > 0) merged.set(key, next);
  }
  return merged;
}

function mapsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const [k, v] of a.entries()) {
    const other = b.get(k);
    if (!other || !v.equals(other)) return false;
  }
  return true;
}

/** Largest git output read in memory (synced JSONL logs grow over time). */
export const GIT_MAX_BUFFER = 256 * 1024 * 1024;

function gitRun(cwd, args, { input, env, encoding = 'utf8', allowFail = false } = {}) {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      input,
      env: env ? { ...process.env, ...env } : process.env,
      encoding,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      // Node's default (1 MiB) made `git cat-file blob` fail once events.jsonl grew past it.
      maxBuffer: GIT_MAX_BUFFER,
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    if (allowFail) {
      return {
        status: typeof err.status === 'number' ? err.status : 1,
        stdout: err.stdout ?? (encoding === 'buffer' ? Buffer.alloc(0) : ''),
        stderr: err.stderr ? String(err.stderr) : err.message,
      };
    }
    const detail = err.stderr ? String(err.stderr).trim() : err.message;
    throw new Error(`git ${args.join(' ')} failed: ${detail}`);
  }
}

function assertSafeStateEntry(realStateRoot, fullPath, relLabel, expectType) {
  let st;
  try {
    st = lstatSync(fullPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Unsafe symlink in state directory: ${relLabel}`);
  }
  if (expectType === 'dir' && !st.isDirectory()) return false;
  if (expectType === 'file' && !st.isFile()) return false;
  const realEntry = realpathSync(fullPath);
  const rel = relative(realStateRoot, realEntry);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`State path escapes state directory: ${relLabel}`);
  }
  return true;
}

function readLocalSyncedFiles(stateDir, myNodeId) {
  const files = new Map();
  if (!existsSync(stateDir)) return files;
  const realStateRoot = realpathSync(stateDir);
  for (const name of SYNC_JSONL_FILES) {
    const full = join(stateDir, name);
    if (assertSafeStateEntry(realStateRoot, full, name, 'file')) {
      files.set(name, readFileSync(full));
    }
  }
  for (const sub of ['claims', 'handoffs', 'progress', 'nodes', 'reviews', 'messages']) {
    const dir = join(stateDir, sub);
    if (!assertSafeStateEntry(realStateRoot, dir, sub, 'dir')) continue;
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (!assertSafeStateEntry(realStateRoot, full, `${sub}/${name}`, 'file')) continue;
      if (sub === 'claims') {
        if (!name.endsWith('.json')) continue;
        const buf = readFileSync(full);
        const claim = parseJsonSafe(buf);
        // Legacy local claims created before nodeId existed stay local unless claimed with nodeId.
        const key = remoteClaimPath(claim, name);
        if (isSyncedRelPath(key)) files.set(key, buf);
      } else {
        const key = `${sub}/${name}`;
        if (!isSyncedRelPath(key)) continue;
        files.set(key, readFileSync(full));
      }
    }
  }
  // Council markdown/json bodies under councils/<topic>/rev-<N>/
  const councilsDir = join(stateDir, 'councils');
  if (assertSafeStateEntry(realStateRoot, councilsDir, 'councils', 'dir')) {
    for (const topic of readdirSync(councilsDir)) {
      const topicDir = join(councilsDir, topic);
      if (!assertSafeStateEntry(realStateRoot, topicDir, `councils/${topic}`, 'dir')) continue;
      for (const rev of readdirSync(topicDir)) {
        const revDir = join(topicDir, rev);
        if (!assertSafeStateEntry(realStateRoot, revDir, `councils/${topic}/${rev}`, 'dir')) continue;
        for (const f of readdirSync(revDir)) {
          const full = join(revDir, f);
          const key = `councils/${topic}/${rev}/${f}`;
          if (!assertSafeStateEntry(realStateRoot, full, key, 'file')) continue;
          if (isSyncedRelPath(key)) files.set(key, readFileSync(full));
        }
      }
    }
  }
  // Keep own progress filename node-scoped on remote only if already present; also skip empty.
  void myNodeId;
  return files;
}

export function writeLocalSyncedFiles(stateDir, mergedFiles, myNodeId, previousRemoteKeys = new Set()) {
  mkdirSync(stateDir, { recursive: true });
  const realStateRoot = realpathSync(stateDir);
  const ensureSafeWriteTarget = (targetRel) => {
    const segments = targetRel.replaceAll('\\', '/').split('/').filter(Boolean);
    if (!segments.length || segments.some((s) => s === '.' || s === '..')) {
      throw new Error(`Unsafe state path: ${targetRel}`);
    }
    let cur = stateDir;
    let relSoFar = '';
    for (let i = 0; i < segments.length - 1; i++) {
      cur = join(cur, segments[i]);
      relSoFar = relSoFar ? `${relSoFar}/${segments[i]}` : segments[i];
      let st = null;
      try {
        st = lstatSync(cur);
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
      if (st) {
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new Error(`Unsafe symlink in state directory: ${relSoFar}`);
        }
        const realCur = realpathSync(cur);
        const rel = relative(realStateRoot, realCur);
        if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
          throw new Error(`State path escapes state directory: ${relSoFar}`);
        }
      } else {
        mkdirSync(cur);
        assertSafeStateEntry(realStateRoot, cur, relSoFar, 'dir');
      }
    }
    const target = join(cur, segments[segments.length - 1]);
    try {
      const st = lstatSync(target);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`Unsafe symlink in state directory: ${targetRel}`);
      }
      const realTarget = realpathSync(target);
      const rel = relative(realStateRoot, realTarget);
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
        throw new Error(`State path escapes state directory: ${targetRel}`);
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    return target;
  };
  const atomicWrite = (target, buf, relLabel) => {
    ensureSafeWriteTarget(relLabel);
    const tmp = `${target}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      writeFileSync(tmp, buf, { flag: 'wx', mode: 0o600 });
      renameSync(tmp, target);
    } catch (err) {
      try { unlinkSync(tmp); } catch { /* ignore */ }
      throw err;
    }
  };

  let written = 0;
  let removed = 0;
  const keepLocalClaims = new Set();

  for (const [relPath, buf] of mergedFiles.entries()) {
    let targetRel = relPath;
    if (relPath.startsWith('claims/')) {
      const claim = parseJsonSafe(buf);
      targetRel = localClaimPath(claim, relPath.slice('claims/'.length), myNodeId);
      keepLocalClaims.add(targetRel);
    }
    const target = ensureSafeWriteTarget(targetRel);
    const existing = existsSync(target) ? readFileSync(target) : null;
    if (!existing || !existing.equals(buf)) {
      atomicWrite(target, buf, targetRel);
      written++;
    }
  }

  // Remove remote-owned claims that disappeared from the remote ref.
  for (const prevKey of previousRemoteKeys) {
    if (!prevKey.startsWith('claims/') || mergedFiles.has(prevKey)) continue;
    const localFile = join(stateDir, prevKey);
    if (!keepLocalClaims.has(prevKey) && existsSync(localFile)) {
      const claim = parseJsonSafe(readFileSync(localFile));
      const ownerNode = claim?.nodeId ? sanitizeNodeId(claim.nodeId) : null;
      if (ownerNode && ownerNode !== myNodeId) {
        try {
          unlinkSync(localFile);
          removed++;
        } catch { /* ignore */ }
      }
    }
  }

  return { written, removed };
}

function readNodeHeartbeat(stateDir, myNodeId) {
  let heavyBusy = false;
  try {
    const locksDir = join(stateDir, 'locks');
    if (existsSync(locksDir)) {
      heavyBusy = readdirSync(locksDir).some((f) => /^heavy-slot-\d+\.lock$/.test(f));
    }
  } catch { /* ignore */ }

  const wakeCfg = existsSync(join(stateDir, 'wake.json'))
    ? parseJsonSafe(readFileSync(join(stateDir, 'wake.json')))
    : null;
  const agents = Array.isArray(wakeCfg?.targets)
    ? [...new Set(wakeCfg.targets.flatMap((t) => (Array.isArray(t.agents) ? t.agents : [])).filter((a) => typeof a === 'string'))]
    : [];

  return {
    nodeId: myNodeId,
    platform: process.platform,
    arch: process.arch,
    heavyBusy,
    agents,
    heartbeatAt: new Date().toISOString(),
  };
}

function fetchRemoteTree(cwd, remote) {
  const fetchRes = gitRun(cwd, ['fetch', '--no-tags', remote, `+${STATE_REF}:${REMOTE_TRACKING_REF}`], { allowFail: true });
  if (fetchRes.status !== 0) {
    const msg = fetchRes.stderr.trim();
    if (/couldn't find remote ref|no such ref|not found/i.test(msg)) {
      return { sha: null, files: new Map() };
    }
    throw new Error(`Failed to fetch ${STATE_REF} from ${remote}: ${msg}`);
  }
  const shaRes = gitRun(cwd, ['rev-parse', '--verify', REMOTE_TRACKING_REF], { allowFail: true });
  if (shaRes.status !== 0) return { sha: null, files: new Map() };
  const sha = shaRes.stdout.trim();
  const listRes = gitRun(cwd, ['ls-tree', '-r', '-z', sha], { encoding: 'utf8' });
  const files = new Map();
  const records = listRes.stdout.split('\0').filter(Boolean);
  for (const rec of records) {
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const meta = rec.slice(0, tab).split(' ');
    const relPath = rec.slice(tab + 1);
    const blobSha = meta[2];
    if (meta[1] !== 'blob' || !isSyncedRelPath(relPath)) continue;
    const content = gitRun(cwd, ['cat-file', 'blob', blobSha], { encoding: 'buffer' }).stdout;
    files.set(relPath, content);
  }
  return { sha, files };
}

function writeTreeCommit(cwd, filesMap, parentSha, message) {
  const idxDir = mkdtempSync(join(tmpdir(), 'agent-coop-idx-'));
  const idxFile = join(idxDir, 'index');
  try {
    const indexLines = [];
    for (const relPath of [...filesMap.keys()].sort()) {
      const buf = filesMap.get(relPath);
      const blobSha = gitRun(cwd, ['hash-object', '-w', '--stdin'], { input: buf }).stdout.trim();
      indexLines.push(`100644 ${blobSha}\t${relPath}`);
    }
    if (indexLines.length > 0) {
      gitRun(cwd, ['update-index', '-z', '--index-info'], {
        input: indexLines.join('\0') + '\0',
        env: { GIT_INDEX_FILE: idxFile },
      });
    }
    const treeSha = gitRun(cwd, ['write-tree'], { env: { GIT_INDEX_FILE: idxFile } }).stdout.trim();
    if (parentSha) {
      const parentTree = gitRun(cwd, ['rev-parse', `${parentSha}^{tree}`]).stdout.trim();
      if (parentTree === treeSha) return { commitSha: parentSha, changed: false };
    }
    const commitArgs = ['commit-tree', treeSha];
    if (parentSha) commitArgs.push('-p', parentSha);
    commitArgs.push('-m', message);
    const commitSha = gitRun(cwd, commitArgs, {
      env: {
        GIT_AUTHOR_NAME: 'agent-coop',
        GIT_AUTHOR_EMAIL: 'agent-coop@local',
        GIT_COMMITTER_NAME: 'agent-coop',
        GIT_COMMITTER_EMAIL: 'agent-coop@local',
      },
    }).stdout.trim();
    return { commitSha, changed: true };
  } finally {
    rmSync(idxDir, { recursive: true, force: true });
  }
}

function isCasRejection(stderr) {
  return /stale info|rejected|non-fast-forward|fetch first|cannot lock ref|failed to push some refs/i.test(stderr);
}

function readSyncMeta(stateDir) {
  const path = join(stateDir, 'sync-state.json');
  return existsSync(path) ? (parseJsonSafe(readFileSync(path)) ?? {}) : {};
}

function writeSyncMeta(stateDir, meta) {
  const path = join(stateDir, 'sync-state.json');
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(meta, null, 2) + '\n', 'utf8');
  renameSync(tmp, path);
}

/**
 * Synchronize `<stateDir>` with `<remote>:<STATE_REF>` using pull + deterministic merge +
 * atomic local write + CAS push (`--force-with-lease`).
 */
export function syncState({
  stateDir,
  cwd = process.cwd(),
  remote = 'origin',
  nodeId,
  mode = 'sync', // 'pull' | 'push' | 'sync'
  dryRun = false,
} = {}) {
  if (!['pull', 'push', 'sync'].includes(mode)) {
    throw new Error(`Invalid sync mode: ${mode}`);
  }
  const myNodeId = getNodeId(nodeId);
  const resolvedDir = stateDir ?? resolveStateDir({ cwd });
  mkdirSync(resolvedDir, { recursive: true });

  for (let attempt = 1; attempt <= MAX_CAS_RETRIES; attempt++) {
    const remoteSnap = mode === 'push'
      ? fetchRemoteTree(cwd, remote)
      : fetchRemoteTree(cwd, remote);

    const stepResult = withTxnLock(resolvedDir, () => {
      const prevMeta = readSyncMeta(resolvedDir);
      const prevRemoteKeys = new Set(Array.isArray(prevMeta.remoteClaimKeys) ? prevMeta.remoteClaimKeys : []);
      const localFiles = readLocalSyncedFiles(resolvedDir, myNodeId);

      // Update local node heartbeat when pushing/syncing.
      if (mode !== 'pull') {
        const hb = readNodeHeartbeat(resolvedDir, myNodeId);
        const hbKey = `nodes/${myNodeId}.json`;
        localFiles.set(hbKey, Buffer.from(JSON.stringify(hb, null, 2) + '\n', 'utf8'));
      }

      const merged = mergeSnapshots({ localFiles, remoteFiles: remoteSnap.files, myNodeId });
      const conflicts = findClaimConflicts(merged);
      const localChanged = !mapsEqual(merged, localFiles);
      const remoteChanged = !mapsEqual(merged, remoteSnap.files);

      let applied = { written: 0, removed: 0 };
      if (!dryRun && mode !== 'push') {
        applied = writeLocalSyncedFiles(resolvedDir, merged, myNodeId, prevRemoteKeys);
      }

      const remoteClaimKeys = [...remoteSnap.files.keys()].filter((k) => k.startsWith('claims/'));
      return { merged, conflicts, localChanged, remoteChanged, applied, remoteClaimKeys, prevMeta };
    });

    if (mode === 'pull' || dryRun || !stepResult.remoteChanged) {
      if (!dryRun) {
        writeSyncMeta(resolvedDir, {
          nodeId: myNodeId,
          remote,
          lastSyncAt: new Date().toISOString(),
          lastRemoteSha: remoteSnap.sha,
          remoteClaimKeys: stepResult.remoteClaimKeys,
          conflicts: stepResult.conflicts,
        });
      }
      return {
        ok: true,
        mode,
        dryRun,
        nodeId: myNodeId,
        remote,
        remoteSha: remoteSnap.sha,
        pushed: false,
        written: stepResult.applied.written,
        removed: stepResult.applied.removed,
        conflicts: stepResult.conflicts,
        files: stepResult.merged.size,
      };
    }

    const { commitSha, changed } = writeTreeCommit(
      cwd,
      stepResult.merged,
      remoteSnap.sha,
      `agent-coop state sync from ${myNodeId}`,
    );

    if (!changed) {
      writeSyncMeta(resolvedDir, {
        nodeId: myNodeId,
        remote,
        lastSyncAt: new Date().toISOString(),
        lastRemoteSha: remoteSnap.sha,
        remoteClaimKeys: [...stepResult.merged.keys()].filter((k) => k.startsWith('claims/')),
        conflicts: stepResult.conflicts,
      });
      return {
        ok: true,
        mode,
        dryRun,
        nodeId: myNodeId,
        remote,
        remoteSha: remoteSnap.sha,
        pushed: false,
        written: stepResult.applied.written,
        removed: stepResult.applied.removed,
        conflicts: stepResult.conflicts,
        files: stepResult.merged.size,
      };
    }

    const lease = remoteSnap.sha ? `${STATE_REF}:${remoteSnap.sha}` : `${STATE_REF}:`;
    const pushRes = gitRun(
      cwd,
      ['push', remote, `${commitSha}:${STATE_REF}`, `--force-with-lease=${lease}`],
      { allowFail: true },
    );

    if (pushRes.status === 0) {
      gitRun(cwd, ['update-ref', REMOTE_TRACKING_REF, commitSha], { allowFail: true });
      writeSyncMeta(resolvedDir, {
        nodeId: myNodeId,
        remote,
        lastSyncAt: new Date().toISOString(),
        lastRemoteSha: commitSha,
        remoteClaimKeys: [...stepResult.merged.keys()].filter((k) => k.startsWith('claims/')),
        conflicts: stepResult.conflicts,
      });
      return {
        ok: true,
        mode,
        dryRun,
        nodeId: myNodeId,
        remote,
        remoteSha: commitSha,
        pushed: true,
        written: stepResult.applied.written,
        removed: stepResult.applied.removed,
        conflicts: stepResult.conflicts,
        attempt,
        files: stepResult.merged.size,
      };
    }

    if (!isCasRejection(pushRes.stderr) || attempt === MAX_CAS_RETRIES) {
      throw new Error(`Failed to push ${STATE_REF} to ${remote} (attempt ${attempt}/${MAX_CAS_RETRIES}): ${pushRes.stderr.trim()}`);
    }
    // Brief jitter before re-fetching and merging the peer's concurrent update.
    const waitMs = 50 + Math.floor(Math.random() * 150);
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, waitMs);
  }
}

export function getSyncStatus(stateDir) {
  const meta = readSyncMeta(stateDir);
  const nodes = [];
  const nodesDir = join(stateDir, 'nodes');
  if (existsSync(nodesDir)) {
    for (const f of readdirSync(nodesDir)) {
      if (!f.endsWith('.json')) continue;
      const obj = parseJsonSafe(readFileSync(join(nodesDir, f)));
      if (obj) nodes.push(obj);
    }
  }
  nodes.sort((a, b) => String(a.nodeId).localeCompare(String(b.nodeId)));
  return {
    nodeId: meta.nodeId ?? getNodeId(),
    remote: meta.remote ?? 'origin',
    lastSyncAt: meta.lastSyncAt ?? null,
    lastRemoteSha: meta.lastRemoteSha ?? null,
    conflicts: Array.isArray(meta.conflicts) ? meta.conflicts : [],
    nodes,
  };
}

function parseCliFlags(argv) {
  const [command = 'sync', ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    if (rest[i].startsWith('--')) {
      const key = rest[i].slice(2);
      const next = rest[i + 1];
      if (next === undefined || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    }
  }
  return { command, flags };
}

const sleep = (sec) => new Promise((done) => setTimeout(done, sec * 1000));

async function main(argv) {
  const { command, flags } = parseCliFlags(argv);
  const cwd = flags.cwd ? resolve(flags.cwd) : process.cwd();
  const stateDir = resolveStateDir({ stateDir: flags['state-dir'], cwd });
  const remote = typeof flags.remote === 'string' ? flags.remote : 'origin';
  const nodeId = typeof flags.node === 'string' ? flags.node : undefined;

  if (command === 'status') {
    const info = getSyncStatus(stateDir);
    if (flags.json) {
      console.log(JSON.stringify(info, null, 2));
      return;
    }
    console.log(`Node: ${info.nodeId} | Remote: ${info.remote} | Last sync: ${info.lastSyncAt ?? 'never'} | Ref: ${info.lastRemoteSha ? info.lastRemoteSha.slice(0, 12) : '(none)'}`);
    for (const n of info.nodes) {
      console.log(`  - ${n.nodeId} (${n.platform}/${n.arch}) heavy=${n.heavyBusy ? 'busy' : 'free'} agents=${(n.agents ?? []).join(',') || '-'} seen=${n.heartbeatAt}`);
    }
    if (info.conflicts.length > 0) {
      console.log(`Claim conflicts (${info.conflicts.length}):`);
      for (const c of info.conflicts) {
        console.log(`  ! ${c.ownerA} (${c.pathA}) <-> ${c.ownerB} (${c.pathB})`);
      }
    }
    return;
  }

  if (command === 'watch') {
    const interval = Math.max(10, Number(flags.interval ?? 60));
    for (;;) {
      try {
        const res = syncState({ stateDir, cwd, remote, nodeId, mode: 'sync', dryRun: Boolean(flags['dry-run']) });
        console.log(`${new Date().toISOString()} sync ok node=${res.nodeId} pushed=${res.pushed} written=${res.written} conflicts=${res.conflicts.length}`);
      } catch (err) {
        console.error(`${new Date().toISOString()} sync error: ${err.message}`);
      }
      if (flags.once) return;
      await sleep(interval);
    }
  }

  if (['pull', 'push', 'sync'].includes(command)) {
    const res = syncState({ stateDir, cwd, remote, nodeId, mode: command, dryRun: Boolean(flags['dry-run']) });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`Sync (${res.mode}) ok: node=${res.nodeId} remote=${res.remote} sha=${res.remoteSha ? res.remoteSha.slice(0, 12) : '(none)'} pushed=${res.pushed} written=${res.written} removed=${res.removed} conflicts=${res.conflicts.length}`);
      for (const c of res.conflicts) {
        console.log(`  ! CONFLICT: ${c.ownerA} (${c.pathA}) <-> ${c.ownerB} (${c.pathB})`);
      }
    }
    return;
  }

  throw new Error('Use pull, push, sync, watch or status');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`[agent-coop sync] ERROR: ${err.message}`);
    process.exitCode = 1;
  });
}
