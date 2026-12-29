#!/usr/bin/env node
/**
 * agent-coop CLI (v1) — zero-dependency cross-LLM local coordination protocol.
 *
 * Shared state lives in `<git-common-dir>/agent-coop/` (shared across all git worktrees,
 * outside the working tree) unless overridden via `--state-dir` or `AGENT_COOP_DIR`.
 *
 * Exit codes:
 *   0 = success / clean / peer review approved
 *   1 = preflight conflict detected or runtime command error
 *   2 = claim overlap blocked or git preflight/resolution error
 *   3 = resource lock wait timeout
 *   4 = protocol / debate / self-review rule violation
 *   5 = peer review gate failed (REVIEW_REQUIRED, STALE_REVIEW, or CHANGES_REQUESTED)
 *   64 = invalid CLI arguments
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { createBatch, runBatch } from "./batch.mjs";
import {
  assertExternalInputPath,
  assertNotInsideStateDir,
  getCouncilPaths,
  readCouncilsStrict,
  replayCouncils,
  evaluateCouncilVotes,
  buildCouncilView,
  renderBoardMarkdown,
  renderCouncilsDecisionsSection,
  createCouncilHandler,
} from "./council.mjs";
import {
  BUILTIN_ADAPTERS,
  validateAdapter,
  resolveAdapter,
  buildAdapterArgv,
  buildSummonPrompt,
  createSummonHandler,
} from "./summon.mjs";

const DEFAULT_CONFIG = {
  schemaVersion: 1,
  maxHeavySlots: 1,
  lockTtlSec: 120,
  txnLockStaleMs: 15000,
  claimTtlSec: 3600,
  debateTtlSec: 180,
  councilTtlSec: 600,
  maxDebateRounds: 2,
  caseInsensitivePaths: true,
};

const TIER_RANK = {
  contract: 4,
  test: 3,
  scope: 2,
  minimal: 1,
};

const VALID_TIERS = new Set(Object.keys(TIER_RANK));
const LARGE_INLINE_BYTES = 512;
const MAX_BODY_FILE_BYTES = 512 * 1024;
const SAFE_STATE_ARTIFACT_RE =
  /^(handoffs|reviews|messages)\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,160}\.md$/;

function sha256Hex(content) {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

function truncateUtf8OneLine(text, maxBytes) {
  const oneLine = String(text ?? "").replace(/\s+/g, " ").trim();
  const buf = Buffer.from(oneLine, "utf8");
  if (buf.length <= maxBytes) return oneLine;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString("utf8").trimEnd();
}

function readExternalBodyFile(filePath, cwd, stateDir, label) {
  assertNotInsideStateDir(filePath, stateDir, label, CliError);
  const resolved = path.isAbsolute(filePath)
    ? filePath
    : path.resolve(cwd || process.cwd(), filePath);
  assertNotInsideStateDir(resolved, stateDir, label, CliError);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (err) {
    throw new CliError(`Cannot read ${label} "${filePath}": ${err.message}`, 64);
  }
  if (!stat.isFile() || stat.size > MAX_BODY_FILE_BYTES) {
    throw new CliError(
      `Invalid ${label} "${filePath}" (must be a regular file <= 512 KiB).`,
      64
    );
  }
  const raw = fs.readFileSync(resolved, "utf8");
  if (raw.includes("\x00") || !raw.trim()) {
    throw new CliError(
      `Invalid ${label} "${filePath}" (empty or binary).`,
      64
    );
  }
  return raw.replace(/\r\n/g, "\n");
}

function assertSafeArtifactDir(stateDir, subdirName) {
  ensureDir(stateDir);
  const realStateRoot = fs.realpathSync(stateDir);
  const dirPath = path.join(stateDir, subdirName);
  let st = null;
  try {
    st = fs.lstatSync(dirPath);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new CliError(
        `ARTIFACT_INTEGRITY_ERROR: Unsafe symlink or non-directory at "${subdirName}" inside state directory.`,
        4
      );
    }
  } else {
    fs.mkdirSync(dirPath);
  }
  const realDir = fs.realpathSync(dirPath);
  const rel = path.relative(realStateRoot, realDir);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new CliError(
      `ARTIFACT_INTEGRITY_ERROR: Artifact directory "${subdirName}" escapes state directory.`,
      4
    );
  }
  return realDir;
}

function readVerifiedStateArtifact(
  stateDir,
  relPath,
  expectedSha256,
  expectedPrefix
) {
  if (
    typeof relPath !== "string" ||
    !SAFE_STATE_ARTIFACT_RE.test(relPath) ||
    !relPath.startsWith(`${expectedPrefix}/`)
  ) {
    throw new CliError(
      `ARTIFACT_INTEGRITY_ERROR: Invalid state artifact path "${relPath}".`,
      4
    );
  }
  if (
    typeof expectedSha256 !== "string" ||
    !/^[0-9a-f]{64}$/i.test(expectedSha256)
  ) {
    throw new CliError(
      `ARTIFACT_INTEGRITY_ERROR: Missing or malformed SHA-256 digest for "${relPath}".`,
      4
    );
  }
  const fullPath = path.join(stateDir, relPath);
  let st;
  try {
    st = fs.lstatSync(fullPath);
  } catch {
    throw new CliError(
      `ARTIFACT_INTEGRITY_ERROR: Missing artifact file "${relPath}".`,
      4
    );
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new CliError(
      `ARTIFACT_INTEGRITY_ERROR: Artifact "${relPath}" must be a regular non-symlink file.`,
      4
    );
  }
  const realRoot = fs.realpathSync(stateDir);
  const realFile = fs.realpathSync(fullPath);
  const rel = path.relative(realRoot, realFile);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new CliError(
      `ARTIFACT_INTEGRITY_ERROR: Artifact "${relPath}" escapes state directory.`,
      4
    );
  }
  const rawBuf = retryFs(() => fs.readFileSync(fullPath));
  const actual = crypto.createHash("sha256").update(rawBuf).digest("hex");
  if (actual !== expectedSha256.toLowerCase()) {
    throw new CliError(
      `ARTIFACT_INTEGRITY_ERROR: Digest mismatch for "${relPath}" (expected ${expectedSha256}, got ${actual}).`,
      4
    );
  }
  const content = rawBuf.toString("utf8");
  return { absPath: fullPath, content };
}

// ---------------------------------------------------------------------------
// Utility helpers (Windows-safe atomic FS & sleep)
// ---------------------------------------------------------------------------

function sleepSync(ms) {
  if (ms <= 0) return;
  const sab = new SharedArrayBuffer(4);
  const ia = new Int32Array(sab);
  Atomics.wait(ia, 0, 0, ms);
}

function sleepAsync(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientWinFsError(err) {
  return (
    err &&
    (err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES")
  );
}

function retryFs(fn, maxRetries = 12) {
  let lastErr;
  for (let i = 0; i < maxRetries; i++) {
    try {
      return fn();
    } catch (err) {
      lastErr = err;
      if (!isTransientWinFsError(err) || i === maxRetries - 1) {
        throw err;
      }
      sleepSync(10 + Math.floor(Math.random() * 25));
    }
  }
  throw lastErr;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function atomicWriteFile(filePath, content, preRenameFence = null) {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    retryFs(() => {
      if (typeof preRenameFence === "function") {
        preRenameFence();
      }
      fs.renameSync(tmpPath, filePath);
    });
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

function atomicWriteJson(filePath, data) {
  atomicWriteFile(filePath, JSON.stringify(data, null, 2) + "\n");
}

function readJsonSafe(filePath) {
  try {
    const raw = retryFs(() => fs.readFileSync(filePath, "utf8"));
    return JSON.parse(raw);
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    return null;
  }
}

function appendJsonLine(filePath, obj) {
  ensureDir(path.dirname(filePath));
  retryFs(() => fs.appendFileSync(filePath, JSON.stringify(obj) + "\n", "utf8"));
}

function readJsonLinesStrict(filePath) {
  let raw;
  try {
    raw = retryFs(() => fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    if (err && err.code === "ENOENT") return [];
    throw err;
  }
  const items = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    try {
      items.push(JSON.parse(trimmed));
    } catch (err) {
      throw new CliError(
        `Corrupted JSONL in ${path.basename(filePath)} at line ${i + 1} (failing closed): ${err.message}`,
        4
      );
    }
  }
  return items;
}

function appendJsonLinesAtomic(filePath, objs, preRenameFence = null) {
  let existing = "";
  try {
    existing = retryFs(() => fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }
  const prefix =
    existing.length > 0 && !existing.endsWith("\n") ? `${existing}\n` : existing;
  const body = objs.map((obj) => JSON.stringify(obj)).join("\n") + "\n";
  atomicWriteFile(filePath, `${prefix}${body}`, preRenameFence);
}

function appendJsonLineAtomic(filePath, obj, preRenameFence = null) {
  appendJsonLinesAtomic(filePath, [obj], preRenameFence);
}

function readJsonLines(filePath) {
  try {
    const raw = retryFs(() => fs.readFileSync(filePath, "utf8"));
    const items = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        items.push(JSON.parse(trimmed));
      } catch {
        // skip corrupted trailing line if any
      }
    }
    return items;
  } catch (err) {
    if (err && err.code === "ENOENT") return [];
    throw err;
  }
}

function sanitizeId(raw, label = "identifier") {
  const value = String(raw || "").trim();
  if (!value) {
    throw new CliError(`Missing required ${label}.`, 64);
  }
  const safe = value.replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!safe || safe === "." || safe === "..") {
    throw new CliError(`Invalid ${label}: "${value}".`, 64);
  }
  return safe;
}

function nowIso() {
  return new Date().toISOString();
}

function parseBool(value, defaultVal) {
  if (value === undefined || value === null) return defaultVal;
  if (typeof value === "boolean") return value;
  const s = String(value).toLowerCase().trim();
  if (["1", "true", "yes", "y"].includes(s)) return true;
  if (["0", "false", "no", "n"].includes(s)) return false;
  throw new CliError(`Invalid boolean value: "${value}".`, 64);
}

function parsePositiveNumber(value, label, allowZero = false) {
  const num = Number(value);
  if (!Number.isFinite(num) || (allowZero ? num < 0 : num <= 0)) {
    throw new CliError(`Invalid ${label}: "${value}".`, 64);
  }
  return num;
}

class CliError extends Error {
  constructor(message, exitCode = 1, details = null) {
    super(message);
    this.exitCode = exitCode;
    this.details = details;
  }
}

// ---------------------------------------------------------------------------
// Git & State Directory Resolution
// ---------------------------------------------------------------------------

function runGit(args, cwd = process.cwd(), input) {
  const res = spawnSync("git", args, {
    cwd,
    input,
    encoding: "utf8",
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  return {
    status: res.status ?? 127,
    stdout: (res.stdout || "").trim(),
    stderr: (res.stderr || "").trim(),
    error: res.error || null,
  };
}

function resolveStateDir(opts = {}) {
  if (opts.stateDir) {
    return path.resolve(opts.stateDir);
  }
  if (process.env.AGENT_COOP_DIR) {
    return path.resolve(process.env.AGENT_COOP_DIR);
  }
  const cwd = opts.cwd ? path.resolve(opts.cwd) : process.cwd();
  const gitCommon = runGit(
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    cwd
  );
  if (gitCommon.status === 0 && gitCommon.stdout) {
    return path.join(path.resolve(gitCommon.stdout), "agent-coop");
  }
  if (gitCommon.error && gitCommon.error.code === "ENOENT") {
    throw new CliError(
      `Git executable not found while resolving shared state dir. Install git or pass --state-dir / AGENT_COOP_DIR.`,
      2
    );
  }
  const stderr = gitCommon.stderr || "";
  if (/not a git repository \(or any /i.test(stderr)) {
    return path.join(cwd, ".agent-coop");
  }
  throw new CliError(
    `Failed to resolve Git common directory (refusing silent local fallback that could fragment worktrees): ${stderr || `git exited ${gitCommon.status}`}. Fix Git access (e.g., git config safe.directory) or pass --state-dir explicitly.`,
    2
  );
}

function sanitizeCommandLabel({ cmdArgs = [], shellCommand = "" }) {
  if (shellCommand) {
    return "shell (redacted)";
  }
  if (cmdArgs.length === 0) return "(empty)";
  const base = path.basename(cmdArgs[0]);
  const argCount = Math.max(0, cmdArgs.length - 1);
  return argCount === 0 ? base : `${base} (${argCount} args)`;
}

function getPaths(stateDir) {
  return {
    root: stateDir,
    config: path.join(stateDir, "config.json"),
    locksDir: path.join(stateDir, "locks"),
    txnLock: path.join(stateDir, "locks", ".txn.lock"),
    claimsDir: path.join(stateDir, "claims"),
    handoffsDir: path.join(stateDir, "handoffs"),
    reviewsDir: path.join(stateDir, "reviews"),
    messagesDir: path.join(stateDir, "messages"),
    debatesLog: path.join(stateDir, "debates.jsonl"),
    deadEndsLog: path.join(stateDir, "dead-ends.jsonl"),
    reviewsLog: path.join(stateDir, "reviews.jsonl"),
    eventsLog: path.join(stateDir, "events.jsonl"),
    escalationsLog: path.join(stateDir, "escalations.jsonl"),
    decisionsMd: path.join(stateDir, "decisions.md"),
  };
}

function ensureStateLayout(stateDir) {
  const p = getPaths(stateDir);
  ensureDir(p.root);
  ensureDir(p.locksDir);
  ensureDir(p.claimsDir);
  ensureDir(p.handoffsDir);
  if (!fs.existsSync(p.config)) {
    atomicWriteJson(p.config, DEFAULT_CONFIG);
  }
  return p;
}

function loadConfig(stateDir) {
  const p = getPaths(stateDir);
  const existing = readJsonSafe(p.config);
  return { ...DEFAULT_CONFIG, ...(existing || {}) };
}

// ---------------------------------------------------------------------------
// Transactional Meta-Lock (serializes claims, lock acquisition/release, debates)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Transactional Meta-Lock (populated-directory atomic lock — zero-TOCTOU reap)
//
// Invariants:
// 1. A live `.txn.lock/` directory is installed atomically via `renameSync` from
//    a pre-populated staging directory containing `lease-<UUID>.json`. Thus a
//    valid lock directory is NEVER empty at any instant.
// 2. `renameSync(stagingDir, .txn.lock)` fails atomically if `.txn.lock` already
//    exists as a non-empty directory (POSIX: ENOTEMPTY/EEXIST; Windows: EPERM/EEXIST).
// 3. Releasing or reaping lease L ONLY unlinks `.txn.lock/lease-<L>.json`, then
//    calls `rmdirSync(.txn.lock)`. Because `unlinkSync` targets the unique UUID
//    filename and `rmdirSync` atomically fails with ENOTEMPTY if any successor
//    lease file is inside, a slow reaper or late owner can NEVER delete a
//    successor's lock.
// ---------------------------------------------------------------------------

function txnLeaseFileName(leaseId) {
  return `lease-${leaseId}.json`;
}

function inspectTxnLockDir(txnLockPath) {
  let entries;
  try {
    entries = fs.readdirSync(txnLockPath);
  } catch (err) {
    if (err && err.code === "ENOENT") return { exists: false };
    return { exists: true, entries: [], error: err };
  }
  const leaseFiles = entries.filter(
    (name) => name.startsWith("lease-") && name.endsWith(".json")
  );
  if (leaseFiles.length === 0) {
    return { exists: true, empty: entries.length === 0, leaseId: null, leaseFile: null };
  }
  const leaseFile = leaseFiles[0];
  const fullPath = path.join(txnLockPath, leaseFile);
  const data = readJsonSafe(fullPath);
  let createdAtMs =
    data && typeof data.createdAtMs === "number" ? data.createdAtMs : null;
  if (createdAtMs === null) {
    try {
      createdAtMs = fs.statSync(fullPath).mtimeMs;
    } catch {
      return { exists: false };
    }
  }
  const leaseId =
    data && typeof data.leaseId === "string"
      ? data.leaseId
      : leaseFile.slice("lease-".length, -".json".length);
  return { exists: true, empty: false, leaseId, leaseFile, createdAtMs };
}

function tryReapStaleTxnLock(paths, observedLeaseId, staleMs) {
  if (!observedLeaseId) {
    // Only remove an already-empty abandoned directory; rmdirSync atomically fails
    // with ENOTEMPTY if any live lease file is present.
    try {
      fs.rmdirSync(paths.txnLock);
      return true;
    } catch {
      return false;
    }
  }

  const targetLeasePath = path.join(
    paths.txnLock,
    txnLeaseFileName(observedLeaseId)
  );
  const data = readJsonSafe(targetLeasePath);
  let createdAtMs =
    data && typeof data.createdAtMs === "number" ? data.createdAtMs : null;
  if (createdAtMs === null) {
    try {
      createdAtMs = fs.statSync(targetLeasePath).mtimeMs;
    } catch {
      return false;
    }
  }
  if (Date.now() - createdAtMs <= staleMs) {
    return false;
  }

  // Unlink ONLY the exact observed UUID lease file. If a successor replaced
  // `.txn.lock` with a different lease UUID, this throws ENOENT and aborts.
  try {
    fs.unlinkSync(targetLeasePath);
  } catch {
    return false;
  }

  // Remove the directory ONLY if empty; if a successor already installed a new
  // populated directory (POSIX), rmdirSync atomically fails with ENOTEMPTY.
  try {
    fs.rmdirSync(paths.txnLock);
  } catch {
    // ignore ENOTEMPTY / ENOENT
  }
  return true;
}

function releaseTxnLockDir(txnLockPath, leaseId) {
  const leasePath = path.join(txnLockPath, txnLeaseFileName(leaseId));
  let unlinked = false;
  try {
    retryFs(() => fs.unlinkSync(leasePath));
    unlinked = true;
  } catch {
    // already reaped or missing; never touch another owner's directory
  }
  if (unlinked) {
    try {
      retryFs(() => fs.rmdirSync(txnLockPath));
    } catch {
      // ENOTEMPTY if successor already installed a new populated directory on POSIX
    }
  }
}

function withTxnLock(stateDir, fn) {
  const p = ensureStateLayout(stateDir);
  const cfg = loadConfig(stateDir);
  const staleMs = cfg.txnLockStaleMs || 15000;
  const leaseId = crypto.randomUUID();
  const stagingDir = path.join(p.locksDir, `.txn.staging.${leaseId}`);
  const deadline = Date.now() + Math.max(staleMs * 2, 30000);

  // Pre-populate staging directory with unique lease file BEFORE atomic rename
  ensureDir(stagingDir);
  fs.writeFileSync(
    path.join(stagingDir, txnLeaseFileName(leaseId)),
    JSON.stringify({ leaseId, pid: process.pid, createdAtMs: Date.now() }),
    "utf8"
  );

  let acquired = false;
  try {
    while (Date.now() < deadline) {
      // Refresh createdAtMs in staging before attempting atomic acquire
      fs.writeFileSync(
        path.join(stagingDir, txnLeaseFileName(leaseId)),
        JSON.stringify({ leaseId, pid: process.pid, createdAtMs: Date.now() }),
        "utf8"
      );
      try {
        fs.renameSync(stagingDir, p.txnLock);
        acquired = true;
        break;
      } catch (err) {
        if (
          err.code !== "EEXIST" &&
          err.code !== "ENOTEMPTY" &&
          !isTransientWinFsError(err)
        ) {
          throw err;
        }
        const info = inspectTxnLockDir(p.txnLock);
        if (!info.exists) {
          continue;
        }
        if (info.empty) {
          tryReapStaleTxnLock(p, null, staleMs);
          continue;
        }
        if (
          info.leaseId &&
          typeof info.createdAtMs === "number" &&
          Date.now() - info.createdAtMs > staleMs
        ) {
          tryReapStaleTxnLock(p, info.leaseId, staleMs);
          continue;
        }
        sleepSync(12 + Math.floor(Math.random() * 25));
      }
    }
  } finally {
    if (!acquired) {
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }

  if (!acquired) {
    throw new CliError(
      `Timed out waiting for internal state transaction lock at ${p.txnLock}.`,
      3
    );
  }

  const acquiredAtMs = Date.now();
  const assertLeaseHeld = () => {
    const leasePath = path.join(p.txnLock, txnLeaseFileName(leaseId));
    const current = readJsonSafe(leasePath);
    if (
      !current ||
      current.leaseId !== leaseId ||
      Date.now() - acquiredAtMs > staleMs
    ) {
      throw new CliError(
        `TXN_LEASE_LOST: Internal transaction lease expired or was reclaimed before commit; retry the operation.`,
        3
      );
    }
  };

  try {
    return fn(p, cfg, assertLeaseHeld);
  } finally {
    releaseTxnLockDir(p.txnLock, leaseId);
  }
}

function logEvent(paths, type, payload) {
  appendJsonLine(paths.eventsLog, {
    ts: nowIso(),
    type,
    ...payload,
  });
}

// ---------------------------------------------------------------------------
// Path Normalization & Overlap Logic (Windows-safe)
// ---------------------------------------------------------------------------

function normalizeClaimPath(rawPath) {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw new CliError("Claim path must be a non-empty string.", 64);
  }
  let s = rawPath.trim().replace(/\\/g, "/");
  // Reject absolute Windows/POSIX paths so all claims stay repo-relative
  if (/^[a-zA-Z]:\//.test(s) || s.startsWith("/")) {
    throw new CliError(
      `Claim paths must be repository-relative, got "${rawPath}".`,
      64
    );
  }
  s = path.posix.normalize(s);
  if (s === ".." || s.startsWith("../")) {
    throw new CliError(
      `Claim path cannot escape repository root: "${rawPath}".`,
      64
    );
  }
  // Strip trailing slash except "."
  if (s.length > 1 && s.endsWith("/")) {
    s = s.slice(0, -1);
  }
  if (s.startsWith("./")) {
    s = s.slice(2);
  }
  return s || ".";
}

function canonicalKey(normPath, caseInsensitive) {
  return caseInsensitive ? normPath.toLowerCase() : normPath;
}

function pathsOverlap(normA, normB, caseInsensitive = true) {
  const a = canonicalKey(normA, caseInsensitive);
  const b = canonicalKey(normB, caseInsensitive);
  if (a === b) return true;
  if (a === "." || b === ".") return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function readActiveClaims(paths, nowMs = Date.now()) {
  ensureDir(paths.claimsDir);
  const active = [];
  const expired = [];
  for (const name of fs.readdirSync(paths.claimsDir)) {
    if (!name.endsWith(".json")) continue;
    const full = path.join(paths.claimsDir, name);
    const claim = readJsonSafe(full);
    if (!claim || !claim.agent) continue;
    const expMs = Date.parse(claim.expiresAt || "");
    if (Number.isFinite(expMs) && expMs <= nowMs) {
      expired.push({ file: full, claim });
    } else {
      active.push({ file: full, claim });
    }
  }
  return { active, expired };
}

// ---------------------------------------------------------------------------
// Resource Slot Locks (atomic leaseId + heartbeat + safe stale recovery)
// ---------------------------------------------------------------------------

function slotLockPath(paths, slotIndex) {
  return path.join(paths.locksDir, `heavy-slot-${slotIndex}.lock`);
}

function isLockStale(lockData, nowMs = Date.now()) {
  if (!lockData || typeof lockData !== "object") return true;
  const hbMs =
    typeof lockData.heartbeatAtMs === "number"
      ? lockData.heartbeatAtMs
      : Date.parse(lockData.heartbeatAt || lockData.startedAt || "");
  const ttlMs = (Number(lockData.ttlSec) || DEFAULT_CONFIG.lockTtlSec) * 1000;
  if (!Number.isFinite(hbMs)) return true;
  return nowMs - hbMs > ttlMs;
}

function readSlotStates(paths, cfg, nowMs = Date.now()) {
  const maxSlots = Math.max(1, Number(cfg.maxHeavySlots) || 1);
  const slots = [];
  for (let i = 1; i <= maxSlots; i++) {
    const lp = slotLockPath(paths, i);
    const data = readJsonSafe(lp);
    if (!data) {
      slots.push({ slot: i, occupied: false, stale: false, lock: null });
    } else {
      const stale = isLockStale(data, nowMs);
      slots.push({ slot: i, occupied: !stale, stale, lock: data });
    }
  }
  return slots;
}

function tryAcquireHeavySlot(stateDir, { agent, command, ttlSec }) {
  return withTxnLock(stateDir, (paths, cfg) => {
    const nowMs = Date.now();
    const maxSlots = Math.max(1, Number(cfg.maxHeavySlots) || 1);
    const effectiveTtl = ttlSec || cfg.lockTtlSec || DEFAULT_CONFIG.lockTtlSec;
    const leaseId = crypto.randomUUID();

    for (let i = 1; i <= maxSlots; i++) {
      const lp = slotLockPath(paths, i);
      const existing = readJsonSafe(lp);
      if (!existing || isLockStale(existing, nowMs)) {
        const reclaimedFrom = existing
          ? { agent: existing.agent, leaseId: existing.leaseId }
          : null;
        const record = {
          slot: i,
          leaseId,
          agent,
          pid: process.pid,
          command,
          startedAt: new Date(nowMs).toISOString(),
          heartbeatAt: new Date(nowMs).toISOString(),
          heartbeatAtMs: nowMs,
          ttlSec: effectiveTtl,
        };
        atomicWriteJson(lp, record);
        logEvent(paths, reclaimedFrom ? "slot_reclaimed" : "slot_acquired", {
          slot: i,
          agent,
          leaseId,
          command,
          reclaimedFrom,
        });
        return { acquired: true, slot: i, leaseId, record, reclaimedFrom };
      }
    }
    const holders = readSlotStates(paths, cfg, nowMs)
      .filter((s) => s.lock)
      .map((s) => ({
        slot: s.slot,
        agent: s.lock.agent,
        command: s.lock.command,
        startedAt: s.lock.startedAt,
      }));
    return { acquired: false, holders };
  });
}

function heartbeatHeavySlot(stateDir, slotIndex, leaseId) {
  return withTxnLock(stateDir, (paths) => {
    const lp = slotLockPath(paths, slotIndex);
    const current = readJsonSafe(lp);
    if (!current || current.leaseId !== leaseId) {
      return false;
    }
    const nowMs = Date.now();
    current.heartbeatAt = new Date(nowMs).toISOString();
    current.heartbeatAtMs = nowMs;
    atomicWriteJson(lp, current);
    return true;
  });
}

function releaseHeavySlot(stateDir, slotIndex, leaseId, agent) {
  return withTxnLock(stateDir, (paths) => {
    const lp = slotLockPath(paths, slotIndex);
    const current = readJsonSafe(lp);
    if (!current) {
      return { released: false, reason: "already_missing" };
    }
    if (current.leaseId !== leaseId) {
      logEvent(paths, "slot_release_skipped_lease_lost", {
        slot: slotIndex,
        agent,
        myLeaseId: leaseId,
        currentOwner: current.agent,
        currentLeaseId: current.leaseId,
      });
      return {
        released: false,
        reason: "lease_lost",
        currentOwner: current.agent,
      };
    }
    retryFs(() => fs.unlinkSync(lp));
    logEvent(paths, "slot_released", { slot: slotIndex, agent, leaseId });
    return { released: true };
  });
}

// ---------------------------------------------------------------------------
// Cross-platform child process execution (handles Windows .cmd & spaces)
// ---------------------------------------------------------------------------

function quoteForCmdExe(arg) {
  const s = String(arg);
  if (s === "") return '""';
  if (!/[\s"&|<>^()%!]/.test(s)) return s;
  // Double quotes inside cmd.exe are escaped by doubling or backslash depending on CRT
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

function resolveWindowsExecutable(cmd) {
  if (process.platform !== "win32") return { cmd, isBatch: false };
  const lower = cmd.toLowerCase();
  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
    return { cmd, isBatch: true };
  }
  if (lower.endsWith(".exe") || lower.endsWith(".com")) {
    return { cmd, isBatch: false };
  }
  // If path contains separators, check directly for .exe/.cmd/.bat
  if (cmd.includes("\\") || cmd.includes("/")) {
    if (fs.existsSync(cmd)) return { cmd, isBatch: false };
    for (const ext of [".exe", ".com"]) {
      if (fs.existsSync(cmd + ext)) return { cmd: cmd + ext, isBatch: false };
    }
    for (const ext of [".cmd", ".bat"]) {
      if (fs.existsSync(cmd + ext)) return { cmd: cmd + ext, isBatch: true };
    }
    return { cmd, isBatch: false };
  }
  // Lookup in PATH preserving PATHEXT priority
  const pathEnv = process.env.PATH || process.env.Path || "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts = [".exe", ".com", ".cmd", ".bat"];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, cmd + ext);
      if (fs.existsSync(candidate)) {
        return {
          cmd: candidate,
          isBatch: ext === ".cmd" || ext === ".bat",
        };
      }
    }
  }
  return { cmd, isBatch: false };
}

function spawnTargetCommand({ cmdArgs, shellCommand, cwd }) {
  if (shellCommand) {
    return spawn(shellCommand, {
      cwd,
      stdio: "inherit",
      shell: true,
    });
  }
  const [rawCmd, ...args] = cmdArgs;
  const resolved = resolveWindowsExecutable(rawCmd);
  if (process.platform === "win32" && resolved.isBatch) {
    const comspec = process.env.ComSpec || "cmd.exe";
    const fullCmdLine = [resolved.cmd, ...args].map(quoteForCmdExe).join(" ");
    return spawn(comspec, ["/d", "/s", "/c", `"${fullCmdLine}"`], {
      cwd,
      stdio: "inherit",
      windowsVerbatimArguments: true,
    });
  }
  return spawn(resolved.cmd, args, {
    cwd,
    stdio: "inherit",
    shell: false,
  });
}

// ---------------------------------------------------------------------------
// Debate State Machine (immutable debates.jsonl -> deterministic decisions.md)
// ---------------------------------------------------------------------------

function replayDebates(events) {
  const topics = new Map();
  for (const ev of events) {
    const id = ev.topicId;
    if (!id) continue;
    if (ev.action === "open") {
      const prev = topics.get(id);
      topics.set(id, {
        topicId: id,
        revision: (prev ? prev.revision : 0) + 1,
        status: "OPEN",
        round: 1,
        maxRounds: ev.maxRounds || DEFAULT_CONFIG.maxDebateRounds,
        summary: ev.summary,
        reversible: ev.reversible !== false,
        ttlSec: ev.ttlSec || DEFAULT_CONFIG.debateTtlSec,
        openedAt: ev.ts,
        openedAtMs: Date.parse(ev.ts) || Date.now(),
        reopenEvidence: ev.newEvidence || null,
        entries: [
          {
            round: 1,
            agent: ev.agent,
            stance: "propose",
            proposal: ev.proposal,
            bodyRelPath: ev.bodyRelPath || null,
            evidence: ev.evidence || "",
            tier: ev.tier || "minimal",
            ts: ev.ts,
          },
        ],
        resolution: null,
        history: prev
          ? [...(prev.history || []), { revision: prev.revision, resolution: prev.resolution }]
          : [],
      });
    } else if (ev.action === "reply") {
      const t = topics.get(id);
      if (!t) continue;
      if (ev.stance === "agree") {
        t.entries.push({
          round: t.round,
          agent: ev.agent,
          stance: "agree",
          proposal: "",
          evidence: ev.evidence || "",
          tier: ev.tier || "minimal",
          ts: ev.ts,
        });
        const winningEntry = t.entries[t.entries.length - 2] || t.entries[0];
        t.status = "RESOLVED";
        t.resolution = {
          mode: "consensus",
          winnerAgent: winningEntry.agent,
          decision: winningEntry.proposal,
          rationale: ev.evidence || `Agreed by ${ev.agent}.`,
          resolvedBy: ev.agent,
          resolvedAt: ev.ts,
        };
      } else if (ev.stance === "counter") {
        if (ev.needsHuman) t.status = "NEEDS_HUMAN";
        t.round += 1;
        t.entries.push({
          round: t.round,
          agent: ev.agent,
          stance: "counter",
          proposal: ev.proposal,
          bodyRelPath: ev.bodyRelPath || null,
          evidence: ev.evidence || "",
          tier: ev.tier || "minimal",
          ts: ev.ts,
        });
      }
    } else if (ev.action === "resolve") {
      const t = topics.get(id);
      if (!t) continue;
      t.status = ev.status || "RESOLVED";
      t.resolution = {
        mode: ev.mode || "tie-breaker",
        winnerAgent: ev.winnerAgent || null,
        decision: ev.decision,
        rationale: ev.rationale || "",
        resolvedBy: ev.agent,
        resolvedAt: ev.ts,
      };
    } else if (ev.action === "timeout") {
      const t = topics.get(id);
      if (!t) continue;
      t.status = ev.status;
      t.resolution = {
        mode: ev.mode,
        winnerAgent: ev.winnerAgent || null,
        decision: ev.decision,
        rationale: ev.rationale || "",
        resolvedBy: ev.agent,
        resolvedAt: ev.ts,
      };
    }
  }
  return topics;
}

function evaluateTieBreaker(topic, scopeOwner) {
  const r1 = topic.entries.find((e) => e.round === 1);
  const r2 = topic.entries.find((e) => e.round === 2 && e.stance === "counter");
  if (!r1) {
    throw new CliError(`Topic "${topic.topicId}" has no Round 1 proposal.`, 4);
  }
  if (!r2) {
    return {
      status: "RESOLVED",
      mode: "single-proposal",
      winnerAgent: r1.agent,
      decision: r1.proposal,
      rationale: `Only Round 1 proposal present (${r1.agent}, tier=${r1.tier}).`,
    };
  }
  const rank1 = TIER_RANK[r1.tier] || 1;
  const rank2 = TIER_RANK[r2.tier] || 1;
  if (rank1 > rank2) {
    return {
      status: "RESOLVED",
      mode: "tie-breaker-tier",
      winnerAgent: r1.agent,
      decision: r1.proposal,
      rationale: `Higher proof tier won: ${r1.agent} (${r1.tier}) > ${r2.agent} (${r2.tier}).`,
    };
  }
  if (rank2 > rank1) {
    return {
      status: "RESOLVED",
      mode: "tie-breaker-tier",
      winnerAgent: r2.agent,
      decision: r2.proposal,
      rationale: `Higher proof tier won: ${r2.agent} (${r2.tier}) > ${r1.agent} (${r1.tier}).`,
    };
  }
  if (scopeOwner) {
    if (scopeOwner === r1.agent) {
      return {
        status: "RESOLVED",
        mode: "tie-breaker-scope-owner",
        winnerAgent: r1.agent,
        decision: r1.proposal,
        rationale: `Equal tier (${r1.tier}); resolved by scope owner (${scopeOwner}).`,
      };
    }
    if (scopeOwner === r2.agent) {
      return {
        status: "RESOLVED",
        mode: "tie-breaker-scope-owner",
        winnerAgent: r2.agent,
        decision: r2.proposal,
        rationale: `Equal tier (${r2.tier}); resolved by scope owner (${scopeOwner}).`,
      };
    }
  }
  return {
    status: "UNRESOLVED",
    mode: "unresolved-tie",
    winnerAgent: null,
    decision: "Needs executable proof (test/contract) or human tie-break.",
    rationale: `Exact tier tie (${r1.tier}) between ${r1.agent} and ${r2.agent} with no scope owner. No Round 3 allowed.`,
  };
}

function renderDecisionsMarkdown(topicsMap, councilsMap = null) {
  const topics = Array.from(topicsMap.values()).sort((a, b) =>
    a.openedAt.localeCompare(b.openedAt)
  );
  const lines = [
    "# Agent Coop — High-Level Decisions Log",
    "",
    "> Auto-generated deterministically from `debates.jsonl`. Do not hand-edit.",
    "",
  ];
  if (topics.length === 0) {
    lines.push("_No debates recorded yet._", "");
  } else {
    lines.push(
      "| Topic | Rev | Status | Round | Winner | Decision |",
      "| :--- | :---: | :--- | :---: | :--- | :--- |"
    );
    for (const t of topics) {
      const winner = t.resolution?.winnerAgent || "-";
      const dec = (t.resolution?.decision || "_Pending reply_")
        .replace(/\|/g, "\\|")
        .replace(/\r?\n/g, " ");
      lines.push(
        `| \`${t.topicId}\` | ${t.revision} | **${t.status}** | ${t.round}/${t.maxRounds} | ${winner} | ${dec} |`
      );
    }
    lines.push("");

    for (const t of topics) {
      lines.push(
        `## [${t.status}] \`${t.topicId}\` (rev ${t.revision}, opened ${t.openedAt.slice(0, 19)}Z)`
      );
      lines.push(`- **Problem:** ${t.summary}`);
      lines.push(`- **Reversible:** ${t.reversible ? "yes" : "no"}`);
      if (t.reopenEvidence) {
        lines.push(`- **Reopened due to new evidence:** ${t.reopenEvidence}`);
      }
      for (const e of t.entries) {
        const evPart = e.evidence ? ` — _evidence:_ ${e.evidence}` : "";
        const bodyPart = e.bodyRelPath ? ` (\`${e.bodyRelPath}\`)` : "";
        lines.push(
          `- **R${e.round} · ${e.agent} (${e.stance}, tier: \`${e.tier}\`):** ${e.proposal || "(agreed)"}${bodyPart}${evPart}`
        );
      }
      if (t.resolution) {
        lines.push(
          `- **Outcome (${t.resolution.mode}):** ${t.resolution.decision}`
        );
        if (t.resolution.rationale) {
          lines.push(`- **Rationale:** ${t.resolution.rationale}`);
        }
      }
      lines.push("");
    }
  }
  const councilSection = renderCouncilsDecisionsSection(councilsMap);
  if (councilSection) {
    lines.push(councilSection);
  }
  return lines.join("\n");
}

function loadCouncilsMapSafely(stateDir) {
  const cp = getCouncilPaths(stateDir);
  if (!fs.existsSync(cp.councilsLog)) {
    return { map: new Map(), error: null };
  }
  try {
    const events = readCouncilsStrict(cp.councilsLog, readJsonLinesStrict, CliError);
    return { map: replayCouncils(events, CliError, stateDir), error: null };
  } catch (err) {
    return { map: new Map(), error: err.message };
  }
}

function sanitizeConfigForOutput(cfg) {
  const clone = { ...(cfg || {}) };
  if (clone.summonAdapters && typeof clone.summonAdapters === "object") {
    const redacted = {};
    for (const [name, adapter] of Object.entries(clone.summonAdapters)) {
      if (adapter && typeof adapter === "object") {
        redacted[name] = {
          cmd: typeof adapter.cmd === "string" ? path.basename(adapter.cmd) : "(invalid)",
          argCount: Array.isArray(adapter.args) ? adapter.args.length : 0,
        };
      }
    }
    clone.summonAdapters = redacted;
  }
  return clone;
}

function syncDecisionsFile(paths, topicsMap, councilsMap = null, preRenameFence = null) {
  let effectiveCouncils = councilsMap;
  let councilError = null;
  if (effectiveCouncils === null) {
    const loaded = loadCouncilsMapSafely(paths.root);
    effectiveCouncils = loaded.map;
    councilError = loaded.error;
  }
  let md;
  try {
    md = renderDecisionsMarkdown(topicsMap, effectiveCouncils);
  } catch (err) {
    md = renderDecisionsMarkdown(topicsMap, new Map());
    councilError = err.message;
  }
  if (councilError) {
    md += `\n---\n\n> WARNING: \`councils.jsonl\` could not be parsed (${councilError}). Run \`coop council list\` to inspect.\n`;
  }
  atomicWriteFile(paths.decisionsMd, md, preRenameFence);
  return md;
}

function syncAllDecisionDocs(paths, councilsMap, preRenameFence = null) {
  const debatesMap = replayDebates(readJsonLines(paths.debatesLog));
  return syncDecisionsFile(paths, debatesMap, councilsMap, preRenameFence);
}

// ---------------------------------------------------------------------------
// CLI Argument Parser (zero dependencies)
// ---------------------------------------------------------------------------

const PURE_BOOLEAN_FLAGS = new Set([
  "json",
  "force",
  "help",
  "dry-run",
  "execute",
]);

function parseArgs(argv) {
  const raw = argv.slice(2);
  const sepIdx = raw.indexOf("--");
  const mainArgs = sepIdx === -1 ? raw : raw.slice(0, sepIdx);
  const passthrough = sepIdx === -1 ? [] : raw.slice(sepIdx + 1);

  const positional = [];
  const flags = {};

  for (let i = 0; i < mainArgs.length; i++) {
    const tok = mainArgs[i];
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      let key;
      let val;
      if (eq !== -1) {
        key = tok.slice(2, eq);
        val = tok.slice(eq + 1);
      } else if (tok.startsWith("--no-") && tok.length > 5) {
        key = tok.slice(5);
        val = false;
      } else {
        key = tok.slice(2);
        const next = mainArgs[i + 1];
        const nextLower = typeof next === "string" ? next.toLowerCase() : "";
        if (PURE_BOOLEAN_FLAGS.has(key)) {
          if (nextLower === "true" || nextLower === "false") {
            val = nextLower === "true";
            i++;
          } else {
            val = true;
          }
        } else if (next !== undefined && !next.startsWith("--")) {
          val = next;
          i++;
        } else {
          val = true;
        }
      }
      if (key in flags) {
        flags[key] = Array.isArray(flags[key])
          ? [...flags[key], val]
          : [flags[key], val];
      } else {
        flags[key] = val;
      }
    } else {
      positional.push(tok);
    }
  }
  return { positional, flags, passthrough };
}

function getStringFlag(flags, key, defaultVal = undefined) {
  const val = flags[key];
  if (val === undefined || val === false) return defaultVal;
  if (Array.isArray(val)) {
    const last = val[val.length - 1];
    if (last === false || last === undefined) return defaultVal;
    if (last === true) return "";
    return String(last);
  }
  if (val === true) return "";
  return String(val);
}

function getListFlag(flags, key) {
  const val = flags[key];
  if (val === undefined || val === false) return [];
  const arr = Array.isArray(val) ? val : [val];
  const out = [];
  for (const item of arr) {
    if (item === true || item === false || item === undefined) continue;
    for (const piece of String(item).split(",")) {
      const trimmed = piece.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

function emit(data, asJson, humanLines) {
  if (asJson) {
    process.stdout.write(JSON.stringify(data, null, 2) + "\n");
  } else {
    process.stdout.write(humanLines.join("\n") + "\n");
  }
}

// ---------------------------------------------------------------------------
// Subcommand Handlers
// ---------------------------------------------------------------------------

function cmdInit(flags) {
  const stateDir = resolveStateDir({
    stateDir: getStringFlag(flags, "state-dir"),
    cwd: getStringFlag(flags, "cwd"),
  });
  const asJson = parseBool(flags.json, false);
  const result = withTxnLock(stateDir, (paths, cfg) => {
    const updated = { ...cfg };
    if (flags.team !== undefined) updated.team = parseBool(flags.team, false);
    if (flags["max-heavy-slots"] !== undefined) {
      updated.maxHeavySlots = Math.floor(
        parsePositiveNumber(
          getStringFlag(flags, "max-heavy-slots"),
          "max-heavy-slots"
        )
      );
    }
    if (flags["lock-ttl"] !== undefined) {
      updated.lockTtlSec = parsePositiveNumber(
        getStringFlag(flags, "lock-ttl"),
        "lock-ttl"
      );
    }
    if (flags["debate-ttl"] !== undefined) {
      updated.debateTtlSec = parsePositiveNumber(
        getStringFlag(flags, "debate-ttl"),
        "debate-ttl"
      );
    }
    if (flags["council-ttl"] !== undefined) {
      updated.councilTtlSec = parsePositiveNumber(
        getStringFlag(flags, "council-ttl"),
        "council-ttl"
      );
    }
    atomicWriteJson(paths.config, updated);
    if (!fs.existsSync(paths.decisionsMd)) {
      syncDecisionsFile(paths, new Map());
    }
    const safeConfig = sanitizeConfigForOutput(updated);
    logEvent(paths, "init", { stateDir, config: safeConfig });
    return { stateDir, config: safeConfig, decisionsMd: paths.decisionsMd };
  });

  emit(result, asJson, [
    `Initialized agent-coop state at: ${result.stateDir}`,
    `  maxHeavySlots: ${result.config.maxHeavySlots}, lockTtlSec: ${result.config.lockTtlSec}, maxDebateRounds: ${result.config.maxDebateRounds}`,
    `  decisions.md:  ${result.decisionsMd}`,
    `  Live status:   node "${path.join(path.dirname(fileURLToPath(import.meta.url)), "coop-status.mjs")}" serve --watch --port 4317  (0 tokens, pin http://127.0.0.1:4317/)`,
    `  Pin threads:   Antigravity can auto-pin via --pin-antigravity; Claude & Codex require 1 manual pin click in their UI.`,
  ]);
}

function cmdStatus(flags) {
  const stateDir = resolveStateDir({
    stateDir: getStringFlag(flags, "state-dir"),
    cwd: getStringFlag(flags, "cwd"),
  });
  const asJson = parseBool(flags.json, false);
  const paths = getPaths(stateDir);
  if (!fs.existsSync(paths.root)) {
    const empty = { initialized: false, stateDir };
    emit(empty, asJson, [
      `agent-coop is not initialized at ${stateDir}. Run: coop init`,
    ]);
    return;
  }

  const cfg = loadConfig(stateDir);
  const nowMs = Date.now();
  const slots = readSlotStates(paths, cfg, nowMs);
  const { active: activeClaims, expired: expiredClaims } = readActiveClaims(
    paths,
    nowMs
  );
  const debates = Array.from(
    replayDebates(readJsonLines(paths.debatesLog)).values()
  );
  const councilsLoaded = loadCouncilsMapSafely(stateDir);
  const councils = Array.from(councilsLoaded.map.values());
  const deadEnds = readJsonLines(paths.deadEndsLog);
  const reviews = readJsonLines(paths.reviewsLog);
  const escalations = readJsonLines(paths.escalationsLog);
  let mailError = null;
  let mail = [];
  if (cfg.team) {
    const file = path.join(paths.root, "mail.jsonl");
    try { mail = readWorkMail(file); }
    catch (error) {
      mailError = "Check mail.jsonl and read fallback updates with coop handoff list.";
      mail = readJsonLines(file);
    }
  }
  const updates = mail.filter(row => row?.topic === "shared-work" && row.to === "all" && row.kind === "status")
    .slice(-5).reverse();

  const summary = {
    initialized: true,
    stateDir,
    config: sanitizeConfigForOutput(cfg),
    slots,
    claims: activeClaims.map((c) => c.claim),
    expiredClaimCount: expiredClaims.length,
    deadEndCount: deadEnds.length,
    reviewCount: reviews.length,
    escalationCount: escalations.length,
    ...(cfg.team ? { updates, mailError } : {}),
    councilError: councilsLoaded.error,
    debates: debates.map((d) => ({
      topicId: d.topicId,
      revision: d.revision,
      status: d.status,
      round: d.round,
      maxRounds: d.maxRounds,
      summary: d.summary,
      winnerAgent: d.resolution?.winnerAgent || null,
    })),
    councils: councils.map((c) => ({
      topicId: c.topicId,
      revision: c.revision,
      status: c.status,
      phase: c.phase,
      blindStatus: c.revealed ? "REVEALED" : "SEALED",
      category: c.category,
      proposer: c.proposer,
      summary: c.summary,
      submittedCount: c.critiques.length,
      quorum: c.quorum,
      voteCount: c.votes.length,
      dissentCount: c.resolution?.minorityDissents?.length || 0,
    })),
  };

  const lines = [`agent-coop status (${stateDir})`];
  if (cfg.team) {
    lines.push("Team mode · recent shared work (mailbox read for history):");
    if (mailError) lines.push("WARNING: incomplete mailbox. " + mailError);
    for (const row of updates) lines.push(`  ${row.from}: ${row.text}`);
  }
  lines.push("Heavy slots:");
  for (const s of slots) {
    if (s.occupied) {
      lines.push(
        `  slot-${s.slot}: BUSY by ${s.lock.agent} (pid=${s.lock.pid}, cmd=${s.lock.command})`
      );
    } else if (s.stale) {
      lines.push(
        `  slot-${s.slot}: STALE (former owner=${s.lock.agent}, ready for safe takeover)`
      );
    } else {
      lines.push(`  slot-${s.slot}: FREE`);
    }
  }
  lines.push(`Active claims (${activeClaims.length}):`);
  if (activeClaims.length === 0) {
    lines.push("  (none)");
  } else {
    for (const { claim } of activeClaims) {
      const meta = [
        claim.model ? `model=${claim.model}` : null,
        claim.role ? `role=${claim.role}` : null,
        claim.feature ? `feature=${claim.feature}` : null,
        `branch=${claim.branch || "-"}`,
      ]
        .filter(Boolean)
        .join(", ");
      lines.push(`  ${claim.agent} [${meta}]: ${claim.paths.join(", ")}`);
    }
  }
  lines.push(`Dead-ends logged: ${deadEnds.length}`);
  lines.push(`Reviews logged:   ${reviews.length}`);
  if (escalations.length > 0) {
    lines.push(`Escalations (NEEDS_HUMAN): ${escalations.length}`);
  }
  lines.push(`Debates (${debates.length}):`);
  if (debates.length === 0) {
    lines.push("  (none)");
  } else {
    for (const d of debates) {
      lines.push(
        `  [${d.status}] ${d.topicId} (r${d.round}/${d.maxRounds}): ${d.summary}`
      );
    }
  }
  if (councils.length > 0) {
    lines.push(`Councils (${councils.length}):`);
    for (const c of councils) {
      const badge =
        c.status === "OPEN"
          ? `OPEN/${c.revealed ? c.phase : "SEALED"}`
          : c.status;
      lines.push(
        `  [${badge}] ${c.topicId} (rev ${c.revision}, critiques=${c.critiques.length}/${c.quorum}, votes=${c.votes.length}): ${c.summary}`
      );
    }
  }

  emit(summary, asJson, lines);
}

// Same mailbox format and transaction as mailbox.mjs. Status is visible to
// everyone, including future sessions, without waking an idle model.
function readWorkMail(file) {
  let raw;
  try { raw = retryFs(() => fs.readFileSync(file, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
  // Match mailbox.mjs history() including its record boundary and cursor.
  if (raw && !raw.endsWith("\n")) throw new CliError("Incomplete mailbox record.", 4);
  const rows = raw.split("\n").filter(Boolean).map(line => JSON.parse(line));
  if (rows.some(row => !row || typeof row !== "object" || Array.isArray(row))) {
    throw new CliError("Invalid mailbox record.", 4);
  }
  return rows;
}

function announce(paths, fence, from, text) {
  const file = path.join(paths.root, "mail.jsonl");
  const id = "work-" + crypto.randomUUID();
  const goal = text.replace(/[\x00-\x1f]/g, " ").slice(0, 640);
  try {
    const seq = readWorkMail(file).length + 1;
    appendJsonLineAtomic(file, {
      id, topic: "shared-work", from, to: "all", kind: "status", text: goal, seq, at: Date.now(),
    }, fence);
  } catch (error) {
    // The operation has committed. Preserve its result, never repair or
    // truncate a peer's journal and never write with a superseded lease.
    try {
      const capsule = { schemaVersion: 1, id, fromAgent: from, toAgent: "all",
        mode: "status", commitSha: null, goal, files: [], failedHypotheses: [],
        verifyCmd: "", notes: "Mailbox fallback", createdAt: nowIso() };
      atomicWriteFile(path.join(paths.handoffsDir, id + ".json"), JSON.stringify(capsule) + "\n", fence);
      process.stderr.write(`[agent-coop] WARNING: mail.jsonl unavailable. Read status handoff ${id}.\n`);
    } catch (fallbackError) {
      process.stderr.write(`[agent-coop] WARNING: status ${id} was not delivered. Check mailbox and transaction lease.\n`);
    }
  }
}

function cmdClaim(flags) {
  const stateDir = resolveStateDir({
    stateDir: getStringFlag(flags, "state-dir"),
    cwd: getStringFlag(flags, "cwd"),
  });
  const asJson = parseBool(flags.json, false);
  const agent = sanitizeId(getStringFlag(flags, "agent"), "--agent");
  const rawNode = getStringFlag(flags, "node", "") || process.env.AGENT_COOP_NODE || os.hostname();
  const nodeId = String(rawNode)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 64) || "node";
  const rawPaths = [
    ...getListFlag(flags, "files"),
    ...getListFlag(flags, "file"),
  ];
  if (rawPaths.length === 0) {
    throw new CliError("Provide at least one path via --files or --file.", 64);
  }
  const normalizedPaths = Array.from(new Set(rawPaths.map(normalizeClaimPath)));
  const branch = getStringFlag(flags, "branch", "") || null;
  const pr = getStringFlag(flags, "pr", "") || null;
  const model = getStringFlag(flags, "model", "") || null;
  const role = getStringFlag(flags, "role", "") || null;
  const rawFeature = getStringFlag(flags, "feature", "");
  const feature = rawFeature
    ? String(rawFeature)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^[-._]+|[-._]+$/g, "")
        .slice(0, 80) || null
    : null;
  const rawHumanApproved = flags["human-approved"];
  const humanApproved =
    typeof rawHumanApproved === "string" &&
    rawHumanApproved.trim() &&
    !/^(?:true|false)$/i.test(rawHumanApproved.trim())
      ? rawHumanApproved.trim().slice(0, 240)
      : null;
  const force = parseBool(flags.force, false);
  const ttlOverride = flags.ttl
    ? parsePositiveNumber(getStringFlag(flags, "ttl"), "--ttl")
    : null;
  const isArchitectRole = Boolean(role && role.trim().toLowerCase() === "architect");

  const outcome = withTxnLock(stateDir, (paths, cfg, assertLeaseHeld) => {
    const nowMs = Date.now();
    const caseInsensitive = cfg.caseInsensitivePaths !== false;
    const { active, expired } = readActiveClaims(paths, nowMs);
    let publishClaim = false;
    if (cfg.team) {
      if (!feature || !branch?.trim()) {
        throw new CliError("Team claims require --feature and --branch. Read coop status first.", 64);
      }
      const owner = active.find(({ claim }) => claim.agent.toLowerCase() === agent.toLowerCase())?.claim;
      if (owner && (owner.agent !== agent || (owner.branch && owner.branch !== branch) || (owner.feature && owner.feature !== feature) ||
          (owner.nodeId && owner.nodeId !== nodeId))) {
        const escalationId = "esc-" + crypto.randomUUID();
        const code = "SESSION_COLLISION";
        appendJsonLineAtomic(paths.escalationsLog, {
          id: escalationId, code, ts: nowIso(), status: "NEEDS_HUMAN",
          kind: "session_collision", agent, branch, feature, nodeId,
          activeBranch: owner.branch, activeFeature: owner.feature, activeNode: owner.nodeId,
        });
        announce(paths, assertLeaseHeld, agent, `NEEDS_HUMAN session ID collision for ${feature} on ${branch}. Active work: ${owner.feature} on ${owner.branch}.`);
        logEvent(paths, "human_escalation", { id: escalationId, kind: "session_collision", agent, code, nodeId });
        return { claimed: false, needsHuman: true, code, escalationId, agent, nodeId, feature, branch };
      }
      // Extending a claim cannot silently abandon previously claimed paths.
      const byPath = new Map((owner?.paths || []).map(p => [canonicalKey(p, caseInsensitive), p]));
      const priorSize = byPath.size;
      for (const p of normalizedPaths) {
        const key = canonicalKey(p, caseInsensitive);
        if (!byPath.has(key)) byPath.set(key, p);
      }
      normalizedPaths.splice(0, normalizedPaths.length, ...byPath.values());
      publishClaim = !owner?.feature || !owner.branch || owner.pr !== pr || priorSize !== byPath.size;
    }
    // Clean up expired claims opportunistically
    for (const item of expired) {
      try {
        retryFs(() => fs.unlinkSync(item.file));
      } catch {
        // ignore
      }
    }

    const overlaps = [];
    const featureOverlaps = [];
    const architectContenders = [];
    for (const { claim } of active) {
      if (claim.agent === agent && (!claim.nodeId || claim.nodeId === nodeId)) continue;
      for (const myPath of normalizedPaths) {
        for (const otherPath of claim.paths || []) {
          if (pathsOverlap(myPath, otherPath, caseInsensitive)) {
            overlaps.push({
              requestedPath: myPath,
              otherAgent: claim.agent,
              otherNode: claim.nodeId || null,
              otherBranch: claim.branch || null,
              otherPath,
              expiresAt: claim.expiresAt,
            });
          }
        }
      }
      if (feature && claim.feature && claim.feature.toLowerCase() === feature) {
        featureOverlaps.push({
          feature,
          otherAgent: claim.agent,
          otherNode: claim.nodeId || null,
          otherBranch: claim.branch || null,
          otherPaths: claim.paths || [],
          expiresAt: claim.expiresAt,
        });
      }
      if (isArchitectRole && claim.role && claim.role.toLowerCase() === "architect") {
        architectContenders.push({
          otherAgent: claim.agent,
          otherNode: claim.nodeId || null,
          otherBranch: claim.branch || null,
          expiresAt: claim.expiresAt,
        });
      }
    }

    // Architect role is ALWAYS decided by the human (especially when 2+ agents claim it).
    if (isArchitectRole && !humanApproved) {
      const reason = architectContenders.length > 0 ? "architect_conflict" : "architect_assignment";
      const code = architectContenders.length > 0 ? "ARCHITECT_CONFLICT" : "ARCHITECT_NEEDS_HUMAN";
      const escalation = {
        id: `esc-${crypto.randomUUID().slice(0, 12)}`,
        ts: new Date(nowMs).toISOString(),
        status: "NEEDS_HUMAN",
        kind: reason,
        code,
        agent,
        nodeId,
        role,
        feature,
        paths: normalizedPaths,
        contenders: architectContenders,
      };
      appendJsonLineAtomic(paths.escalationsLog, escalation);
      logEvent(paths, "human_escalation", { id: escalation.id, kind: reason, code, agent, nodeId, contenders: architectContenders.length });
      return { claimed: false, needsHuman: true, code, escalationReason: reason, escalationId: escalation.id, agent, nodeId, overlaps, featureOverlaps, architectContenders };
    }

    // Any feature or path overlap MUST be escalated to the human (--force cannot bypass human approval).
    if ((overlaps.length > 0 || featureOverlaps.length > 0) && !humanApproved) {
      const reason = featureOverlaps.length > 0 ? "feature_overlap" : "path_overlap";
      const escalation = {
        id: `esc-${crypto.randomUUID().slice(0, 12)}`,
        ts: new Date(nowMs).toISOString(),
        status: "NEEDS_HUMAN",
        kind: reason,
        code: "OVERLAP_NEEDS_HUMAN",
        agent,
        nodeId,
        feature,
        paths: normalizedPaths,
        overlaps,
        featureOverlaps,
      };
      appendJsonLineAtomic(paths.escalationsLog, escalation);
      logEvent(paths, "claim_blocked", { agent, normalizedPaths, feature, overlaps, featureOverlaps });
      if (cfg.team) announce(paths, assertLeaseHeld, agent, `NEEDS_HUMAN ${reason} for ${feature} on ${branch}. See ${escalation.id}.`);
      logEvent(paths, "human_escalation", { id: escalation.id, kind: reason, agent, nodeId, feature, overlapCount: overlaps.length, featureOverlapCount: featureOverlaps.length });
      return { claimed: false, needsHuman: true, code: "OVERLAP_NEEDS_HUMAN", escalationReason: reason, escalationId: escalation.id, agent, nodeId, overlaps, featureOverlaps, architectContenders };
    }

    const ttlSec = ttlOverride || cfg.claimTtlSec || DEFAULT_CONFIG.claimTtlSec;
    const record = {
      agent,
      nodeId,
      model,
      role,
      ...(feature ? { feature } : {}),
      ...(humanApproved ? { humanApproved } : {}),
      branch,
      pr,
      paths: normalizedPaths,
      updatedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + ttlSec * 1000).toISOString(),
      forced: force && (overlaps.length > 0 || featureOverlaps.length > 0),
    };
    const claimFile = path.join(paths.claimsDir, `${agent}.json`);
    atomicWriteJson(claimFile, record);
    if (publishClaim) announce(paths, assertLeaseHeld, agent, `Claimed ${feature} on ${branch} ${pr || ""} [${record.paths.join(", ")}]`);
    logEvent(paths, "claim_acquired", {
      agent,
      nodeId,
      branch,
      role,
      feature,
      paths: normalizedPaths,
      forced: record.forced,
      humanApproved: Boolean(humanApproved),
      overlapCount: overlaps.length,
      featureOverlapCount: featureOverlaps.length,
    });
    return { claimed: true, record, overlaps, featureOverlaps, architectContenders };
  });

  if (!outcome.claimed) {
    const lines = [];
    if (outcome.code === "SESSION_COLLISION") {
      lines.push(`NEEDS_HUMAN [${outcome.escalationId}] SESSION_COLLISION: active agent ID already in use. Keep the existing claim and use a unique session ID.`);
    } else if (outcome.code === "ARCHITECT_CONFLICT") {
      lines.push(
        `NEEDS_HUMAN [${outcome.escalationId}] ARCHITECT_CONFLICT: multiple agents claim role=architect. Ask the human to decide who is architect, then re-run only the chosen agent with --human-approved "<decision>":`,
        ...outcome.architectContenders.map(
          (c) => `  contender: ${c.otherNode ? `${c.otherNode}/` : ""}${c.otherAgent} (branch=${c.otherBranch || "-"}, expires=${c.expiresAt})`
        )
      );
    } else if (outcome.code === "ARCHITECT_NEEDS_HUMAN") {
      lines.push(
        `NEEDS_HUMAN [${outcome.escalationId}] ARCHITECT_NEEDS_HUMAN: the architect role is always decided by the human. Ask the human first, then re-run with --human-approved "<decision>".`
      );
    } else {
      lines.push(
        `NEEDS_HUMAN [${outcome.escalationId}] Claim BLOCKED for ${agent}: feature/path overlap must be escalated to the human (--force cannot bypass). Re-run only after human approval with --human-approved "<decision>":`
      );
      for (const f of outcome.featureOverlaps) {
        lines.push(
          `  feature "${f.feature}" overlaps active claim held by ${f.otherNode ? `${f.otherNode}/` : ""}${f.otherAgent} (branch=${f.otherBranch || "-"}, paths=${f.otherPaths.join(",") || "-"}, expires=${f.expiresAt})`
        );
      }
      for (const o of outcome.overlaps) {
        lines.push(
          `  "${o.requestedPath}" overlaps "${o.otherPath}" held by ${o.otherNode ? `${o.otherNode}/` : ""}${o.otherAgent} (branch=${o.otherBranch || "-"}, expires=${o.expiresAt})`
        );
      }
    }
    emit(outcome, asJson, lines);
    process.exitCode = 2;
    return;
  }

  emit(outcome, asJson, [
    `Claimed ${outcome.record.paths.length} path(s) for ${agent} (branch=${outcome.record.branch || "-"}${outcome.record.feature ? `, feature=${outcome.record.feature}` : ""}${outcome.record.role ? `, role=${outcome.record.role}` : ""}): ${outcome.record.paths.join(", ")}`,
    ...(outcome.record.humanApproved
      ? [`Human approval recorded: ${outcome.record.humanApproved}`]
      : []),
  ]);
}

function cmdRelease(flags) {
  const stateDir = resolveStateDir({
    stateDir: getStringFlag(flags, "state-dir"),
    cwd: getStringFlag(flags, "cwd"),
  });
  const asJson = parseBool(flags.json, false);
  const agent = sanitizeId(getStringFlag(flags, "agent"), "--agent");
  const removePaths = [
    ...getListFlag(flags, "files"),
    ...getListFlag(flags, "file"),
  ].map(normalizeClaimPath);

  const outcome = withTxnLock(stateDir, (paths, cfg, assertLeaseHeld) => {
    const claimFile = path.join(paths.claimsDir, `${agent}.json`);
    const existing = readJsonSafe(claimFile);
    if (!existing) {
      return { released: false, agent, remainingPaths: [] };
    }
    if (removePaths.length === 0) {
      retryFs(() => fs.unlinkSync(claimFile));
      logEvent(paths, "claim_released", { agent, all: true });
      if (cfg.team) announce(paths, assertLeaseHeld, agent, `Released ${existing.feature || agent} on ${existing.branch || "-"}`);
      return { released: true, agent, remainingPaths: [] };
    }
    const ci = cfg.caseInsensitivePaths !== false;
    const removeSet = new Set(removePaths.map((p) => canonicalKey(p, ci)));
    const remaining = (existing.paths || []).filter(
      (p) => !removeSet.has(canonicalKey(p, ci))
    );
    if (remaining.length === 0) {
      retryFs(() => fs.unlinkSync(claimFile));
    } else {
      existing.paths = remaining;
      existing.updatedAt = nowIso();
      atomicWriteJson(claimFile, existing);
    }
    if (cfg.team) announce(paths, assertLeaseHeld, agent, `Released paths for ${existing.feature || agent}. Remaining [${remaining.join(", ")}]`);
    logEvent(paths, "claim_released", {
      agent,
      removed: removePaths,
      remainingCount: remaining.length,
    });
    return { released: true, agent, remainingPaths: remaining };
  });

  emit(outcome, asJson, [
    outcome.released
      ? `Released claim for ${agent}. Remaining paths: ${outcome.remainingPaths.length}`
      : `No active claim found for ${agent}.`,
  ]);
}

const batchTools = { runGit, retryFs, withTxnLock, atomicWriteJson, appendJsonLineAtomic, announce, CliError };

function cmdBatch(flags) {
  const cwd = path.resolve(getStringFlag(flags, "cwd") || process.cwd());
  const stateDir = resolveStateDir({ cwd, stateDir: getStringFlag(flags, "state-dir") });
  const batch = createBatch(batchTools, {
    cwd, stateDir, agent: sanitizeId(getStringFlag(flags, "agent"), "--agent"),
    base: getStringFlag(flags, "base"), refs: getListFlag(flags, "refs"),
  });
  emit(batch, parseBool(flags.json, false), [
    `Batch ${batch.id} owned by ${batch.agent}, combined HEAD ${batch.head}`,
    `Use a clean worktree at this commit and run --batch ${batch.id} --agent ${batch.agent} --context <environment> -- <suite>`,
  ]);
}

async function cmdRun(flags, passthrough) {
  const stateDir = resolveStateDir({
    stateDir: getStringFlag(flags, "state-dir"),
    cwd: getStringFlag(flags, "cwd"),
  });
  const cwd = getStringFlag(flags, "cwd")
    ? path.resolve(getStringFlag(flags, "cwd"))
    : process.cwd();
  const agent = sanitizeId(
    getStringFlag(flags, "agent", "default-agent"),
    "--agent"
  );
  const slotKind = getStringFlag(flags, "slot", "heavy").toLowerCase();
  if (!["heavy", "light"].includes(slotKind)) {
    throw new CliError(`Invalid --slot "${slotKind}". Use heavy or light.`, 64);
  }
  const shellCommand = getStringFlag(flags, "shell");
  const batchId = getStringFlag(flags, "batch");
  if (flags.batch !== undefined && flags.batch !== false && (!batchId || slotKind !== "heavy" || !getStringFlag(flags, "agent") ||
      !getStringFlag(flags, "context")?.trim() || shellCommand)) {
    throw new CliError("Use run --batch <id> --agent <owner> --context <environment> -- <command> in the heavy slot.", 64);
  }
  if (!shellCommand && passthrough.length === 0) {
    throw new CliError(
      "Missing command to run. Pass `-- <cmd> [args...]` or `--shell \"<cmd>\"`.",
      64
    );
  }
  const waitTimeoutSec =
    flags["wait-timeout"] !== undefined
      ? parsePositiveNumber(
          getStringFlag(flags, "wait-timeout"),
          "--wait-timeout",
          true
        )
      : 300;
  const ttlSec =
    flags.ttl !== undefined
      ? parsePositiveNumber(getStringFlag(flags, "ttl"), "--ttl")
      : undefined;

  const cmdLabel = sanitizeCommandLabel({
    cmdArgs: passthrough,
    shellCommand,
  });

  if (slotKind === "light") {
    const code = await runChildProcess({
      cmdArgs: passthrough,
      shellCommand,
      cwd,
    });
    process.exitCode = code;
    return;
  }

  // Acquire heavy slot with polling until waitTimeoutSec
  const deadline = Date.now() + waitTimeoutSec * 1000;
  let lease = null;
  let waited = false;
  while (true) {
    const attempt = tryAcquireHeavySlot(stateDir, {
      agent,
      command: cmdLabel,
      ttlSec,
    });
    if (attempt.acquired) {
      lease = attempt;
      break;
    }
    if (Date.now() >= deadline) {
      const holdersStr = attempt.holders
        .map((h) => `slot-${h.slot}=${h.agent} (${h.command})`)
        .join("; ");
      throw new CliError(
        `Timed out after ${waitTimeoutSec}s waiting for a heavy slot. Busy: ${holdersStr}`,
        3
      );
    }
    if (!waited) {
      waited = true;
      process.stderr.write(
        `[agent-coop] ${agent} waiting for heavy slot (busy: ${attempt.holders
          .map((h) => h.agent)
          .join(", ")})...\n`
      );
    }
    await sleepAsync(150 + Math.floor(Math.random() * 150));
  }

  const effectiveTtlSec = lease.record.ttlSec;
  const hbIntervalMs = Math.max(
    500,
    Math.min(10000, Math.floor((effectiveTtlSec * 1000) / 3))
  );
  const hbTimer = setInterval(() => {
    try {
      const ok = heartbeatHeavySlot(stateDir, lease.slot, lease.leaseId);
      if (!ok) {
        process.stderr.write(
          `[agent-coop] WARNING: lease ${lease.leaseId} for slot-${lease.slot} was lost.\n`
        );
      }
    } catch {
      // retry next tick
    }
  }, hbIntervalMs);
  hbTimer.unref();

  let released = false;
  const cleanup = () => {
    if (released) return;
    released = true;
    clearInterval(hbTimer);
    try {
      releaseHeavySlot(stateDir, lease.slot, lease.leaseId, agent);
    } catch {
      // best effort on exit
    }
  };

  process.once("exit", cleanup);

  try {
    const execute = () => runChildProcess({ cmdArgs: passthrough, shellCommand, cwd });
    process.exitCode = batchId ? await runBatch(batchTools, {
      cwd, stateDir, agent, id: batchId, context: getStringFlag(flags, "context"),
      command: passthrough, retry: parseBool(flags.retry, false), execute,
      ownsSlot: paths => {
        const lock = readJsonSafe(slotLockPath(paths, lease.slot));
        return lock?.leaseId === lease.leaseId && !isLockStale(lock);
      },
    }) : await execute();
  } finally {
    cleanup();
    process.removeListener("exit", cleanup);
  }
}

function runChildProcess({ cmdArgs, shellCommand, cwd }) {
  return new Promise((resolve, reject) => {
    const child = spawnTargetCommand({ cmdArgs, shellCommand, cwd });

    const forwardSig = (sig) => {
      try {
        child.kill(sig);
      } catch {
        // ignore
      }
    };
    process.on("SIGINT", forwardSig);
    process.on("SIGTERM", forwardSig);

    child.on("error", (err) => {
      process.off("SIGINT", forwardSig);
      process.off("SIGTERM", forwardSig);
      reject(new CliError(`Failed to spawn command: ${err.message}`, 1));
    });

    child.on("close", (code, signal) => {
      process.off("SIGINT", forwardSig);
      process.off("SIGTERM", forwardSig);
      if (signal) {
        resolve(128);
      } else {
        resolve(code ?? 1);
      }
    });
  });
}

function cmdPreflight(flags) {
  const cwd = getStringFlag(flags, "cwd")
    ? path.resolve(getStringFlag(flags, "cwd"))
    : process.cwd();
  const stateDir = resolveStateDir({
    stateDir: getStringFlag(flags, "state-dir"),
    cwd,
  });
  const asJson = parseBool(flags.json, false);
  const includePeers = parseBool(flags.peers, true);

  const headRes = runGit(["rev-parse", "HEAD"], cwd);
  if (headRes.status !== 0) {
    throw new CliError(
      `Not inside a valid Git worktree with commits: ${headRes.stderr}`,
      2
    );
  }
  const headSha = headRes.stdout;
  const branchRes = runGit(["rev-parse", "--abbrev-ref", "HEAD"], cwd);
  const currentBranch = branchRes.status === 0 ? branchRes.stdout : "HEAD";

  const statusRes = runGit(["status", "--porcelain"], cwd);
  const uncommittedFiles = statusRes.stdout
    ? statusRes.stdout.split(/\r?\n/).filter(Boolean)
    : [];

  // Determine targets
  const targets = [];
  const explicitTarget = getStringFlag(flags, "target");
  if (explicitTarget) {
    targets.push({ ref: explicitTarget, source: "target" });
  } else {
    for (const candidate of ["origin/main", "main", "master"]) {
      const check = runGit(["rev-parse", "--verify", "--quiet", candidate], cwd);
      if (check.status === 0) {
        if (candidate !== currentBranch) {
          targets.push({ ref: candidate, source: "default-target" });
        }
        break;
      }
    }
  }

  if (includePeers && fs.existsSync(getPaths(stateDir).claimsDir)) {
    const { active } = readActiveClaims(getPaths(stateDir));
    const seen = new Set(targets.map((t) => t.ref));
    seen.add(currentBranch);
    for (const { claim } of active) {
      if (claim.branch && !seen.has(claim.branch)) {
        seen.add(claim.branch);
        targets.push({ ref: claim.branch, source: `peer:${claim.agent}` });
      }
    }
  }

  const checks = [];
  let hasConflict = false;
  let hasError = false;

  for (const t of targets) {
    const verify = runGit(["rev-parse", "--verify", "--quiet", t.ref], cwd);
    if (verify.status !== 0) {
      if (t.source === "target") {
        hasError = true;
        checks.push({
          ref: t.ref,
          source: t.source,
          status: "error",
          error: `Explicit target ref "${t.ref}" does not exist locally (run git fetch first).`,
          conflicts: [],
        });
      } else {
        checks.push({
          ref: t.ref,
          source: t.source,
          status: "missing_ref",
          conflicts: [],
        });
      }
      continue;
    }
    const mt = runGit(["merge-tree", "--write-tree", "HEAD", t.ref], cwd);
    if (mt.status === 0) {
      checks.push({
        ref: t.ref,
        source: t.source,
        status: "clean",
        treeSha: mt.stdout.split(/\r?\n/)[0] || null,
        conflicts: [],
      });
    } else if (mt.status === 1) {
      hasConflict = true;
      const lines = mt.stdout.split(/\r?\n/).filter(Boolean);
      const conflictMessages = lines.filter((l) => l.startsWith("CONFLICT "));
      checks.push({
        ref: t.ref,
        source: t.source,
        status: "conflict",
        conflicts: conflictMessages.length > 0 ? conflictMessages : lines.slice(1),
      });
    } else {
      hasError = true;
      checks.push({
        ref: t.ref,
        source: t.source,
        status: "error",
        error: mt.stderr || mt.stdout || `git merge-tree exited ${mt.status}`,
      });
    }
  }

  const result = {
    branch: currentBranch,
    headSha,
    dirty: uncommittedFiles.length > 0,
    uncommittedCount: uncommittedFiles.length,
    checks,
    overall: hasError ? "error" : hasConflict ? "conflict" : "clean",
  };

  const lines = [
    `Preflight for ${currentBranch} (${headSha.slice(0, 8)}): ${result.overall.toUpperCase()}`,
  ];
  if (result.dirty) {
    lines.push(
      `  WARNING: ${result.uncommittedCount} uncommitted change(s) exist; git merge-tree only checks committed state.`
    );
  }
  if (checks.length === 0) {
    lines.push("  (no comparison targets found; pass --target <ref>)");
  }
  for (const c of checks) {
    if (c.status === "clean") {
      lines.push(`  [CLEAN]    vs ${c.ref} (${c.source})`);
    } else if (c.status === "conflict") {
      lines.push(`  [CONFLICT] vs ${c.ref} (${c.source}):`);
      for (const msg of c.conflicts) lines.push(`             ${msg}`);
    } else if (c.status === "missing_ref") {
      lines.push(`  [SKIP]     vs ${c.ref} (${c.source}) — ref not found locally`);
    } else {
      lines.push(`  [ERROR]    vs ${c.ref} (${c.source}): ${c.error}`);
    }
  }

  emit(result, asJson, lines);
  if (hasError) process.exitCode = 2;
  else if (hasConflict) process.exitCode = 1;
}

function writeHandoffRecord(
  stateDir,
  {
    id,
    fromAgent,
    toAgent = "any",
    mode = "handoff",
    commitSha = null,
    branch = null,
    goalInput,
    files = [],
    failedHypotheses = [],
    verifyCmd = "",
    rawNotes = "",
    externalBody = null,
  },
  preCommitFence = null
) {
  if (branch !== null && branch !== undefined && typeof branch !== "string") {
    throw new CliError("Invalid --branch for handoff write.", 64);
  }
  const normalizedBranch = typeof branch === "string" ? branch.trim() || null : null;
  if (
    normalizedBranch &&
    (/[\0\r\n]/.test(normalizedBranch) ||
      normalizedBranch.startsWith("-") ||
      normalizedBranch.includes(".."))
  ) {
    throw new CliError(`Invalid --branch "${normalizedBranch}" for handoff write.`, 64);
  }
  const goalLarge = Buffer.byteLength(goalInput, "utf8") > LARGE_INLINE_BYTES;
  const notesLarge = Buffer.byteLength(rawNotes, "utf8") > LARGE_INLINE_BYTES;
  const spillToFile = Boolean(externalBody || goalLarge || notesLarge);

  return withTxnLock(stateDir, (paths) => {
    const realHandoffsDir = assertSafeArtifactDir(stateDir, "handoffs");
    const capsulePath = path.join(paths.handoffsDir, `${id}.json`);
    const prevCapsule = readJsonSafe(capsulePath);
    let bodyFile = null;
    let bodySha256 = null;
    let goal = goalInput;
    let notes = rawNotes;
    if (spillToFile) {
      const sections = [];
      if (goalLarge) sections.push(`## Goal\n\n${goalInput}`);
      if (notesLarge) sections.push(`## Notes\n\n${rawNotes}`);
      if (externalBody) sections.push(externalBody.trimEnd());
      const fileBody = sections.join("\n\n").trimEnd() + "\n";
      bodySha256 = sha256Hex(fileBody);
      // Immutable content-addressed artifact path keyed by a hash of the FULL handoff ID
      // guarantees distinct long IDs sharing a prefix never collide, and exclusive creation
      // with content verification guarantees a legacy handoff sharing the generated stem
      // can never have its committed body overwritten.
      const idHash = sha256Hex(id).slice(0, 8);
      const bodyBuf = Buffer.from(fileBody, "utf8");
      let relPath = `handoffs/${id.slice(0, 100)}.${idHash}.${bodySha256.slice(0, 12)}.md`;
      let written = false;
      for (let attempt = 0; attempt < 8; attempt++) {
        const absBody = path.join(stateDir, relPath);
        let existingBodySt = null;
        try {
          existingBodySt = fs.lstatSync(absBody);
        } catch (err) {
          if (err?.code !== "ENOENT") throw err;
        }
        if (existingBodySt) {
          if (existingBodySt.isSymbolicLink() || !existingBodySt.isFile()) {
            throw new CliError(
              `ARTIFACT_INTEGRITY_ERROR: Unsafe handoff body target "${relPath}".`,
              4
            );
          }
          const existingBuf = retryFs(() => fs.readFileSync(absBody));
          if (existingBuf.equals(bodyBuf)) {
            written = true;
            break;
          }
          // Legacy-name collision with different content: allocate a distinct immutable filename.
          const nonce = crypto.randomBytes(4).toString("hex");
          relPath = `handoffs/${id.slice(0, 80)}.${idHash}.${bodySha256.slice(0, 12)}.${nonce}.md`;
          continue;
        }
        try {
          fs.writeFileSync(absBody, bodyBuf, { flag: "wx", mode: 0o600 });
          written = true;
          break;
        } catch (err) {
          if (err?.code === "EEXIST") {
            const nonce = crypto.randomBytes(4).toString("hex");
            relPath = `handoffs/${id.slice(0, 80)}.${idHash}.${bodySha256.slice(0, 12)}.${nonce}.md`;
            continue;
          }
          throw err;
        }
      }
      if (!written) {
        throw new CliError(
          `ARTIFACT_INTEGRITY_ERROR: Could not allocate immutable handoff body path for "${id}".`,
          4
        );
      }
      bodyFile = relPath;
      if (goalLarge) {
        goal = `${truncateUtf8OneLine(goalInput, 240)} [see ${relPath}]`;
      }
      if (notesLarge) {
        notes = `See ${relPath}`;
      }
    }
    const capsule = {
      schemaVersion: 1,
      id,
      fromAgent,
      toAgent,
      mode,
      commitSha,
      ...(normalizedBranch ? { branch: normalizedBranch } : {}),
      goal,
      files,
      failedHypotheses,
      verifyCmd,
      notes,
      ...(bodyFile ? { bodyFile, bodySha256 } : {}),
      createdAt: nowIso(),
    };
    if (typeof preCommitFence === "function") {
      preCommitFence({ capsulePath, capsule, prevCapsule });
    }
    atomicWriteJson(capsulePath, capsule);
    if (
      prevCapsule?.bodyFile &&
      prevCapsule.bodyFile !== bodyFile &&
      SAFE_STATE_ARTIFACT_RE.test(prevCapsule.bodyFile) &&
      prevCapsule.bodyFile.startsWith("handoffs/")
    ) {
      const stillReferenced = fs
        .readdirSync(paths.handoffsDir)
        .filter((f) => f.endsWith(".json") && f !== `${id}.json`)
        .some(
          (f) =>
            readJsonSafe(path.join(paths.handoffsDir, f))?.bodyFile ===
            prevCapsule.bodyFile
        );
      if (!stillReferenced) {
        assertSafeArtifactDir(stateDir, "handoffs");
        const oldAbs = path.join(stateDir, prevCapsule.bodyFile);
        try {
          const st = fs.lstatSync(oldAbs);
          if (!st.isSymbolicLink() && st.isFile()) {
            const realOld = fs.realpathSync(oldAbs);
            const relOld = path.relative(realHandoffsDir, realOld);
            if (relOld && !relOld.startsWith("..") && !path.isAbsolute(relOld)) {
              fs.unlinkSync(oldAbs);
            }
          }
        } catch {
          // Best-effort post-commit cleanup of unreferenced superseded versioned body.
        }
      }
    }
    logEvent(paths, "handoff_written", {
      id,
      fromAgent,
      toAgent,
      mode,
      commitSha,
      ...(bodyFile ? { bodyFile } : {}),
    });
    return capsule;
  });
}

function cmdHandoff(subcmd, flags) {
  const cwd = getStringFlag(flags, "cwd")
    ? path.resolve(getStringFlag(flags, "cwd"))
    : process.cwd();
  const stateDir = resolveStateDir({
    stateDir: getStringFlag(flags, "state-dir"),
    cwd,
  });
  const asJson = parseBool(flags.json, false);

  if (subcmd === "write") {
    const id = sanitizeId(
      getStringFlag(flags, "id", `handoff-${Date.now()}`),
      "--id"
    );
    const fromAgent = sanitizeId(getStringFlag(flags, "from"), "--from");
    const toAgent = getStringFlag(flags, "to", "any");
    const mode = getStringFlag(flags, "mode", "handoff");
    const bodyFileFlag = getStringFlag(flags, "body-file", "");
    const externalBody = bodyFileFlag
      ? readExternalBodyFile(bodyFileFlag, cwd, stateDir, "--body-file")
      : null;
    const rawGoal = getStringFlag(flags, "goal", "");
    const firstBodyLine = externalBody
      ? externalBody
          .split("\n")
          .map((l) => l.replace(/^#+\s*/, "").trim())
          .find(Boolean) || ""
      : "";
    const goalInput = rawGoal || truncateUtf8OneLine(firstBodyLine, 200);
    if (!goalInput) {
      throw new CliError("Missing required --goal (or --body-file) for handoff write.", 64);
    }
    const files = [
      ...getListFlag(flags, "files"),
      ...getListFlag(flags, "file"),
    ];
    const failedHypotheses = getListFlag(flags, "failed");
    const verifyCmd = getStringFlag(flags, "verify", "");
    const rawNotes = getStringFlag(flags, "notes", "");
    const branch = getStringFlag(flags, "branch", "").trim() || null;
    if (branch && (/[\0\r\n]/.test(branch) || branch.startsWith("-") || branch.includes(".."))) {
      throw new CliError(`Invalid --branch "${branch}" for handoff write.`, 64);
    }
    const headRes = runGit(["rev-parse", "HEAD"], cwd);
    const commitSha =
      getStringFlag(flags, "sha") ||
      (headRes.status === 0 ? headRes.stdout : null);

    const record = writeHandoffRecord(stateDir, {
      id,
      fromAgent,
      toAgent,
      mode,
      commitSha,
      branch,
      goalInput,
      files,
      failedHypotheses,
      verifyCmd,
      rawNotes,
      externalBody,
    });

    const emitted = record.bodyFile
      ? { ...record, bodyPath: path.join(stateDir, record.bodyFile) }
      : record;
    emit(emitted, asJson, [
      `Wrote Context Capsule "${record.id}" (${record.mode}) from ${record.fromAgent} -> ${record.toAgent}`,
      `  commitSha: ${record.commitSha || "(non-git)"}`,
      `  goal:      ${record.goal}`,
      ...(emitted.bodyPath ? [`  bodyPath:  ${emitted.bodyPath}`] : []),
    ]);
    return;
  }

  if (subcmd === "read") {
    const id = sanitizeId(getStringFlag(flags, "id"), "--id");
    const paths = getPaths(stateDir);
    const capsule = readJsonSafe(path.join(paths.handoffsDir, `${id}.json`));
    if (!capsule) {
      throw new CliError(`Handoff "${id}" not found.`, 1);
    }
    let bodyArtifact = null;
    const hasBodyFile = capsule.bodyFile !== undefined;
    const hasBodySha = capsule.bodySha256 !== undefined;
    if (hasBodyFile !== hasBodySha) {
      throw new CliError(
        `ARTIFACT_INTEGRITY_ERROR: Handoff "${id}" has unpaired bodyFile/bodySha256 metadata.`,
        4
      );
    }
    if (hasBodyFile) {
      bodyArtifact = readVerifiedStateArtifact(
        stateDir,
        capsule.bodyFile,
        capsule.bodySha256,
        "handoffs"
      );
    }
    const headRes = runGit(["rev-parse", "HEAD"], cwd);
    const currentHead = headRes.status === 0 ? headRes.stdout : null;
    const staleSha = Boolean(
      capsule.commitSha && currentHead && capsule.commitSha !== currentHead
    );
    const output = {
      ...capsule,
      ...(bodyArtifact
        ? { bodyPath: bodyArtifact.absPath, body: bodyArtifact.content }
        : {}),
      currentHead,
      staleSha,
    };
    emit(output, asJson, [
      `Handoff "${capsule.id}" (${capsule.mode}): ${capsule.fromAgent} -> ${capsule.toAgent}`,
      `  goal:      ${capsule.goal}`,
      `  commitSha: ${capsule.commitSha || "-"} ${staleSha ? `(STALE! current HEAD is ${currentHead})` : "(matches HEAD)"}`,
      `  files:     ${(capsule.files || []).join(", ") || "-"}`,
      `  verify:    ${capsule.verifyCmd || "-"}`,
      ...(bodyArtifact ? [`  bodyPath:  ${bodyArtifact.absPath}`] : []),
      ...(capsule.failedHypotheses?.length
        ? [`  failed:    ${capsule.failedHypotheses.join(" | ")}`]
        : []),
      ...(bodyArtifact ? ["--- body ---", bodyArtifact.content.trimEnd()] : []),
    ]);
    return;
  }

  if (subcmd === "list" || !subcmd) {
    const paths = getPaths(stateDir);
    ensureDir(paths.handoffsDir);
    const items = fs
      .readdirSync(paths.handoffsDir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => readJsonSafe(path.join(paths.handoffsDir, f)))
      .filter(Boolean)
      .sort((a, b) => (a.createdAt || "").localeCompare(b.createdAt || ""));
    emit(
      { handoffs: items },
      asJson,
      items.length === 0
        ? ["No handoffs recorded."]
        : items.map(
            (h) =>
              `  ${h.id} [${h.mode}] ${h.fromAgent} -> ${h.toAgent} (sha=${(h.commitSha || "-").slice(0, 8)}): ${h.goal}`
          )
    );
    return;
  }

  throw new CliError(
    `Unknown handoff subcommand "${subcmd}". Use: write, read, list.`,
    64
  );
}

