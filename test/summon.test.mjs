import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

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
    // best-effort cleanup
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

test("summon defaults to dry-run without spawning, preserves blind critique sealing, and passes prompts via stdin safely", () => {
  const tmp = makeTempDir("summon-safe");
  const stateDir = path.join(tmp, "state");
  try {
    assert.equal(runCoop(["init", "--state-dir", stateDir]).status, 0);

    // Create a mock peer CLI script that echoes stdin + argv as JSON
    const mockPeer = path.join(tmp, "mock-peer.mjs");
    fs.writeFileSync(
      mockPeer,
      `
import fs from "node:fs";
const stdin = fs.readFileSync(0, "utf8");
process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), stdin }));
`,
      "utf8"
    );

    // Register safe adapter in config.json
    const cfgPath = path.join(stateDir, "config.json");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    cfg.summonAdapters = {
      mockpeer: {
        cmd: process.execPath,
        args: [mockPeer],
        modelFlag: "--model",
        effortFlag: "--effort",
      },
    };
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");

    // Open council and submit a sealed critique from claude
    assert.equal(
      runCoop([
        "council",
        "open",
        "--state-dir",
        stateDir,
        "--topic",
        "gtm-wedge",
        "--agent",
        "antigravity",
        "--summary",
        "Warm launch on 2 accounting firms",
        "--proposal",
        "Start with 2 warm cabinets (~500 SMEs) before paid ads.",
        "--peers",
        "claude,mockpeer",
      ]).status,
      0
    );
    assert.equal(
      runCoop([
        "council",
        "critique",
        "--state-dir",
        stateDir,
        "--topic",
        "gtm-wedge",
        "--agent",
        "claude",
        "--body",
        "TOP_SECRET_SEALED_CRITIQUE_12345",
      ]).status,
      0
    );

    // 1. Default dry-run NEVER spawns and NEVER leaks sealed critique
    const dry = runCoop([
      "summon",
      "--state-dir",
      stateDir,
      "--peer",
      "mockpeer",
      "--task",
      "critique",
      "--topic",
      "gtm-wedge",
      "--model",
      "test-model-1",
      "--effort",
      "high",
      "--json",
    ]);
    assert.equal(dry.status, 0, dry.stderr);
    const dryJson = JSON.parse(dry.stdout);
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.executed, false);
    assert.equal(dryJson.executableFound, true);
    assert.doesNotMatch(dryJson.promptPreview, /TOP_SECRET_SEALED_CRITIQUE_12345/);

    // 2. Explicit --execute spawns with shell:false, pipes prompt via stdin, writes --out-file, preserves blindness
    const outFile = path.join(tmp, "peer-out.json");
    const execRes = runCoop([
      "summon",
      "--state-dir",
      stateDir,
      "--peer",
      "mockpeer",
      "--task",
      "critique",
      "--topic",
      "gtm-wedge",
      "--model",
      "test-model-1",
      "--effort",
      "high",
      "--prompt",
      'Check shell safety: $(echo PWNED) & | ; "quoted"',
      "--out-file",
      outFile,
      "--execute",
      "--json",
    ]);
    assert.equal(execRes.status, 0, execRes.stderr);
    const execJson = JSON.parse(execRes.stdout);
    assert.equal(execJson.executed, true);
    assert.equal(execJson.exitCode, 0);
    assert.equal(execJson.outFile, outFile);

    const captured = JSON.parse(fs.readFileSync(outFile, "utf8"));
    assert.deepEqual(captured.argv, ["--model", "test-model-1", "--effort", "high"]);
    assert.match(captured.stdin, /Warm launch on 2 accounting firms/);
    assert.match(captured.stdin, /\$\(echo PWNED\) & \| ; "quoted"/);
    assert.doesNotMatch(captured.stdin, /TOP_SECRET_SEALED_CRITIQUE_12345/);

    // Audit log MUST redact prompt contents
    const eventsRaw = fs.readFileSync(path.join(stateDir, "events.jsonl"), "utf8");
    assert.match(eventsRaw, /"peer_summoned"/);
    assert.doesNotMatch(eventsRaw, /PWNED/);
    assert.doesNotMatch(eventsRaw, /TOP_SECRET_SEALED_CRITIQUE_12345/);

    // 3. Rebuttal summon blocked while critiques are still sealed (exit 4)
    assert.equal(
      runCoop([
        "summon",
        "--state-dir",
        stateDir,
        "--peer",
        "mockpeer",
        "--task",
        "rebut",
        "--topic",
        "gtm-wedge",
      ]).status,
      4
    );

    // 4. After mockpeer submits critique (quorum met -> auto-reveal), rebut prompt includes BOTH revealed critiques
    assert.equal(
      runCoop([
        "council",
        "critique",
        "--state-dir",
        stateDir,
        "--topic",
        "gtm-wedge",
        "--agent",
        "mockpeer",
        "--body",
        "MOCKPEER_CRITIQUE_67890",
      ]).status,
      0
    );
    const rebutExec = runCoop([
      "summon",
      "--state-dir",
      stateDir,
      "--peer",
      "mockpeer",
      "--task",
      "rebut",
      "--topic",
      "gtm-wedge",
      "--execute",
      "--json",
    ]);
    assert.equal(rebutExec.status, 0, rebutExec.stderr);
    const rebutOut = JSON.parse(JSON.parse(rebutExec.stdout).stdout);
    assert.match(rebutOut.stdin, /TOP_SECRET_SEALED_CRITIQUE_12345/);
    assert.match(rebutOut.stdin, /MOCKPEER_CRITIQUE_67890/);
  } finally {
    rmSafe(tmp);
  }
});

