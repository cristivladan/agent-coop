/**
 * agent-coop Council & Ad-Hoc Proposal Board (zero dependencies).
 *
 * Designed for N >= 3 model architecture/product/strategy RFCs where binary 2-round
 * tie-breakers (`coop debate`) are too rigid.
 *
 * Key guarantees:
 * 1. Cooperative protocol-enforced Blind Critique (`SEALED` until quorum or `reveal`):
 *    - Neither `council read`, `council list`, `board.md`, `decisions.md`, nor `summon`
 *      exposes another peer's stance, summary, path, or body while critiques are sealed.
 *    - Generic file inputs (`--body-file`, `--revised-file`, `--prompt-file`, `--out-file`)
 *      reject internal `<stateDir>/councils/` paths (normalizing Windows `\\?\` prefixes &
 *      `realpathSync` symlinks/junctions).
 *    - Note: Local state assumes cooperative local participants; `--agent` is self-declared and
 *      `<stateDir>` is readable by OS users with directory access.
 * 2. Case-insensitive topic canonicalization + strict path-to-event binding + mandatory
 *    SHA-256 artifact integrity verification on every read.
 * 3. Strictly anti-recursive & vote-bound:
 *    - At most 1 critique per peer, 1 rebuttal by proposer (blocked once voting starts),
 *      1 vote per participant bound to exact `targetSha256` and `revision`.
 *    - `--revision <N>` and `--target-sha <sha256>` preconditions prevent stale critiques or
 *      votes from crossing revisions or approving an unseen revised proposal.
 *    - Roster voting quorum: when `--peers` is explicit, all listed peers must vote before
 *      `CONSENSUS` or `MAJORITY_WITH_DISSENT` (escaping early via `--force` records
 *      `absentPeers` and can NEVER declare `CONSENSUS`).
 *    - Frozen terminal states require `--new-evidence` to open `rev N + 1`; full prior
 *      revision history & multiline dissents are preserved in `board.md` and `decisions.md`.
 * 4. Strict fail-closed event & state-transition replay + pre-rename lease fencing + single
 *    atomic append for critique+auto-reveal.
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const MAX_BODY_BYTES = 512 * 1024; // 512 KiB per markdown artifact
const SHA256_RE = /^[0-9a-f]{64}$/;
const SAFE_ID_RE = /^[a-zA-Z0-9._-]+$/;

const VALID_STANCES = new Set(["support", "concern", "counter"]);
const VALID_REVEAL_REASONS = new Set([
  "quorum_met",
  "timeout_reveal",
  "manual_reveal_forced",
]);
const VALID_VERDICTS = new Set([
  "approve",
  "approve-with-caveat",
  "dissent",
  "needs-human",
]);
const VALID_RESOLVE_MODES = new Set([
  "auto",
  "consensus",
  "majority-with-dissent",
  "needs-human",
  "deferred",
]);
const VALID_CATEGORIES = new Set([
  "architecture",
  "product",
  "strategy",
  "ux",
  "security",
  "general",
]);
const VALID_RESOLUTION_MODES = new Set([
  "unanimous-consensus",
  "majority-with-dissent",
  "majority-with-absent-peers",
  "human-escalation",
  "deadlock-needs-human",
  "explicit-human-escalation",
  "deferred",
]);

const TERMINAL_STATUSES = new Set([
  "CONSENSUS",
  "MAJORITY_WITH_DISSENT",
  "NEEDS_HUMAN",
  "DEFERRED",
]);

function isTerminalCouncilStatus(status) {
  return TERMINAL_STATUSES.has(status);
}

function canonicalTopicKey(topicId) {
  return String(topicId || "").toLowerCase();
}

function sha256Text(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function firstMeaningfulLine(text, maxLen = 180) {
  const lines = String(text || "").split(/\r?\n/);
  for (const raw of lines) {
    const cleaned = raw.replace(/^#+\s*/, "").trim();
    if (cleaned) {
      return cleaned.length > maxLen
        ? `${cleaned.slice(0, maxLen - 1)}…`
        : cleaned;
    }
  }
  return "";
}

function stripWindowsExtendedPrefix(p) {
  let s = String(p || "");
  if (/^\\\\\?\\UNC\\/i.test(s)) {
    return "\\\\" + s.slice(8);
  }
  if (/^\\\\[?.]\\/.test(s)) {
    return s.slice(4);
  }
  return s;
}

function hasWindowsNtfsStream(rawPath) {
  if (process.platform !== "win32") return false;
  const stripped = stripWindowsExtendedPrefix(rawPath);
  // Allow only a drive-letter colon at index 1 (e.g. "C:\..."); any other colon is an NTFS ADS stream
  const colonIdx = stripped.indexOf(":", 2);
  return colonIdx !== -1;
}

function normalizePathForCompare(p) {
  const stripped = stripWindowsExtendedPrefix(p);
  const resolved = path.resolve(stripped);
  return process.platform === "win32" || process.platform === "darwin"
    ? resolved.toLowerCase()
    : resolved;
}

function nativeRealpath(p) {
  return typeof fs.realpathSync.native === "function"
    ? fs.realpathSync.native(p)
    : fs.realpathSync(p);
}

function safeRealpath(p) {
  const stripped = stripWindowsExtendedPrefix(p);
  const resolved = path.resolve(stripped);
  try {
    return stripWindowsExtendedPrefix(nativeRealpath(resolved));
  } catch {
    // Walk up ancestors so non-existent paths under a symlink/junction/8.3 short name still canonicalize!
    const missingSegments = [];
    let cursor = resolved;
    while (cursor && cursor !== path.dirname(cursor)) {
      if (fs.existsSync(cursor)) {
        try {
          const realAncestor = stripWindowsExtendedPrefix(
            nativeRealpath(cursor)
          );
          return path.join(realAncestor, ...missingSegments.reverse());
        } catch {
          return resolved;
        }
      }
      missingSegments.push(path.basename(cursor));
      cursor = path.dirname(cursor);
    }
    return resolved;
  }
}

function isPathInsideDir(targetPath, dirPath) {
  const realTarget = normalizePathForCompare(safeRealpath(targetPath));
  const realDir = normalizePathForCompare(safeRealpath(dirPath));
  return realTarget === realDir || realTarget.startsWith(realDir + path.sep);
}

function assertExternalInputPath(rawOrResolvedPath, stateDir, label, CliError) {
  if (!stateDir) return;
  const rawStr = String(rawOrResolvedPath || "");
  if (process.platform === "win32" && /^\\\\\.\\/.test(rawStr)) {
    throw new CliError(
      `INTERNAL_STATE_PATH_FORBIDDEN: Windows device paths are rejected for ${label}.`,
      64
    );
  }
  if (hasWindowsNtfsStream(rawStr)) {
    throw new CliError(
      `INTERNAL_STATE_PATH_FORBIDDEN: Windows NTFS alternate data stream paths are rejected for ${label}.`,
      64
    );
  }
  const councilsDir = path.join(stateDir, "councils");
  const councilsLog = path.join(stateDir, "councils.jsonl");
  if (
    isPathInsideDir(rawStr, councilsDir) ||
    normalizePathForCompare(safeRealpath(rawStr)) ===
      normalizePathForCompare(safeRealpath(councilsLog))
  ) {
    throw new CliError(
      `INTERNAL_STATE_PATH_FORBIDDEN: ${label} cannot reference internal council state paths under "${stateDir}".`,
      64
    );
  }
}

function assertNotInsideStateDir(rawOrResolvedPath, stateDir, label, CliError) {
  if (!stateDir) return;
  const rawStr = String(rawOrResolvedPath || "");
  if (process.platform === "win32" && /^\\\\\.\\/.test(rawStr)) {
    throw new CliError(
      `INTERNAL_STATE_PATH_FORBIDDEN: Windows device paths are rejected for ${label}.`,
      64
    );
  }
  if (hasWindowsNtfsStream(rawStr)) {
    throw new CliError(
      `INTERNAL_STATE_PATH_FORBIDDEN: Windows NTFS alternate data stream paths are rejected for ${label}.`,
      64
    );
  }
  if (isPathInsideDir(rawStr, stateDir)) {
    throw new CliError(
      `INTERNAL_STATE_PATH_FORBIDDEN: ${label} cannot write inside agent-coop state directory "${stateDir}".`,
      64
    );
  }
}

function assertSafeStorageWritePath(stateDir, relPath, CliError) {
  const realStateDir = safeRealpath(stateDir);
  const full = path.resolve(realStateDir, relPath);
  const rootReal = normalizePathForCompare(realStateDir);
  const rootPrefix = rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep;
  const fullLex = normalizePathForCompare(full);
  if (!fullLex.startsWith(rootPrefix)) {
    throw new CliError(
      `STORAGE_PATH_ESCAPE: Artifact path "${relPath}" escapes stateDir.`,
      4
    );
  }
  let cursor = path.dirname(full);
  while (cursor && cursor !== path.dirname(cursor)) {
    if (fs.existsSync(cursor)) {
      const realCursor = normalizePathForCompare(safeRealpath(cursor));
      if (realCursor !== rootReal && !realCursor.startsWith(rootPrefix)) {
        throw new CliError(
          `STORAGE_SYMLINK_ESCAPE: Artifact directory resolves outside stateDir.`,
          4
        );
      }
      break;
    }
    cursor = path.dirname(cursor);
  }
  if (fs.existsSync(full)) {
    const lstat = fs.lstatSync(full);
    if (lstat.isSymbolicLink() || !isPathInsideDir(full, realStateDir)) {
      throw new CliError(
        `STORAGE_SYMLINK_ESCAPE: Existing artifact path is a symlink or escapes stateDir.`,
        4
      );
    }
  }
  return full;
}

function expectedArtifactRelPath(kind, topicKey, revision, agent = null) {
  const revDir = path.posix.join("councils", topicKey, `rev-${revision}`);
  switch (kind) {
    case "proposal":
      return path.posix.join(revDir, "proposal.md");
    case "critique":
      return path.posix.join(revDir, "critiques", `${String(agent).toLowerCase()}.md`);
    case "rebuttal":
      return path.posix.join(revDir, "rebuttal.md");
    case "revised":
      return path.posix.join(revDir, "revised.md");
    case "vote":
      return path.posix.join(revDir, "votes", `${String(agent).toLowerCase()}.md`);
    case "resolution":
      return path.posix.join(revDir, "resolution.md");
    default:
      return null;
  }
}

function assertArtifactBinding(relPath, sha256, expectedRel, label, CliError) {
  if (relPath === null || relPath === undefined) {
    return;
  }
  if (typeof relPath !== "string" || relPath !== expectedRel) {
    throw new CliError(
      `Corrupted council log: ${label} artifact path "${relPath}" does not match expected "${expectedRel}" (failing closed).`,
      4
    );
  }
  if (typeof sha256 !== "string" || !SHA256_RE.test(sha256)) {
    throw new CliError(
      `Corrupted council log: ${label} artifact "${relPath}" is missing a valid SHA-256 digest (failing closed).`,
      4
    );
  }
}

function normalizeTextInput(raw, label, CliError) {
  if (typeof raw !== "string") {
    throw new CliError(`Invalid ${label}: expected UTF-8 text.`, 64);
  }
  if (raw.includes("\x00")) {
    throw new CliError(
      `Invalid ${label}: contains NUL byte (binary files are rejected).`,
      64
    );
  }
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.trim()) {
    throw new CliError(`Invalid ${label}: content cannot be empty.`, 64);
  }
  if (Buffer.byteLength(normalized, "utf8") > MAX_BODY_BYTES) {
    throw new CliError(
      `Invalid ${label}: exceeds maximum size of ${MAX_BODY_BYTES} bytes.`,
      64
    );
  }
  return normalized;
}

function readBodyInput({ inlineText, filePath, cwd, stateDir, label, CliError }) {
  if (filePath) {
    assertExternalInputPath(filePath, stateDir, label, CliError);
    const cleaned = stripWindowsExtendedPrefix(filePath);
    const resolved = path.isAbsolute(cleaned)
      ? cleaned
      : path.resolve(cwd || process.cwd(), cleaned);
    assertExternalInputPath(resolved, stateDir, label, CliError);
    let stat;
    try {
      stat = fs.statSync(resolved);
    } catch (err) {
      throw new CliError(
        `Cannot read ${label} file "${filePath}": ${err.message}`,
        64
      );
    }
    if (!stat.isFile()) {
      throw new CliError(
        `Path for ${label} is not a regular file: "${filePath}".`,
        64
      );
    }
    if (stat.size > MAX_BODY_BYTES) {
      throw new CliError(
        `File for ${label} exceeds maximum size of ${MAX_BODY_BYTES} bytes.`,
        64
      );
    }
    const raw = fs.readFileSync(resolved, "utf8");
    const text = normalizeTextInput(raw, label, CliError);
    return { text, sha256: sha256Text(text), sourceFile: resolved };
  }
  if (inlineText !== undefined && inlineText !== "") {
    const text = normalizeTextInput(inlineText, label, CliError);
    return { text, sha256: sha256Text(text), sourceFile: null };
  }
  return null;
}

