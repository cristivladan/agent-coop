import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";

import {
  normalizeClaimPath,
  pathsOverlap,
  resolveStateDir,
  sanitizeCommandLabel,
  txnLeaseFileName,
  tryReapStaleTxnLock,
  releaseTxnLockDir,
  tryAcquireHeavySlot,
  heartbeatHeavySlot,
  releaseHeavySlot,
} from "../skills/agent-coop/scripts/coop.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const COOP_SCRIPT = path.resolve(
  __dirname,
  "../skills/agent-coop/scripts/coop.mjs"
);

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `agent-coop-${prefix}-`));
}

function rmSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // best effort cleanup on Windows
  }
}

function runCoop(args, opts = {}) {
  const res = spawnSync(process.execPath, [COOP_SCRIPT, ...args], {
    cwd: opts.cwd || process.cwd(),
    env: { ...process.env, ...(opts.env || {}) },
    encoding: "utf8",
    windowsHide: true,
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
  };
}

function spawnCoopAsync(args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [COOP_SCRIPT, ...args], {
      cwd: opts.cwd || process.cwd(),
      env: { ...process.env, ...(opts.env || {}) },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ status: code ?? 1, stdout, stderr }));
  });
}

function git(args, cwd) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Coop Test",
      GIT_AUTHOR_EMAIL: "coop@example.com",
      GIT_COMMITTER_NAME: "Coop Test",
      GIT_COMMITTER_EMAIL: "coop@example.com",
    },
  });
  if (res.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (${res.status}): ${res.stderr || res.stdout}`
    );
  }
  return (res.stdout || "").trim();
}

// ---------------------------------------------------------------------------
// 1. Path normalization & overlap checks (Windows + POSIX)
// ---------------------------------------------------------------------------

test("path normalization handles Windows separators, case-insensitivity, and rejects escapes", () => {
  assert.equal(normalizeClaimPath("src\\auth\\login.ts"), "src/auth/login.ts");
  assert.equal(normalizeClaimPath("./src/auth/"), "src/auth");
  assert.equal(normalizeClaimPath("."), ".");

  assert.throws(() => normalizeClaimPath("../outside.ts"));
  assert.throws(() => normalizeClaimPath("C:\\projects\\foo.ts"));
  assert.throws(() => normalizeClaimPath("/etc/passwd"));

  // Exact & parent/child containment
  assert.equal(pathsOverlap("src/auth", "src/auth/login.ts", true), true);
  assert.equal(pathsOverlap("SRC/Auth/Login.ts", "src/auth", true), true);
  assert.equal(pathsOverlap(".", "src/anything.ts", true), true);

  // Sibling prefix collision MUST NOT false-positive ("src/auth" vs "src/authorization")
  assert.equal(pathsOverlap("src/auth", "src/authorization", true), false);
  assert.equal(pathsOverlap("src/auth", "src/billing", true), false);
});

// ---------------------------------------------------------------------------
// 2. Transactional claims, blocking overlaps, release, and TTL expiry
// ---------------------------------------------------------------------------

test("claims block overlapping edits, allow disjoint edits, and support release & expiry", () => {
  const tmp = makeTempDir("claims");
  const stateDir = path.join(tmp, "state");
  try {
    assert.equal(runCoop(["init", "--state-dir", stateDir]).status, 0);

    // Antigravity claims src/auth
    const c1 = runCoop([
      "claim",
      "--state-dir",
      stateDir,
      "--agent",
      "antigravity",
      "--branch",
      "feat/auth",
      "--files",
      "src\\auth,test/auth",
      "--json",
    ]);
    assert.equal(c1.status, 0, c1.stderr);
    const j1 = JSON.parse(c1.stdout);
    assert.equal(j1.claimed, true);
    assert.deepEqual(j1.record.paths, ["src/auth", "test/auth"]);

    // Codex trying overlapping child path with different casing -> blocked (exit 2)
    const c2 = runCoop([
      "claim",
      "--state-dir",
      stateDir,
      "--agent",
      "codex",
      "--branch",
      "feat/login",
      "--files",
      "SRC/Auth/session.ts",
      "--json",
    ]);
    assert.equal(c2.status, 2);
    const j2 = JSON.parse(c2.stdout);
    assert.equal(j2.claimed, false);
    assert.equal(j2.overlaps.length, 1);
    assert.equal(j2.overlaps[0].otherAgent, "antigravity");

    // Codex claiming sibling directory src/authorization -> allowed (exit 0)
    const c3 = runCoop([
      "claim",
      "--state-dir",
      stateDir,
      "--agent",
      "codex",
      "--branch",
      "feat/authz",
      "--files",
      "src/authorization",
    ]);
    assert.equal(c3.status, 0, c3.stderr);

    // Release antigravity's claim -> codex can now claim src/auth/session.ts
    assert.equal(
      runCoop(["release", "--state-dir", stateDir, "--agent", "antigravity"])
        .status,
      0
    );
    const c4 = runCoop([
      "claim",
      "--state-dir",
      stateDir,
      "--agent",
      "codex",
      "--branch",
      "feat/login",
      "--files",
      "src/auth/session.ts",
    ]);
    assert.equal(c4.status, 0, c4.stderr);

    // Manually expire codex's claim -> another agent succeeds without --force
    const codexClaimFile = path.join(stateDir, "claims", "codex.json");
    const expired = JSON.parse(fs.readFileSync(codexClaimFile, "utf8"));
    expired.expiresAt = new Date(Date.now() - 10_000).toISOString();
    fs.writeFileSync(codexClaimFile, JSON.stringify(expired));

    const c5 = runCoop([
      "claim",
      "--state-dir",
      stateDir,
      "--agent",
      "claude",
      "--files",
      "src/auth/session.ts",
    ]);
    assert.equal(c5.status, 0, c5.stderr);
  } finally {
    rmSafe(tmp);
  }
});

// ---------------------------------------------------------------------------
// 3. Multiprocess heavy-slot serialization (real OS processes)
// ---------------------------------------------------------------------------

test("multiprocess coop run --slot heavy strictly serializes 3 concurrent workers", async () => {
  const tmp = makeTempDir("mp-lock");
  const stateDir = path.join(tmp, "state");
  const logFile = path.join(tmp, "timings.jsonl");
  const workerScript = path.join(tmp, "worker.mjs");

  try {
    assert.equal(runCoop(["init", "--state-dir", stateDir]).status, 0);

    fs.writeFileSync(
      workerScript,
      `
import fs from "node:fs";
const [logPath, name] = process.argv.slice(2);
const start = Date.now();
await new Promise((r) => setTimeout(r, 220));
const end = Date.now();
fs.appendFileSync(logPath, JSON.stringify({ name, start, end }) + "\\n");
`,
      "utf8"
    );

    const results = await Promise.all([
      spawnCoopAsync([
        "run",
        "--state-dir",
        stateDir,
        "--agent",
        "antigravity",
        "--slot",
        "heavy",
        "--wait-timeout",
        "30",
        "--",
        process.execPath,
        workerScript,
        logFile,
        "w1",
      ]),
      spawnCoopAsync([
        "run",
        "--state-dir",
        stateDir,
        "--agent",
        "codex",
        "--slot",
        "heavy",
        "--wait-timeout",
        "30",
        "--",
        process.execPath,
        workerScript,
        logFile,
        "w2",
      ]),
      spawnCoopAsync([
        "run",
        "--state-dir",
        stateDir,
        "--agent",
        "claude",
        "--slot",
        "heavy",
        "--wait-timeout",
        "30",
        "--",
        process.execPath,
        workerScript,
        logFile,
        "w3",
      ]),
    ]);

    for (const r of results) {
      assert.equal(r.status, 0, `Worker failed: ${r.stderr}`);
    }

    const entries = fs
      .readFileSync(logFile, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l))
      .sort((a, b) => a.start - b.start);

    assert.equal(entries.length, 3);
    // Verify strict non-overlapping execution intervals
    assert.ok(
      entries[0].end <= entries[1].start + 15,
      `Overlap detected between #1 (${entries[0].start}-${entries[0].end}) and #2 (${entries[1].start}-${entries[1].end})`
    );
    assert.ok(
      entries[1].end <= entries[2].start + 15,
      `Overlap detected between #2 (${entries[1].start}-${entries[1].end}) and #3 (${entries[2].start}-${entries[2].end})`
    );
  } finally {
    rmSafe(tmp);
  }
});

// ---------------------------------------------------------------------------
// 4. Crash recovery & late-release protection (leaseId prevents clobbering successor)
// ---------------------------------------------------------------------------