function cmdDeadend(subcmd, flags) {
  const cwd = getStringFlag(flags, "cwd")
    ? path.resolve(getStringFlag(flags, "cwd"))
    : process.cwd();
  const stateDir = resolveStateDir({
    stateDir: getStringFlag(flags, "state-dir"),
    cwd,
  });
  const asJson = parseBool(flags.json, false);

  if (subcmd === "add") {
    const agent = sanitizeId(getStringFlag(flags, "agent"), "--agent");
    const model = getStringFlag(flags, "model", "") || null;
    const area = getStringFlag(flags, "area", "");
    const tried = getStringFlag(flags, "tried", "");
    const error = getStringFlag(flags, "error", "");
    if (!area || !tried || !error) {
      throw new CliError(
        "deadend add requires --agent, --area, --tried, and --error.",
        64
      );
    }
    const headRes = runGit(["rev-parse", "HEAD"], cwd);
    const commitSha =
      getStringFlag(flags, "sha") ||
      (headRes.status === 0 ? headRes.stdout : null);

    const entry = withTxnLock(stateDir, (paths) => {
      const rec = {
        schemaVersion: 1,
        id: crypto.randomUUID().slice(0, 8),
        ts: nowIso(),
        agent,
        model,
        area: area.trim(),
        tried: tried.trim(),
        error: error.trim(),
        commitSha,
      };
      appendJsonLine(paths.deadEndsLog, rec);
      logEvent(paths, "deadend_logged", {
        id: rec.id,
        agent,
        model,
        area: rec.area,
      });
      return rec;
    });

    emit(entry, asJson, [
      `Logged dead-end [${entry.id}] by ${entry.agent}${entry.model ? ` (${entry.model})` : ""} on "${entry.area}"`,
      `  tried: ${entry.tried}`,
      `  error: ${entry.error}`,
    ]);
    return;
  }

  if (subcmd === "list" || !subcmd) {
    const paths = getPaths(stateDir);
    const areaFilter = (getStringFlag(flags, "area", "") || "").toLowerCase();
    const headRes = runGit(["rev-parse", "HEAD"], cwd);
    const currentHead = headRes.status === 0 ? headRes.stdout : null;
    const all = readJsonLines(paths.deadEndsLog);
    const filtered = (areaFilter
      ? all.filter((e) => (e.area || "").toLowerCase().includes(areaFilter))
      : all
    ).map((e) => ({
      ...e,
      staleSha: Boolean(
        e.commitSha && currentHead && e.commitSha !== currentHead
      ),
    }));
    emit(
      { currentHead, deadEnds: filtered },
      asJson,
      filtered.length === 0
        ? ["No matching dead-ends recorded."]
        : filtered.map(
            (e) =>
              `  [${e.id}] ${e.area} (${e.agent}${e.model ? `/${e.model}` : ""}${e.staleSha ? ", STALE_SHA" : ""}): tried "${e.tried}" -> ${e.error}`
          )
    );
    return;
  }

  throw new CliError(
    `Unknown deadend subcommand "${subcmd}". Use: add, list.`,
    64
  );
}