function getCouncilPaths(stateDir) {
  return {
    councilsLog: path.join(stateDir, "councils.jsonl"),
    councilsDir: path.join(stateDir, "councils"),
    boardMd: path.join(stateDir, "board.md"),
  };
}

function resolveArtifactPath(stateDir, relPath) {
  if (!relPath || typeof relPath !== "string") return null;
  const realStateDir = safeRealpath(stateDir);
  const full = path.resolve(realStateDir, relPath);
  if (!isPathInsideDir(full, realStateDir)) {
    return null;
  }
  try {
    const lstat = fs.lstatSync(full);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      return null;
    }
  } catch {
    return null;
  }
  return full;
}

function readArtifactTextVerified(stateDir, relPath, expectedSha256, CliError) {
  if (!relPath) return null;
  if (typeof expectedSha256 !== "string" || !SHA256_RE.test(expectedSha256)) {
    throw new CliError(
      `ARTIFACT_INTEGRITY_ERROR: Missing or invalid SHA-256 digest for stored artifact "${relPath}".`,
      4
    );
  }
  const full = resolveArtifactPath(stateDir, relPath);
  if (!full) {
    throw new CliError(
      `ARTIFACT_INTEGRITY_ERROR: Stored council artifact "${relPath}" is missing, unreadable, or escapes stateDir.`,
      4
    );
  }
  const raw = fs.readFileSync(full, "utf8").replace(/\r\n/g, "\n");
  const actual = sha256Text(raw);
  if (actual !== expectedSha256) {
    throw new CliError(
      `ARTIFACT_INTEGRITY_ERROR: SHA-256 mismatch for "${relPath}" (expected ${expectedSha256.slice(0, 12)}, got ${actual.slice(0, 12)}).`,
      4
    );
  }
  return raw;
}

function assertNonEmptyString(val, field, ctx, CliError) {
  if (typeof val !== "string" || !val.trim()) {
    throw new CliError(
      `Invalid ${ctx} in councils.jsonl: missing or invalid "${field}" (failing closed).`,
      4
    );
  }
}

function assertRequiredSha256(val, field, ctx, CliError) {
  if (typeof val !== "string" || !SHA256_RE.test(val)) {
    throw new CliError(
      `Invalid ${ctx} in councils.jsonl: missing or malformed SHA-256 in "${field}" (failing closed).`,
      4
    );
  }
}

function assertOptionalSha256(val, field, ctx, CliError) {
  if (val === null || val === undefined) return;
  assertRequiredSha256(val, field, ctx, CliError);
}

function validateRecordArray(arr, field, ctx, CliError) {
  if (arr === undefined) return;
  if (!Array.isArray(arr)) {
    throw new CliError(
      `Invalid ${ctx} in councils.jsonl: "${field}" must be an array (failing closed).`,
      4
    );
  }
  for (let idx = 0; idx < arr.length; idx++) {
    const item = arr[idx];
    if (
      !item ||
      typeof item !== "object" ||
      Array.isArray(item) ||
      typeof item.agent !== "string" ||
      !item.agent.trim() ||
      typeof item.note !== "string"
    ) {
      throw new CliError(
        `Invalid ${ctx} in councils.jsonl: malformed entry #${idx + 1} in "${field}" (failing closed).`,
        4
      );
    }
  }
}

function assertValidIdentifier(val, field, ctx, CliError) {
  if (
    typeof val !== "string" ||
    !SAFE_ID_RE.test(val) ||
    val === "." ||
    val === ".."
  ) {
    throw new CliError(
      `Invalid ${ctx} in councils.jsonl: unsafe or malformed identifier in "${field}" (failing closed).`,
      4
    );
  }
}

function assertPairedArtifact(relPath, sha256, relField, shaField, ctx, CliError) {
  const hasRel = relPath !== null && relPath !== undefined;
  const hasSha = sha256 !== null && sha256 !== undefined;
  if (hasRel !== hasSha) {
    throw new CliError(
      `Invalid ${ctx} in councils.jsonl: "${relField}" and "${shaField}" must both be present or both null (failing closed).`,
      4
    );
  }
  if (hasRel) {
    assertRequiredSha256(sha256, shaField, ctx, CliError);
  }
}

function validateCouncilEvent(ev, contextLabel, CliError) {
  if (!ev || typeof ev !== "object" || Array.isArray(ev)) {
    throw new CliError(
      `Invalid ${contextLabel} in councils.jsonl (expected object, failing closed).`,
      4
    );
  }
  const validActions = new Set([
    "open",
    "critique",
    "reveal",
    "rebut",
    "vote",
    "resolve",
  ]);
  if (!validActions.has(ev.action)) {
    throw new CliError(
      `Invalid ${contextLabel} in councils.jsonl: unknown action "${ev.action}" (failing closed).`,
      4
    );
  }
  assertValidIdentifier(ev.topicId, "topicId", contextLabel, CliError);
  assertValidIdentifier(ev.agent, "agent", contextLabel, CliError);
  assertNonEmptyString(ev.ts, "ts", contextLabel, CliError);
  if (!Number.isFinite(Date.parse(ev.ts))) {
    throw new CliError(
      `Invalid ${contextLabel} in councils.jsonl: unparseable timestamp "${ev.ts}" (failing closed).`,
      4
    );
  }

  if (ev.action === "open") {
    assertNonEmptyString(ev.summary, "summary", contextLabel, CliError);
    assertNonEmptyString(ev.proposal, "proposal", contextLabel, CliError);
    if (!Number.isInteger(ev.quorum) || ev.quorum < 1) {
      throw new CliError(
        `Invalid ${contextLabel} in councils.jsonl: quorum must be an integer >= 1 (failing closed).`,
        4
      );
    }
    if (
      ev.ttlSec !== undefined &&
      (typeof ev.ttlSec !== "number" ||
        !Number.isFinite(ev.ttlSec) ||
        ev.ttlSec <= 0)
    ) {
      throw new CliError(
        `Invalid ${contextLabel} in councils.jsonl: ttlSec must be a finite positive number (failing closed).`,
        4
      );
    }
    if (ev.expectedPeers !== undefined) {
      if (!Array.isArray(ev.expectedPeers)) {
        throw new CliError(
          `Invalid ${contextLabel} in councils.jsonl: invalid expectedPeers (failing closed).`,
          4
        );
      }
      const seenLower = new Set();
      for (const p of ev.expectedPeers) {
        assertValidIdentifier(p, "expectedPeers[]", contextLabel, CliError);
        const low = p.toLowerCase();
        if (seenLower.has(low)) {
          throw new CliError(
            `Invalid ${contextLabel} in councils.jsonl: duplicate case-insensitive peer "${p}" in expectedPeers (failing closed).`,
            4
          );
        }
        seenLower.add(low);
      }
    }
    assertPairedArtifact(
      ev.bodyRelPath,
      ev.bodySha256,
      "bodyRelPath",
      "bodySha256",
      contextLabel,
      CliError
    );
  } else if (ev.action === "critique") {
    if (!VALID_STANCES.has(ev.stance)) {
      throw new CliError(
        `Invalid ${contextLabel} in councils.jsonl: unknown critique stance "${ev.stance}" (failing closed).`,
        4
      );
    }
    if (!ev.summary && !ev.bodyRelPath) {
      throw new CliError(
        `Invalid ${contextLabel} in councils.jsonl: critique missing summary and bodyRelPath (failing closed).`,
        4
      );
    }
    assertPairedArtifact(
      ev.bodyRelPath,
      ev.bodySha256,
      "bodyRelPath",
      "bodySha256",
      contextLabel,
      CliError
    );
  } else if (ev.action === "reveal") {
    if (!VALID_REVEAL_REASONS.has(ev.reason)) {
      throw new CliError(
        `Invalid ${contextLabel} in councils.jsonl: unknown reveal reason "${ev.reason}" (failing closed).`,
        4
      );
    }
  } else if (ev.action === "rebut") {
    if (!ev.summary && !ev.bodyRelPath) {
      throw new CliError(
        `Invalid ${contextLabel} in councils.jsonl: rebuttal missing summary and bodyRelPath (failing closed).`,
        4
      );
    }
    assertPairedArtifact(
      ev.bodyRelPath,
      ev.bodySha256,
      "bodyRelPath",
      "bodySha256",
      contextLabel,
      CliError
    );
    assertPairedArtifact(
      ev.revisedRelPath,
      ev.revisedSha256,
      "revisedRelPath",
      "revisedSha256",
      contextLabel,
      CliError
    );
    if (!ev.revisedRelPath && ev.revisedSummary !== null && ev.revisedSummary !== undefined) {
      throw new CliError(
        `Invalid ${contextLabel} in councils.jsonl: revisedSummary cannot be set without revisedRelPath and revisedSha256 (failing closed).`,
        4
      );
    }
    if (ev.revisedRelPath) {
      assertNonEmptyString(ev.revisedSummary, "revisedSummary", contextLabel, CliError);
    }
  } else if (ev.action === "vote") {
    if (!VALID_VERDICTS.has(ev.verdict)) {
      throw new CliError(
        `Invalid ${contextLabel} in councils.jsonl: unknown vote verdict "${ev.verdict}" (failing closed).`,
        4
      );
    }
    if (
      ["approve-with-caveat", "dissent", "needs-human"].includes(ev.verdict) &&
      (typeof ev.note !== "string" || !ev.note.trim()) &&
      !ev.bodyRelPath
    ) {
      throw new CliError(
        `Invalid ${contextLabel} in councils.jsonl: verdict "${ev.verdict}" missing rationale (failing closed).`,
        4
      );
    }
    assertRequiredSha256(
      ev.targetSha256,
      "targetSha256",
      contextLabel,
      CliError
    );
    if (ev.bodyRelPath) {
      assertRequiredSha256(ev.bodySha256, "bodySha256", contextLabel, CliError);
    } else {
      assertOptionalSha256(ev.bodySha256, "bodySha256", contextLabel, CliError);
    }
  } else if (ev.action === "resolve") {
    if (!TERMINAL_STATUSES.has(ev.status)) {
      throw new CliError(
        `Invalid ${contextLabel} in councils.jsonl: unknown terminal status "${ev.status}" (failing closed).`,
        4
      );
    }
    if (!VALID_RESOLUTION_MODES.has(ev.mode)) {
      throw new CliError(
        `Invalid ${contextLabel} in councils.jsonl: unknown resolution mode "${ev.mode}" (failing closed).`,
        4
      );
    }
    assertNonEmptyString(ev.decision, "decision", contextLabel, CliError);
    if (
      ev.forcedIncompleteRoster !== undefined &&
      typeof ev.forcedIncompleteRoster !== "boolean"
    ) {
      throw new CliError(
        `Invalid ${contextLabel} in councils.jsonl: forcedIncompleteRoster must be a strict boolean (failing closed).`,
        4
      );
    }
    assertPairedArtifact(
      ev.bodyRelPath,
      ev.bodySha256,
      "bodyRelPath",
      "bodySha256",
      contextLabel,
      CliError
    );
    validateRecordArray(
      ev.minorityDissents,
      "minorityDissents",
      contextLabel,
      CliError
    );
    validateRecordArray(ev.caveats, "caveats", contextLabel, CliError);
  }
  return ev;
}

function makeErrCtor(CliError) {
  return (
    CliError ||
    class FallbackCliError extends Error {
      constructor(m, code) {
        super(m);
        this.exitCode = code;
      }
    }
  );
}