test("stale lock takeover succeeds and late release by former owner never deletes successor lock", () => {
  const tmp = makeTempDir("crash-lease");
  const stateDir = path.join(tmp, "state");
  try {
    assert.equal(runCoop(["init", "--state-dir", stateDir]).status, 0);

    // Write a stale crashed lock held by agent-a
    const lockPath = path.join(stateDir, "locks", "heavy-slot-1.lock");
    const staleLock = {
      slot: 1,
      leaseId: "old-crashed-lease-uuid",
      agent: "agent-a",
      pid: process.pid, // intentionally reuse live PID to prove leaseId (not PID) governs safety
      command: "hung-build",
      startedAt: new Date(Date.now() - 300_000).toISOString(),
      heartbeatAt: new Date(Date.now() - 300_000).toISOString(),
      heartbeatAtMs: Date.now() - 300_000,
      ttlSec: 10,
    };
    fs.writeFileSync(lockPath, JSON.stringify(staleLock, null, 2));

    // Agent B safely reclaims the expired slot
    const acq = tryAcquireHeavySlot(stateDir, {
      agent: "agent-b",
      command: "npm test",
      ttlSec: 60,
    });
    assert.equal(acq.acquired, true);
    assert.equal(acq.reclaimedFrom?.leaseId, "old-crashed-lease-uuid");
    assert.notEqual(acq.leaseId, "old-crashed-lease-uuid");

    // Agent B heartbeat succeeds; old lease heartbeat is rejected
    assert.equal(heartbeatHeavySlot(stateDir, 1, acq.leaseId), true);
    assert.equal(heartbeatHeavySlot(stateDir, 1, "old-crashed-lease-uuid"), false);

    // Former owner wakes up late and tries to release -> MUST NOT delete agent-b's lock!
    const lateRel = releaseHeavySlot(
      stateDir,
      1,
      "old-crashed-lease-uuid",
      "agent-a"
    );
    assert.equal(lateRel.released, false);
    assert.equal(lateRel.reason, "lease_lost");
    assert.equal(lateRel.currentOwner, "agent-b");
    assert.equal(fs.existsSync(lockPath), true);

    // While agent-b holds the lock, agent-c with --wait-timeout 0 fails immediately with exit 3
    const busyAttempt = runCoop([
      "run",
      "--state-dir",
      stateDir,
      "--agent",
      "agent-c",
      "--slot",
      "heavy",
      "--wait-timeout",
      "0",
      "--",
      process.execPath,
      "-e",
      "process.exit(0)",
    ]);
    assert.equal(busyAttempt.status, 3);

    // Light slot still runs immediately while heavy slot is busy
    const lightAttempt = runCoop([
      "run",
      "--state-dir",
      stateDir,
      "--agent",
      "agent-c",
      "--slot",
      "light",
      "--",
      process.execPath,
      "-e",
      "console.log('light-ok')",
    ]);
    assert.equal(lightAttempt.status, 0);
    assert.match(lightAttempt.stdout, /light-ok/);

    // Agent B releases properly -> lock file removed
    const goodRel = releaseHeavySlot(stateDir, 1, acq.leaseId, "agent-b");
    assert.equal(goodRel.released, true);
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    rmSafe(tmp);
  }
});

// ---------------------------------------------------------------------------
// 5. Platform executable handling (Windows .cmd + spaces in path & arguments)
// ---------------------------------------------------------------------------

test("coop run handles executables with spaces in path and arguments and propagates exit codes", () => {
  const tmp = makeTempDir("spaces");
  const stateDir = path.join(tmp, "state");
  const spacedDir = path.join(tmp, "dir with spaces");
  fs.mkdirSync(spacedDir, { recursive: true });

  try {
    assert.equal(runCoop(["init", "--state-dir", stateDir]).status, 0);

    if (process.platform === "win32") {
      const cmdFile = path.join(spacedDir, "echo test.cmd");
      fs.writeFileSync(
        cmdFile,
        "@echo off\r\necho ARG1=%~1\r\nexit /b %~2\r\n",
        "utf8"
      );

      const okRes = runCoop([
        "run",
        "--state-dir",
        stateDir,
        "--agent",
        "win-agent",
        "--slot",
        "heavy",
        "--",
        cmdFile,
        "hello world",
        "0",
      ]);
      assert.equal(okRes.status, 0, okRes.stderr);
      assert.match(okRes.stdout, /ARG1=hello world/);

      const failRes = runCoop([
        "run",
        "--state-dir",
        stateDir,
        "--agent",
        "win-agent",
        "--slot",
        "heavy",
        "--",
        cmdFile,
        "non zero test",
        "7",
      ]);
      assert.equal(failRes.status, 7);
    } else {
      const shFile = path.join(spacedDir, "echo test.sh");
      fs.writeFileSync(
        shFile,
        '#!/usr/bin/env sh\necho "ARG1=$1"\nexit "$2"\n',
        { mode: 0o755 }
      );
      const okRes = runCoop([
        "run",
        "--state-dir",
        stateDir,
        "--agent",
        "posix-agent",
        "--slot",
        "heavy",
        "--",
        shFile,
        "hello world",
        "0",
      ]);
      assert.equal(okRes.status, 0, okRes.stderr);
      assert.match(okRes.stdout, /ARG1=hello world/);

      const failRes = runCoop([
        "run",
        "--state-dir",
        stateDir,
        "--agent",
        "posix-agent",
        "--slot",
        "heavy",
        "--",
        shFile,
        "non zero test",
        "7",
      ]);
      assert.equal(failRes.status, 7);
    }
  } finally {
    rmSafe(tmp);
  }
});

// ---------------------------------------------------------------------------
// 6. Real two-worktree Git coordination, merge-tree preflight, & SHA-pinned handoff
// ---------------------------------------------------------------------------

test("two git worktrees share <git-common-dir>/agent-coop, detect conflicts via merge-tree, and flag stale SHA", () => {
  const tmp = makeTempDir("git-wt");
  const mainRepo = path.join(tmp, "repo");
  const wtA = path.join(tmp, "wt-antigravity");
  const wtB = path.join(tmp, "wt-codex");

  try {
    fs.mkdirSync(mainRepo, { recursive: true });
    git(["init", "-b", "main"], mainRepo);
    fs.writeFileSync(path.join(mainRepo, "shared.txt"), "line1\nline2\n");
    git(["add", "shared.txt"], mainRepo);
    git(["commit", "-m", "initial"], mainRepo);

    git(["worktree", "add", wtA, "-b", "feat/antigravity"], mainRepo);
    git(["worktree", "add", wtB, "-b", "feat/codex"], mainRepo);

    // Both worktrees must resolve to the exact same <git-common-dir>/agent-coop
    const dirA = resolveStateDir({ cwd: wtA });
    const dirB = resolveStateDir({ cwd: wtB });
    assert.equal(dirA.toLowerCase(), dirB.toLowerCase());
    assert.ok(!dirA.toLowerCase().startsWith(wtA.toLowerCase()));
    assert.ok(!dirB.toLowerCase().startsWith(wtB.toLowerCase()));

    // Init from wtA, claim branches from both worktrees
    assert.equal(runCoop(["init"], { cwd: wtA }).status, 0);
    assert.equal(
      runCoop(
        ["claim", "--agent", "antigravity", "--branch", "feat/antigravity", "--files", "a.txt"],
        { cwd: wtA }
      ).status,
      0
    );
    assert.equal(
      runCoop(
        ["claim", "--agent", "codex", "--branch", "feat/codex", "--files", "b.txt"],
        { cwd: wtB }
      ).status,
      0
    );

    // Disjoint commits -> preflight clean (exit 0)
    fs.writeFileSync(path.join(wtA, "a.txt"), "from antigravity\n");
    git(["add", "a.txt"], wtA);
    git(["commit", "-m", "add a"], wtA);

    fs.writeFileSync(path.join(wtB, "b.txt"), "from codex\n");
    git(["add", "b.txt"], wtB);
    git(["commit", "-m", "add b"], wtB);

    const cleanPre = runCoop(["preflight", "--target", "main", "--json"], {
      cwd: wtA,
    });
    assert.equal(cleanPre.status, 0, cleanPre.stderr);
    const cleanJson = JSON.parse(cleanPre.stdout);
    assert.equal(cleanJson.overall, "clean");
    assert.equal(cleanJson.dirty, false);
    assert.ok(
      cleanJson.checks.some((c) => c.ref === "feat/codex" && c.status === "clean")
    );

    // Write SHA-pinned handoff at current HEAD -> staleSha must be false
    assert.equal(
      runCoop(
        [
          "handoff",
          "write",
          "--id",
          "rev-1",
          "--from",
          "antigravity",
          "--to",
          "codex",
          "--mode",
          "blind-review",
          "--goal",
          "Check a.txt invariants",
          "--files",
          "a.txt",
        ],
        { cwd: wtA }
      ).status,
      0
    );
    const readFresh = JSON.parse(
      runCoop(["handoff", "read", "--id", "rev-1", "--json"], { cwd: wtA }).stdout
    );
    assert.equal(readFresh.staleSha, false);

    // Now create a real conflict on shared.txt between wtA and wtB
    fs.writeFileSync(path.join(wtA, "shared.txt"), "antigravity change\nline2\n");
    git(["add", "shared.txt"], wtA);
    git(["commit", "-m", "antigravity edits shared"], wtA);

    // After new commit on wtA, prior handoff must be flagged staleSha=true!
    const readStale = JSON.parse(
      runCoop(["handoff", "read", "--id", "rev-1", "--json"], { cwd: wtA }).stdout
    );
    assert.equal(readStale.staleSha, true);

    fs.writeFileSync(path.join(wtB, "shared.txt"), "codex change\nline2\n");
    git(["add", "shared.txt"], wtB);
    git(["commit", "-m", "codex edits shared"], wtB);

    // Add an uncommitted file in wtA to verify dirty warning
    fs.writeFileSync(path.join(wtA, "untracked.tmp"), "wip\n");

    const conflictPre = runCoop(["preflight", "--target", "main", "--json"], {
      cwd: wtA,
    });
    assert.equal(conflictPre.status, 1);
    const conflictJson = JSON.parse(conflictPre.stdout);
    assert.equal(conflictJson.overall, "conflict");
    assert.equal(conflictJson.dirty, true);
    assert.equal(conflictJson.uncommittedCount, 1);
    const peerCheck = conflictJson.checks.find((c) => c.ref === "feat/codex");
    assert.equal(peerCheck.status, "conflict");
    assert.ok(peerCheck.conflicts.length > 0);
  } finally {
    rmSafe(tmp);
  }
});

// ---------------------------------------------------------------------------
// 7. Anti-recursive 2-round debate state machine & deterministic decisions.md
// ---------------------------------------------------------------------------

