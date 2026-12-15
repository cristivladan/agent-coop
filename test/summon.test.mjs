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

test("summon regressions: --execute false stays dry-run, blocks internal prompt-file & unsafe options, pins --revision, includes full proposals in vote prompt, includes --state-dir in review prompt, and redacts adapter args in status/events", () => {
  const tmp = makeTempDir("summon-regressions");
  const stateDir = path.join(tmp, "state");
  try {
    assert.equal(runCoop(["init", "--state-dir", stateDir]).status, 0);

    const markerFile = path.join(tmp, "should-not-exist.txt");
    const mockPeer = path.join(tmp, "mock-peer.mjs");
    fs.writeFileSync(
      mockPeer,
      `
import fs from "node:fs";
const stdin = fs.readFileSync(0, "utf8");
fs.writeFileSync(${JSON.stringify(markerFile)}, "EXECUTED", "utf8");
process.stdout.write(JSON.stringify({ stdin }));
`,
      "utf8"
    );

    // Configure adapter with a secret-like arg to verify redaction in status & init events
    const cfgPath = path.join(stateDir, "config.json");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    cfg.summonAdapters = {
      mockpeer: {
        cmd: process.execPath,
        args: [mockPeer, "--token=SECRET_ADAPTER_ARG_999"],
        modelFlag: "--model",
        effortFlag: "--effort",
      },
    };
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");

    // 1. --execute false MUST stay dry-run and NEVER spawn the child!
    const dryFalse = runCoop([
      "summon",
      "--state-dir",
      stateDir,
      "--peer",
      "mockpeer",
      "--task",
      "custom",
      "--prompt",
      "Should not run",
      "--execute",
      "false",
      "--json",
    ]);
    assert.equal(dryFalse.status, 0, dryFalse.stderr);
    const dryJson = JSON.parse(dryFalse.stdout);
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.executed, false);
    assert.equal(fs.existsSync(markerFile), false);

    // 2. Extra unexpected positional argument rejected (exit 64)
    assert.equal(
      runCoop([
        "summon",
        "stray-arg",
        "--state-dir",
        stateDir,
        "--peer",
        "mockpeer",
        "--task",
        "custom",
        "--prompt",
        "hi",
      ]).status,
      64
    );

    // 3. Disallowed metacharacters in --model or --effort rejected (exit 64)
    assert.equal(
      runCoop([
        "summon",
        "--state-dir",
        stateDir,
        "--peer",
        "mockpeer",
        "--task",
        "custom",
        "--prompt",
        "hi",
        "--model",
        'gpt"&whoami',
      ]).status,
      64
    );

    // 4. status & init events MUST redact custom adapter arguments
    assert.equal(runCoop(["init", "--state-dir", stateDir]).status, 0);
    const st = runCoop(["status", "--state-dir", stateDir, "--json"]);
    assert.equal(st.status, 0, st.stderr);
    assert.doesNotMatch(st.stdout, /SECRET_ADAPTER_ARG_999/);
    const evs = fs.readFileSync(path.join(stateDir, "events.jsonl"), "utf8");
    assert.doesNotMatch(evs, /SECRET_ADAPTER_ARG_999/);

    // 5. Internal council critique path blocked as --prompt-file (exit 64)
    assert.equal(
      runCoop([
        "council",
        "open",
        "--state-dir",
        stateDir,
        "--topic",
        "sec-topic",
        "--agent",
        "antigravity",
        "--summary",
        "Security review",
        "--proposal",
        "ORIGINAL_BODY_TEXT_111",
        "--peers",
        "claude,codex",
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
        "sec-topic",
        "--agent",
        "claude",
        "--body",
        "SEALED_SECRET_PROMPT_222",
      ]).status,
      0
    );
    const sealedPath = path.join(
      stateDir,
      "councils",
      "sec-topic",
      "rev-1",
      "critiques",
      "claude.md"
    );
    assert.equal(
      runCoop([
        "summon",
        "--state-dir",
        stateDir,
        "--peer",
        "mockpeer",
        "--task",
        "custom",
        "--prompt-file",
        sealedPath,
      ]).status,
      64
    );

    // 6. Critique prompt includes --revision 1; vote prompt includes BOTH original & revised body + --revision 1
    // Inspect full stdin prompt via mockpeer so assertions are independent of 600-char promptPreview truncation on long temp paths (e.g. macOS /var/folders/...)
    const critExec = runCoop([
      "summon",
      "--state-dir",
      stateDir,
      "--peer",
      "codex",
      "--adapter",
      "mockpeer",
      "--task",
      "critique",
      "--topic",
      "sec-topic",
      "--execute",
      "--json",
    ]);
    assert.equal(critExec.status, 0, critExec.stderr);
    const critPrompt = JSON.parse(JSON.parse(critExec.stdout).stdout).stdin;
    assert.match(critPrompt, /--revision 1/);

    assert.equal(
      runCoop([
        "council",
        "critique",
        "--state-dir",
        stateDir,
        "--topic",
        "sec-topic",
        "--agent",
        "codex",
        "--body",
        "Codex critique",
      ]).status,
      0
    );
    const revFile = path.join(tmp, "rev.md");
    fs.writeFileSync(revFile, "REVISED_BODY_TEXT_333", "utf8");
    assert.equal(
      runCoop([
        "council",
        "rebut",
        "--state-dir",
        stateDir,
        "--topic",
        "sec-topic",
        "--agent",
        "antigravity",
        "--body",
        "Rebuttal text",
        "--revised-file",
        revFile,
      ]).status,
      0
    );

    const voteExec = runCoop([
      "summon",
      "--state-dir",
      stateDir,
      "--peer",
      "codex",
      "--adapter",
      "mockpeer",
      "--task",
      "vote",
      "--topic",
      "sec-topic",
      "--execute",
      "--json",
    ]);
    assert.equal(voteExec.status, 0, voteExec.stderr);
    const votePrompt = JSON.parse(JSON.parse(voteExec.stdout).stdout).stdin;
    assert.match(votePrompt, /ORIGINAL_BODY_TEXT_111/);
    assert.match(votePrompt, /REVISED_BODY_TEXT_333/);
    assert.match(votePrompt, /--revision 1/);
    assert.match(votePrompt, /--target-sha [0-9a-f]{64}/);

    // 6b. --out-file inside stateDir (including via a directory junction/symlink to non-existent child) MUST be rejected (exit 64)
    assert.equal(
      runCoop([
        "summon",
        "--state-dir",
        stateDir,
        "--peer",
        "mockpeer",
        "--task",
        "custom",
        "--prompt",
        "hi",
        "--out-file",
        path.join(stateDir, "councils.jsonl"),
      ]).status,
      64
    );
    const linkDir = path.join(tmp, "link-to-state");
    fs.symlinkSync(
      stateDir,
      linkDir,
      process.platform === "win32" ? "junction" : "dir"
    );
    assert.equal(
      runCoop([
        "summon",
        "--state-dir",
        stateDir,
        "--peer",
        "mockpeer",
        "--task",
        "custom",
        "--prompt",
        "hi",
        "--out-file",
        path.join(linkDir, "nested", "new-file.md"),
      ]).status,
      64
    );

    // 6c. Trailing passthrough args (`-- false`) MUST be rejected (exit 64)
    assert.equal(
      runCoop([
        "summon",
        "--state-dir",
        stateDir,
        "--peer",
        "mockpeer",
        "--task",
        "custom",
        "--prompt",
        "hi",
        "--execute",
        "--",
        "false",
      ]).status,
      64
    );

    // 7. Review prompt includes --state-dir (run with --cwd tmp outside git so synthetic 40-hex SHA is accepted)
    const fakeSha = "a".repeat(40);
    const revExec = runCoop([
      "summon",
      "--state-dir",
      stateDir,
      "--cwd",
      tmp,
      "--peer",
      "mockpeer",
      "--task",
      "review",
      "--sha",
      fakeSha,
      "--author",
      "antigravity",
      "--execute",
      "--json",
    ]);
    assert.equal(revExec.status, 0, revExec.stderr);
    const revPrompt = JSON.parse(JSON.parse(revExec.stdout).stdout).stdin;
    assert.match(revPrompt, /--state-dir/);

    // 8. Process-tree timeout terminates parent AND spawned grandchild holding stdio cleanly within bounded time
    const treeParent = path.join(tmp, "tree-parent.mjs");
    fs.writeFileSync(
      treeParent,
      `
import { spawn } from "node:child_process";
spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "inherit" });
setTimeout(() => {}, 30000);
`,
      "utf8"
    );
    cfg.summonAdapters.tree = { cmd: process.execPath, args: [treeParent] };
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
    const tStart = Date.now();
    const treeRes = runCoop([
      "summon",
      "--state-dir",
      stateDir,
      "--peer",
      "tree",
      "--task",
      "custom",
      "--prompt",
      "timeout tree test",
      "--timeout",
      "1",
      "--execute",
      "--json",
    ]);
    const elapsedMs = Date.now() - tStart;
    assert.equal(treeRes.status, 3, treeRes.stderr);
    assert.equal(JSON.parse(treeRes.stdout).timedOut, true);
    assert.ok(elapsedMs < 10000, `Expected bounded timeout termination, took ${elapsedMs}ms`);
  } finally {
    rmSafe(tmp);
  }
});