function replayCouncils(events, CliError = null, stateDir = null) {
  const Err = makeErrCtor(CliError);
  const fail = (msg) => {
    throw new Err(msg, 4);
  };
  const topics = new Map();

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    const label = `entry #${i + 1}`;
    validateCouncilEvent(ev, label, Err);
    const key = canonicalTopicKey(ev.topicId);

    if (ev.action === "open") {
      const prev = topics.get(key);
      if (prev && !isTerminalCouncilStatus(prev.status)) {
        fail(
          `Corrupted council log at ${label}: duplicate open on active topic "${ev.topicId}" (failing closed).`
        );
      }
      if (prev && isTerminalCouncilStatus(prev.status) && !ev.newEvidence) {
        fail(
          `Corrupted council log at ${label}: reopened frozen topic "${ev.topicId}" without newEvidence (failing closed).`
        );
      }
      const nextRev = (prev ? prev.revision : 0) + 1;
      assertArtifactBinding(
        ev.bodyRelPath,
        ev.bodySha256,
        expectedArtifactRelPath("proposal", key, nextRev),
        "proposal",
        Err
      );
      if (stateDir && ev.bodyRelPath) {
        const verifiedText = readArtifactTextVerified(
          stateDir,
          ev.bodyRelPath,
          ev.bodySha256,
          Err
        );
        const derivedProposal = firstMeaningfulLine(verifiedText, 220);
        if (!derivedProposal || ev.proposal !== derivedProposal) {
          fail(
            `Corrupted council log at ${label}: proposal text does not match verified artifact "${ev.bodyRelPath}" (failing closed).`
          );
        }
      }
      const expectedPeers = Array.isArray(ev.expectedPeers)
        ? [...ev.expectedPeers]
        : [];
      if (
        expectedPeers.some(
          (p) => p.toLowerCase() === ev.agent.toLowerCase()
        )
      ) {
        fail(
          `Corrupted council log at ${label}: proposer listed in expectedPeers (failing closed).`
        );
      }
      if (expectedPeers.length > 0 && ev.quorum > expectedPeers.length) {
        fail(
          `Corrupted council log at ${label}: quorum exceeds expectedPeers (failing closed).`
        );
      }
      topics.set(key, {
        topicId: ev.topicId,
        topicKey: key,
        revision: nextRev,
        status: "OPEN",
        phase: "CRITIQUE",
        revealed: false,
        revealReason: null,
        revealedAt: null,
        revealedBy: null,
        proposer: ev.agent,
        model: ev.model || null,
        role: ev.role || null,
        category: ev.category || "general",
        summary: ev.summary || "",
        proposal: ev.proposal || "",
        bodyRelPath: ev.bodyRelPath || null,
        bodySha256: ev.bodySha256 || null,
        activeTargetSha256: ev.bodySha256 || sha256Text(ev.proposal || ""),
        activeTargetRelPath: ev.bodyRelPath || null,
        expectedPeers,
        quorum: Number(ev.quorum),
        reversible: ev.reversible !== false,
        ttlSec: Number(ev.ttlSec) || 600,
        openedAt: ev.ts,
        openedAtMs: Date.parse(ev.ts) || Date.now(),
        reopenEvidence: ev.newEvidence || null,
        critiques: [],
        rebuttal: null,
        votes: [],
        resolution: null,
        history: prev
          ? [
              ...(prev.history || []),
              {
                revision: prev.revision,
                status: prev.status,
                summary: prev.summary,
                proposal: prev.proposal,
                resolution: prev.resolution,
              },
            ]
          : [],
      });
    } else if (ev.action === "critique") {
      const t = topics.get(key);
      if (!t || isTerminalCouncilStatus(t.status) || t.revealed) {
        fail(
          `Corrupted council log at ${label}: illegal critique transition on "${ev.topicId}" (failing closed).`
        );
      }
      if (ev.agent.toLowerCase() === t.proposer.toLowerCase()) {
        fail(
          `Corrupted council log at ${label}: proposer self-critique on "${ev.topicId}" (failing closed).`
        );
      }
      if (
        t.expectedPeers.length > 0 &&
        !t.expectedPeers.some(
          (p) => p.toLowerCase() === ev.agent.toLowerCase()
        )
      ) {
        fail(
          `Corrupted council log at ${label}: critique from non-roster agent "${ev.agent}" (failing closed).`
        );
      }
      if (
        t.critiques.some((c) => c.agent.toLowerCase() === ev.agent.toLowerCase())
      ) {
        fail(
          `Corrupted council log at ${label}: duplicate critique from "${ev.agent}" (failing closed).`
        );
      }
      assertArtifactBinding(
        ev.bodyRelPath,
        ev.bodySha256,
        expectedArtifactRelPath("critique", key, t.revision, ev.agent),
        "critique",
        Err
      );
      t.critiques.push({
        agent: ev.agent,
        model: ev.model || null,
        stance: ev.stance,
        summary: ev.summary || "",
        bodyRelPath: ev.bodyRelPath || null,
        bodySha256: ev.bodySha256 || null,
        ts: ev.ts,
      });
    } else if (ev.action === "reveal") {
      const t = topics.get(key);
      if (!t || isTerminalCouncilStatus(t.status) || t.revealed) {
        fail(
          `Corrupted council log at ${label}: illegal reveal transition on "${ev.topicId}" (failing closed).`
        );
      }
      if (ev.reason === "quorum_met" && t.critiques.length < t.quorum) {
        fail(
          `Corrupted council log at ${label}: premature quorum_met reveal (${t.critiques.length}/${t.quorum}) (failing closed).`
        );
      }
      if (ev.reason === "timeout_reveal") {
        const elapsedMs = Date.parse(ev.ts) - t.openedAtMs;
        if (t.critiques.length === 0 || elapsedMs < t.ttlSec * 1000) {
          fail(
            `Corrupted council log at ${label}: premature timeout_reveal (${Math.floor(elapsedMs / 1000)}s / ${t.ttlSec}s, critiques=${t.critiques.length}) (failing closed).`
          );
        }
      }
      t.revealed = true;
      t.revealReason = ev.reason;
      t.revealedAt = ev.ts;
      t.revealedBy = ev.agent;
      t.phase = "REBUTTAL";
    } else if (ev.action === "rebut") {
      const t = topics.get(key);
      if (
        !t ||
        isTerminalCouncilStatus(t.status) ||
        !t.revealed ||
        t.rebuttal !== null ||
        t.votes.length > 0
      ) {
        fail(
          `Corrupted council log at ${label}: illegal rebuttal transition on "${ev.topicId}" (failing closed).`
        );
      }
      if (ev.agent.toLowerCase() !== t.proposer.toLowerCase()) {
        fail(
          `Corrupted council log at ${label}: non-proposer rebuttal on "${ev.topicId}" (failing closed).`
        );
      }
      assertArtifactBinding(
        ev.bodyRelPath,
        ev.bodySha256,
        expectedArtifactRelPath("rebuttal", key, t.revision),
        "rebuttal",
        Err
      );
      assertArtifactBinding(
        ev.revisedRelPath,
        ev.revisedSha256,
        expectedArtifactRelPath("revised", key, t.revision),
        "revised proposal",
        Err
      );
      if (stateDir && ev.revisedRelPath) {
        const verifiedRevText = readArtifactTextVerified(
          stateDir,
          ev.revisedRelPath,
          ev.revisedSha256,
          Err
        );
        const derivedRev = firstMeaningfulLine(verifiedRevText, 220);
        if (!derivedRev || ev.revisedSummary !== derivedRev) {
          fail(
            `Corrupted council log at ${label}: revisedSummary does not match verified artifact "${ev.revisedRelPath}" (failing closed).`
          );
        }
      }
      t.rebuttal = {
        agent: ev.agent,
        model: ev.model || null,
        summary: ev.summary || "",
        bodyRelPath: ev.bodyRelPath || null,
        bodySha256: ev.bodySha256 || null,
        revisedRelPath: ev.revisedRelPath || null,
        revisedSha256: ev.revisedSha256 || null,
        revisedSummary: ev.revisedSummary || null,
        ts: ev.ts,
      };
      if (ev.revisedSha256) {
        t.activeTargetSha256 = ev.revisedSha256;
        t.activeTargetRelPath = ev.revisedRelPath || t.activeTargetRelPath;
      }
      t.phase = "VOTE";
    } else if (ev.action === "vote") {
      const t = topics.get(key);
      if (!t || isTerminalCouncilStatus(t.status) || !t.revealed) {
        fail(
          `Corrupted council log at ${label}: illegal vote transition on "${ev.topicId}" (failing closed).`
        );
      }
      if (t.expectedPeers.length > 0) {
        const allowed = new Set([
          t.proposer.toLowerCase(),
          ...t.expectedPeers.map((p) => p.toLowerCase()),
        ]);
        if (!allowed.has(ev.agent.toLowerCase())) {
          fail(
            `Corrupted council log at ${label}: vote from unauthorized agent "${ev.agent}" (failing closed).`
          );
        }
      }
      if (t.votes.some((v) => v.agent.toLowerCase() === ev.agent.toLowerCase())) {
        fail(
          `Corrupted council log at ${label}: duplicate vote from "${ev.agent}" (failing closed).`
        );
      }
      if (ev.targetSha256 !== t.activeTargetSha256) {
        fail(
          `Corrupted council log at ${label}: vote targetSha256 mismatch on "${ev.topicId}" (failing closed).`
        );
      }
      assertArtifactBinding(
        ev.bodyRelPath,
        ev.bodySha256,
        expectedArtifactRelPath("vote", key, t.revision, ev.agent),
        "vote note",
        Err
      );
      t.votes.push({
        agent: ev.agent,
        model: ev.model || null,
        verdict: ev.verdict,
        note: ev.note || "",
        fullNote: ev.fullNote || ev.note || "",
        bodyRelPath: ev.bodyRelPath || null,
        bodySha256: ev.bodySha256 || null,
        targetSha256: ev.targetSha256,
        ts: ev.ts,
      });
      if (t.phase === "REBUTTAL") {
        t.phase = "VOTE";
      }
    } else if (ev.action === "resolve") {
      const t = topics.get(key);
      if (!t || isTerminalCouncilStatus(t.status)) {
        fail(
          `Corrupted council log at ${label}: illegal resolve transition on "${ev.topicId}" (failing closed).`
        );
      }
      if (t.expectedPeers.length > 0) {
        const allowed = new Set([
          t.proposer.toLowerCase(),
          ...t.expectedPeers.map((p) => p.toLowerCase()),
        ]);
        if (!allowed.has(ev.agent.toLowerCase())) {
          fail(
            `Corrupted council log at ${label}: resolve by unauthorized agent "${ev.agent}" (failing closed).`
          );
        }
      }
      if (
        (ev.status === "CONSENSUS" || ev.status === "MAJORITY_WITH_DISSENT") &&
        !t.revealed
      ) {
        fail(
          `Corrupted council log at ${label}: "${ev.status}" recorded while critiques sealed (failing closed).`
        );
      }
      // Derive replay evaluation strictly from recorded ev.mode (not ev.status) and verify BOTH status AND mode match!
      let replayEvalMode;
      if (ev.mode === "unanimous-consensus") {
        replayEvalMode = "consensus";
      } else if (
        ev.mode === "majority-with-dissent" ||
        ev.mode === "majority-with-absent-peers"
      ) {
        replayEvalMode = "majority-with-dissent";
      } else if (
        ev.mode === "human-escalation" ||
        ev.mode === "deadlock-needs-human"
      ) {
        replayEvalMode = "auto";
      } else if (ev.mode === "explicit-human-escalation") {
        replayEvalMode = "needs-human";
      } else if (ev.mode === "deferred") {
        replayEvalMode = "deferred";
      } else {
        fail(
          `Corrupted council log at ${label}: unknown resolution mode "${ev.mode}" (failing closed).`
        );
      }
      const evaluated = evaluateCouncilVotes(t, replayEvalMode, Err, {
        allowIncompleteRoster: ev.forcedIncompleteRoster === true,
      });
      if (evaluated.status !== ev.status || evaluated.mode !== ev.mode) {
        fail(
          `Corrupted council log at ${label}: recorded status/mode (${ev.status}/${ev.mode}) contradicts evaluated outcome (${evaluated.status}/${evaluated.mode}) (failing closed).`
        );
      }
      if (
        (ev.status === "CONSENSUS" || ev.status === "MAJORITY_WITH_DISSENT") &&
        ev.decision !== evaluated.decision
      ) {
        fail(
          `Corrupted council log at ${label}: recorded decision does not match voted proposal "${evaluated.decision}" (failing closed).`
        );
      }
      if (ev.targetSha256 !== t.activeTargetSha256) {
        fail(
          `Corrupted council log at ${label}: resolution targetSha256 does not match active voting target (failing closed).`
        );
      }
      if (
        JSON.stringify(ev.minorityDissents || []) !==
          JSON.stringify(evaluated.minorityDissents) ||
        JSON.stringify(ev.caveats || []) !== JSON.stringify(evaluated.caveats) ||
        JSON.stringify(ev.absentPeers || []) !==
          JSON.stringify(evaluated.absentPeers)
      ) {
        fail(
          `Corrupted council log at ${label}: resolution dissents/caveats/absentPeers do not match recorded votes (failing closed).`
        );
      }
      if (
        !ev.tally ||
        JSON.stringify(ev.tally) !== JSON.stringify(evaluated.tally)
      ) {
        fail(
          `Corrupted council log at ${label}: resolution tally is missing or contradicts recorded votes (failing closed).`
        );
      }
      assertArtifactBinding(
        ev.bodyRelPath,
        ev.bodySha256,
        expectedArtifactRelPath("resolution", key, t.revision),
        "resolution",
        Err
      );
      t.status = ev.status;
      t.phase = "CLOSED";
      t.resolution = {
        mode: ev.mode,
        decision: ev.decision || "",
        rationale: ev.rationale || "",
        targetSha256: ev.targetSha256 || t.activeTargetSha256,
        bodyRelPath: ev.bodyRelPath || null,
        bodySha256: ev.bodySha256 || null,
        resolvedBy: ev.agent,
        resolvedAt: ev.ts,
        tally: ev.tally || null,
        absentPeers: Array.isArray(ev.absentPeers) ? ev.absentPeers : [],
        minorityDissents: Array.isArray(ev.minorityDissents)
          ? ev.minorityDissents
          : [],
        caveats: Array.isArray(ev.caveats) ? ev.caveats : [],
      };
    }
  }
  return topics;
}