// ---------------------------------------------------------------------------
// SHA-Pinned Peer Review Gate (`coop review record|check|list`)
// ---------------------------------------------------------------------------

function resolveCommitSha(rawSha, cwd, shaFlagProvided = false) {
  const inGit = runGit(["rev-parse", "--is-inside-work-tree"], cwd);
  const isGitRepo = inGit.status === 0 && inGit.stdout === "true";

  if (shaFlagProvided && (!rawSha || !String(rawSha).trim())) {
    throw new CliError(
      "--sha was provided with an empty value. Pass a valid commit SHA/ref or omit --sha to use HEAD.",
      64
    );
  }

  if (rawSha === undefined || rawSha === null) {
    if (!isGitRepo) {
      throw new CliError(
        "Not inside a Git worktree; pass a full 40-character --sha explicitly.",
        64
      );
    }
    const head = runGit(["rev-parse", "--verify", "HEAD^{commit}"], cwd);
    if (head.status !== 0 || !/^[0-9a-f]{40}$/i.test(head.stdout)) {
      throw new CliError(
        `Unable to resolve HEAD commit SHA: ${head.stderr || "no commits yet"}`,
        2
      );
    }
    return head.stdout.toLowerCase();
  }

  const trimmed = String(rawSha).trim();
  if (!trimmed) {
    throw new CliError(
      "--sha cannot be empty. Pass a valid commit SHA/ref or omit --sha to use HEAD.",
      64
    );
  }

  if (isGitRepo) {
    const resolved = runGit(
      ["rev-parse", "--verify", `${trimmed}^{commit}`],
      cwd
    );
    if (resolved.status !== 0 || !/^[0-9a-f]{40}$/i.test(resolved.stdout)) {
      throw new CliError(
        `Unable to resolve Git commit "${rawSha}": ${resolved.stderr || "unknown commit"}`,
        2
      );
    }
    return resolved.stdout.toLowerCase();
  }

  if (!/^[0-9a-f]{40}$/i.test(trimmed)) {
    throw new CliError(
      `Outside Git, --sha must be a full 40-character hexadecimal commit SHA (got "${rawSha}").`,
      64
    );
  }
  return trimmed.toLowerCase();
}