test("debate enforces max 2 rounds, frozen topics, deterministic tie-breaker, and honest timeouts", () => {
  const tmp = makeTempDir("debate");
  const stateDir = path.join(tmp, "state");
  try {
    assert.equal(runCoop(["init", "--state-dir", stateDir]).status, 0);

    // Topic 1: Direct consensus in Round 1 -> RESOLVED
    assert.equal(
      runCoop([
        "debate",
        "open",
        "--state-dir",
        stateDir,
        "--topic",
        "cache-ttl",
        "--agent",
        "antigravity",
        "--summary",
        "TTL for session cache",
        "--proposal",
        "Use 5m sliding TTL",
        "--tier",
        "minimal",
      ]).status,
      0
    );
    // Self-reply must be rejected (exit 4)
    assert.equal(
      runCoop([
        "debate",
        "reply",
        "--state-dir",
        stateDir,
        "--topic",
        "cache-ttl",
        "--agent",
        "antigravity",
        "--stance",
        "agree",
      ]).status,
      4
    );
    // Peer agrees -> RESOLVED
    const agreed = runCoop([
      "debate",
      "reply",
      "--state-dir",
      stateDir,
      "--topic",
      "cache-ttl",
      "--agent",
      "codex",
      "--stance",
      "agree",
      "--json",
    ]);
    assert.equal(agreed.status, 0);
    assert.equal(JSON.parse(agreed.stdout).status, "RESOLVED");

    // Reopening a RESOLVED topic without --new-evidence MUST FAIL (exit 4)
    assert.equal(
      runCoop([
        "debate",
        "open",
        "--state-dir",
        stateDir,
        "--topic",
        "cache-ttl",
        "--agent",
        "codex",
        "--summary",
        "Re-arguing TTL",
        "--proposal",
        "Use 10m TTL",
      ]).status,
      4
    );

    // Reopening WITH --new-evidence opens rev 2
    const reopen = runCoop([
      "debate",
      "open",
      "--state-dir",
      stateDir,
      "--topic",
      "cache-ttl",
      "--agent",
      "codex",
      "--summary",
      "TTL caused load-test failure",
      "--proposal",
      "Raise TTL to 15m",
      "--tier",
      "test",
      "--new-evidence",
      "load-test.spec failed under 5m TTL",
      "--json",
    ]);
    assert.equal(reopen.status, 0, reopen.stderr);
    assert.equal(JSON.parse(reopen.stdout).revision, 2);

    // Topic 2: Round 1 (test) vs Round 2 Counter (contract) -> Round 3 BLOCKED -> contract wins tie-breaker!
    assert.equal(
      runCoop([
        "debate",
        "open",
        "--state-dir",
        stateDir,
        "--topic",
        "auth-header",
        "--agent",
        "codex",
        "--summary",
        "Token transport mechanism",
        "--proposal",
        "Use Authorization Bearer header",
        "--evidence",
        "Unit tests pass locally",
        "--tier",
        "test",
      ]).status,
      0
    );
    assert.equal(
      runCoop([
        "debate",
        "reply",
        "--state-dir",
        stateDir,
        "--topic",
        "auth-header",
        "--agent",
        "antigravity",
        "--stance",
        "counter",
        "--proposal",
        "Keep HttpOnly cookie",
        "--evidence",
        "Mandatory security contract forbids JS-accessible tokens",
        "--tier",
        "contract",
      ]).status,
      0
    );
    // Attempting Round 3 counter MUST FAIL with exit 4 (anti-recursion!)
    const r3 = runCoop([
      "debate",
      "reply",
      "--state-dir",
      stateDir,
      "--topic",
      "auth-header",
      "--agent",
      "codex",
      "--stance",
      "counter",
      "--proposal",
      "Still prefer Bearer",
      "--tier",
      "test",
    ]);
    assert.equal(r3.status, 4);
    assert.match(r3.stderr, /MAX_ROUNDS_EXCEEDED/);

    // Deterministic tie-breaker: contract > test -> antigravity wins
    const res2 = runCoop([
      "debate",
      "resolve",
      "--state-dir",
      stateDir,
      "--topic",
      "auth-header",
      "--agent",
      "codex",
      "--json",
    ]);
    assert.equal(res2.status, 0, res2.stderr);
    const jRes2 = JSON.parse(res2.stdout);
    assert.equal(jRes2.status, "RESOLVED");
    assert.equal(jRes2.resolution.winnerAgent, "antigravity");
    assert.equal(jRes2.resolution.mode, "tie-breaker-tier");

    // Topic 3: Irreversible timeout -> UNRESOLVED_TIMEOUT (honest, no fake consensus)
    assert.equal(
      runCoop([
        "debate",
        "open",
        "--state-dir",
        stateDir,
        "--topic",
        "drop-column",
        "--agent",
        "antigravity",
        "--summary",
        "Drop legacy users.ssn column",
        "--proposal",
        "Drop in migration 0042",
        "--tier",
        "test",
        "--reversible",
        "false",
      ]).status,
      0
    );
    const toIrrev = runCoop([
      "debate",
      "timeout",
      "--state-dir",
      stateDir,
      "--topic",
      "drop-column",
      "--agent",
      "antigravity",
      "--force",
      "--json",
    ]);
    assert.equal(toIrrev.status, 0);
    assert.equal(JSON.parse(toIrrev.stdout).status, "UNRESOLVED_TIMEOUT");

    // Topic 4: Reversible timeout WITH test proof -> PROVISIONAL_TIMEOUT
    assert.equal(
      runCoop([
        "debate",
        "open",
        "--state-dir",
        stateDir,
        "--topic",
        "retry-backoff",
        "--agent",
        "codex",
        "--summary",
        "Retry backoff multiplier",
        "--proposal",
        "Use exponential backoff 2x",
        "--tier",
        "test",
        "--reversible",
        "true",
      ]).status,
      0
    );
    const toRev = runCoop([
      "debate",
      "timeout",
      "--state-dir",
      stateDir,
      "--topic",
      "retry-backoff",
      "--agent",
      "codex",
      "--force",
      "--json",
    ]);
    assert.equal(toRev.status, 0);
    assert.equal(JSON.parse(toRev.stdout).status, "PROVISIONAL_TIMEOUT");

    // Verify decisions.md was deterministically generated with all topics
    const decisionsMd = fs.readFileSync(
      path.join(stateDir, "decisions.md"),
      "utf8"
    );
    assert.match(decisionsMd, /# Agent Coop — High-Level Decisions Log/);
    assert.match(decisionsMd, /`auth-header`/);
    assert.match(decisionsMd, /`drop-column`/);
    assert.match(decisionsMd, /PROVISIONAL_TIMEOUT/);
    assert.match(decisionsMd, /UNRESOLVED_TIMEOUT/);
  } finally {
    rmSafe(tmp);
  }
});

// ---------------------------------------------------------------------------
// 8. Multi-model metadata (--model/--role) and Shared Dead-End Cache
// ---------------------------------------------------------------------------

test("claims persist model/role metadata and dead-end cache shares failed approaches across Claude and Grok", () => {
  const tmp = makeTempDir("deadends");
  const stateDir = path.join(tmp, "state");
  try {
    assert.equal(runCoop(["init", "--state-dir", stateDir]).status, 0);

    // Claude and Grok claim disjoint modules with explicit model/role tags
    const claudeClaim = runCoop([
      "claim",
      "--state-dir",
      stateDir,
      "--agent",
      "claude",
      "--model",
      "claude-sonnet-4",
      "--role",
      "reviewer",
      "--branch",
      "review/security",
      "--files",
      "src/security",
      "--json",
    ]);
    assert.equal(claudeClaim.status, 0, claudeClaim.stderr);
    const claudeJson = JSON.parse(claudeClaim.stdout);
    assert.equal(claudeJson.record.model, "claude-sonnet-4");
    assert.equal(claudeJson.record.role, "reviewer");

    const grokClaim = runCoop([
      "claim",
      "--state-dir",
      stateDir,
      "--agent",
      "grok",
      "--model",
      "grok-4",
      "--role",
      "red-team",
      "--branch",
      "audit/fuzz",
      "--files",
      "test/fuzz",
      "--json",
    ]);
    assert.equal(grokClaim.status, 0, grokClaim.stderr);

    // Grok logs a dead-end in auth/jwt; Claude logs one in billing
    const d1 = runCoop([
      "deadend",
      "add",
      "--state-dir",
      stateDir,
      "--agent",
      "grok",
      "--model",
      "grok-4",
      "--area",
      "auth/jwt",
      "--tried",
      "Stateless refresh without DB lookup",
      "--error",
      "Fails instant revocation test",
      "--json",
    ]);
    assert.equal(d1.status, 0, d1.stderr);

    const d2 = runCoop([
      "deadend",
      "add",
      "--state-dir",
      stateDir,
      "--agent",
      "claude",
      "--model",
      "claude-sonnet-4",
      "--area",
      "billing/stripe",
      "--tried",
      "Idempotency key without request hash",
      "--error",
      "Rejected on payload retry mismatch",
      "--json",
    ]);
    assert.equal(d2.status, 0, d2.stderr);

    // Area-filtered query returns only auth/jwt dead-end
    const authList = JSON.parse(
      runCoop([
        "deadend",
        "list",
        "--state-dir",
        stateDir,
        "--area",
        "auth",
        "--json",
      ]).stdout
    );
    assert.equal(authList.deadEnds.length, 1);
    assert.equal(authList.deadEnds[0].agent, "grok");
    assert.equal(authList.deadEnds[0].model, "grok-4");

    // Status exposes deadEndCount and model/role metadata
    const statusJson = JSON.parse(
      runCoop(["status", "--state-dir", stateDir, "--json"]).stdout
    );
    assert.equal(statusJson.deadEndCount, 2);
    assert.ok(
      statusJson.claims.some(
        (c) => c.agent === "grok" && c.model === "grok-4" && c.role === "red-team"
      )
    );
  } finally {
    rmSafe(tmp);
  }
});

// ---------------------------------------------------------------------------
// 9. Regression tests for Codex pre-publish review findings (P0 & P1)
// ---------------------------------------------------------------------------

test("regression: populated-directory .txn.lock prevents TOCTOU deletion of a successor lock", () => {
  const tmp = makeTempDir("txn-reap");
  const stateDir = path.join(tmp, "state");
  try {
    assert.equal(runCoop(["init", "--state-dir", stateDir]).status, 0);
    const paths = {
      txnLock: path.join(stateDir, "locks", ".txn.lock"),
    };

    // Simulate successor installing a populated .txn.lock/ with lease-new-2.json
    // right before a slow reaper (which had observed stale lease-old-1) attempts to reap.
    fs.mkdirSync(paths.txnLock);
    const successorLeaseFile = path.join(
      paths.txnLock,
      txnLeaseFileName("fresh-successor-lease-2")
    );
    fs.writeFileSync(
      successorLeaseFile,
      JSON.stringify({
        leaseId: "fresh-successor-lease-2",
        pid: process.pid,
        createdAtMs: Date.now(),
      })
    );

    // Slow reaper targeting old-1 MUST fail and leave successor intact
    assert.equal(tryReapStaleTxnLock(paths, "stale-lease-1", 15000), false);
    assert.equal(fs.existsSync(successorLeaseFile), true);

    // Late release by former owner old-1 MUST NOT touch successor directory
    releaseTxnLockDir(paths.txnLock, "stale-lease-1");
    assert.equal(fs.existsSync(successorLeaseFile), true);

    // Empty-dir reaper call against non-empty successor directory MUST fail (ENOTEMPTY)
    assert.equal(tryReapStaleTxnLock(paths, null, 15000), false);
    assert.equal(fs.existsSync(successorLeaseFile), true);

    // Even if successor's timestamp looks old, reaping with wrong leaseId MUST abort
    fs.writeFileSync(
      successorLeaseFile,
      JSON.stringify({
        leaseId: "fresh-successor-lease-2",
        pid: process.pid,
        createdAtMs: Date.now() - 60_000,
      })
    );
    assert.equal(tryReapStaleTxnLock(paths, "stale-lease-1", 15000), false);
    assert.equal(fs.existsSync(successorLeaseFile), true);

    // Exact observed leaseId match AND stale -> reaped cleanly
    assert.equal(
      tryReapStaleTxnLock(paths, "fresh-successor-lease-2", 15000),
      true
    );
    assert.equal(fs.existsSync(paths.txnLock), false);
  } finally {
    rmSafe(tmp);
  }
});

test("regression: preflight --target fails explicitly (exit 2) when target ref is missing", () => {
  const tmp = makeTempDir("preflight-missing");
  const repo = path.join(tmp, "repo");
  try {
    fs.mkdirSync(repo, { recursive: true });
    git(["init", "-b", "main"], repo);
    fs.writeFileSync(path.join(repo, "a.txt"), "hello\n");
    git(["add", "a.txt"], repo);
    git(["commit", "-m", "init"], repo);

    const res = runCoop(
      ["preflight", "--target", "refs/heads/does-not-exist", "--json"],
      { cwd: repo }
    );
    assert.equal(res.status, 2);
    const data = JSON.parse(res.stdout);
    assert.equal(data.overall, "error");
    assert.equal(data.checks[0].status, "error");
  } finally {
    rmSafe(tmp);
  }
});

test("regression: debate agree rejects --proposal hijack and --force=false does not force claims", () => {
  const tmp = makeTempDir("debate-force-reg");
  const stateDir = path.join(tmp, "state");
  try {
    assert.equal(runCoop(["init", "--state-dir", stateDir]).status, 0);

    // --force=false MUST NOT override an active claim
    assert.equal(
      runCoop([
        "claim",
        "--state-dir",
        stateDir,
        "--agent",
        "antigravity",
        "--files",
        "src/core.ts",
      ]).status,
      0
    );
    const blocked = runCoop([
      "claim",
      "--state-dir",
      stateDir,
      "--agent",
      "codex",
      "--files",
      "src/core.ts",
      "--force=false",
      "--json=true",
    ]);
    assert.equal(blocked.status, 2);
    assert.equal(JSON.parse(blocked.stdout).claimed, false);

    // --json=false emits plain text (not JSON)
    const plainStatus = runCoop([
      "status",
      "--state-dir",
      stateDir,
      "--json=false",
    ]);
    assert.equal(plainStatus.status, 0);
    assert.match(plainStatus.stdout, /^agent-coop status/);

    // Debate: R1 propose A -> R2 counter B -> agree WITH --proposal C MUST be rejected (exit 64)
    assert.equal(
      runCoop([
        "debate",
        "open",
        "--state-dir",
        stateDir,
        "--topic",
        "api-shape",
        "--agent",
        "antigravity",
        "--summary",
        "API response envelope",
        "--proposal",
        "Proposal A",
        "--tier",
        "minimal",
      ]).status,
      0
    );
    assert.equal(
      runCoop([
        "debate",
        "reply",
        "--state-dir",
        stateDir,
        "--topic",
        "api-shape",
        "--agent",
        "codex",
        "--stance",
        "counter",
        "--proposal",
        "Proposal B",
        "--tier",
        "test",
      ]).status,
      0
    );
    const hijack = runCoop([
      "debate",
      "reply",
      "--state-dir",
      stateDir,
      "--topic",
      "api-shape",
      "--agent",
      "antigravity",
      "--stance",
      "agree",
      "--proposal",
      "Sneaky Proposal C",
    ]);
    assert.equal(hijack.status, 64);

    // Legitimate agree without --proposal adopts Proposal B verbatim
    const okAgree = runCoop([
      "debate",
      "reply",
      "--state-dir",
      stateDir,
      "--topic",
      "api-shape",
      "--agent",
      "antigravity",
      "--stance",
      "agree",
      "--evidence",
      "Verified Proposal B tests",
      "--json",
    ]);
    assert.equal(okAgree.status, 0, okAgree.stderr);
    const agreedTopic = JSON.parse(okAgree.stdout);
    assert.equal(agreedTopic.status, "RESOLVED");
    assert.equal(agreedTopic.resolution.winnerAgent, "codex");
    assert.equal(agreedTopic.resolution.decision, "Proposal B");
  } finally {
    rmSafe(tmp);
  }
});

test("regression: resolveStateDir fails loudly on broken git repo, redacts secrets in events.jsonl, and flags staleSha on deadend list", () => {
  const tmp = makeTempDir("git-sec-reg");
  const brokenRepo = path.join(tmp, "broken-git");
  const realRepo = path.join(tmp, "real-git");
  const nonGitDir = path.join(tmp, "plain-dir");

  try {
    fs.mkdirSync(brokenRepo, { recursive: true });
    fs.mkdirSync(realRepo, { recursive: true });
    fs.mkdirSync(nonGitDir, { recursive: true });

    // 1. Broken .git pointer MUST fail instead of silently falling back to .agent-coop
    fs.writeFileSync(
      path.join(brokenRepo, ".git"),
      "gitdir: /nonexistent/broken/worktree/path\n"
    );
    assert.throws(
      () => resolveStateDir({ cwd: brokenRepo }),
      (err) => err && err.exitCode === 2
    );

    // Plain non-git directory outside any repo still falls back cleanly
    assert.equal(
      resolveStateDir({ cwd: nonGitDir }),
      path.join(nonGitDir, ".agent-coop")
    );

    // 2. Command arguments and --shell commands (including inline KEY=VALUE) MUST be fully redacted
    const stateDir = path.join(tmp, "state");
    assert.equal(runCoop(["init", "--state-dir", stateDir]).status, 0);
    assert.equal(
      sanitizeCommandLabel({
        shellCommand: "TOKEN=demo npm test",
      }),
      "shell (redacted)"
    );
    assert.equal(
      sanitizeCommandLabel({
        shellCommand: "curl -H 'Authorization: Bearer sk-top-secret' https://x.test",
      }),
      "shell (redacted)"
    );

    const shellCmdWithSecret =
      process.platform === "win32"
        ? "set API_TOKEN=super_secret_shell_val && echo ok"
        : "API_TOKEN=super_secret_shell_val echo ok";
    const runShellSecret = runCoop([
      "run",
      "--state-dir",
      stateDir,
      "--agent",
      "sec-agent",
      "--slot",
      "heavy",
      "--shell",
      shellCmdWithSecret,
    ]);
    assert.equal(runShellSecret.status, 0, runShellSecret.stderr);

    const runSecret = runCoop([
      "run",
      "--state-dir",
      stateDir,
      "--agent",
      "sec-agent",
      "--slot",
      "heavy",
      "--",
      process.execPath,
      "-e",
      "process.exit(0)",
      "--",
      "--token=ghp_TOP_SECRET_TOKEN_98765",
    ]);
    assert.equal(runSecret.status, 0, runSecret.stderr);
    const eventsRaw = fs.readFileSync(path.join(stateDir, "events.jsonl"), "utf8");
    assert.equal(eventsRaw.includes("ghp_TOP_SECRET_TOKEN_98765"), false);
    assert.equal(eventsRaw.includes("super_secret_shell_val"), false);
    assert.equal(eventsRaw.includes("API_TOKEN"), false);
    assert.match(eventsRaw, /"command":"shell \(redacted\)"/);
    assert.match(eventsRaw, /node(?:\.exe)? \(4 args\)/i);

    // 3. deadend list MUST flag staleSha=true once HEAD advances
    git(["init", "-b", "main"], realRepo);
    fs.writeFileSync(path.join(realRepo, "f.txt"), "v1\n");
    git(["add", "f.txt"], realRepo);
    git(["commit", "-m", "v1"], realRepo);

    assert.equal(runCoop(["init"], { cwd: realRepo }).status, 0);
    assert.equal(
      runCoop(
        [
          "deadend",
          "add",
          "--agent",
          "claude",
          "--area",
          "parser",
          "--tried",
          "regex split",
          "--error",
          "breaks escaped quotes",
        ],
        { cwd: realRepo }
      ).status,
      0
    );

    const freshList = JSON.parse(
      runCoop(["deadend", "list", "--json"], { cwd: realRepo }).stdout
    );
    assert.equal(freshList.deadEnds[0].staleSha, false);

    fs.writeFileSync(path.join(realRepo, "f.txt"), "v2\n");
    git(["add", "f.txt"], realRepo);
    git(["commit", "-m", "v2"], realRepo);

    const staleList = JSON.parse(
      runCoop(["deadend", "list", "--json"], { cwd: realRepo }).stdout
    );
    assert.equal(staleList.deadEnds[0].staleSha, true);
  } finally {
    rmSafe(tmp);
  }
});

// ---------------------------------------------------------------------------
// 10. SHA-pinned peer review gate (coop review record|check|list)
// ---------------------------------------------------------------------------

test("coop review gate enforces author identity, blocks self-approval, tracks per-reviewer verdicts, and invalidates on new commit", () => {
  const tmp = makeTempDir("review-gate");
  const repo = path.join(tmp, "repo");
  try {
    fs.mkdirSync(repo, { recursive: true });
    git(["init", "-b", "feat/review-test"], repo);
    fs.writeFileSync(path.join(repo, "app.js"), "export const x = 1;\n");
    git(["add", "app.js"], repo);
    git(["commit", "-m", "v1"], repo);
    const sha1 = git(["rev-parse", "HEAD"], repo);
    const shortSha1 = sha1.slice(0, 7);

    assert.equal(runCoop(["init"], { cwd: repo }).status, 0);

    // 1. Omitting --author without an active branch claim MUST fail loudly (exit 64)
    const noAuthor = runCoop(["review", "check", "--json"], { cwd: repo });
    assert.equal(noAuthor.status, 64);

    // 2. Claim branch unambiguously -> author inferred as antigravity; missing review -> exit 5 (REVIEW_REQUIRED)
    assert.equal(
      runCoop(
        [
          "claim",
          "--agent",
          "antigravity",
          "--branch",
          "feat/review-test",
          "--files",
          "app.js",
        ],
        { cwd: repo }
      ).status,
      0
    );
    const reqCheck = runCoop(["review", "check", "--json"], { cwd: repo });
    assert.equal(reqCheck.status, 5);
    assert.equal(JSON.parse(reqCheck.stdout).status, "REVIEW_REQUIRED");

    // 3. Self-approval (including case-insensitive match) MUST fail with exit 4
    const selfRev = runCoop(
      [
        "review",
        "record",
        "--agent",
        "Antigravity",
        "--verdict",
        "approve",
        "--summary",
        "Looks great to me",
      ],
      { cwd: repo }
    );
    assert.equal(selfRev.status, 4);
    assert.match(selfRev.stderr, /SELF_REVIEW_FORBIDDEN/);

    // 4. Codex requests changes (using short SHA -> resolves to full 40-char SHA) -> exit 5 (CHANGES_REQUESTED)
    const rc = runCoop(
      [
        "review",
        "record",
        "--agent",
        "codex",
        "--model",
        "gpt-6.3",
        "--sha",
        shortSha1,
        "--verdict",
        "request-changes",
        "--summary",
        "Fix edge case before shipping",
        "--json",
      ],
      { cwd: repo }
    );
    assert.equal(rc.status, 0, rc.stderr);
    assert.equal(JSON.parse(rc.stdout).commitSha, sha1);

    const blockedCheck = runCoop(["review", "check", "--json"], { cwd: repo });
    assert.equal(blockedCheck.status, 5);
    assert.equal(JSON.parse(blockedCheck.stdout).status, "CHANGES_REQUESTED");

    // 5. Claude approves, but Codex's unresolved request-changes STILL blocks gate (exit 5)!
    assert.equal(
      runCoop(
        [
          "review",
          "record",
          "--agent",
          "claude",
          "--model",
          "claude-sonnet-4",
          "--verdict",
          "approve",
          "--summary",
          "No issues found",
        ],
        { cwd: repo }
      ).status,
      0
    );
    const stillBlocked = runCoop(["review", "check", "--json"], { cwd: repo });
    assert.equal(stillBlocked.status, 5);
    const sbData = JSON.parse(stillBlocked.stdout);
    assert.equal(sbData.status, "CHANGES_REQUESTED");
    assert.deepEqual(sbData.blockingReviewers, ["codex"]);
    assert.deepEqual(sbData.approvingReviewers, ["claude"]);

    // 6. Codex subsequently records approve on same SHA -> gate now PASSES (exit 0)!
    assert.equal(
      runCoop(
        [
          "review",
          "record",
          "--agent",
          "codex",
          "--model",
          "gpt-6.3",
          "--verdict",
          "approve",
          "--summary",
          "Edge case verified",
        ],
        { cwd: repo }
      ).status,
      0
    );
    const passCheck = runCoop(["review", "check", "--json"], { cwd: repo });
    assert.equal(passCheck.status, 0, passCheck.stderr);
    const passData = JSON.parse(passCheck.stdout);
    assert.equal(passData.status, "APPROVED");
    assert.equal(passData.passed, true);

    // 7. New commit invalidates approval -> STALE_REVIEW (exit 5) & list flags staleSha=true!
    fs.writeFileSync(path.join(repo, "app.js"), "export const x = 2;\n");
    git(["add", "app.js"], repo);
    git(["commit", "-m", "v2"], repo);
    const sha2 = git(["rev-parse", "HEAD"], repo);

    const staleCheck = runCoop(["review", "check", "--json"], { cwd: repo });
    assert.equal(staleCheck.status, 5);
    const staleData = JSON.parse(staleCheck.stdout);
    assert.equal(staleData.status, "STALE_REVIEW");
    assert.equal(staleData.lastApprovedSha, sha1);
    assert.equal(staleData.targetSha, sha2);

    const listData = JSON.parse(
      runCoop(["review", "list", "--json"], { cwd: repo }).stdout
    );
    assert.equal(listData.reviews.every((r) => r.staleSha === true), true);

    // 8. Defense-in-depth: manually injecting self-approval into reviews.jsonl is STILL ignored
    const reviewsLog = path.join(resolveStateDir({ cwd: repo }), "reviews.jsonl");
    fs.appendFileSync(
      reviewsLog,
      JSON.stringify({
        schemaVersion: 1,
        reviewId: "tampered",
        ts: new Date().toISOString(),
        commitSha: sha2,
        author: "antigravity",
        reviewer: "antigravity",
        verdict: "approve",
        summary: "tampered self-approve",
      }) + "\n"
    );
    const afterTamper = runCoop(["review", "check", "--json"], { cwd: repo });
    assert.equal(afterTamper.status, 5);
    assert.equal(JSON.parse(afterTamper.stdout).status, "STALE_REVIEW");

    // 9. Regression: changing --author to a blocking reviewer or other agent MUST NOT bypass CHANGES_REQUESTED
    assert.equal(
      runCoop(
        [
          "review",
          "record",
          "--agent",
          "claude",
          "--author",
          "antigravity",
          "--verdict",
          "approve",
          "--summary",
          "Approved sha2",
        ],
        { cwd: repo }
      ).status,
      0
    );
    assert.equal(
      runCoop(
        [
          "review",
          "record",
          "--agent",
          "codex",
          "--author",
          "antigravity",
          "--verdict",
          "request-changes",
          "--summary",
          "Blocking issue on sha2",
        ],
        { cwd: repo }
      ).status,
      0
    );
    // Checking as --author codex (the blocker) MUST still fail (CHANGES_REQUESTED, exit 5)
    const spoofAuthor = runCoop(
      ["review", "check", "--author", "codex", "--json"],
      { cwd: repo }
    );
    assert.equal(spoofAuthor.status, 5);
    assert.equal(JSON.parse(spoofAuthor.stdout).status, "CHANGES_REQUESTED");

    // Recorded self-review {author: claude, reviewer: claude} MUST NOT approve for another --author
    fs.appendFileSync(
      reviewsLog,
      JSON.stringify({
        schemaVersion: 1,
        reviewId: "tampered-self",
        ts: new Date().toISOString(),
        commitSha: sha2,
        author: "claude",
        reviewer: "claude",
        verdict: "approve",
        summary: "self approve under claude",
      }) + "\n"
    );
    const otherAuthor = runCoop(
      ["review", "check", "--author", "other", "--json"],
      { cwd: repo }
    );
    assert.equal(otherAuthor.status, 5);

    // 10. Regression: explicit empty --sha "" MUST fail with exit 64 (not fall back to HEAD)
    assert.equal(
      runCoop(["review", "check", "--author", "antigravity", "--sha", ""], {
        cwd: repo,
      }).status,
      64
    );
    assert.equal(
      runCoop(["review", "check", "--author", "antigravity", "--sha="], {
        cwd: repo,
      }).status,
      64
    );

    // 11. Regression: corrupted JSON, damaged verdict, or empty object in reviews.jsonl MUST fail closed (exit 4)
    const validReviewsSnapshot = fs.readFileSync(reviewsLog, "utf8");

    // 11a. Valid JSON with damaged verdict ("request-change" instead of "request-changes")
    fs.writeFileSync(
      reviewsLog,
      validReviewsSnapshot.replace("request-changes", "request-change")
    );
    const damagedVerdict = runCoop(
      ["review", "check", "--author", "antigravity"],
      { cwd: repo }
    );
    assert.equal(damagedVerdict.status, 4);
    assert.match(damagedVerdict.stderr, /unknown verdict/);

    // 11b. Valid JSON empty object "{}"
    fs.writeFileSync(reviewsLog, `${validReviewsSnapshot}{}\n`);
    const emptyObj = runCoop(
      ["review", "check", "--author", "antigravity"],
      { cwd: repo }
    );
    assert.equal(emptyObj.status, 4);
    assert.match(emptyObj.stderr, /missing, non-string, or untrimmed/);

    // 11c. Valid JSON missing only "author"
    fs.writeFileSync(
      reviewsLog,
      `${validReviewsSnapshot}${JSON.stringify({ reviewer: "codex", commitSha: sha2, verdict: "request-changes" })}\n`
    );
    const missingAuthorField = runCoop(
      ["review", "check", "--author", "antigravity"],
      { cwd: repo }
    );
    assert.equal(missingAuthorField.status, 4);
    assert.match(missingAuthorField.stderr, /"author"/);

    // 11d. Malformed commitSha (short SHA) and trailing-space commitSha MUST both fail closed (exit 4)
    fs.writeFileSync(
      reviewsLog,
      `${validReviewsSnapshot}${JSON.stringify({ author: "antigravity", reviewer: "codex", commitSha: sha2.slice(1), verdict: "request-changes" })}\n`
    );
    const shortShaLog = runCoop(
      ["review", "check", "--author", "antigravity"],
      { cwd: repo }
    );
    assert.equal(shortShaLog.status, 4);
    assert.match(shortShaLog.stderr, /malformed commitSha/);

    fs.writeFileSync(
      reviewsLog,
      `${validReviewsSnapshot}${JSON.stringify({ author: "antigravity", reviewer: "codex", commitSha: `${sha2} `, verdict: "request-changes" })}\n`
    );
    const trailingSpaceSha = runCoop(
      ["review", "check", "--author", "antigravity"],
      { cwd: repo }
    );
    assert.equal(trailingSpaceSha.status, 4);
    assert.match(trailingSpaceSha.stderr, /untrimmed "commitSha"/);

    // 11e. Truncated/malformed JSON syntax
    fs.writeFileSync(reviewsLog, `${validReviewsSnapshot}{truncated-json-line\n`);
    const corruptCheck = runCoop(
      ["review", "check", "--author", "antigravity"],
      { cwd: repo }
    );
    assert.equal(corruptCheck.status, 4);
    assert.match(corruptCheck.stderr, /Corrupted JSONL/);
  } finally {
    rmSafe(tmp);
  }
});

test("regression: feature/path overlaps and architect role ALWAYS escalate to the human (--force cannot bypass)", () => {
  const tmp = makeTempDir("coop-human-esc");
  try {
    const stateDir = path.join(tmp, "state");
    assert.equal(runCoop(["init", "--state-dir", stateDir]).status, 0);

    // 1. Agent A claims feature "billing" on src/billing-a.ts
    assert.equal(
      runCoop([
        "claim",
        "--state-dir",
        stateDir,
        "--agent",
        "antigravity",
        "--feature",
        "Billing",
        "--files",
        "src/billing-a.ts",
      ]).status,
      0
    );

    // 2. Agent B claims SAME feature "billing" on a DISJOINT file -> BLOCKED (NEEDS_HUMAN), even with --force!
    const featBlocked = runCoop([
      "claim",
      "--state-dir",
      stateDir,
      "--agent",
      "codex",
      "--feature",
      "billing",
      "--files",
      "src/billing-b.ts",
      "--force",
      "--json",
    ]);
    assert.equal(featBlocked.status, 2);
    const featJson = JSON.parse(featBlocked.stdout);
    assert.equal(featJson.needsHuman, true);
    assert.equal(featJson.escalationReason, "feature_overlap");
    assert.equal(featJson.code, "OVERLAP_NEEDS_HUMAN");

    // 3. Explicit --human-approved resolves the escalation cleanly
    const featApproved = runCoop([
      "claim",
      "--state-dir",
      stateDir,
      "--agent",
      "codex",
      "--feature",
      "billing",
      "--files",
      "src/billing-b.ts",
      "--human-approved",
      "Human split billing into A and B",
      "--json",
    ]);
    assert.equal(featApproved.status, 0);
    assert.equal(JSON.parse(featApproved.stdout).record.humanApproved, "Human split billing into A and B");

    // 4. Architect role without --human-approved -> BLOCKED (ARCHITECT_NEEDS_HUMAN), even with --force!
    const archSelf = runCoop([
      "claim",
      "--state-dir",
      stateDir,
      "--agent",
      "claude",
      "--role",
      "architect",
      "--files",
      "docs/arch.md",
      "--force",
      "--json",
    ]);
    assert.equal(archSelf.status, 2);
    assert.equal(JSON.parse(archSelf.stdout).code, "ARCHITECT_NEEDS_HUMAN");

    // 5. Human approves claude as architect -> succeeds
    assert.equal(
      runCoop([
        "claim",
        "--state-dir",
        stateDir,
        "--agent",
        "claude",
        "--role",
        "architect",
        "--files",
        "docs/arch.md",
        "--human-approved",
        "Human picked claude as architect",
      ]).status,
      0
    );

    // 6. Second agent claims role=architect -> ARCHITECT_CONFLICT listing claude as contender, even with --force!
    const archConflict = runCoop([
      "claim",
      "--state-dir",
      stateDir,
      "--agent",
      "grok",
      "--role",
      "architect",
      "--files",
      "docs/arch-2.md",
      "--force",
      "--json",
    ]);
    assert.equal(archConflict.status, 2);
    const conflictJson = JSON.parse(archConflict.stdout);
    assert.equal(conflictJson.code, "ARCHITECT_CONFLICT");
    assert.equal(conflictJson.needsHuman, true);
    assert.equal(conflictJson.architectContenders[0].otherAgent, "claude");

    // 7. escalations.jsonl recorded all 3 human escalations and status reports the count
    const escalations = fs
      .readFileSync(path.join(stateDir, "escalations.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.deepEqual(
      escalations.map((e) => e.kind),
      ["feature_overlap", "architect_assignment", "architect_conflict"]
    );
    const statusText = runCoop(["status", "--state-dir", stateDir]).stdout;
    assert.match(statusText, /Escalations \(NEEDS_HUMAN\): 3/);
  } finally {
    rmSafe(tmp);
  }
});

test("regression: large reviews, handoffs, and mailbox messages are written to files with integrity verification and compact pointers", async () => {
  const { post } = await import("../skills/agent-coop/scripts/mailbox.mjs");
  const tmp = makeTempDir("file-backed");
  try {
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(repo, { recursive: true });
    git(["init", "-q"], repo);
    fs.writeFileSync(path.join(repo, "a.txt"), "hello\n", "utf8");
    git(["add", "a.txt"], repo);
    git(["commit", "-q", "-m", "init"], repo);
    const stateDir = path.join(tmp, "state");
    assert.equal(runCoop(["init", "--state-dir", stateDir], { cwd: repo }).status, 0);
    const headSha = git(["rev-parse", "HEAD"], repo);

    // 1. Large review summary (> 512 B) auto-spills to reviews/<reviewId>.md with compact reviews.jsonl entry.
    const bigFinding = "Detailed finding: " + "line-evidence ".repeat(60);
    const revLarge = runCoop(
      [
        "review", "record", "--state-dir", stateDir, "--agent", "codex",
        "--author", "antigravity", "--sha", headSha, "--verdict", "request-changes",
        "--summary", bigFinding, "--json",
      ],
      { cwd: repo }
    );
    assert.equal(revLarge.status, 0, revLarge.stderr);
    const revObj = JSON.parse(revLarge.stdout);
    assert.match(revObj.reportFile, /^reviews\/[0-9a-f-]+\.md$/);
    assert.match(revObj.reportSha256, /^[0-9a-f]{64}$/);
    assert.ok(Buffer.byteLength(revObj.summary, "utf8") < 350, "summary stored in reviews.jsonl must stay compact");
    assert.ok(revObj.summary.includes(revObj.reportFile));
    assert.equal(fs.existsSync(revObj.reportPath), true);
    assert.match(fs.readFileSync(revObj.reportPath, "utf8"), /Detailed finding:/);

    // 2. review record --body-file writes reportFile and derives summary when omitted; rejects internal stateDir files.
    const extReviewFile = path.join(tmp, "peer-review.md");
    fs.writeFileSync(extReviewFile, "# Security Audit\n\nFull detailed review findings.\n", "utf8");
    const revBody = runCoop(
      [
        "review", "record", "--state-dir", stateDir, "--agent", "claude",
        "--author", "antigravity", "--sha", headSha, "--verdict", "approve",
        "--body-file", extReviewFile, "--json",
      ],
      { cwd: repo }
    );
    assert.equal(revBody.status, 0, revBody.stderr);
    const revBodyObj = JSON.parse(revBody.stdout);
    assert.equal(revBodyObj.summary, "Security Audit");
    assert.match(fs.readFileSync(revBodyObj.reportPath, "utf8"), /Full detailed review findings/);
    const revInternalReject = runCoop(
      [
        "review", "record", "--state-dir", stateDir, "--agent", "grok",
        "--author", "antigravity", "--sha", headSha, "--verdict", "approve",
        "--body-file", revBodyObj.reportPath,
      ],
      { cwd: repo }
    );
    assert.equal(revInternalReject.status, 64);

    // 2b. Combined large --summary (> 512 B) + --body-file preserves BOTH full summary and body file in report.
    const combinedSummary = "LARGE_SUMMARY_START " + "detail ".repeat(85) + "LARGE_SUMMARY_TAIL";
    const revCombined = runCoop(
      [
        "review", "record", "--state-dir", stateDir, "--agent", "codex",
        "--author", "antigravity", "--sha", headSha, "--verdict", "approve",
        "--summary", combinedSummary, "--body-file", extReviewFile, "--json",
      ],
      { cwd: repo }
    );
    assert.equal(revCombined.status, 0, revCombined.stderr);
    const revCombinedObj = JSON.parse(revCombined.stdout);
    const combinedReport = fs.readFileSync(revCombinedObj.reportPath, "utf8");
    assert.match(combinedReport, /LARGE_SUMMARY_START/);
    assert.match(combinedReport, /LARGE_SUMMARY_TAIL/);
    assert.match(combinedReport, /Full detailed review findings/);

    // 2c. review check and review list verify report integrity and fail closed on tampered or missing review reports.
    const okCheck = runCoop(
      ["review", "check", "--state-dir", stateDir, "--author", "antigravity", "--sha", headSha, "--json"],
      { cwd: repo }
    );
    assert.equal(okCheck.status, 0, okCheck.stderr);
    const okCheckObj = JSON.parse(okCheck.stdout);
    assert.equal(okCheckObj.status, "APPROVED");
    assert.ok(okCheckObj.reviews.some((r) => r.reportPath === revCombinedObj.reportPath));

    const origCombinedReport = fs.readFileSync(revCombinedObj.reportPath, "utf8");
    fs.writeFileSync(revCombinedObj.reportPath, "tampered review report\n", "utf8");
    const tamperedCheck = runCoop(
      ["review", "check", "--state-dir", stateDir, "--author", "antigravity", "--sha", headSha],
      { cwd: repo }
    );
    assert.equal(tamperedCheck.status, 4);
    assert.match(tamperedCheck.stderr, /ARTIFACT_INTEGRITY_ERROR/);
    const tamperedList = runCoop(
      ["review", "list", "--state-dir", stateDir, "--sha", headSha],
      { cwd: repo }
    );
    assert.equal(tamperedList.status, 4);
    assert.match(tamperedList.stderr, /ARTIFACT_INTEGRITY_ERROR/);

    // Missing report file also fails closed on review check & review list.
    fs.unlinkSync(revCombinedObj.reportPath);
    const missingCheck = runCoop(
      ["review", "check", "--state-dir", stateDir, "--author", "antigravity", "--sha", headSha],
      { cwd: repo }
    );
    assert.equal(missingCheck.status, 4);
    assert.match(missingCheck.stderr, /ARTIFACT_INTEGRITY_ERROR/);
    // Restore original report before subsequent assertions.
    fs.writeFileSync(revCombinedObj.reportPath, origCombinedReport, "utf8");

    // 3. handoff write --body-file & automatic goal/notes spill use immutable versioned handoffs/<id>.<hash>.md; handoff read verifies SHA-256.
    const { writeHandoffRecord } = await import("../skills/agent-coop/scripts/coop.mjs");
    const extHandoffFile = path.join(tmp, "handoff-body.md");
    fs.writeFileSync(extHandoffFile, "# Architecture Handoff\n\nLong context payload.\n", "utf8");
    const hw = runCoop(
      [
        "handoff", "write", "--state-dir", stateDir, "--id", "h-large",
        "--from", "antigravity", "--to", "codex", "--body-file", extHandoffFile, "--json",
      ],
      { cwd: repo }
    );
    assert.equal(hw.status, 0, hw.stderr);
    const hwObj = JSON.parse(hw.stdout);
    assert.match(hwObj.bodyFile, /^handoffs\/h-large\.[0-9a-f]{8}\.[0-9a-f]{12}\.md$/);
    assert.equal(hwObj.bodyPath, path.join(stateDir, hwObj.bodyFile));
    const hr = runCoop(["handoff", "read", "--state-dir", stateDir, "--id", "h-large", "--json"], { cwd: repo });
    assert.equal(hr.status, 0, hr.stderr);
    const hrObj = JSON.parse(hr.stdout);
    assert.equal(hrObj.bodyPath, hwObj.bodyPath);
    assert.match(hrObj.body, /Long context payload/);

    // 3b. Automatic spill for large --goal (> 512 B) and large --notes (> 512 B) WITHOUT --body-file.
    const bigGoal = "AUTO_GOAL_START " + "goal-clause ".repeat(60) + "AUTO_GOAL_END";
    const bigNotes = "AUTO_NOTES_START " + "note-clause ".repeat(60) + "AUTO_NOTES_END";
    const hwSpill = runCoop(
      [
        "handoff", "write", "--state-dir", stateDir, "--id", "h-autospill",
        "--from", "antigravity", "--to", "codex", "--goal", bigGoal, "--notes", bigNotes, "--json",
      ],
      { cwd: repo }
    );
    assert.equal(hwSpill.status, 0, hwSpill.stderr);
    const hwSpillObj = JSON.parse(hwSpill.stdout);
    assert.match(hwSpillObj.bodyFile, /^handoffs\/h-autospill\.[0-9a-f]{8}\.[0-9a-f]{12}\.md$/);
    assert.ok(Buffer.byteLength(hwSpillObj.goal, "utf8") < 350, "spilled goal in JSON must stay compact");
    assert.ok(hwSpillObj.notes.includes(hwSpillObj.bodyFile), "spilled notes in JSON must point to versioned file");
    const hrSpill = runCoop(["handoff", "read", "--state-dir", stateDir, "--id", "h-autospill", "--json"], { cwd: repo });
    assert.equal(hrSpill.status, 0, hrSpill.stderr);
    const hrSpillObj = JSON.parse(hrSpill.stdout);
    assert.match(hrSpillObj.body, /AUTO_GOAL_START[\s\S]*AUTO_GOAL_END/);
    assert.match(hrSpillObj.body, /AUTO_NOTES_START[\s\S]*AUTO_NOTES_END/);

    // 3c. Interrupted replacement of an existing handoff must NEVER corrupt the previously committed capsule/body digest.
    const v1 = writeHandoffRecord(stateDir, {
      id: "h-tx", fromAgent: "antigravity", toAgent: "codex", mode: "handoff", commitSha: headSha,
      goalInput: "Version 1 handoff", externalBody: "VERSION_ONE_BODY_PAYLOAD\n",
    });
    const v1Abs = path.join(stateDir, v1.bodyFile);
    assert.throws(
      () => writeHandoffRecord(
        stateDir,
        {
          id: "h-tx", fromAgent: "antigravity", toAgent: "codex", mode: "handoff", commitSha: headSha,
          goalInput: "Version 2 handoff", externalBody: "VERSION_TWO_BODY_PAYLOAD\n",
        },
        () => { throw new Error("simulated crash before capsule JSON commit"); }
      ),
      /simulated crash before capsule JSON commit/
    );
    // Version 1 must still read cleanly with verified digest!
    const afterCrash = runCoop(["handoff", "read", "--state-dir", stateDir, "--id", "h-tx", "--json"], { cwd: repo });
    assert.equal(afterCrash.status, 0, afterCrash.stderr);
    assert.match(JSON.parse(afterCrash.stdout).body, /VERSION_ONE_BODY_PAYLOAD/);
    assert.equal(fs.existsSync(v1Abs), true);

    // Completing Version 2 commits the new body and cleans up superseded v1 artifact post-commit.
    const v2 = writeHandoffRecord(stateDir, {
      id: "h-tx", fromAgent: "antigravity", toAgent: "codex", mode: "handoff", commitSha: headSha,
      goalInput: "Version 2 handoff", externalBody: "VERSION_TWO_BODY_PAYLOAD\n",
    });
    assert.notEqual(v2.bodyFile, v1.bodyFile);
    const afterCommit = runCoop(["handoff", "read", "--state-dir", stateDir, "--id", "h-tx", "--json"], { cwd: repo });
    assert.equal(afterCommit.status, 0, afterCommit.stderr);
    assert.match(JSON.parse(afterCommit.stdout).body, /VERSION_TWO_BODY_PAYLOAD/);
    assert.equal(fs.existsSync(v1Abs), false, "superseded versioned body should be cleaned up post-commit");

    // 3d. Two distinct long (> 120 char) handoff IDs sharing the exact same 120-char prefix and identical body
    // MUST NOT share an artifact file or delete each other's body on rewrite.
    const sharedPrefix = "h-" + "p".repeat(122);
    const longIdA = `${sharedPrefix}-alpha`;
    const longIdB = `${sharedPrefix}-bravo`;
    const identicalBody = "SHARED_LONG_ID_BODY_CONTENT\n";
    const longA1 = writeHandoffRecord(stateDir, {
      id: longIdA, fromAgent: "antigravity", toAgent: "codex", mode: "handoff", commitSha: headSha,
      goalInput: "Long ID A v1", externalBody: identicalBody,
    });
    const longB1 = writeHandoffRecord(stateDir, {
      id: longIdB, fromAgent: "antigravity", toAgent: "codex", mode: "handoff", commitSha: headSha,
      goalInput: "Long ID B v1", externalBody: identicalBody,
    });
    assert.notEqual(longA1.bodyFile, longB1.bodyFile, "distinct long IDs must produce distinct artifact filenames");
    // Rewrite A with different body -> must NOT affect B's committed body.
    writeHandoffRecord(stateDir, {
      id: longIdA, fromAgent: "antigravity", toAgent: "codex", mode: "handoff", commitSha: headSha,
      goalInput: "Long ID A v2", externalBody: "UPDATED_LONG_ID_A_BODY\n",
    });
    const readLongB = runCoop(["handoff", "read", "--state-dir", stateDir, "--id", longIdB, "--json"], { cwd: repo });
    assert.equal(readLongB.status, 0, readLongB.stderr);
    assert.match(JSON.parse(readLongB.stdout).body, /SHARED_LONG_ID_BODY_CONTENT/);

    // 3e. Symlinked/junctioned handoffs directory pointing outside stateDir MUST fail closed (exit 4)
    // without writing or deleting any external sentinel file during write or superseded-body cleanup.
    const symlinkState = path.join(tmp, "state-symlink-handoffs");
    assert.equal(runCoop(["init", "--state-dir", symlinkState], { cwd: repo }).status, 0);
    const externalDir = path.join(tmp, "external-handoff-victim");
    fs.mkdirSync(externalDir, { recursive: true });
    const victimFile = path.join(externalDir, "victim.md");
    fs.writeFileSync(victimFile, "EXTERNAL_VICTIM_DO_NOT_DELETE\n", "utf8");
    fs.writeFileSync(
      path.join(externalDir, "h-victim.json"),
      JSON.stringify({ id: "h-victim", bodyFile: "handoffs/victim.md", bodySha256: "a".repeat(64) }),
      "utf8"
    );
    fs.rmSync(path.join(symlinkState, "handoffs"), { recursive: true, force: true });
    fs.symlinkSync(externalDir, path.join(symlinkState, "handoffs"), process.platform === "win32" ? "junction" : "dir");
    const symWrite = runCoop(
      [
        "handoff", "write", "--state-dir", symlinkState, "--id", "h-victim",
        "--from", "antigravity", "--to", "codex", "--goal", "Rewrite victim", "--body-file", extHandoffFile,
      ],
      { cwd: repo }
    );
    assert.equal(symWrite.status, 4);
    assert.match(symWrite.stderr, /ARTIFACT_INTEGRITY_ERROR/);
    assert.equal(fs.readFileSync(victimFile, "utf8"), "EXTERNAL_VICTIM_DO_NOT_DELETE\n", "external victim file must never be deleted or modified");

    // 3f. Legacy-name collision: a legacy handoff whose ID equals the exact generated versioned stem
    // MUST NOT have its committed .md body overwritten when a new handoff collides with that stem.
    const { createHash } = await import("node:crypto");
    const newId = "h-collide";
    const newBody = "NEW_COLLIDING_HANDOFF_BODY\n";
    const newIdHash = createHash("sha256").update(newId, "utf8").digest("hex").slice(0, 8);
    const newBodyHash12 = createHash("sha256").update(newBody, "utf8").digest("hex").slice(0, 12);
    const legacyId = `${newId}.${newIdHash}.${newBodyHash12}`;
    const legacyBody = "LEGACY_COMMITTED_BODY_MUST_SURVIVE\n";
    const legacyBodySha = createHash("sha256").update(legacyBody, "utf8").digest("hex");
    const legacyRelPath = `handoffs/${legacyId}.md`;
    fs.writeFileSync(path.join(stateDir, legacyRelPath), legacyBody, "utf8");
    fs.writeFileSync(
      path.join(stateDir, "handoffs", `${legacyId}.json`),
      JSON.stringify({
        schemaVersion: 1, id: legacyId, fromAgent: "antigravity", toAgent: "codex", mode: "handoff",
        commitSha: headSha, goal: "Legacy handoff", files: [], failedHypotheses: [], verifyCmd: "", notes: "",
        bodyFile: legacyRelPath, bodySha256: legacyBodySha, createdAt: new Date().toISOString(),
      }),
      "utf8"
    );
    // Even an interrupted write of h-collide must not overwrite legacyRelPath!
    assert.throws(
      () => writeHandoffRecord(
        stateDir,
        { id: newId, fromAgent: "antigravity", toAgent: "codex", mode: "handoff", commitSha: headSha, goalInput: "New colliding", externalBody: newBody },
        () => { throw new Error("abort before commit"); }
      ),
      /abort before commit/
    );
    const legacyAfterAbort = runCoop(["handoff", "read", "--state-dir", stateDir, "--id", legacyId, "--json"], { cwd: repo });
    assert.equal(legacyAfterAbort.status, 0, legacyAfterAbort.stderr);
    assert.equal(JSON.parse(legacyAfterAbort.stdout).body, legacyBody);

    // Committing h-collide allocates a distinct non-colliding .md artifact and preserves the legacy capsule intact.
    const committedNew = writeHandoffRecord(stateDir, {
      id: newId, fromAgent: "antigravity", toAgent: "codex", mode: "handoff", commitSha: headSha,
      goalInput: "New colliding", externalBody: newBody,
    });
    assert.notEqual(committedNew.bodyFile, legacyRelPath, "colliding handoff must allocate a distinct immutable path");
    const legacyAfterCommit = runCoop(["handoff", "read", "--state-dir", stateDir, "--id", legacyId, "--json"], { cwd: repo });
    assert.equal(legacyAfterCommit.status, 0, legacyAfterCommit.stderr);
    assert.equal(JSON.parse(legacyAfterCommit.stdout).body, legacyBody);
    const newReadBack = runCoop(["handoff", "read", "--state-dir", stateDir, "--id", newId, "--json"], { cwd: repo });
    assert.equal(newReadBack.status, 0, newReadBack.stderr);
    assert.equal(JSON.parse(newReadBack.stdout).body, newBody);

    // 3f. writeHandoffRecord preserves trimmed branch alongside file-backed bodies and rejects invalid/non-string branch.
    const branchRec = writeHandoffRecord(stateDir, {
      id: "h-branch-body", fromAgent: "antigravity", toAgent: "codex", mode: "review", commitSha: headSha,
      branch: "  feat/branch-with-body  ", goalInput: "Review branch with file body", externalBody: "BRANCH_BODY_PAYLOAD\n",
    });
    assert.equal(branchRec.branch, "feat/branch-with-body");
    assert.match(branchRec.bodyFile, /^handoffs\/h-branch-body\.[0-9a-f]{8}\.[0-9a-f]{12}\.md$/);
    const branchReadBack = runCoop(["handoff", "read", "--state-dir", stateDir, "--id", "h-branch-body", "--json"], { cwd: repo });
    assert.equal(branchReadBack.status, 0, branchReadBack.stderr);
    const branchParsed = JSON.parse(branchReadBack.stdout);
    assert.equal(branchParsed.branch, "feat/branch-with-body");
    assert.equal(branchParsed.body, "BRANCH_BODY_PAYLOAD\n");
    for (const badBranch of ["../escape", "-flag", "bad\nline", 42]) {
      assert.throws(
        () => writeHandoffRecord(stateDir, {
          id: "h-branch-bad", fromAgent: "antigravity", toAgent: "codex", mode: "review", commitSha: headSha,
          branch: badBranch, goalInput: "Bad branch",
        }),
        /Invalid --branch/
      );
    }

    // Tampering with handoffs/h-large.<idhash>.<hash>.md fails closed with exit 4 (ARTIFACT_INTEGRITY_ERROR).
    fs.writeFileSync(hwObj.bodyPath, "tampered content\n", "utf8");
    const hrTampered = runCoop(["handoff", "read", "--state-dir", stateDir, "--id", "h-large"], { cwd: repo });
    assert.equal(hrTampered.status, 4);
    assert.match(hrTampered.stderr, /ARTIFACT_INTEGRITY_ERROR/);

    // 4. mailbox.mjs enforces 512 UTF-8 byte inline cap and auto-spills large body, large ASCII text, and multibyte UTF-8 text.
    const mailRow = post(stateDir, {
      id: "msg-large",
      topic: "arch",
      from: "antigravity",
      to: "codex",
      kind: "question",
      body: "# Long Question\n\n" + "context ".repeat(200),
    });
    assert.equal(mailRow.bodyFile, "messages/msg-large.md");
    assert.match(mailRow.bodySha256, /^[0-9a-f]{64}$/);
    assert.ok(Buffer.byteLength(mailRow.text, "utf8") <= 512);
    assert.match(mailRow.text, /messages\/msg-large\.md/);
    assert.equal(fs.existsSync(path.join(stateDir, "messages", "msg-large.md")), true);

    const longAsciiText = "A".repeat(600);
    const asciiRow = post(stateDir, {
      id: "msg-ascii-600",
      topic: "ascii-spill",
      from: "antigravity",
      to: "codex",
      kind: "status",
      text: longAsciiText,
    });
    assert.equal(asciiRow.bodyFile, "messages/msg-ascii-600.md");
    assert.match(asciiRow.bodySha256, /^[0-9a-f]{64}$/);
    assert.ok(Buffer.byteLength(asciiRow.text, "utf8") <= 512, "ASCII spill pointer must be <= 512 UTF-8 bytes");
    assert.match(asciiRow.text, /messages\/msg-ascii-600\.md/);
    assert.equal(fs.readFileSync(path.join(stateDir, "messages", "msg-ascii-600.md"), "utf8"), `${longAsciiText}\n`);

    const multibyteText = "ă".repeat(300); // 300 chars = 600 UTF-8 bytes (> 512 B)
    const mbRow = post(stateDir, {
      id: "msg-utf8-600b",
      topic: "utf8-spill",
      from: "antigravity",
      to: "codex",
      kind: "status",
      text: multibyteText,
    });
    assert.equal(mbRow.bodyFile, "messages/msg-utf8-600b.md");
    assert.match(mbRow.bodySha256, /^[0-9a-f]{64}$/);
    assert.ok(Buffer.byteLength(mbRow.text, "utf8") <= 512, "multibyte UTF-8 spill pointer must be <= 512 UTF-8 bytes");
    assert.equal(mbRow.text.includes("\uFFFD"), false, "UTF-8 truncation must never split a multibyte sequence");
    assert.equal(fs.readFileSync(path.join(stateDir, "messages", "msg-utf8-600b.md"), "utf8"), `${multibyteText}\n`);

    // 5. validateReviewEvent rejects unpaired reportFile/reportSha256 and unsafe reportFile traversal fail-closed (exit 4).
    const reviewsLog = path.join(stateDir, "reviews.jsonl");
    const goodLog = fs.readFileSync(reviewsLog, "utf8");

    fs.writeFileSync(
      reviewsLog,
      goodLog + JSON.stringify({
        schemaVersion: 1, reviewId: "unpaired-1", ts: new Date().toISOString(),
        commitSha: headSha, author: "antigravity", reviewer: "grok", verdict: "approve",
        summary: "ok", reportFile: revBodyObj.reportFile,
      }) + "\n"
    );
    const unpairedFileCheck = runCoop(["review", "check", "--state-dir", stateDir, "--author", "antigravity", "--sha", headSha], { cwd: repo });
    assert.equal(unpairedFileCheck.status, 4);
    assert.match(unpairedFileCheck.stderr, /must both be present or both omitted/);

    fs.writeFileSync(
      reviewsLog,
      goodLog + JSON.stringify({
        schemaVersion: 1, reviewId: "unpaired-2", ts: new Date().toISOString(),
        commitSha: headSha, author: "antigravity", reviewer: "grok", verdict: "approve",
        summary: "ok", reportSha256: "a".repeat(64),
      }) + "\n"
    );
    const unpairedShaCheck = runCoop(["review", "list", "--state-dir", stateDir], { cwd: repo });
    assert.equal(unpairedShaCheck.status, 4);
    assert.match(unpairedShaCheck.stderr, /must both be present or both omitted/);

    fs.writeFileSync(
      reviewsLog,
      goodLog + JSON.stringify({
        schemaVersion: 1, reviewId: "bad-1", ts: new Date().toISOString(),
        commitSha: headSha, author: "antigravity", reviewer: "grok", verdict: "approve",
        summary: "ok", reportFile: "../config.json", reportSha256: "a".repeat(64),
      }) + "\n"
    );
    const badCheck = runCoop(["review", "list", "--state-dir", stateDir], { cwd: repo });
    assert.equal(badCheck.status, 4);
    assert.match(badCheck.stderr, /unsafe reportFile/);
  } finally {
    rmSafe(tmp);
  }
});