function readCouncilsStrict(councilsLogPath, readJsonLinesStrict, CliError) {
  const items = readJsonLinesStrict(councilsLogPath);
  for (let i = 0; i < items.length; i++) {
    validateCouncilEvent(items[i], `entry #${i + 1}`, CliError);
  }
  return items;
}

function computeMissingRosterVoters(topic) {
  if (!topic.expectedPeers || topic.expectedPeers.length === 0) return [];
  const voted = new Set(topic.votes.map((v) => v.agent.toLowerCase()));
  return topic.expectedPeers.filter((p) => !voted.has(p.toLowerCase()));
}

function evaluateCouncilVotes(
  topic,
  mode = "auto",
  CliError,
  opts = {}
) {
  const allowIncompleteRoster = Boolean(opts.allowIncompleteRoster);
  const proposerKey = topic.proposer.toLowerCase();
  const approves = [];
  const caveats = [];
  const dissents = [];
  const needsHuman = [];

  for (const v of topic.votes) {
    if (!VALID_VERDICTS.has(v.verdict)) {
      throw new CliError(
        `Corrupted vote verdict "${v.verdict}" on council "${topic.topicId}" (failing closed).`,
        4
      );
    }
    if (
      v.targetSha256 &&
      topic.activeTargetSha256 &&
      v.targetSha256 !== topic.activeTargetSha256
    ) {
      throw new CliError(
        `STALE_VOTE_TARGET: Vote by "${v.agent}" is bound to digest ${v.targetSha256.slice(0, 12)}, not active target ${topic.activeTargetSha256.slice(0, 12)}.`,
        4
      );
    }
    if (v.verdict === "approve") {
      approves.push(v);
    } else if (v.verdict === "approve-with-caveat") {
      approves.push(v);
      caveats.push({
        agent: v.agent,
        model: v.model,
        note: v.note,
        fullNote: v.fullNote || v.note,
        bodyRelPath: v.bodyRelPath,
      });
    } else if (v.verdict === "dissent") {
      dissents.push({
        agent: v.agent,
        model: v.model,
        verdict: v.verdict,
        note: v.note,
        fullNote: v.fullNote || v.note,
        bodyRelPath: v.bodyRelPath,
      });
    } else if (v.verdict === "needs-human") {
      needsHuman.push({
        agent: v.agent,
        model: v.model,
        verdict: v.verdict,
        note: v.note,
        fullNote: v.fullNote || v.note,
        bodyRelPath: v.bodyRelPath,
      });
    }
  }

  const nonProposerVotes = topic.votes.filter(
    (v) => v.agent.toLowerCase() !== proposerKey
  );
  const nonProposerApproves = approves.filter(
    (v) => v.agent.toLowerCase() !== proposerKey
  );
  const absentPeers = computeMissingRosterVoters(topic);

  const tally = {
    totalVotes: topic.votes.length,
    approveCount: approves.length,
    caveatCount: caveats.length,
    dissentCount: dissents.length,
    needsHumanCount: needsHuman.length,
    nonProposerVotes: nonProposerVotes.length,
    nonProposerApproves: nonProposerApproves.length,
    absentPeerCount: absentPeers.length,
  };
  const minorityDissents = [...dissents, ...needsHuman];
  let votedTargetProposal;
  if (topic.rebuttal?.revisedRelPath) {
    if (
      typeof topic.rebuttal.revisedSummary !== "string" ||
      !topic.rebuttal.revisedSummary.trim()
    ) {
      throw new CliError(
        `Corrupted council state on "${topic.topicId}": revised proposal exists without bound revisedSummary (failing closed).`,
        4
      );
    }
    votedTargetProposal = topic.rebuttal.revisedSummary;
  } else {
    votedTargetProposal = topic.proposal;
  }

  if (mode === "deferred") {
    return {
      status: "DEFERRED",
      mode: "deferred",
      decision: `Deferred "${topic.topicId}" without closing on a proposal.`,
      rationale: "Explicitly postponed to avoid circular debate.",
      tally,
      absentPeers,
      hasMissingQuorum: false,
      minorityDissents,
      caveats,
    };
  }

  if (mode === "needs-human") {
    return {
      status: "NEEDS_HUMAN",
      mode: "explicit-human-escalation",
      decision: `Escalated "${topic.topicId}" for human decision.`,
      rationale:
        minorityDissents.length > 0
          ? `Escalated with ${minorityDissents.length} dissenting/human-review position(s).`
          : "Explicitly escalated for founder/human decision.",
      tally,
      absentPeers,
      hasMissingQuorum: false,
      minorityDissents,
      caveats,
    };
  }

  if (nonProposerVotes.length === 0) {
    throw new CliError(
      `VOTES_REQUIRED: Council "${topic.topicId}" needs peer votes before resolving (use --mode deferred or --mode needs-human to close without votes).`,
      4
    );
  }

  // Enforce mandatory human escalation BEFORE roster quorum or approval modes
  if (needsHuman.length > 0) {
    if (mode === "consensus" || mode === "majority-with-dissent") {
      throw new CliError(
        `HUMAN_ESCALATION_REQUIRED: Cannot resolve "${topic.topicId}" as "${mode}" because ${needsHuman.length} member(s) voted "needs-human".`,
        4
      );
    }
    return {
      status: "NEEDS_HUMAN",
      mode: "human-escalation",
      decision: `Requires human decision (${needsHuman.length} member(s) requested human review).`,
      rationale: `Votes: ${approves.length} approve, ${dissents.length} dissent, ${needsHuman.length} needs-human.`,
      tally,
      absentPeers,
      hasMissingQuorum: false,
      minorityDissents,
      caveats,
    };
  }

  // Enforce full peer voting quorum so nobody can rush-close before a dissenter votes!
  if (topic.expectedPeers.length > 0) {
    if (absentPeers.length > 0 && !allowIncompleteRoster) {
      throw new CliError(
        `VOTES_INCOMPLETE: Waiting for roster peer(s) [${absentPeers.join(", ")}] to vote on "${topic.topicId}" before closing (pass --force only after timeout/absence; --force with missing peers cannot declare CONSENSUS).`,
        4
      );
    }
  } else if (nonProposerVotes.length < topic.quorum && !allowIncompleteRoster) {
    throw new CliError(
      `VOTES_INCOMPLETE: Council "${topic.topicId}" has ${nonProposerVotes.length}/${topic.quorum} required peer votes (pass --force only if peers are unavailable; --force with incomplete quorum cannot declare CONSENSUS).`,
      4
    );
  }

  const hasMissingQuorum =
    absentPeers.length > 0 ||
    (topic.expectedPeers.length === 0 && nonProposerVotes.length < topic.quorum);

  if (mode === "consensus") {
    if (hasMissingQuorum) {
      throw new CliError(
        `CONSENSUS_BLOCKED: Cannot declare unanimous CONSENSUS on "${topic.topicId}" while peer vote(s) are missing (${absentPeers.join(", ") || `${nonProposerVotes.length}/${topic.quorum}`}).`,
        4
      );
    }
    if (dissents.length > 0 || nonProposerApproves.length === 0) {
      throw new CliError(
        `CONSENSUS_BLOCKED: Cannot record consensus on "${topic.topicId}" when ${dissents.length} dissent(s) exist (non-proposer approves=${nonProposerApproves.length}).`,
        4
      );
    }
    return {
      status: "CONSENSUS",
      mode: "unanimous-consensus",
      decision: votedTargetProposal,
      rationale: `Unanimous approval across ${approves.length} voter(s)${caveats.length ? ` (${caveats.length} with caveat)` : ""} on target ${topic.activeTargetSha256.slice(0, 12)}.`,
      tally,
      absentPeers: [],
      hasMissingQuorum: false,
      minorityDissents: [],
      caveats,
    };
  }

  if (mode === "majority-with-dissent") {
    if (
      approves.length <= dissents.length ||
      (dissents.length === 0 && !hasMissingQuorum) ||
      nonProposerApproves.length === 0
    ) {
      throw new CliError(
        `MAJORITY_DISSENT_INVALID: Requires strict majority approval (approves=${approves.length} > dissents=${dissents.length}), at least 1 dissent (or absent peers with --force), and at least 1 non-proposer approval.`,
        4
      );
    }
    return {
      status: "MAJORITY_WITH_DISSENT",
      mode: hasMissingQuorum
        ? "majority-with-absent-peers"
        : "majority-with-dissent",
      decision: votedTargetProposal,
      rationale: `Adopted by majority (${approves.length} approve vs ${dissents.length} dissent${absentPeers.length ? `; absent: ${absentPeers.join(", ")}` : ""}) on target ${topic.activeTargetSha256.slice(0, 12)}.`,
      tally,
      absentPeers,
      hasMissingQuorum,
      minorityDissents,
      caveats,
    };
  }

  // Deterministic auto evaluation
  if (dissents.length === 0 && nonProposerApproves.length > 0) {
    if (hasMissingQuorum) {
      return {
        status: "MAJORITY_WITH_DISSENT",
        mode: "majority-with-absent-peers",
        decision: votedTargetProposal,
        rationale: `Approved by ${approves.length} voter(s) with incomplete peer quorum${absentPeers.length ? ` (absent: ${absentPeers.join(", ")})` : ` (${nonProposerVotes.length}/${topic.quorum})`} (--force used; cannot claim unanimous CONSENSUS).`,
        tally,
        absentPeers,
        hasMissingQuorum: true,
        minorityDissents,
        caveats,
      };
    }
    return {
      status: "CONSENSUS",
      mode: "unanimous-consensus",
      decision: votedTargetProposal,
      rationale: `Unanimous approval across ${approves.length} voter(s)${caveats.length ? ` (${caveats.length} with caveat)` : ""} on target ${topic.activeTargetSha256.slice(0, 12)}.`,
      tally,
      absentPeers: [],
      hasMissingQuorum: false,
      minorityDissents: [],
      caveats,
    };
  }

  if (approves.length > dissents.length && nonProposerApproves.length > 0) {
    return {
      status: "MAJORITY_WITH_DISSENT",
      mode: hasMissingQuorum
        ? "majority-with-absent-peers"
        : "majority-with-dissent",
      decision: votedTargetProposal,
      rationale: `Adopted by majority (${approves.length} approve vs ${dissents.length} dissent${absentPeers.length ? `; absent: ${absentPeers.join(", ")}` : ""}) on target ${topic.activeTargetSha256.slice(0, 12)}. Minority dissent(s) preserved verbatim.`,
      tally,
      absentPeers,
      hasMissingQuorum,
      minorityDissents,
      caveats,
    };
  }

  return {
    status: "NEEDS_HUMAN",
    mode: "deadlock-needs-human",
    decision: `No majority on "${topic.topicId}" (${approves.length} approve vs ${dissents.length} dissent) — escalated for human decision.`,
    rationale:
      "Anti-recursion rule: deadlocked council does not loop; escalated to human with all positions preserved.",
    tally,
    absentPeers,
    hasMissingQuorum,
    minorityDissents,
    caveats,
  };
}

function computePendingPeers(topic) {
  const submitted = new Set(topic.critiques.map((c) => c.agent.toLowerCase()));
  if (topic.expectedPeers.length > 0) {
    return topic.expectedPeers.filter((p) => !submitted.has(p.toLowerCase()));
  }
  const remaining = Math.max(0, topic.quorum - topic.critiques.length);
  return remaining > 0 ? [`(${remaining} more peer critique(s) needed)`] : [];
}