function resolveReviewAuthor(explicitAuthor, paths, cwd) {
  if (explicitAuthor) {
    return sanitizeId(explicitAuthor, "--author");
  }
  const branchRes = runGit(["rev-parse", "--abbrev-ref", "HEAD"], cwd);
  const branch =
    branchRes.status === 0 && branchRes.stdout && branchRes.stdout !== "HEAD"
      ? branchRes.stdout
      : null;
  if (branch && fs.existsSync(paths.claimsDir)) {
    const { active } = readActiveClaims(paths);
    const matchingAgents = Array.from(
      new Set(
        active
          .filter((item) => item.claim.branch === branch)
          .map((item) => item.claim.agent)
      )
    );
    if (matchingAgents.length === 1) {
      return matchingAgents[0];
    }
  }
  throw new CliError(
    `Cannot unambiguously infer commit author${branch ? ` for branch "${branch}"` : ""}. Pass --author <agent-id> explicitly (or hold a unique active claim on this branch).`,
    64
  );
}

const VALID_REVIEW_VERDICTS = new Set(["approve", "request-changes"]);

function validateReviewEvent(ev, contextLabel = "review entry") {
  if (!ev || typeof ev !== "object" || Array.isArray(ev)) {
    throw new CliError(
      `Invalid ${contextLabel} in reviews.jsonl (expected object, failing closed).`,
      4
    );
  }
  for (const field of ["author", "reviewer", "commitSha", "verdict"]) {
    if (
      typeof ev[field] !== "string" ||
      !ev[field].trim() ||
      ev[field] !== ev[field].trim()
    ) {
      throw new CliError(
        `Invalid ${contextLabel} in reviews.jsonl: missing, non-string, or untrimmed "${field}" (failing closed).`,
        4
      );
    }
  }
  if (!/^[0-9a-f]{40}$/i.test(ev.commitSha)) {
    throw new CliError(
      `Invalid ${contextLabel} in reviews.jsonl: malformed commitSha "${ev.commitSha}" (failing closed).`,
      4
    );
  }
  if (!VALID_REVIEW_VERDICTS.has(ev.verdict)) {
    throw new CliError(
      `Invalid ${contextLabel} in reviews.jsonl: unknown verdict "${ev.verdict}" (failing closed).`,
      4
    );
  }
  const hasReportFile = ev.reportFile !== undefined;
  const hasReportSha = ev.reportSha256 !== undefined;
  if (hasReportFile !== hasReportSha) {
    throw new CliError(
      `Invalid ${contextLabel} in reviews.jsonl: reportFile and reportSha256 must both be present or both omitted (failing closed).`,
      4
    );
  }
  if (
    hasReportFile &&
    (typeof ev.reportFile !== "string" ||
      !/^reviews\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}\.md$/.test(ev.reportFile))
  ) {
    throw new CliError(
      `Invalid ${contextLabel} in reviews.jsonl: unsafe reportFile "${ev.reportFile}" (failing closed).`,
      4
    );
  }
  if (
    hasReportSha &&
    (typeof ev.reportSha256 !== "string" || !/^[0-9a-f]{64}$/i.test(ev.reportSha256))
  ) {
    throw new CliError(
      `Invalid ${contextLabel} in reviews.jsonl: malformed reportSha256 (failing closed).`,
      4
    );
  }
  return ev;
}