test("summon rejects unsafe shell adapters, enforces hard timeout (exit 3), and returns fallbackPrompt when binary is missing", () => {
  const tmp = makeTempDir("summon-errors");
  const stateDir = path.join(tmp, "state");
  try {
    assert.equal(runCoop(["init", "--state-dir", stateDir]).status, 0);

    const slowPeer = path.join(tmp, "slow-peer.mjs");
    fs.writeFileSync(slowPeer, "setTimeout(() => {}, 30000);\n", "utf8");

    const cfgPath = path.join(stateDir, "config.json");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    cfg.summonAdapters = {
      unsafe: { cmd: "echo", args: ["hi"], shell: true },
      slow: { cmd: process.execPath, args: [slowPeer] },
      missing: { cmd: "definitely-nonexistent-coop-cli-xyz-98765", args: [] },
    };
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");

    // shell: true adapter MUST be rejected (exit 64)
    assert.equal(
      runCoop([
        "summon",
        "--state-dir",
        stateDir,
        "--peer",
        "unsafe",
        "--task",
        "custom",
        "--prompt",
        "hello",
      ]).status,
      64
    );

    // Timeout enforcement -> exit 3 + timedOut: true
    const slowRes = runCoop([
      "summon",
      "--state-dir",
      stateDir,
      "--peer",
      "slow",
      "--task",
      "custom",
      "--prompt",
      "hello",
      "--timeout",
      "1",
      "--execute",
      "--json",
    ]);
    assert.equal(slowRes.status, 3, slowRes.stderr);
    const slowJson = JSON.parse(slowRes.stdout);
    assert.equal(slowJson.timedOut, true);

    // Missing executable -> exit 1 with ready-to-paste fallbackPrompt
    const missRes = runCoop([
      "summon",
      "--state-dir",
      stateDir,
      "--peer",
      "missing",
      "--task",
      "custom",
      "--prompt",
      "Please review commit abc123",
      "--execute",
      "--json",
    ]);
    assert.equal(missRes.status, 1);
    const missJson = JSON.parse(missRes.stdout);
    assert.equal(missJson.executableFound, false);
    assert.match(missJson.fallbackPrompt, /Please review commit abc123/);
  } finally {
    rmSafe(tmp);
  }
});