function buildCouncilView(
  stateDir,
  topic,
  callerAgent = null,
  includeBodies = true,
  CliError = null
) {
  const errCtor = makeErrCtor(CliError);
  const callerKey = callerAgent ? callerAgent.toLowerCase() : null;
  const sealed = !topic.revealed;
  const pendingPeers = computePendingPeers(topic);

  const critiquesView = topic.critiques.map((c) => {
    const isOwn = callerKey !== null && c.agent.toLowerCase() === callerKey;
    if (sealed && !isOwn) {
      return {
        agent: c.agent,
        model: c.model,
        ts: c.ts,
        sealed: true,
        stance: null,
        summary: null,
        bodyRelPath: null,
        body: null,
      };
    }
    return {
      agent: c.agent,
      model: c.model,
      ts: c.ts,
      sealed: false,
      stance: c.stance,
      summary: c.summary,
      bodyRelPath: c.bodyRelPath,
      body:
        includeBodies && c.bodyRelPath
          ? readArtifactTextVerified(stateDir, c.bodyRelPath, c.bodySha256, errCtor)
          : null,
    };
  });

  return {
    topicId: topic.topicId,
    revision: topic.revision,
    status: topic.status,
    phase: topic.phase,
    blindStatus: sealed ? "SEALED" : "REVEALED",
    revealed: topic.revealed,
    revealReason: topic.revealReason,
    revealedAt: topic.revealedAt,
    proposer: topic.proposer,
    model: topic.model,
    role: topic.role,
    category: topic.category,
    summary: topic.summary,
    proposal: topic.proposal,
    bodyRelPath: topic.bodyRelPath,
    bodySha256: topic.bodySha256,
    activeTargetSha256: topic.activeTargetSha256,
    activeTargetRelPath: topic.activeTargetRelPath,
    body:
      includeBodies && topic.bodyRelPath
        ? readArtifactTextVerified(stateDir, topic.bodyRelPath, topic.bodySha256, errCtor)
        : null,
    expectedPeers: topic.expectedPeers,
    quorum: topic.quorum,
    submittedCount: topic.critiques.length,
    pendingPeers,
    pendingVoters: computeMissingRosterVoters(topic),
    reversible: topic.reversible,
    openedAt: topic.openedAt,
    reopenEvidence: topic.reopenEvidence,
    critiques: critiquesView,
    rebuttal: topic.rebuttal
      ? {
          ...topic.rebuttal,
          body:
            includeBodies && topic.rebuttal.bodyRelPath
              ? readArtifactTextVerified(
                  stateDir,
                  topic.rebuttal.bodyRelPath,
                  topic.rebuttal.bodySha256,
                  errCtor
                )
              : null,
          revisedBody:
            includeBodies && topic.rebuttal.revisedRelPath
              ? readArtifactTextVerified(
                  stateDir,
                  topic.rebuttal.revisedRelPath,
                  topic.rebuttal.revisedSha256,
                  errCtor
                )
              : null,
        }
      : null,
    votes: topic.votes.map((v) => ({
      ...v,
      body:
        includeBodies && v.bodyRelPath
          ? readArtifactTextVerified(stateDir, v.bodyRelPath, v.bodySha256, errCtor)
          : null,
    })),
    resolution: topic.resolution
      ? {
          ...topic.resolution,
          body:
            includeBodies && topic.resolution.bodyRelPath
              ? readArtifactTextVerified(
                  stateDir,
                  topic.resolution.bodyRelPath,
                  topic.resolution.bodySha256,
                  errCtor
                )
              : null,
        }
      : null,
    history: topic.history || [],
  };
}

function escapeCell(text) {
  return String(text || "")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ");
}

function renderMultilineQuote(lines, text, indent = "  ") {
  const normalized = String(text || "").replace(/\r\n/g, "\n").trim();
  if (!normalized) return;
  for (const line of normalized.split("\n")) {
    lines.push(`${indent}> ${line}`);
  }
}

function renderDissentEntry(lines, d, indent = "  ") {
  const ref = d.bodyRelPath ? ` (\`${d.bodyRelPath}\`)` : "";
  const modelPart = d.model ? `/${d.model}` : "";
  const verdictPart = d.verdict ? ` (${d.verdict})` : "";
  lines.push(`${indent}- **${d.agent}${modelPart}${verdictPart}:** ${d.note}${ref}`);
  if (d.fullNote && d.fullNote !== d.note) {
    renderMultilineQuote(lines, d.fullNote, `${indent}  `);
  }
}

function renderBoardMarkdown(councilsMap) {
  const topics = Array.from(councilsMap.values()).sort((a, b) =>
    (a.openedAt || "").localeCompare(b.openedAt || "")
  );
  const lines = [
    "# Agent Coop — Ad-Hoc Proposal & Council Board",
    "",
    "> Auto-generated deterministically from `councils.jsonl`. Do not hand-edit.",
    "> Sealed blind critiques never appear here until quorum is reached or explicitly revealed.",
    "",
  ];

  if (topics.length === 0) {
    lines.push("_No council proposals recorded yet._", "");
    return lines.join("\n");
  }

  const escalations = topics.filter((t) => t.status === "NEEDS_HUMAN");
  if (escalations.length > 0) {
    lines.push("## [NEEDS_HUMAN] Decisions Awaiting Human Input", "");
    for (const t of escalations) {
      lines.push(
        `- **\`${t.topicId}\`** (rev ${t.revision}, proposer: ${t.proposer}): ${t.resolution?.decision || t.summary}`
      );
      for (const d of t.resolution?.minorityDissents || []) {
        renderDissentEntry(lines, d, "  ");
      }
    }
    lines.push("");
  }

  lines.push(
    "| Topic | Rev | Category | Proposer | State | Critiques | Votes | Outcome / Notes |",
    "| :--- | :---: | :--- | :--- | :--- | :---: | :---: | :--- |"
  );
  for (const t of topics) {
    const stateLabel =
      t.status === "OPEN"
        ? t.revealed
          ? `OPEN (${t.phase})`
          : `OPEN (SEALED)`
        : t.status === "NEEDS_HUMAN"
          ? "**[NEEDS_HUMAN]**"
          : `**${t.status}**`;
    const critCount = `${t.critiques.length}/${t.quorum}`;
    const voteCount = String(t.votes.length);
    const outcome = t.resolution
      ? t.resolution.decision
      : t.revealed
        ? "_Revealed — awaiting rebuttal/votes_"
        : "_Blind critiques sealed_";
    lines.push(
      `| \`${t.topicId}\` | ${t.revision} | ${escapeCell(t.category)} | ${escapeCell(t.proposer)} | ${stateLabel} | ${critCount} | ${voteCount} | ${escapeCell(outcome)} |`
    );
  }
  lines.push("");

  for (const t of topics) {
    const badge =
      t.status === "NEEDS_HUMAN"
        ? "[NEEDS_HUMAN]"
        : t.status === "OPEN"
          ? `[OPEN · ${t.revealed ? t.phase : "SEALED"}]`
          : `[${t.status}]`;
    lines.push(
      `## ${badge} \`${t.topicId}\` (rev ${t.revision}, opened ${(t.openedAt || "").slice(0, 19)}Z)`
    );
    lines.push(`- **Summary:** ${t.summary}`);
    lines.push(
      `- **Proposer:** ${t.proposer}${t.model ? ` (${t.model})` : ""} · **Category:** \`${t.category}\` · **Reversible:** ${t.reversible ? "yes" : "no"}`
    );
    lines.push(`- **Proposal:** ${t.proposal}`);
    if (t.bodyRelPath) {
      lines.push(
        `- **Proposal Body:** \`${t.bodyRelPath}\` (sha256: \`${(t.bodySha256 || "").slice(0, 12)}\`)`
      );
    }
    if (t.reopenEvidence) {
      lines.push(`- **Reopened due to new evidence:** ${t.reopenEvidence}`);
    }
    if (t.expectedPeers.length > 0) {
      lines.push(`- **Roster:** ${t.expectedPeers.join(", ")} (quorum: ${t.quorum})`);
    } else {
      lines.push(`- **Quorum:** ${t.quorum} peer critique(s)`);
    }

    if (t.critiques.length === 0) {
      lines.push("- **Critiques:** _(none submitted yet)_");
    } else if (!t.revealed) {
      const submitters = t.critiques.map((c) => c.agent).join(", ");
      const pending = computePendingPeers(t).join(", ");
      lines.push(
        `- **Critiques (SEALED ${t.critiques.length}/${t.quorum}):** submitted by ${submitters}${pending ? `; waiting for: ${pending}` : ""}`
      );
    } else {
      lines.push(
        `- **Critiques (REVEALED — ${t.revealReason || "unlocked"}):**`
      );
      for (const c of t.critiques) {
        const ref = c.bodyRelPath ? ` (\`${c.bodyRelPath}\`)` : "";
        lines.push(
          `  - **${c.agent}${c.model ? `/${c.model}` : ""} [${c.stance}]:** ${c.summary || "(see file)"}${ref}`
        );
      }
    }

    if (t.rebuttal) {
      const ref = t.rebuttal.bodyRelPath ? ` (\`${t.rebuttal.bodyRelPath}\`)` : "";
      const revRef = t.rebuttal.revisedRelPath
        ? ` · revised proposal: \`${t.rebuttal.revisedRelPath}\``
        : "";
      lines.push(
        `- **Rebuttal (${t.rebuttal.agent}):** ${t.rebuttal.summary || "(see file)"}${ref}${revRef}`
      );
    }

    if (t.votes.length > 0) {
      lines.push("- **Votes:**");
      for (const v of t.votes) {
        const notePart = v.note ? ` — ${v.note}` : "";
        const ref = v.bodyRelPath ? ` (\`${v.bodyRelPath}\`)` : "";
        lines.push(
          `  - **${v.agent}${v.model ? `/${v.model}` : ""}:** \`${v.verdict}\`${notePart}${ref}`
        );
      }
    }

    if (t.resolution) {
      lines.push(
        `- **Outcome (${t.resolution.mode}):** ${t.resolution.decision}`
      );
      if (t.resolution.rationale) {
        lines.push(`- **Rationale:** ${t.resolution.rationale}`);
      }
      if (t.resolution.absentPeers?.length > 0) {
        lines.push(
          `- **Absent Roster Peer(s):** ${t.resolution.absentPeers.join(", ")}`
        );
      }
      if (t.resolution.caveats?.length > 0) {
        lines.push("- **Adopted Caveats:**");
        for (const c of t.resolution.caveats) {
          renderDissentEntry(lines, c, "  ");
        }
      }
      if (t.resolution.minorityDissents?.length > 0) {
        lines.push("- **Preserved Minority Dissents / Escalations (Verbatim):**");
        for (const d of t.resolution.minorityDissents) {
          renderDissentEntry(lines, d, "  ");
        }
      }
    }

    if (t.history && t.history.length > 0) {
      lines.push("- **Prior Revisions (Preserved History):**");
      for (const h of t.history) {
        lines.push(
          `  - **rev ${h.revision} [${h.status}]:** ${h.resolution?.decision || h.proposal}`
        );
        for (const d of h.resolution?.minorityDissents || []) {
          renderDissentEntry(lines, d, "    ");
        }
      }
    }
    lines.push("");
  }

  return lines.join("\n");
}

function renderCouncilsDecisionsSection(councilsMap) {
  if (!councilsMap || councilsMap.size === 0) return "";
  const topics = Array.from(councilsMap.values()).sort((a, b) =>
    (a.openedAt || "").localeCompare(b.openedAt || "")
  );
  const lines = [
    "---",
    "",
    "## Council Decisions & Minority Dissents",
    "",
    "> Auto-generated from `councils.jsonl`. Full proposal & critique bodies live in `board.md` and `councils/`.",
    "",
    "| Topic | Rev | Status | Proposer | Votes (A/D/H) | Decision |",
    "| :--- | :---: | :--- | :--- | :---: | :--- |",
  ];
  for (const t of topics) {
    const aCount = t.votes.filter(
      (v) => v.verdict === "approve" || v.verdict === "approve-with-caveat"
    ).length;
    const dCount = t.votes.filter((v) => v.verdict === "dissent").length;
    const hCount = t.votes.filter((v) => v.verdict === "needs-human").length;
    const statusLabel =
      t.status === "OPEN"
        ? `OPEN (${t.revealed ? t.phase : "SEALED"})`
        : t.status === "NEEDS_HUMAN"
          ? "**[NEEDS_HUMAN]**"
          : `**${t.status}**`;
    const dec = t.resolution
      ? t.resolution.decision
      : t.revealed
        ? "_Pending votes/resolution_"
        : "_Blind critiques sealed_";
    lines.push(
      `| \`${t.topicId}\` | ${t.revision} | ${statusLabel} | ${escapeCell(t.proposer)} | ${aCount}/${dCount}/${hCount} | ${escapeCell(dec)} |`
    );
  }
  lines.push("");

  for (const t of topics) {
    const hasCurrentRes = Boolean(t.resolution);
    const hasHistory = Boolean(t.history && t.history.length > 0);
    if (!hasCurrentRes && !hasHistory) continue;

    if (hasCurrentRes) {
      lines.push(`### [${t.status}] \`${t.topicId}\` (rev ${t.revision})`);
      lines.push(`- **Summary:** ${t.summary}`);
      lines.push(`- **Decision (${t.resolution.mode}):** ${t.resolution.decision}`);
      if (t.resolution.rationale) {
        lines.push(`- **Rationale:** ${t.resolution.rationale}`);
      }
      if (t.resolution.absentPeers?.length > 0) {
        lines.push(
          `- **Absent Roster Peer(s):** ${t.resolution.absentPeers.join(", ")}`
        );
      }
      if (t.resolution.minorityDissents?.length > 0) {
        lines.push("- **Minority Dissents (Preserved Verbatim):**");
        for (const d of t.resolution.minorityDissents) {
          renderDissentEntry(lines, d, "  ");
        }
      }
    } else {
      lines.push(`### [OPEN] \`${t.topicId}\` (rev ${t.revision})`);
    }

    if (hasHistory) {
      lines.push("- **Prior Revisions:**");
      for (const h of t.history) {
        lines.push(
          `  - **rev ${h.revision} [${h.status}]:** ${h.resolution?.decision || h.proposal}`
        );
        for (const d of h.resolution?.minorityDissents || []) {
          renderDissentEntry(lines, d, "    ");
        }
      }
    }
    lines.push("");
  }
  return lines.join("\n");
}