function readReviewsStrict(filePath) {
  const items = readJsonLinesStrict(filePath);
  for (let i = 0; i < items.length; i++) {
    validateReviewEvent(items[i], `entry #${i + 1}`);
  }
  return items;
}

function evaluateReviews(events, targetSha, author) {
  const normSha = String(targetSha || "").toLowerCase();
  const normAuthor = String(author || "").toLowerCase();
  const latestAnyReviewerOnSha = new Map();
  const latestMatchingAuthorOnSha = new Map();
  let lastApprovedSha = null;

  for (let i = 0; i < events.length; i++) {
    const ev = validateReviewEvent(events[i], `entry #${i + 1}`);
    const evReviewer = ev.reviewer.toLowerCase();
    const evAuthor = ev.author.toLowerCase();
    const evSha = ev.commitSha.toLowerCase();

    // Always ignore recorded self-reviews regardless of who runs check
    if (evReviewer === evAuthor) continue;

    if (evSha === normSha) {
      // Track latest non-self verdict per reviewer across the commit SHA so
      // changing --author to a blocking reviewer can never hide CHANGES_REQUESTED
      latestAnyReviewerOnSha.set(evReviewer, ev);
      // Only approvals whose recorded author matches the checked author AND
      // whose reviewer is not the checked author can approve this gate
      if (evAuthor === normAuthor && evReviewer !== normAuthor) {
        latestMatchingAuthorOnSha.set(evReviewer, ev);
      }
    } else if (
      ev.verdict === "approve" &&
      evAuthor === normAuthor &&
      evReviewer !== normAuthor
    ) {
      lastApprovedSha = evSha;
    }
  }

  const allOnSha = Array.from(latestAnyReviewerOnSha.values());
  const blocking = allOnSha.filter((e) => e.verdict === "request-changes");
  const approving = Array.from(latestMatchingAuthorOnSha.values()).filter(
    (e) => e.verdict === "approve"
  );

  if (blocking.length > 0) {
    return {
      passed: false,
      status: "CHANGES_REQUESTED",
      targetSha: normSha,
      author,
      approvingReviewers: approving.map((e) => e.reviewer),
      blockingReviewers: blocking.map((e) => e.reviewer),
      lastApprovedSha,
      reviews: allOnSha,
    };
  }
  if (approving.length > 0) {
    return {
      passed: true,
      status: "APPROVED",
      targetSha: normSha,
      author,
      approvingReviewers: approving.map((e) => e.reviewer),
      blockingReviewers: [],
      lastApprovedSha: normSha,
      reviews: allOnSha,
    };
  }
  if (lastApprovedSha) {
    return {
      passed: false,
      status: "STALE_REVIEW",
      targetSha: normSha,
      author,
      approvingReviewers: [],
      blockingReviewers: [],
      lastApprovedSha,
      reviews: allOnSha,
    };
  }
  return {
    passed: false,
    status: "REVIEW_REQUIRED",
    targetSha: normSha,
    author,
    approvingReviewers: [],
    blockingReviewers: [],
    lastApprovedSha: null,
    reviews: allOnSha,
  };
}