function checkExpectedRevision(
  flags,
  existing,
  getStringFlag,
  parsePositiveNumber,
  CliError
) {
  if (flags.revision === undefined) return;
  const expectedRev = Math.floor(
    parsePositiveNumber(getStringFlag(flags, "revision"), "--revision")
  );
  if (expectedRev !== existing.revision) {
    throw new CliError(
      `STALE_REVISION: Expected revision ${expectedRev} for "${existing.topicId}", but current revision is ${existing.revision}.`,
      4
    );
  }
}

function createCouncilHandler(ctx) {
  const {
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
  } = ctx;

  function syncCouncilOutputs(stateDir, paths, councilsMap, preRenameFence = null) {
    const cp = getCouncilPaths(stateDir);
    const board = renderBoardMarkdown(councilsMap);
    atomicWriteFile(cp.boardMd, board, preRenameFence);
    syncAllDecisionDocs(paths, councilsMap, preRenameFence);
    return cp.boardMd;
  }

  return function handleCouncil(subcmd, flags, extraPositionals = []) {
    if (extraPositionals.length > 0) {
      throw new CliError(
        `Unexpected positional argument(s) for council: ${extraPositionals.join(", ")}.`,
        64
      );
    }

    const cwd = getStringFlag(flags, "cwd")
      ? path.resolve(getStringFlag(flags, "cwd"))
      : process.cwd();
    const stateDir = resolveStateDir({
      stateDir: getStringFlag(flags, "state-dir"),
      cwd,
    });
    const asJson = parseBool(flags.json, false);

    if (subcmd === "open") {
      const topicId = sanitizeId(getStringFlag(flags, "topic"), "--topic");
      const topicKey = canonicalTopicKey(topicId);
      const agent = sanitizeId(getStringFlag(flags, "agent"), "--agent");
      const summary = getStringFlag(flags, "summary", "").trim();
      const proposalInline = getStringFlag(flags, "proposal", "").trim();
      const bodyFile =
        getStringFlag(flags, "body-file", "") ||
        getStringFlag(flags, "proposal-file", "");
      const model = getStringFlag(flags, "model", "") || null;
      const role = getStringFlag(flags, "role", "") || null;
      const category = getStringFlag(flags, "category", "general").toLowerCase();
      const reversible = parseBool(flags.reversible, true);
      const newEvidence = getStringFlag(flags, "new-evidence", "").trim();
      const ttlOverride =
        flags.ttl !== undefined
          ? parsePositiveNumber(getStringFlag(flags, "ttl"), "--ttl")
          : null;

      if (!summary) {
        throw new CliError('council open requires --summary "<text>".', 64);
      }
      if (!proposalInline && !bodyFile) {
        throw new CliError(
          'council open requires --proposal "<text>" or --body-file <path.md>.',
          64
        );
      }
      if (proposalInline && bodyFile) {
        throw new CliError(
          "CONFLICTING_PROPOSAL_INPUTS: Pass either --proposal OR --body-file (not both), so the voted Markdown body and recorded decision text can never diverge.",
          64
        );
      }
      if (!VALID_CATEGORIES.has(category)) {
        throw new CliError(
          `Invalid --category "${category}". Allowed: ${Array.from(VALID_CATEGORIES).join(", ")}.`,
          64
        );
      }

      const rawPeers = getListFlag(flags, "peers").map((p) =>
        sanitizeId(p, "--peers")
      );
      const seenPeers = new Set();
      const expectedPeers = [];
      for (const p of rawPeers) {
        const key = p.toLowerCase();
        if (key === agent.toLowerCase()) {
          throw new CliError(
            `Proposer "${agent}" cannot be listed in --peers.`,
            64
          );
        }
        if (!seenPeers.has(key)) {
          seenPeers.add(key);
          expectedPeers.push(p);
        }
      }

      let quorum;
      if (flags.quorum !== undefined) {
        quorum = Math.floor(
          parsePositiveNumber(getStringFlag(flags, "quorum"), "--quorum")
        );
      } else {
        quorum = expectedPeers.length > 0 ? expectedPeers.length : 2;
      }
      if (quorum < 1) {
        throw new CliError("--quorum must be an integer >= 1.", 64);
      }
      if (expectedPeers.length > 0 && quorum > expectedPeers.length) {
        throw new CliError(
          `--quorum (${quorum}) cannot exceed number of unique --peers (${expectedPeers.length}).`,
          64
        );
      }

      const bodyInput = readBodyInput({
        inlineText: bodyFile ? undefined : proposalInline,
        filePath: bodyFile || undefined,
        cwd,
        stateDir,
        label: "proposal body",
        CliError,
      });
      // Always derive canonical decision line from the exact hashed artifact content
      const proposalLine = firstMeaningfulLine(bodyInput.text, 220);
      if (!proposalLine) {
        throw new CliError(
          "Proposal body must contain at least one meaningful line of text (beyond Markdown heading markers or whitespace).",
          64
        );
      }

      const outcome = withTxnLock(stateDir, (paths, cfg, assertLeaseHeld) => {
        const cp = getCouncilPaths(stateDir);
        const events = readCouncilsStrict(
          cp.councilsLog,
          readJsonLinesStrict,
          CliError
        );
        const topics = replayCouncils(events, CliError, stateDir);
        const existing = topics.get(topicKey);

        if (existing && !isTerminalCouncilStatus(existing.status)) {
          throw new CliError(
            `COUNCIL_ALREADY_OPEN: Topic "${existing.topicId}" is already OPEN (phase=${existing.phase}).`,
            4
          );
        }
        if (existing) {
          checkExpectedRevision(
            flags,
            existing,
            getStringFlag,
            parsePositiveNumber,
            CliError
          );
        } else if (flags.revision !== undefined) {
          const expectedRev = Math.floor(
            parsePositiveNumber(getStringFlag(flags, "revision"), "--revision")
          );
          if (expectedRev !== 0) {
            throw new CliError(
              `STALE_REVISION: Topic "${topicId}" does not exist yet (expected revision ${expectedRev}).`,
              4
            );
          }
        }
        if (existing && isTerminalCouncilStatus(existing.status) && !newEvidence) {
          throw new CliError(
            `TOPIC_FROZEN: Council "${existing.topicId}" is closed (${existing.status}). Pass --new-evidence "<concrete evidence>" to open revision ${existing.revision + 1}.`,
            4
          );
        }

        const nextRev = (existing ? existing.revision : 0) + 1;
        const bodyRelPath = expectedArtifactRelPath("proposal", topicKey, nextRev);
        const targetAbs = assertSafeStorageWritePath(stateDir, bodyRelPath, CliError);
        const effectiveTtlSec =
          ttlOverride !== null
            ? ttlOverride
            : cfg.councilTtlSec === undefined || cfg.councilTtlSec === null
              ? 600
              : cfg.councilTtlSec;
        if (
          typeof effectiveTtlSec !== "number" ||
          !Number.isFinite(effectiveTtlSec) ||
          effectiveTtlSec <= 0
        ) {
          throw new CliError(
            `Invalid councilTtlSec in config.json: expected a finite positive number (got ${JSON.stringify(cfg.councilTtlSec)}).`,
            64
          );
        }
        const ev = {
          schemaVersion: 1,
          ts: nowIso(),
          action: "open",
          topicId,
          agent,
          model,
          role,
          category,
          summary,
          proposal: proposalLine,
          bodyRelPath,
          bodySha256: bodyInput.sha256,
          expectedPeers,
          quorum,
          reversible,
          ttlSec: effectiveTtlSec,
          newEvidence: newEvidence || null,
        };
        const updated = replayCouncils([...events, ev], CliError);
        atomicWriteFile(targetAbs, bodyInput.text, assertLeaseHeld);
        appendJsonLinesAtomic(cp.councilsLog, [ev], assertLeaseHeld);
        const boardMd = syncCouncilOutputs(
          stateDir,
          paths,
          updated,
          assertLeaseHeld
        );
        logEvent(paths, "council_opened", {
          topicId,
          revision: nextRev,
          agent,
          model,
          category,
          quorum,
          expectedPeers,
        });
        return {
          topic: buildCouncilView(
            stateDir,
            updated.get(topicKey),
            agent,
            false,
            CliError
          ),
          boardMd,
        };
      });

      emit(outcome.topic, asJson, [
        `Opened council "${outcome.topic.topicId}" (rev ${outcome.topic.revision}, phase=CRITIQUE [SEALED], quorum=${outcome.topic.quorum}) by ${agent}`,
        `  board.md: ${outcome.boardMd}`,
      ]);
      return;
    }

    if (subcmd === "critique") {
      const topicId = sanitizeId(getStringFlag(flags, "topic"), "--topic");
      const topicKey = canonicalTopicKey(topicId);
      const agent = sanitizeId(getStringFlag(flags, "agent"), "--agent");
      const stance = getStringFlag(flags, "stance", "concern").toLowerCase();
      const model = getStringFlag(flags, "model", "") || null;
      const summaryFlag = getStringFlag(flags, "summary", "").trim();
      const bodyInline = getStringFlag(flags, "body", "").trim();
      const bodyFile = getStringFlag(flags, "body-file", "");

      if (!VALID_STANCES.has(stance)) {
        throw new CliError(
          `Invalid --stance "${stance}". Allowed: support, concern, counter.`,
          64
        );
      }
      if (!bodyInline && !bodyFile) {
        throw new CliError(
          'council critique requires --body "<text>" or --body-file <path.md>.',
          64
        );
      }

      const bodyInput = readBodyInput({
        inlineText: bodyFile ? undefined : bodyInline,
        filePath: bodyFile || undefined,
        cwd,
        stateDir,
        label: "critique body",
        CliError,
      });
      const summary = summaryFlag || firstMeaningfulLine(bodyInput.text, 180);

      const outcome = withTxnLock(stateDir, (paths, _cfg, assertLeaseHeld) => {
        const cp = getCouncilPaths(stateDir);
        const events = readCouncilsStrict(
          cp.councilsLog,
          readJsonLinesStrict,
          CliError
        );
        const topics = replayCouncils(events, CliError, stateDir);
        const existing = topics.get(topicKey);

        if (!existing) {
          throw new CliError(`Council "${topicId}" does not exist.`, 4);
        }
        checkExpectedRevision(
          flags,
          existing,
          getStringFlag,
          parsePositiveNumber,
          CliError
        );
        if (isTerminalCouncilStatus(existing.status)) {
          throw new CliError(
            `TOPIC_CLOSED: Council "${existing.topicId}" is already closed (${existing.status}).`,
            4
          );
        }
        if (existing.phase !== "CRITIQUE" || existing.revealed) {
          throw new CliError(
            `CRITIQUE_PHASE_CLOSED: Council "${existing.topicId}" is already in phase ${existing.phase} (critiques revealed).`,
            4
          );
        }
        if (agent.toLowerCase() === existing.proposer.toLowerCase()) {
          throw new CliError(
            `SELF_CRITIQUE_FORBIDDEN: Proposer "${agent}" cannot submit a blind critique on its own council "${existing.topicId}".`,
            4
          );
        }
        if (
          existing.expectedPeers.length > 0 &&
          !existing.expectedPeers.some(
            (p) => p.toLowerCase() === agent.toLowerCase()
          )
        ) {
          throw new CliError(
            `PEER_NOT_IN_ROSTER: Agent "${agent}" is not in the expected peer roster [${existing.expectedPeers.join(", ")}] for "${existing.topicId}".`,
            4
          );
        }
        if (
          existing.critiques.some(
            (c) => c.agent.toLowerCase() === agent.toLowerCase()
          )
        ) {
          throw new CliError(
            `DUPLICATE_CRITIQUE: Agent "${agent}" already submitted a critique on "${existing.topicId}" (rev ${existing.revision}).`,
            4
          );
        }

        const bodyRelPath = expectedArtifactRelPath(
          "critique",
          topicKey,
          existing.revision,
          agent
        );
        const targetAbs = assertSafeStorageWritePath(stateDir, bodyRelPath, CliError);
        const critEv = {
          schemaVersion: 1,
          ts: nowIso(),
          action: "critique",
          topicId: existing.topicId,
          agent,
          model,
          stance,
          summary,
          bodyRelPath,
          bodySha256: bodyInput.sha256,
        };

        const batch = [critEv];
        const submittedAfter = existing.critiques.length + 1;
        let autoRevealed = false;
        if (submittedAfter >= existing.quorum) {
          batch.push({
            schemaVersion: 1,
            ts: nowIso(),
            action: "reveal",
            topicId: existing.topicId,
            agent: "system",
            reason: "quorum_met",
          });
          autoRevealed = true;
        }

        const updated = replayCouncils([...events, ...batch], CliError);
        atomicWriteFile(targetAbs, bodyInput.text, assertLeaseHeld);
        appendJsonLinesAtomic(cp.councilsLog, batch, assertLeaseHeld);
        syncCouncilOutputs(stateDir, paths, updated, assertLeaseHeld);
        logEvent(paths, "council_critique_submitted", {
          topicId: existing.topicId,
          agent,
          model,
          submittedCount: submittedAfter,
          quorum: existing.quorum,
          autoRevealed,
        });
        return {
          view: buildCouncilView(
            stateDir,
            updated.get(topicKey),
            agent,
            false,
            CliError
          ),
          autoRevealed,
        };
      });

      emit(outcome.view, asJson, [
        `Recorded blind critique on "${outcome.view.topicId}" by ${agent} (${outcome.view.submittedCount}/${outcome.view.quorum}) -> ${outcome.autoRevealed ? "QUORUM MET: ALL CRITIQUES REVEALED (phase=REBUTTAL)" : "SEALED (waiting for remaining peers)"}`,
      ]);
      return;
    }

    if (subcmd === "reveal") {
      const topicId = sanitizeId(getStringFlag(flags, "topic"), "--topic");
      const topicKey = canonicalTopicKey(topicId);
      const agent = sanitizeId(getStringFlag(flags, "agent"), "--agent");
      const force = parseBool(flags.force, false);

      const view = withTxnLock(stateDir, (paths, _cfg, assertLeaseHeld) => {
        const cp = getCouncilPaths(stateDir);
        const events = readCouncilsStrict(
          cp.councilsLog,
          readJsonLinesStrict,
          CliError
        );
        const topics = replayCouncils(events, CliError, stateDir);
        const existing = topics.get(topicKey);

        if (!existing) {
          throw new CliError(`Council "${topicId}" does not exist.`, 4);
        }
        checkExpectedRevision(
          flags,
          existing,
          getStringFlag,
          parsePositiveNumber,
          CliError
        );
        if (isTerminalCouncilStatus(existing.status)) {
          throw new CliError(
            `TOPIC_CLOSED: Council "${existing.topicId}" is already closed (${existing.status}).`,
            4
          );
        }
        if (existing.revealed) {
          throw new CliError(
            `ALREADY_REVEALED: Critiques for "${existing.topicId}" are already revealed.`,
            4
          );
        }
        const elapsedSec = (Date.now() - existing.openedAtMs) / 1000;
        const timedOut = elapsedSec >= existing.ttlSec;
        if (!force && !timedOut) {
          throw new CliError(
            `REVEAL_BLOCKED: Council "${existing.topicId}" has ${existing.critiques.length}/${existing.quorum} critiques and TTL has not elapsed (${Math.floor(elapsedSec)}s / ${existing.ttlSec}s). Pass --force to unlock early.`,
            4
          );
        }
        if (existing.critiques.length === 0 && !force) {
          throw new CliError(
            `REVEAL_BLOCKED: No critiques submitted yet for "${existing.topicId}". Pass --force to unlock empty.`,
            4
          );
        }

        const revealEv = {
          schemaVersion: 1,
          ts: nowIso(),
          action: "reveal",
          topicId: existing.topicId,
          agent,
          reason:
            timedOut && existing.critiques.length > 0
              ? "timeout_reveal"
              : "manual_reveal_forced",
        };
        const updated = replayCouncils([...events, revealEv], CliError, stateDir);
        appendJsonLinesAtomic(cp.councilsLog, [revealEv], assertLeaseHeld);
        syncCouncilOutputs(stateDir, paths, updated, assertLeaseHeld);
        logEvent(paths, "council_revealed", {
          topicId: existing.topicId,
          agent,
          reason: revealEv.reason,
          submittedCount: existing.critiques.length,
        });
        return buildCouncilView(
          stateDir,
          updated.get(topicKey),
          agent,
          true,
          CliError
        );
      });

      emit(view, asJson, [
        `Revealed ${view.critiques.length} critique(s) on "${view.topicId}" (${view.revealReason}) -> phase=${view.phase}`,
      ]);
      return;
    }

    if (subcmd === "read") {
      const topicId = sanitizeId(getStringFlag(flags, "topic"), "--topic");
      const topicKey = canonicalTopicKey(topicId);
      const caller = getStringFlag(flags, "agent")
        ? sanitizeId(getStringFlag(flags, "agent"), "--agent")
        : null;
      const includeBodies = parseBool(flags["include-bodies"], true);

      const cp = getCouncilPaths(stateDir);
      const events = readCouncilsStrict(
        cp.councilsLog,
        readJsonLinesStrict,
        CliError
      );
      const topics = replayCouncils(events, CliError, stateDir);
      const existing = topics.get(topicKey);
      if (!existing) {
        throw new CliError(`Council "${topicId}" not found.`, 1);
      }

      const view = buildCouncilView(
        stateDir,
        existing,
        caller,
        includeBodies,
        CliError
      );
      const lines = [
        `Council "${view.topicId}" (rev ${view.revision}) — status=${view.status}, phase=${view.phase}, blind=${view.blindStatus}`,
        `  proposer: ${view.proposer}${view.model ? ` (${view.model})` : ""} | category: ${view.category}`,
        `  summary:  ${view.summary}`,
        `  proposal: ${view.proposal}`,
        `  critiques (${view.submittedCount}/${view.quorum}):`,
      ];
      if (view.critiques.length === 0) {
        lines.push("    (none yet)");
      } else {
        for (const c of view.critiques) {
          if (c.sealed) {
            lines.push(`    - ${c.agent}: [SEALED until quorum/reveal]`);
          } else {
            lines.push(`    - ${c.agent} [${c.stance}]: ${c.summary}`);
          }
        }
      }
      if (view.pendingPeers.length > 0 && view.blindStatus === "SEALED") {
        lines.push(`  pending:  ${view.pendingPeers.join(", ")}`);
      }
      if (view.rebuttal) {
        lines.push(`  rebuttal: ${view.rebuttal.summary}`);
      }
      if (view.votes.length > 0) {
        lines.push(
          `  votes:    ${view.votes.map((v) => `${v.agent}=${v.verdict}`).join(", ")}`
        );
      }
      if (view.resolution) {
        lines.push(
          `  outcome:  [${view.status}] (${view.resolution.mode}) ${view.resolution.decision}`
        );
      }
      emit(view, asJson, lines);
      return;
    }

    if (subcmd === "rebut") {
      const topicId = sanitizeId(getStringFlag(flags, "topic"), "--topic");
      const topicKey = canonicalTopicKey(topicId);
      const agent = sanitizeId(getStringFlag(flags, "agent"), "--agent");
      const model = getStringFlag(flags, "model", "") || null;
      const summaryFlag = getStringFlag(flags, "summary", "").trim();
      const bodyInline = getStringFlag(flags, "body", "").trim();
      const bodyFile = getStringFlag(flags, "body-file", "");
      const revisedFile = getStringFlag(flags, "revised-file", "");

      if (!bodyInline && !bodyFile) {
        throw new CliError(
          'council rebut requires --body "<text>" or --body-file <path.md>.',
          64
        );
      }

      const bodyInput = readBodyInput({
        inlineText: bodyFile ? undefined : bodyInline,
        filePath: bodyFile || undefined,
        cwd,
        stateDir,
        label: "rebuttal body",
        CliError,
      });
      const revisedInput = revisedFile
        ? readBodyInput({
            filePath: revisedFile,
            cwd,
            stateDir,
            label: "revised proposal",
            CliError,
          })
        : null;
      const summary = summaryFlag || firstMeaningfulLine(bodyInput.text, 180);
      const revisedSummary = revisedInput
        ? firstMeaningfulLine(revisedInput.text, 220)
        : null;
      if (revisedInput && !revisedSummary) {
        throw new CliError(
          "Revised proposal body must contain at least one meaningful line of text (beyond Markdown heading markers or whitespace).",
          64
        );
      }

      const view = withTxnLock(stateDir, (paths, _cfg, assertLeaseHeld) => {
        const cp = getCouncilPaths(stateDir);
        const events = readCouncilsStrict(
          cp.councilsLog,
          readJsonLinesStrict,
          CliError
        );
        const topics = replayCouncils(events, CliError, stateDir);
        const existing = topics.get(topicKey);

        if (!existing) {
          throw new CliError(`Council "${topicId}" does not exist.`, 4);
        }
        checkExpectedRevision(
          flags,
          existing,
          getStringFlag,
          parsePositiveNumber,
          CliError
        );
        if (isTerminalCouncilStatus(existing.status)) {
          throw new CliError(
            `TOPIC_CLOSED: Council "${existing.topicId}" is already closed (${existing.status}).`,
            4
          );
        }
        if (!existing.revealed) {
          throw new CliError(
            `CRITIQUES_SEALED: Cannot rebut "${existing.topicId}" until critiques are revealed (${existing.critiques.length}/${existing.quorum} submitted).`,
            4
          );
        }
        if (agent.toLowerCase() !== existing.proposer.toLowerCase()) {
          throw new CliError(
            `ONLY_PROPOSER_MAY_REBUT: Only proposer "${existing.proposer}" may submit the rebuttal on "${existing.topicId}" (got "${agent}").`,
            4
          );
        }
        if (existing.votes.length > 0) {
          throw new CliError(
            `VOTING_ALREADY_STARTED: Cannot submit a rebuttal or revise the proposal on "${existing.topicId}" after voting has begun.`,
            4
          );
        }
        if (existing.rebuttal !== null) {
          throw new CliError(
            `MAX_ROUNDS_EXCEEDED: Council "${existing.topicId}" already has its 1 allowed rebuttal round. Proceed to "council vote" and "council resolve".`,
            4
          );
        }

        const bodyRelPath = expectedArtifactRelPath(
          "rebuttal",
          topicKey,
          existing.revision
        );
        const rebAbs = assertSafeStorageWritePath(stateDir, bodyRelPath, CliError);

        let revisedRelPath = null;
        let revAbs = null;
        if (revisedInput) {
          revisedRelPath = expectedArtifactRelPath(
            "revised",
            topicKey,
            existing.revision
          );
          revAbs = assertSafeStorageWritePath(
            stateDir,
            revisedRelPath,
            CliError
          );
        }

        const ev = {
          schemaVersion: 1,
          ts: nowIso(),
          action: "rebut",
          topicId: existing.topicId,
          agent,
          model,
          summary,
          bodyRelPath,
          bodySha256: bodyInput.sha256,
          revisedRelPath,
          revisedSha256: revisedInput ? revisedInput.sha256 : null,
          revisedSummary,
        };
        const updated = replayCouncils([...events, ev], CliError);
        atomicWriteFile(rebAbs, bodyInput.text, assertLeaseHeld);
        if (revAbs && revisedInput) {
          atomicWriteFile(revAbs, revisedInput.text, assertLeaseHeld);
        }
        appendJsonLinesAtomic(cp.councilsLog, [ev], assertLeaseHeld);
        syncCouncilOutputs(stateDir, paths, updated, assertLeaseHeld);
        logEvent(paths, "council_rebuttal_submitted", {
          topicId: existing.topicId,
          agent,
          hasRevisedProposal: Boolean(revisedRelPath),
        });
        return buildCouncilView(
          stateDir,
          updated.get(topicKey),
          agent,
          false,
          CliError
        );
      });

      emit(view, asJson, [
        `Recorded rebuttal on "${view.topicId}" by ${agent} -> phase=${view.phase} (ready for votes)`,
      ]);
      return;
    }

    if (subcmd === "vote") {
      const topicId = sanitizeId(getStringFlag(flags, "topic"), "--topic");
      const topicKey = canonicalTopicKey(topicId);
      const agent = sanitizeId(getStringFlag(flags, "agent"), "--agent");
      const verdict = getStringFlag(flags, "verdict", "").toLowerCase();
      const model = getStringFlag(flags, "model", "") || null;
      const noteInline = getStringFlag(flags, "note", "").trim();
      const bodyFile = getStringFlag(flags, "body-file", "");
      const expectedTargetSha = (
        getStringFlag(flags, "target-sha", "") || ""
      )
        .trim()
        .toLowerCase();

      if (!VALID_VERDICTS.has(verdict)) {
        throw new CliError(
          `Invalid --verdict "${verdict}". Allowed: approve, approve-with-caveat, dissent, needs-human.`,
          64
        );
      }
      if (expectedTargetSha && !SHA256_RE.test(expectedTargetSha)) {
        throw new CliError(
          `Invalid --target-sha "${expectedTargetSha}": expected 64-char hex SHA-256.`,
          64
        );
      }
      if (
        ["approve-with-caveat", "dissent", "needs-human"].includes(verdict) &&
        !noteInline &&
        !bodyFile
      ) {
        throw new CliError(
          `council vote --verdict ${verdict} requires --note "<reason>" or --body-file <path.md> so dissents/caveats/escalations are preserved with reasoning.`,
          64
        );
      }

      const bodyInput =
        bodyFile || noteInline
          ? readBodyInput({
              inlineText: bodyFile ? undefined : noteInline,
              filePath: bodyFile || undefined,
              cwd,
              stateDir,
              label: "vote note",
              CliError,
            })
          : null;
      const note =
        noteInline || (bodyInput ? firstMeaningfulLine(bodyInput.text, 220) : "");
      const fullNote = bodyInput ? bodyInput.text : note;

      const view = withTxnLock(stateDir, (paths, _cfg, assertLeaseHeld) => {
        const cp = getCouncilPaths(stateDir);
        const events = readCouncilsStrict(
          cp.councilsLog,
          readJsonLinesStrict,
          CliError
        );
        const topics = replayCouncils(events, CliError, stateDir);
        const existing = topics.get(topicKey);

        if (!existing) {
          throw new CliError(`Council "${topicId}" does not exist.`, 4);
        }
        checkExpectedRevision(
          flags,
          existing,
          getStringFlag,
          parsePositiveNumber,
          CliError
        );
        if (
          expectedTargetSha &&
          expectedTargetSha !== existing.activeTargetSha256
        ) {
          throw new CliError(
            `STALE_VOTE_TARGET: Proposal target changed (expected ${expectedTargetSha.slice(0, 12)}, current active target is ${existing.activeTargetSha256.slice(0, 12)}). Re-read the revised proposal before voting.`,
            4
          );
        }
        if (isTerminalCouncilStatus(existing.status)) {
          throw new CliError(
            `TOPIC_CLOSED: Council "${existing.topicId}" is already closed (${existing.status}).`,
            4
          );
        }
        if (!existing.revealed) {
          throw new CliError(
            `CRITIQUES_SEALED: Cannot vote on "${existing.topicId}" before critiques are revealed.`,
            4
          );
        }
        if (existing.expectedPeers.length > 0) {
          const allowed = new Set([
            existing.proposer.toLowerCase(),
            ...existing.expectedPeers.map((p) => p.toLowerCase()),
          ]);
          if (!allowed.has(agent.toLowerCase())) {
            throw new CliError(
              `PEER_NOT_IN_ROSTER: Agent "${agent}" is not a participant of council "${existing.topicId}".`,
              4
            );
          }
        }
        if (
          existing.votes.some(
            (v) => v.agent.toLowerCase() === agent.toLowerCase()
          )
        ) {
          throw new CliError(
            `DUPLICATE_VOTE: Agent "${agent}" already voted on "${existing.topicId}" (rev ${existing.revision}).`,
            4
          );
        }

        let bodyRelPath = null;
        let voteAbs = null;
        if (bodyInput && bodyFile) {
          bodyRelPath = expectedArtifactRelPath(
            "vote",
            topicKey,
            existing.revision,
            agent
          );
          voteAbs = assertSafeStorageWritePath(
            stateDir,
            bodyRelPath,
            CliError
          );
        }

        const ev = {
          schemaVersion: 1,
          ts: nowIso(),
          action: "vote",
          topicId: existing.topicId,
          agent,
          model,
          verdict,
          note,
          fullNote,
          bodyRelPath,
          bodySha256: bodyInput ? bodyInput.sha256 : null,
          targetSha256: existing.activeTargetSha256,
        };
        const updated = replayCouncils([...events, ev], CliError, stateDir);
        if (voteAbs && bodyInput) {
          atomicWriteFile(voteAbs, bodyInput.text, assertLeaseHeld);
        }
        appendJsonLinesAtomic(cp.councilsLog, [ev], assertLeaseHeld);
        syncCouncilOutputs(stateDir, paths, updated, assertLeaseHeld);
        logEvent(paths, "council_vote_recorded", {
          topicId: existing.topicId,
          agent,
          model,
          verdict,
        });
        return buildCouncilView(
          stateDir,
          updated.get(topicKey),
          agent,
          false,
          CliError
        );
      });

      emit(view, asJson, [
        `Recorded vote "${verdict}" on "${view.topicId}" by ${agent} (total votes=${view.votes.length})`,
      ]);
      return;
    }

    if (subcmd === "resolve") {
      const topicId = sanitizeId(getStringFlag(flags, "topic"), "--topic");
      const topicKey = canonicalTopicKey(topicId);
      const agent = sanitizeId(getStringFlag(flags, "agent"), "--agent");
      const mode = getStringFlag(flags, "mode", "auto").toLowerCase();
      const explicitDecision = getStringFlag(flags, "decision", "").trim();
      const explicitRationale = getStringFlag(flags, "rationale", "").trim();
      const bodyFile = getStringFlag(flags, "body-file", "");
      const force = parseBool(flags.force, false);

      if (!VALID_RESOLVE_MODES.has(mode)) {
        throw new CliError(
          `Invalid --mode "${mode}". Allowed: auto, consensus, majority-with-dissent, needs-human, deferred.`,
          64
        );
      }

      const bodyInput = bodyFile
        ? readBodyInput({
            filePath: bodyFile,
            cwd,
            stateDir,
            label: "resolution body",
            CliError,
          })
        : null;

      const view = withTxnLock(stateDir, (paths, _cfg, assertLeaseHeld) => {
        const cp = getCouncilPaths(stateDir);
        const events = readCouncilsStrict(
          cp.councilsLog,
          readJsonLinesStrict,
          CliError
        );
        const topics = replayCouncils(events, CliError, stateDir);
        const existing = topics.get(topicKey);

        if (!existing) {
          throw new CliError(`Council "${topicId}" does not exist.`, 4);
        }
        checkExpectedRevision(
          flags,
          existing,
          getStringFlag,
          parsePositiveNumber,
          CliError
        );
        if (isTerminalCouncilStatus(existing.status)) {
          throw new CliError(
            `TOPIC_CLOSED: Council "${existing.topicId}" is already closed (${existing.status}).`,
            4
          );
        }
        if (existing.expectedPeers.length > 0) {
          const allowed = new Set([
            existing.proposer.toLowerCase(),
            ...existing.expectedPeers.map((p) => p.toLowerCase()),
          ]);
          if (!allowed.has(agent.toLowerCase())) {
            throw new CliError(
              `PEER_NOT_IN_ROSTER: Agent "${agent}" is not a participant of council "${existing.topicId}" and cannot resolve it.`,
              4
            );
          }
        }
        if (
          !existing.revealed &&
          mode !== "deferred" &&
          !(mode === "needs-human" && force)
        ) {
          throw new CliError(
            `CRITIQUES_SEALED: Cannot resolve "${existing.topicId}" while critiques are sealed (use --mode deferred, or reveal first).`,
            4
          );
        }

        const disputed = _cfg.team && existing.votes.some(v => ["dissent", "needs-human"].includes(v.verdict));
        if (disputed && (explicitDecision || bodyInput)) {
          throw new CliError("NEEDS_HUMAN: a disputed council cannot record a replacement proposal.", 2);
        }
        const evaluated = evaluateCouncilVotes(existing, disputed ? "needs-human" : mode, CliError, {
          allowIncompleteRoster: force && !_cfg.team,
        });

        if (
          (evaluated.status === "CONSENSUS" ||
            evaluated.status === "MAJORITY_WITH_DISSENT") &&
          (explicitDecision || bodyInput)
        ) {
          throw new CliError(
            `VOTED_DECISION_IMMUTABLE: Cannot replace the voted proposal via --decision or --body-file under ${evaluated.status}; votes are bound to target digest ${existing.activeTargetSha256.slice(0, 12)}. Pass --rationale for explanatory notes instead.`,
            64
          );
        }

        let bodyRelPath = null;
        let resAbs = null;
        if (bodyInput) {
          bodyRelPath = expectedArtifactRelPath(
            "resolution",
            topicKey,
            existing.revision
          );
          resAbs = assertSafeStorageWritePath(
            stateDir,
            bodyRelPath,
            CliError
          );
        }

        const ev = {
          schemaVersion: 1,
          ts: nowIso(),
          action: "resolve",
          topicId: existing.topicId,
          agent,
          status: evaluated.status,
          mode: evaluated.mode,
          decision:
            explicitDecision ||
            (bodyInput ? firstMeaningfulLine(bodyInput.text, 220) : "") ||
            evaluated.decision,
          rationale: explicitRationale || evaluated.rationale,
          targetSha256: existing.activeTargetSha256,
          bodyRelPath,
          bodySha256: bodyInput ? bodyInput.sha256 : null,
          tally: evaluated.tally,
          absentPeers: evaluated.absentPeers,
          forcedIncompleteRoster: Boolean(force && evaluated.hasMissingQuorum),
          minorityDissents: evaluated.minorityDissents,
          caveats: evaluated.caveats,
        };
        // Validate full replay BEFORE writing anything to disk!
        const updated = replayCouncils([...events, ev], CliError, stateDir);
        if (resAbs && bodyInput) {
          atomicWriteFile(resAbs, bodyInput.text, assertLeaseHeld);
        }
        appendJsonLinesAtomic(cp.councilsLog, [ev], assertLeaseHeld);
        syncCouncilOutputs(stateDir, paths, updated, assertLeaseHeld);
        logEvent(paths, "council_resolved", {
          topicId: existing.topicId,
          status: ev.status,
          mode: ev.mode,
          dissentCount: ev.minorityDissents.length,
          absentPeerCount: ev.absentPeers.length,
        });
        return buildCouncilView(
          stateDir,
          updated.get(topicKey),
          agent,
          false,
          CliError
        );
      });

      const lines = [
        `Closed council "${view.topicId}" -> ${view.status} (${view.resolution.mode})`,
        `  decision:  ${view.resolution.decision}`,
        `  rationale: ${view.resolution.rationale}`,
      ];
      if (view.resolution.absentPeers?.length > 0) {
        lines.push(`  absent peers: ${view.resolution.absentPeers.join(", ")}`);
      }
      if (view.resolution.minorityDissents.length > 0) {
        lines.push(
          `  preserved dissents: ${view.resolution.minorityDissents.map((d) => `${d.agent} (${d.verdict})`).join(", ")}`
        );
      }
      emit(view, asJson, lines);
      return;
    }

    if (subcmd === "list" || !subcmd) {
      const statusFilter = (
        getStringFlag(flags, "status", "") || ""
      ).toUpperCase();
      const cp = getCouncilPaths(stateDir);
      const events = readCouncilsStrict(
        cp.councilsLog,
        readJsonLinesStrict,
        CliError
      );
      const all = Array.from(replayCouncils(events, CliError, stateDir).values()).sort(
        (a, b) => (a.openedAt || "").localeCompare(b.openedAt || "")
      );
      const filtered = statusFilter
        ? all.filter((t) => t.status.toUpperCase() === statusFilter)
        : all;

      const summaryList = filtered.map((t) => ({
        topicId: t.topicId,
        revision: t.revision,
        status: t.status,
        phase: t.phase,
        blindStatus: t.revealed ? "REVEALED" : "SEALED",
        category: t.category,
        proposer: t.proposer,
        summary: t.summary,
        submittedCount: t.critiques.length,
        quorum: t.quorum,
        voteCount: t.votes.length,
        dissentCount: t.resolution?.minorityDissents?.length || 0,
      }));

      emit(
        { councils: summaryList },
        asJson,
        summaryList.length === 0
          ? ["No council proposals recorded."]
          : summaryList.map(
              (c) =>
                `  [${c.status === "OPEN" ? `OPEN/${c.blindStatus}` : c.status}] ${c.topicId} (rev ${c.revision}, critiques=${c.submittedCount}/${c.quorum}, votes=${c.voteCount}): ${c.summary}`
            )
      );
      return;
    }

    if (subcmd === "board" || subcmd === "render") {
      const res = withTxnLock(stateDir, (paths, _cfg, assertLeaseHeld) => {
        const cp = getCouncilPaths(stateDir);
        const events = readCouncilsStrict(
          cp.councilsLog,
          readJsonLinesStrict,
          CliError
        );
        const topics = replayCouncils(events, CliError, stateDir);
        const boardMd = syncCouncilOutputs(
          stateDir,
          paths,
          topics,
          assertLeaseHeld
        );
        return {
          boardMd,
          decisionsMd: paths.decisionsMd,
          councilCount: topics.size,
          content: renderBoardMarkdown(topics),
        };
      });
      if (asJson) {
        emit(
          {
            boardMd: res.boardMd,
            decisionsMd: res.decisionsMd,
            councilCount: res.councilCount,
          },
          true,
          []
        );
      } else if (subcmd === "board") {
        process.stdout.write(res.content);
      } else {
        emit(res, false, [
          `Rendered ${res.councilCount} council(s) to ${res.boardMd} and ${res.decisionsMd}`,
        ]);
      }
      return;
    }

    throw new CliError(
      `Unknown council subcommand "${subcmd}". Use: open, critique, reveal, read, rebut, vote, resolve, list, board, render.`,
      64
    );
  };
}

export {
  MAX_BODY_BYTES,
  VALID_STANCES,
  VALID_VERDICTS,
  VALID_RESOLVE_MODES,
  VALID_CATEGORIES,
  TERMINAL_STATUSES,
  isTerminalCouncilStatus,
  canonicalTopicKey,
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
};