// A headless review may finish after a human or another session has already
// reviewed this SHA. Check and append under the same board transaction.
function recordReview(stateDir, cwd, { reviewer, model, verdict, summary, bodyText = null, commitSha, explicitAuthor }, poolAliases = null) {
  return withTxnLock(stateDir, (paths) => {
    const reviews = readReviewsStrict(paths.reviewsLog);
    const author = resolveReviewAuthor(explicitAuthor, paths, cwd);
    if (reviewer.toLowerCase() === author.toLowerCase()) {
      throw new CliError(
        `SELF_REVIEW_FORBIDDEN: Reviewer "${reviewer}" cannot review own work (author="${author}"). Request a peer model/agent review instead.`,
        4
      );
    }
    if (poolAliases && reviews.some(r => r.commitSha.toLowerCase() === commitSha.toLowerCase()
      && r.author.toLowerCase() === author.toLowerCase()
      && poolAliases.some(alias => r.reviewer.toLowerCase() === alias.toLowerCase()))) return null;
    const reviewId = crypto.randomUUID();
    const ts = nowIso();
    const summaryLarge = Buffer.byteLength(summary, "utf8") > LARGE_INLINE_BYTES;
    let reportFile = null;
    let reportSha256 = null;
    let storedSummary = summary;
    if (bodyText || summaryLarge) {
      assertSafeArtifactDir(stateDir, "reviews");
      reportFile = `reviews/${reviewId}.md`;
      const fullBody =
        bodyText && summaryLarge
          ? `## Summary\n\n${summary.trimEnd()}\n\n## Details\n\n${bodyText.trimEnd()}`
          : (bodyText || summary).trimEnd();
      const reportContent = [
        `# Review ${reviewId}`,
        "",
        `- **Commit:** \`${commitSha}\``,
        `- **Author:** ${author}`,
        `- **Reviewer:** ${reviewer}${model ? ` (${model})` : ""}`,
        `- **Verdict:** ${verdict}`,
        `- **Recorded:** ${ts}`,
        "",
        fullBody,
        "",
      ].join("\n");
      const absReport = path.join(paths.reviewsDir, `${reviewId}.md`);
      atomicWriteFile(absReport, reportContent);
      try {
        fs.chmodSync(absReport, 0o600);
      } catch {
        // ignore on Windows
      }
      reportSha256 = sha256Hex(reportContent);
      if (summaryLarge) {
        storedSummary = `${truncateUtf8OneLine(summary, 240)} [full review: ${reportFile}]`;
      }
    }
    const rec = {
      schemaVersion: 1, reviewId, ts,
      commitSha, author, reviewer, model, verdict, summary: storedSummary,
      ...(reportFile ? { reportFile, reportSha256 } : {}),
      ...(poolAliases ? { source: "review-pool" } : {}),
    };
    validateReviewEvent(rec);
    appendJsonLineAtomic(paths.reviewsLog, rec);
    logEvent(paths, "review_recorded", {
      reviewId: rec.reviewId, commitSha, author, reviewer, model, verdict,
      ...(reportFile ? { reportFile } : {}),
      ...(poolAliases ? { source: "review-pool" } : {}),
    });
    return rec;
  });
}

function cmdReview(subcmd, flags) {
  const cwd = getStringFlag(flags, "cwd")
    ? path.resolve(getStringFlag(flags, "cwd"))
    : process.cwd();
  const stateDir = resolveStateDir({
    stateDir: getStringFlag(flags, "state-dir"),
    cwd,
  });
  const asJson = parseBool(flags.json, false);

  if (subcmd === "record") {
    const reviewer = sanitizeId(
      getStringFlag(flags, "agent") || getStringFlag(flags, "reviewer"),
      "--agent"
    );
    const model = getStringFlag(flags, "model", "") || null;
    const verdict = getStringFlag(flags, "verdict", "").toLowerCase();
    const bodyFileFlag = getStringFlag(flags, "body-file", "");
    const bodyText = bodyFileFlag
      ? readExternalBodyFile(bodyFileFlag, cwd, stateDir, "--body-file")
      : null;
    const rawSummary = getStringFlag(flags, "summary", "").trim();
    const firstBodyLine = bodyText
      ? bodyText
          .split("\n")
          .map((l) => l.replace(/^#+\s*/, "").trim())
          .find(Boolean) || ""
      : "";
    const summary = rawSummary || truncateUtf8OneLine(firstBodyLine, 200);
    if (!["approve", "request-changes"].includes(verdict)) {
      throw new CliError(
        `review record requires --verdict approve or --verdict request-changes.`,
        64
      );
    }
    if (!summary) {
      throw new CliError(`review record requires --summary "<notes>" (or --body-file <path>).`, 64);
    }
    const hasShaFlag = Object.prototype.hasOwnProperty.call(flags, "sha");
    const commitSha = resolveCommitSha(
      getStringFlag(flags, "sha"),
      cwd,
      hasShaFlag
    );
    const explicitAuthor = getStringFlag(flags, "author");

    const entry = recordReview(stateDir, cwd, {
      reviewer, model, verdict, summary, bodyText, commitSha, explicitAuthor,
    });
    const emitted = entry.reportFile
      ? { ...entry, reportPath: path.join(stateDir, entry.reportFile) }
      : entry;

    emit(emitted, asJson, [
      `Recorded ${entry.verdict.toUpperCase()} review [${entry.reviewId.slice(0, 8)}] by ${entry.reviewer}${entry.model ? ` (${entry.model})` : ""} on ${entry.commitSha.slice(0, 8)} (author=${entry.author})`,
      `  summary: ${entry.summary}`,
      ...(emitted.reportPath ? [`  report:  ${emitted.reportPath}`] : []),
    ]);
    return;
  }

  if (subcmd === "check") {
    const hasShaFlag = Object.prototype.hasOwnProperty.call(flags, "sha");
    const commitSha = resolveCommitSha(
      getStringFlag(flags, "sha"),
      cwd,
      hasShaFlag
    );
    const explicitAuthor = getStringFlag(flags, "author");
    const paths = getPaths(stateDir);
    const author = resolveReviewAuthor(explicitAuthor, paths, cwd);
    const events = readReviewsStrict(paths.reviewsLog);
    const result = evaluateReviews(events, commitSha, author);
    const verifiedReviews = result.reviews.map((r) => {
      if (!r.reportFile) return r;
      const verified = readVerifiedStateArtifact(
        stateDir,
        r.reportFile,
        r.reportSha256,
        "reviews"
      );
      return { ...r, reportPath: verified.absPath };
    });

    const statusRes = runGit(["status", "--porcelain"], cwd);
    const dirty =
      statusRes.status === 0 && Boolean(statusRes.stdout.trim().length > 0);
    const output = { ...result, reviews: verifiedReviews, dirty };

    const lines = [
      `Peer review gate for ${output.targetSha.slice(0, 8)} (author=${output.author}): ${output.status}`,
    ];
    if (dirty) {
      lines.push(
        `  WARNING: Working tree has uncommitted changes; commit and re-review before pushing.`
      );
    }
    if (output.status === "APPROVED") {
      lines.push(
        `  Approved by: ${output.approvingReviewers.join(", ")}`
      );
    } else if (output.status === "CHANGES_REQUESTED") {
      lines.push(
        `  Blocking reviewer(s): ${output.blockingReviewers.join(", ")}`
      );
    } else if (output.status === "STALE_REVIEW") {
      lines.push(
        `  Prior approval was for ${output.lastApprovedSha.slice(0, 8)}, but target is ${output.targetSha.slice(0, 8)}. Request an incremental peer review on the new diff.`
      );
    } else {
      lines.push(
        `  No peer review found for ${output.targetSha.slice(0, 8)}. Request a peer review before pushing or merging.`
      );
    }
    for (const r of verifiedReviews) {
      if (r.reportPath) {
        lines.push(`  Report (${r.reviewer}, ${r.verdict}): ${r.reportPath}`);
      }
    }

    emit(output, asJson, lines);
    if (!output.passed) {
      process.exitCode = 5;
    }
    return;
  }

  if (subcmd === "list" || !subcmd) {
    const paths = getPaths(stateDir);
    const hasShaFlag = Object.prototype.hasOwnProperty.call(flags, "sha");
    const filterSha = hasShaFlag
      ? resolveCommitSha(getStringFlag(flags, "sha"), cwd, true)
      : null;
    const headRes = runGit(["rev-parse", "--verify", "HEAD^{commit}"], cwd);
    const currentHead =
      headRes.status === 0 ? headRes.stdout.toLowerCase() : null;
    const all = readReviewsStrict(paths.reviewsLog);
    const filtered = (filterSha
      ? all.filter((r) => (r.commitSha || "").toLowerCase() === filterSha)
      : all
    ).map((r) => {
      const verified = r.reportFile
        ? readVerifiedStateArtifact(stateDir, r.reportFile, r.reportSha256, "reviews")
        : null;
      return {
        ...r,
        ...(verified ? { reportPath: verified.absPath } : {}),
        staleSha: Boolean(
          r.commitSha && currentHead && r.commitSha.toLowerCase() !== currentHead
        ),
      };
    });

    emit(
      { currentHead, reviews: filtered },
      asJson,
      filtered.length === 0
        ? ["No reviews recorded."]
        : filtered.map(
            (r) =>
              `  [${r.verdict.toUpperCase()}] ${r.commitSha.slice(0, 8)}${r.staleSha ? " (STALE)" : ""} by ${r.reviewer}${r.model ? `/${r.model}` : ""} (author=${r.author}): ${r.summary}${r.reportPath ? ` (report: ${r.reportPath})` : ""}`
          )
    );
    return;
  }

  throw new CliError(
    `Unknown review subcommand "${subcmd}". Use: record, check, list.`,
    64
  );
}

function readDebateBodyFile(filePath, cwd, stateDir) {
  const resolved = path.isAbsolute(filePath)
    ? filePath
    : path.resolve(cwd || process.cwd(), filePath);
  assertExternalInputPath(resolved, stateDir, "proposal file", CliError);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (err) {
    throw new CliError(`Cannot read proposal file "${filePath}": ${err.message}`, 64);
  }
  if (!stat.isFile() || stat.size > 512 * 1024) {
    throw new CliError(`Invalid proposal file "${filePath}" (must be a regular file <= 512 KiB).`, 64);
  }
  const raw = fs.readFileSync(resolved, "utf8");
  if (raw.includes("\x00") || !raw.trim()) {
    throw new CliError(`Invalid proposal file "${filePath}" (empty or binary).`, 64);
  }
  const text = raw.replace(/\r\n/g, "\n");
  const firstLine =
    text
      .split("\n")
      .map((l) => l.replace(/^#+\s*/, "").trim())
      .find(Boolean) || "";
  return { text, firstLine: firstLine.slice(0, 220) };
}

function cmdDebate(subcmd, flags) {
  const cwd = getStringFlag(flags, "cwd")
    ? path.resolve(getStringFlag(flags, "cwd"))
    : process.cwd();
  const stateDir = resolveStateDir({
    stateDir: getStringFlag(flags, "state-dir"),
    cwd,
  });
  const asJson = parseBool(flags.json, false);

  if (subcmd === "render") {
    const res = withTxnLock(stateDir, (paths, _cfg, assertLeaseHeld) => {
      const topics = replayDebates(readJsonLines(paths.debatesLog));
      syncDecisionsFile(paths, topics, null, assertLeaseHeld);
      return { decisionsMd: paths.decisionsMd, topicCount: topics.size };
    });
    emit(res, asJson, [
      `Rendered ${res.topicCount} topic(s) to ${res.decisionsMd}`,
    ]);
    return;
  }

  if (subcmd === "open") {
    const topicId = sanitizeId(getStringFlag(flags, "topic"), "--topic");
    const agent = sanitizeId(getStringFlag(flags, "agent"), "--agent");
    const summary = getStringFlag(flags, "summary", "");
    const proposalFlag = getStringFlag(flags, "proposal", "");
    const bodyFile =
      getStringFlag(flags, "body-file", "") ||
      getStringFlag(flags, "proposal-file", "");
    const bodyInput = bodyFile ? readDebateBodyFile(bodyFile, cwd, stateDir) : null;
    const proposal = proposalFlag || (bodyInput ? bodyInput.firstLine : "");
    const evidence = getStringFlag(flags, "evidence", "");
    const tier = getStringFlag(flags, "tier", "minimal").toLowerCase();
    const reversible = parseBool(flags.reversible, true);
    const newEvidence = getStringFlag(flags, "new-evidence", "");
    const ttlOverride = flags.ttl
      ? parsePositiveNumber(getStringFlag(flags, "ttl"), "--ttl")
      : null;

    if (!summary || !proposal) {
      throw new CliError(
        "debate open requires --topic, --agent, --summary, and --proposal (or --body-file).",
        64
      );
    }
    if (!VALID_TIERS.has(tier)) {
      throw new CliError(
        `Invalid --tier "${tier}". Allowed: contract, test, scope, minimal.`,
        64
      );
    }

    const topic = withTxnLock(stateDir, (paths, cfg, assertLeaseHeld) => {
      const events = readJsonLines(paths.debatesLog);
      const topics = replayDebates(events);
      const existing = topics.get(topicId);

      if (existing?.status === "NEEDS_HUMAN") throw new CliError("NEEDS_HUMAN: record the human decision before reopening.", 2);
      if (existing && existing.status === "OPEN") {
        throw new CliError(
          `Topic "${topicId}" is already OPEN (round ${existing.round}/${existing.maxRounds}). Use "debate reply" instead.`,
          4
        );
      }
      if (existing && existing.status === "RESOLVED" && !newEvidence) {
        throw new CliError(
          `Topic "${topicId}" is RESOLVED and frozen (anti-recursion rule). Pass --new-evidence "<concrete failure>" only if objective new evidence invalidates it.`,
          4
        );
      }

      const nextRev = (existing ? existing.revision : 0) + 1;
      let bodyRelPath = null;
      if (bodyInput) {
        bodyRelPath = path.posix.join("debates", topicId, `rev-${nextRev}-r1.md`);
        atomicWriteFile(path.join(stateDir, bodyRelPath), bodyInput.text, assertLeaseHeld);
      }

      const ev = {
        ts: nowIso(),
        action: "open",
        topicId,
        agent,
        summary,
        proposal,
        bodyRelPath,
        evidence,
        tier,
        reversible,
        newEvidence: newEvidence || null,
        maxRounds: cfg.maxDebateRounds || DEFAULT_CONFIG.maxDebateRounds,
        ttlSec: ttlOverride || cfg.debateTtlSec || DEFAULT_CONFIG.debateTtlSec,
      };
      appendJsonLineAtomic(paths.debatesLog, ev, assertLeaseHeld);
      const updatedTopics = replayDebates([...events, ev]);
      syncDecisionsFile(paths, updatedTopics, null, assertLeaseHeld);
      logEvent(paths, "debate_opened", { topicId, agent, tier, reversible });
      return updatedTopics.get(topicId);
    });

    emit(topic, asJson, [
      `Opened debate "${topic.topicId}" (rev ${topic.revision}, R1/${topic.maxRounds}) by ${agent}`,
      `  decisions.md updated at ${getPaths(stateDir).decisionsMd}`,
    ]);
    return;
  }

  if (subcmd === "reply") {
    const topicId = sanitizeId(getStringFlag(flags, "topic"), "--topic");
    const agent = sanitizeId(getStringFlag(flags, "agent"), "--agent");
    const stance = getStringFlag(flags, "stance", "").toLowerCase();
    const proposalFlag = getStringFlag(flags, "proposal", "");
    const bodyFile =
      getStringFlag(flags, "body-file", "") ||
      getStringFlag(flags, "proposal-file", "");
    const evidence = getStringFlag(flags, "evidence", "");
    const tier = getStringFlag(flags, "tier", "minimal").toLowerCase();

    if (!["agree", "counter"].includes(stance)) {
      throw new CliError(
        `debate reply requires --stance agree or --stance counter.`,
        64
      );
    }
    if (stance === "agree" && (proposalFlag || bodyFile)) {
      throw new CliError(
        `debate reply --stance agree cannot include --proposal or --body-file (cannot inject a new proposal under consensus). Use --evidence for an agreement note, or --stance counter for a counter-proposal.`,
        64
      );
    }
    const bodyInput = bodyFile ? readDebateBodyFile(bodyFile, cwd, stateDir) : null;
    const proposal = proposalFlag || (bodyInput ? bodyInput.firstLine : "");
    if (stance === "counter" && !proposal) {
      throw new CliError(
        `debate reply --stance counter requires --proposal "<text>" or --body-file <path>.`,
        64
      );
    }
    if (!VALID_TIERS.has(tier)) {
      throw new CliError(
        `Invalid --tier "${tier}". Allowed: contract, test, scope, minimal.`,
        64
      );
    }

    const topic = withTxnLock(stateDir, (paths, _cfg, assertLeaseHeld) => {
      const events = readJsonLines(paths.debatesLog);
      const topics = replayDebates(events);
      const existing = topics.get(topicId);

      if (!existing) {
        throw new CliError(`Topic "${topicId}" does not exist.`, 4);
      }
      if (existing.status === "NEEDS_HUMAN" || (_cfg.team && existing.status === "OPEN" && existing.round > 1)) {
        throw new CliError("NEEDS_HUMAN: this disagreement awaits a human decision.", 2);
      }
      if (existing.status !== "OPEN") {
        throw new CliError(
          `Topic "${topicId}" is already closed (${existing.status}).`,
          4
        );
      }
      const lastEntry = existing.entries[existing.entries.length - 1];
      if (lastEntry && lastEntry.agent.toLowerCase() === agent.toLowerCase()) {
        throw new CliError(
          `Agent "${agent}" cannot reply to its own last entry on "${topicId}" (prevents self-recursion).`,
          4
        );
      }
      if (stance === "counter" && existing.round >= existing.maxRounds) {
        throw new CliError(
          `MAX_ROUNDS_EXCEEDED: Topic "${topicId}" already reached round ${existing.round}/${existing.maxRounds}. No Round ${existing.round + 1} allowed — run "coop debate resolve --topic ${topicId}" or agree.`,
          4
        );
      }

      let bodyRelPath = null;
      if (bodyInput) {
        bodyRelPath = path.posix.join(
          "debates",
          topicId,
          `rev-${existing.revision}-r${existing.round + 1}.md`
        );
        atomicWriteFile(path.join(stateDir, bodyRelPath), bodyInput.text, assertLeaseHeld);
      }

      const ev = {
        ts: nowIso(),
        action: "reply",
        ...(_cfg.team && stance === "counter" ? { needsHuman: true } : {}),
        topicId,
        agent,
        stance,
        proposal,
        bodyRelPath,
        evidence,
        tier,
      };
      appendJsonLineAtomic(paths.debatesLog, ev, assertLeaseHeld);
      const updatedTopics = replayDebates([...events, ev]);
      syncDecisionsFile(paths, updatedTopics, null, assertLeaseHeld);
      logEvent(paths, "debate_replied", { topicId, agent, stance });
      if (ev.needsHuman) announce(paths, assertLeaseHeld, agent, `NEEDS_HUMAN disagreement on ${topicId}. Pause and ask the human.`);
      return updatedTopics.get(topicId);
    });

    emit(topic, asJson, [
      `Recorded "${stance}" on "${topic.topicId}" by ${agent} -> status=${topic.status}, round=${topic.round}/${topic.maxRounds}`,
    ]);
    return;
  }

  if (subcmd === "resolve") {
    const topicId = sanitizeId(getStringFlag(flags, "topic"), "--topic");
    const agent = sanitizeId(getStringFlag(flags, "agent"), "--agent");
    const scopeOwner = getStringFlag(flags, "scope-owner")
      ? sanitizeId(getStringFlag(flags, "scope-owner"), "--scope-owner")
      : null;
    const explicitDecision = getStringFlag(flags, "decision", "");
    const explicitRationale = getStringFlag(flags, "rationale", "");

    const topic = withTxnLock(stateDir, (paths, _cfg, assertLeaseHeld) => {
      const events = readJsonLines(paths.debatesLog);
      const topics = replayDebates(events);
      const existing = topics.get(topicId);
      if (!existing) {
        throw new CliError(`Topic "${topicId}" does not exist.`, 4);
      }
      if (!["OPEN", "NEEDS_HUMAN"].includes(existing.status)) {
        throw new CliError(
          `Topic "${topicId}" is already closed (${existing.status}).`,
          4
        );
      }

      const human = getStringFlag(flags, "human-approved", "").trim();
      const manual = existing.status === "NEEDS_HUMAN" || _cfg.team;
      if (manual && (!human || /^(?:true|false)$/i.test(human))) {
        throw new CliError("NEEDS_HUMAN: record only an explicit human decision via --human-approved <decision>.", 2);
      }
      const evaluated = manual ? { status: "RESOLVED", mode: "human", winnerAgent: null,
        decision: human, rationale: "Human decision recorded by " + agent } : evaluateTieBreaker(existing, scopeOwner);
      const ev = {
        ts: nowIso(),
        action: "resolve",
        topicId,
        agent,
        status: !manual && explicitDecision ? "RESOLVED" : evaluated.status,
        mode: !manual && explicitDecision ? "explicit-resolution" : evaluated.mode,
        winnerAgent: evaluated.winnerAgent,
        decision: manual ? human : explicitDecision || evaluated.decision,
        rationale: explicitRationale || evaluated.rationale,
      };
      appendJsonLineAtomic(paths.debatesLog, ev, assertLeaseHeld);
      const updatedTopics = replayDebates([...events, ev]);
      syncDecisionsFile(paths, updatedTopics, null, assertLeaseHeld);
      logEvent(paths, "debate_resolved", {
        topicId,
        status: ev.status,
        mode: ev.mode,
        winnerAgent: ev.winnerAgent,
      });
      if (manual) announce(paths, assertLeaseHeld, agent, `Human decision recorded for ${topicId}. See decisions.md.`);
      return updatedTopics.get(topicId);
    });

    emit(topic, asJson, [
      `Closed "${topic.topicId}" -> ${topic.status} (${topic.resolution.mode})`,
      `  winner:    ${topic.resolution.winnerAgent || "-"}`,
      `  decision:  ${topic.resolution.decision}`,
      `  rationale: ${topic.resolution.rationale}`,
    ]);
    return;
  }

  if (subcmd === "timeout") {
    const topicId = sanitizeId(getStringFlag(flags, "topic"), "--topic");
    const agent = sanitizeId(getStringFlag(flags, "agent"), "--agent");
    const force = parseBool(flags.force, false);

    const topic = withTxnLock(stateDir, (paths, _cfg, assertLeaseHeld) => {
      const events = readJsonLines(paths.debatesLog);
      const topics = replayDebates(events);
      const existing = topics.get(topicId);
      if (!existing) {
        throw new CliError(`Topic "${topicId}" does not exist.`, 4);
      }
      if (existing.status === "NEEDS_HUMAN" || (_cfg.team && existing.status === "OPEN")) {
        throw new CliError("NEEDS_HUMAN: a timeout cannot settle a disagreement.", 2);
      }
      if (existing.status !== "OPEN") {
        throw new CliError(
          `Topic "${topicId}" is already closed (${existing.status}).`,
          4
        );
      }
      const elapsedSec = (Date.now() - existing.openedAtMs) / 1000;
      if (!force && elapsedSec < existing.ttlSec) {
        throw new CliError(
          `Topic "${topicId}" has not timed out yet (${Math.floor(elapsedSec)}s / ${existing.ttlSec}s).`,
          4
        );
      }
      const r1 = existing.entries[0];
      const hasStrongProof = r1 && (r1.tier === "contract" || r1.tier === "test");
      const canProceedProvisionally = existing.reversible && hasStrongProof;

      const ev = {
        ts: nowIso(),
        action: "timeout",
        topicId,
        agent,
        status: canProceedProvisionally
          ? "PROVISIONAL_TIMEOUT"
          : "UNRESOLVED_TIMEOUT",
        mode: canProceedProvisionally
          ? "provisional-reversible-with-proof"
          : "unresolved-timeout",
        winnerAgent: canProceedProvisionally ? r1.agent : null,
        decision: canProceedProvisionally
          ? `Provisional: ${r1.proposal}`
          : "Blocked pending peer/human input (irreversible or lacks test/contract proof).",
        rationale: `Peer did not reply within ${existing.ttlSec}s.`,
      };
      appendJsonLineAtomic(paths.debatesLog, ev, assertLeaseHeld);
      const updatedTopics = replayDebates([...events, ev]);
      syncDecisionsFile(paths, updatedTopics, null, assertLeaseHeld);
      logEvent(paths, "debate_timed_out", { topicId, status: ev.status });
      return updatedTopics.get(topicId);
    });

    emit(topic, asJson, [
      `Timed out "${topic.topicId}" -> ${topic.status}: ${topic.resolution.decision}`,
    ]);
    return;
  }

  throw new CliError(
    `Unknown debate subcommand "${subcmd}". Use: open, reply, resolve, timeout, render.`,
    64
  );
}

const cmdCouncil = createCouncilHandler({
  CliError,
  resolveStateDir,
  withTxnLock,
  atomicWriteFile,
  appendJsonLinesAtomic,
  readJsonLinesStrict,
  sanitizeId,
  nowIso,
  parseBool,
  parsePositiveNumber,
  getStringFlag,
  getListFlag,
  emit,
  logEvent,
  syncAllDecisionDocs,
});

const cmdSummon = createSummonHandler({
  CliError,
  resolveStateDir,
  ensureStateLayout,
  loadConfig,
  atomicWriteFile,
  readJsonLinesStrict,
  sanitizeId,
  sanitizeCommandLabel,
  parseBool,
  parsePositiveNumber,
  getStringFlag,
  emit,
  logEvent,
  resolveCommitSha,
  resolveWindowsExecutable,
  quoteForCmdExe,
});

function printHelp() {
  process.stdout.write(`agent-coop CLI (v1.2) — cross-LLM workspace coordination

Usage:
  node coop.mjs <command> [options]

Commands:
  init       Initialize shared state in <git-common-dir>/agent-coop/ (--team for shared work and human arbitration)
  batch      Build a local combined draft candidate (--agent <owner> --base <full-ref> --refs <full-ref>,<full-ref>)
  status     Show heavy slots, active claims, debates, and councils
  claim      Reserve repo-relative files/directories for an agent
  release    Release claims for an agent
  run        Run a command under the heavy-slot lock (-- <cmd> [args...] or --shell "<cmd>")
  preflight  Run git merge-tree conflict checks against target and peer branches
  handoff    Write/read/list versioned Context Capsules (SHA-pinned)
  deadend    Log/query shared negative memory (add|list) so peers skip proven dead ends
  review     SHA-pinned peer review gate (record|check|list) — blocks self-approval & stale SHAs
  debate     Anti-recursive 2-round code debate log -> decisions.md (open|reply|resolve|timeout|render)
  council    N-model blind-critique council & ad-hoc board -> board.md + decisions.md
             (open|critique|reveal|read|rebut|vote|resolve|list|board|render)
  summon     Safe opt-in CLI peer runner (dry-run by default; pass --execute to spawn via stdin)
  sync       Sync coordination metadata across computers via refs/coop/state
             (pull|push|sync|watch|status)

Global options:
  --state-dir <dir>   Override shared state directory (or set AGENT_COOP_DIR)
  --cwd <dir>         Override working directory
  --json              Emit machine-readable JSON output
`);
}

// ---------------------------------------------------------------------------
// Main Entrypoint
// ---------------------------------------------------------------------------

async function main() {
  const { positional, flags, passthrough } = parseArgs(process.argv);
  const cmd = positional[0];

  if (!cmd || cmd === "help" || parseBool(flags.help, false)) {
    printHelp();
    return;
  }

  switch (cmd) {
    case "init":
      cmdInit(flags);
      break;
    case "status":
      cmdStatus(flags);
      break;
    case "claim":
      cmdClaim(flags);
      break;
    case "release":
      cmdRelease(flags);
      break;
    case "batch":
      cmdBatch(flags);
      break;
    case "run":
      await cmdRun(flags, passthrough);
      break;
    case "preflight":
      cmdPreflight(flags);
      break;
    case "handoff":
      cmdHandoff(positional[1], flags);
      break;
    case "deadend":
      cmdDeadend(positional[1], flags);
      break;
    case "review":
      cmdReview(positional[1], flags);
      break;
    case "debate":
      cmdDebate(positional[1], flags);
      break;
    case "council":
      cmdCouncil(positional[1], flags, [...positional.slice(2), ...passthrough]);
      break;
    case "summon":
      await cmdSummon(flags, [...positional.slice(1), ...passthrough]);
      break;
    case "sync": {
      const syncScript = path.join(path.dirname(fileURLToPath(import.meta.url)), "coop-sync.mjs");
      const syncIdx = process.argv.indexOf("sync");
      const subArgs = syncIdx >= 0 ? process.argv.slice(syncIdx + 1) : [];
      const res = spawnSync(process.execPath, [syncScript, ...subArgs], { stdio: "inherit" });
      if (res.error) throw res.error;
      process.exitCode = res.status ?? 0;
      break;
    }
    default:
      throw new CliError(`Unknown command "${cmd}". Run with --help.`, 64);
  }
}

export {
  DEFAULT_CONFIG,
  atomicWriteJson,
  TIER_RANK,
  BUILTIN_ADAPTERS,
  resolveStateDir,
  sanitizeCommandLabel,
  normalizeClaimPath,
  pathsOverlap,
  txnLeaseFileName,
  tryReapStaleTxnLock,
  releaseTxnLockDir,
  withTxnLock,
  tryAcquireHeavySlot,
  heartbeatHeavySlot,
  releaseHeavySlot,
  replayDebates,
  evaluateTieBreaker,
  renderDecisionsMarkdown,
  replayCouncils,
  evaluateCouncilVotes,
  buildCouncilView,
  renderBoardMarkdown,
  renderCouncilsDecisionsSection,
  validateAdapter,
  resolveAdapter,
  buildAdapterArgv,
  buildSummonPrompt,
  evaluateReviews,
  validateReviewEvent,
  readReviewsStrict,
  recordReview,
  writeHandoffRecord,
  resolveCommitSha,
  parseArgs,
  parseBool,
};

function isDirectInvocation(metaUrl, argvPath) {
  if (!argvPath) return false;
  const target = fileURLToPath(metaUrl);
  try {
    return fs.realpathSync.native(argvPath) === fs.realpathSync.native(target);
  } catch {
    return path.resolve(argvPath) === path.resolve(target);
  }
}

const isMain = isDirectInvocation(import.meta.url, process.argv[1]);

if (isMain) {
  main().catch((err) => {
    const code = err instanceof CliError ? err.exitCode : 1;
    process.stderr.write(`[agent-coop] ERROR: ${err.message}\n`);
    process.exitCode = code;
  });
}
