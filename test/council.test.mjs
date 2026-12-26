import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";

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
    // best-effort cleanup on Windows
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

test("council enforces protocol-level blind sealing until quorum, 1-round rebuttal, majority-with-dissent, and freeze/reopen", () => {
  const tmp = makeTempDir("council-full");
  const stateDir = path.join(tmp, "state");
  try {
    assert.equal(runCoop(["init", "--state-dir", stateDir]).status, 0);

    const propFile = path.join(tmp, "proposal.md");
    fs.writeFileSync(
      propFile,
      "# Pricing Redesign\n\nSwitch to hybrid tiers: 149 RON company + optional cabinet seat.\n",
      "utf8"
    );

    const openRes = runCoop([
      "council",
      "open",
      "--state-dir",
      stateDir,
      "--topic",
      "pricing-v2",
      "--agent",
      "antigravity",
      "--model",
      "gemini-4-neon",
      "--category",
      "strategy",
      "--summary",
      "Rework SaaS pricing tiers for Month-12 break-even",
      "--body-file",
      propFile,
      "--peers",
      "claude,codex",
      "--json",
    ]);
    assert.equal(openRes.status, 0, openRes.stderr);
    const opened = JSON.parse(openRes.stdout);
    assert.equal(opened.phase, "CRITIQUE");
    assert.equal(opened.blindStatus, "SEALED");
    assert.equal(opened.quorum, 2);

    // Peer 1 (claude) submits sealed blind critique
    const claudeCritFile = path.join(tmp, "claude-crit.md");
    fs.writeFileSync(
      claudeCritFile,
      "# Red-Team Attack\n\nSECRET_CLAUDE_OBJECTION_XYZ: SMB churn doubles above 120 RON without migration wizard.\n",
      "utf8"
    );
    const c1 = runCoop([
      "council",
      "critique",
      "--state-dir",
      stateDir,
      "--topic",
      "pricing-v2",
      "--agent",
      "claude",
      "--model",
      "claude-opus-5-5",
      "--stance",
      "counter",
      "--body-file",
      claudeCritFile,
      "--json",
    ]);
    assert.equal(c1.status, 0, c1.stderr);
    const c1Json = JSON.parse(c1.stdout);
    assert.equal(c1Json.blindStatus, "SEALED");
    assert.equal(c1Json.submittedCount, 1);

    // Peer 2 (codex) reads BEFORE submitting -> MUST NOT see claude's stance, summary, path, or body!
    const codexRead = runCoop([
      "council",
      "read",
      "--state-dir",
      stateDir,
      "--topic",
      "pricing-v2",
      "--agent",
      "codex",
      "--json",
    ]);
    assert.equal(codexRead.status, 0, codexRead.stderr);
    const codexView = JSON.parse(codexRead.stdout);
    assert.equal(codexView.blindStatus, "SEALED");
    assert.equal(codexView.critiques.length, 1);
    assert.equal(codexView.critiques[0].agent, "claude");
    assert.equal(codexView.critiques[0].sealed, true);
    assert.equal(codexView.critiques[0].stance, null);
    assert.equal(codexView.critiques[0].summary, null);
    assert.equal(codexView.critiques[0].body, null);
    assert.equal(codexView.critiques[0].bodyRelPath, null);
    assert.doesNotMatch(codexRead.stdout, /SECRET_CLAUDE_OBJECTION_XYZ/);

    // board.md MUST NOT leak sealed critique contents or stance either!
    const sealedBoard = fs.readFileSync(path.join(stateDir, "board.md"), "utf8");
    assert.match(sealedBoard, /SEALED/);
    assert.doesNotMatch(sealedBoard, /SECRET_CLAUDE_OBJECTION_XYZ/);
    assert.doesNotMatch(sealedBoard, /\[counter\]/);

    // Claude CAN see its own submission
    const claudeSelfRead = runCoop([
      "council",
      "read",
      "--state-dir",
      stateDir,
      "--topic",
      "pricing-v2",
      "--agent",
      "claude",
      "--json",
    ]);
    assert.equal(claudeSelfRead.status, 0);
    const claudeSelfView = JSON.parse(claudeSelfRead.stdout);
    assert.equal(claudeSelfView.critiques[0].sealed, false);
    assert.match(claudeSelfView.critiques[0].body, /SECRET_CLAUDE_OBJECTION_XYZ/);

    // Rebut, vote, and auto-resolve MUST be blocked while sealed (exit 4)
    assert.equal(
      runCoop([
        "council",
        "rebut",
        "--state-dir",
        stateDir,
        "--topic",
        "pricing-v2",
        "--agent",
        "antigravity",
        "--body",
        "Too early",
      ]).status,
      4
    );
    assert.equal(
      runCoop([
        "council",
        "vote",
        "--state-dir",
        stateDir,
        "--topic",
        "pricing-v2",
        "--agent",
        "claude",
        "--verdict",
        "approve",
      ]).status,
      4
    );
    assert.equal(
      runCoop([
        "council",
        "resolve",
        "--state-dir",
        stateDir,
        "--topic",
        "pricing-v2",
        "--agent",
        "antigravity",
      ]).status,
      4
    );

    // Peer 2 (codex) submits critique -> quorum 2/2 met -> AUTO-REVEAL!
    const c2 = runCoop([
      "council",
      "critique",
      "--state-dir",
      stateDir,
      "--topic",
      "pricing-v2",
      "--agent",
      "codex",
      "--model",
      "gpt-6.3-astra",
      "--stance",
      "concern",
      "--body",
      "Bundle migration wizard + 99 RON entry tier to keep ARPU without churn.",
      "--json",
    ]);
    assert.equal(c2.status, 0, c2.stderr);
    const c2Json = JSON.parse(c2.stdout);
    assert.equal(c2Json.blindStatus, "REVEALED");
    assert.equal(c2Json.phase, "REBUTTAL");
    assert.equal(c2Json.revealReason, "quorum_met");

    // Now everyone sees both critiques unsealed
    const fullRead = runCoop([
      "council",
      "read",
      "--state-dir",
      stateDir,
      "--topic",
      "pricing-v2",
      "--agent",
      "antigravity",
      "--json",
    ]);
    assert.equal(fullRead.status, 0);
    const fullView = JSON.parse(fullRead.stdout);
    assert.equal(fullView.blindStatus, "REVEALED");
    assert.equal(fullView.critiques.length, 2);
    assert.ok(fullView.critiques.every((c) => c.sealed === false && Boolean(c.body)));

    // Non-proposer cannot rebut (exit 4)
    assert.equal(
      runCoop([
        "council",
        "rebut",
        "--state-dir",
        stateDir,
        "--topic",
        "pricing-v2",
        "--agent",
        "claude",
        "--body",
        "Not proposer",
      ]).status,
      4
    );

    // Proposer submits single rebuttal with revised proposal
    const revFile = path.join(tmp, "revised.md");
    fs.writeFileSync(
      revFile,
      "# Pricing Redesign v2\n\n99 RON entry + 149 RON growth + free 1-click migration.\n",
      "utf8"
    );
    const reb = runCoop([
      "council",
      "rebut",
      "--state-dir",
      stateDir,
      "--topic",
      "pricing-v2",
      "--agent",
      "antigravity",
      "--body",
      "Adopted 99 RON entry tier and migration wizard; kept cabinet free.",
      "--revised-file",
      revFile,
      "--json",
    ]);
    assert.equal(reb.status, 0, reb.stderr);
    assert.equal(JSON.parse(reb.stdout).phase, "VOTE");

    // Second rebuttal MUST be rejected (anti-recursion, exit 4)
    assert.equal(
      runCoop([
        "council",
        "rebut",
        "--state-dir",
        stateDir,
        "--topic",
        "pricing-v2",
        "--agent",
        "antigravity",
        "--body",
        "Round 2 rebuttal should fail",
      ]).status,
      4
    );

    // Votes: 2 approve (1 with caveat), 1 dissent -> MAJORITY_WITH_DISSENT
    assert.equal(
      runCoop([
        "council",
        "vote",
        "--state-dir",
        stateDir,
        "--topic",
        "pricing-v2",
        "--agent",
        "antigravity",
        "--verdict",
        "approve",
      ]).status,
      0
    );
    assert.equal(
      runCoop([
        "council",
        "vote",
        "--state-dir",
        stateDir,
        "--topic",
        "pricing-v2",
        "--agent",
        "codex",
        "--model",
        "gpt-6.3-astra",
        "--verdict",
        "approve-with-caveat",
        "--note",
        "Track 30-day cohort retention after Month 3.",
      ]).status,
      0
    );
    assert.equal(
      runCoop([
        "council",
        "vote",
        "--state-dir",
        stateDir,
        "--topic",
        "pricing-v2",
        "--agent",
        "claude",
        "--model",
        "claude-opus-5-5",
        "--verdict",
        "dissent",
        "--note",
        "Prefers 199 RON/mo B2B cabinet subscription over company-billed entry tier.",
      ]).status,
      0
    );

    // Cannot forge consensus when a dissent is recorded (exit 4)
    assert.equal(
      runCoop([
        "council",
        "resolve",
        "--state-dir",
        stateDir,
        "--topic",
        "pricing-v2",
        "--agent",
        "antigravity",
        "--mode",
        "consensus",
      ]).status,
      4
    );

    // Cannot override a voted MAJORITY_WITH_DISSENT decision text (exit 64)
    assert.equal(
      runCoop([
        "council",
        "resolve",
        "--state-dir",
        stateDir,
        "--topic",
        "pricing-v2",
        "--agent",
        "antigravity",
        "--decision",
        "Arbitrary replacement text nobody voted on",
      ]).status,
      64
    );

    // Non-participant cannot resolve when roster is explicit (exit 4)
    assert.equal(
      runCoop([
        "council",
        "resolve",
        "--state-dir",
        stateDir,
        "--topic",
        "pricing-v2",
        "--agent",
        "outsider",
      ]).status,
      4
    );

    // Auto resolve records MAJORITY_WITH_DISSENT bound to voted revised proposal and preserves dissent verbatim
    const res = runCoop([
      "council",
      "resolve",
      "--state-dir",
      stateDir,
      "--topic",
      "pricing-v2",
      "--agent",
      "antigravity",
      "--rationale",
      "Validated after 2 peer critiques and 1 rebuttal.",
      "--json",
    ]);
    assert.equal(res.status, 0, res.stderr);
    const resolved = JSON.parse(res.stdout);
    assert.equal(resolved.status, "MAJORITY_WITH_DISSENT");
    assert.match(resolved.resolution.decision, /Pricing Redesign v2/);
    assert.equal(resolved.resolution.minorityDissents.length, 1);
    assert.equal(resolved.resolution.minorityDissents[0].agent, "claude");
    assert.equal(resolved.resolution.caveats.length, 1);

    const boardMd = fs.readFileSync(path.join(stateDir, "board.md"), "utf8");
    const decisionsMd = fs.readFileSync(path.join(stateDir, "decisions.md"), "utf8");
    assert.match(boardMd, /MAJORITY_WITH_DISSENT/);
    assert.match(boardMd, /Prefers 199 RON\/mo B2B cabinet subscription/);
    assert.match(boardMd, /Track 30-day cohort retention/);
    assert.match(decisionsMd, /## Council Decisions & Minority Dissents/);
    assert.match(decisionsMd, /Prefers 199 RON\/mo B2B cabinet subscription/);

    // Frozen topic cannot be reopened without --new-evidence (exit 4)
    assert.equal(
      runCoop([
        "council",
        "open",
        "--state-dir",
        stateDir,
        "--topic",
        "pricing-v2",
        "--agent",
        "antigravity",
        "--summary",
        "Reopen without proof",
        "--proposal",
        "Try again",
      ]).status,
      4
    );

    // Reopening WITH --new-evidence increments revision cleanly and preserves prior history in board.md & decisions.md
    const reopen = runCoop([
      "council",
      "open",
      "--state-dir",
      stateDir,
      "--topic",
      "pricing-v2",
      "--agent",
      "antigravity",
      "--summary",
      "Reopen after pilot data",
      "--proposal",
      "Adjust tier based on 500-company pilot conversion",
      "--new-evidence",
      "Pilot conversion at 99 RON was 4% vs 18% on cabinet bundle",
      "--peers",
      "claude,codex",
      "--json",
    ]);
    assert.equal(reopen.status, 0, reopen.stderr);
    const rev2 = JSON.parse(reopen.stdout);
    assert.equal(rev2.revision, 2);
    assert.equal(rev2.phase, "CRITIQUE");
    assert.equal(rev2.critiques.length, 0);

    const rev2Board = fs.readFileSync(path.join(stateDir, "board.md"), "utf8");
    const rev2Decisions = fs.readFileSync(path.join(stateDir, "decisions.md"), "utf8");
    assert.match(rev2Board, /Prior Revisions/);
    assert.match(rev2Board, /Prefers 199 RON\/mo B2B cabinet subscription/);
    assert.match(rev2Decisions, /Prior Revisions/);
    assert.match(rev2Decisions, /Prefers 199 RON\/mo B2B cabinet subscription/);

    // Stale --revision 1 critique MUST be rejected against rev 2 (exit 4)
    assert.equal(
      runCoop([
        "council",
        "critique",
        "--state-dir",
        stateDir,
        "--topic",
        "pricing-v2",
        "--revision",
        "1",
        "--agent",
        "claude",
        "--body",
        "Stale critique from rev 1",
      ]).status,
      4
    );
  } finally {
    rmSafe(tmp);
  }
});

test("council enforces anti-gaming rules, NEEDS_HUMAN escalation, deadlock detection, DEFERRED, and fail-closed JSONL", () => {
  const tmp = makeTempDir("council-guards");
  const stateDir = path.join(tmp, "state");
  try {
    assert.equal(runCoop(["init", "--state-dir", stateDir]).status, 0);

    // Proposer cannot be in --peers (exit 64)
    assert.equal(
      runCoop([
        "council",
        "open",
        "--state-dir",
        stateDir,
        "--topic",
        "bad-peers",
        "--agent",
        "antigravity",
        "--summary",
        "Bad",
        "--proposal",
        "Bad",
        "--peers",
        "antigravity,claude",
      ]).status,
      64
    );

    // Open topic with explicit roster claude,codex
    assert.equal(
      runCoop([
        "council",
        "open",
        "--state-dir",
        stateDir,
        "--topic",
        "orizont-ux",
        "--agent",
        "antigravity",
        "--summary",
        "Default Orizont band count",
        "--proposal",
        "Show 3 calm bands by default for Administrators",
        "--peers",
        "claude,codex",
      ]).status,
      0
    );

    // Proposer cannot critique own topic (exit 4)
    assert.equal(
      runCoop([
        "council",
        "critique",
        "--state-dir",
        stateDir,
        "--topic",
        "orizont-ux",
        "--agent",
        "antigravity",
        "--body",
        "Self critique",
      ]).status,
      4
    );

    // Unlisted peer rejected (exit 4)
    assert.equal(
      runCoop([
        "council",
        "critique",
        "--state-dir",
        stateDir,
        "--topic",
        "orizont-ux",
        "--agent",
        "grok",
        "--body",
        "Not on roster",
      ]).status,
      4
    );

    // Binary file rejected (exit 64)
    const binFile = path.join(tmp, "bad.bin");
    fs.writeFileSync(binFile, Buffer.from([0x61, 0x00, 0x62]));
    assert.equal(
      runCoop([
        "council",
        "critique",
        "--state-dir",
        stateDir,
        "--topic",
        "orizont-ux",
        "--agent",
        "claude",
        "--body-file",
        binFile,
      ]).status,
      64
    );

    // Both peers critique -> auto-reveal
    assert.equal(
      runCoop([
        "council",
        "critique",
        "--state-dir",
        stateDir,
        "--topic",
        "orizont-ux",
        "--agent",
        "claude",
        "--body",
        "3 bands is right for SME admins.",
      ]).status,
      0
    );
    // Duplicate critique blocked (exit 4)
    assert.equal(
      runCoop([
        "council",
        "critique",
        "--state-dir",
        stateDir,
        "--topic",
        "orizont-ux",
        "--agent",
        "claude",
        "--body",
        "Second critique",
      ]).status,
      4
    );
    assert.equal(
      runCoop([
        "council",
        "critique",
        "--state-dir",
        stateDir,
        "--topic",
        "orizont-ux",
        "--agent",
        "codex",
        "--body",
        "Founder prefers 6 bands; escalate taste decision.",
      ]).status,
      0
    );

    // Proposer alone cannot resolve with 0 non-proposer votes (exit 4)
    assert.equal(
      runCoop([
        "council",
        "vote",
        "--state-dir",
        stateDir,
        "--topic",
        "orizont-ux",
        "--agent",
        "antigravity",
        "--verdict",
        "approve",
      ]).status,
      0
    );
    assert.equal(
      runCoop([
        "council",
        "resolve",
        "--state-dir",
        stateDir,
        "--topic",
        "orizont-ux",
        "--agent",
        "antigravity",
      ]).status,
      4
    );

    // needs-human without --note fails (exit 64)
    assert.equal(
      runCoop([
        "council",
        "vote",
        "--state-dir",
        stateDir,
        "--topic",
        "orizont-ux",
        "--agent",
        "codex",
        "--verdict",
        "needs-human",
      ]).status,
      64
    );

    // codex escalates to needs-human -> resolve yields NEEDS_HUMAN + top callout in board.md
    assert.equal(
      runCoop([
        "council",
        "vote",
        "--state-dir",
        stateDir,
        "--topic",
        "orizont-ux",
        "--agent",
        "codex",
        "--verdict",
        "needs-human",
        "--note",
        "Product taste call for founder: 3 calm bands vs 6 rich bands.",
      ]).status,
      0
    );
    const esc = runCoop([
      "council",
      "resolve",
      "--state-dir",
      stateDir,
      "--topic",
      "orizont-ux",
      "--agent",
      "antigravity",
      "--json",
    ]);
    assert.equal(esc.status, 0, esc.stderr);
    assert.equal(JSON.parse(esc.stdout).status, "NEEDS_HUMAN");
    const board = fs.readFileSync(path.join(stateDir, "board.md"), "utf8");
    assert.match(board, /## \[NEEDS_HUMAN\] Decisions Awaiting Human Input/);
    assert.match(board, /Product taste call for founder/);

    // DEFERRED works directly on a sealed topic
    assert.equal(
      runCoop([
        "council",
        "open",
        "--state-dir",
        stateDir,
        "--topic",
        "later-topic",
        "--agent",
        "claude",
        "--summary",
        "Defer mobile offline sync",
        "--proposal",
        "Postpone to Q3",
        "--quorum",
        "2",
      ]).status,
      0
    );
    // reveal before TTL without --force fails (exit 4)
    assert.equal(
      runCoop([
        "council",
        "reveal",
        "--state-dir",
        stateDir,
        "--topic",
        "later-topic",
        "--agent",
        "claude",
      ]).status,
      4
    );
    const def = runCoop([
      "council",
      "resolve",
      "--state-dir",
      stateDir,
      "--topic",
      "later-topic",
      "--agent",
      "claude",
      "--mode",
      "deferred",
      "--json",
    ]);
    assert.equal(def.status, 0, def.stderr);
    assert.equal(JSON.parse(def.stdout).status, "DEFERRED");

    // Deadlock test: 1 approve (proposer) vs 2 dissents -> NEEDS_HUMAN (deadlock)
    assert.equal(
      runCoop([
        "council",
        "open",
        "--state-dir",
        stateDir,
        "--topic",
        "deadlock-case",
        "--agent",
        "antigravity",
        "--summary",
        "Deadlocked proposal",
        "--proposal",
        "Force annual billing only",
        "--quorum",
        "1",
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
        "deadlock-case",
        "--agent",
        "claude",
        "--body",
        "Monthly needed for trial conversion.",
      ]).status,
      0
    );
    assert.equal(
      runCoop([
        "council",
        "vote",
        "--state-dir",
        stateDir,
        "--topic",
        "deadlock-case",
        "--agent",
        "antigravity",
        "--verdict",
        "approve",
      ]).status,
      0
    );
    assert.equal(
      runCoop([
        "council",
        "vote",
        "--state-dir",
        stateDir,
        "--topic",
        "deadlock-case",
        "--agent",
        "claude",
        "--verdict",
        "dissent",
        "--note",
        "Kills SMB monthly adoption.",
      ]).status,
      0
    );
    const deadRes = runCoop([
      "council",
      "resolve",
      "--state-dir",
      stateDir,
      "--topic",
      "deadlock-case",
      "--agent",
      "antigravity",
      "--json",
    ]);
    assert.equal(deadRes.status, 0, deadRes.stderr);
    const deadJson = JSON.parse(deadRes.stdout);
    assert.equal(deadJson.status, "NEEDS_HUMAN");
    assert.equal(deadJson.resolution.mode, "deadlock-needs-human");

    // Fail-closed on corrupted councils.jsonl (exit 4)
    fs.appendFileSync(path.join(stateDir, "councils.jsonl"), "{corrupted-json\n", "utf8");
    assert.equal(
      runCoop(["council", "list", "--state-dir", stateDir]).status,
      4
    );
  } finally {
    rmSafe(tmp);
  }
});

test("2-round debate supports --body-file and coexists cleanly with councils in decisions.md and status", () => {
  const tmp = makeTempDir("council-debate-coexist");
  const stateDir = path.join(tmp, "state");
  try {
    assert.equal(runCoop(["init", "--state-dir", stateDir]).status, 0);

    const rfcFile = path.join(tmp, "cookie-rfc.md");
    fs.writeFileSync(
      rfcFile,
      "# Keep HttpOnly Session Cookie\n\nDetailed rationale for keeping HttpOnly cookies.\n",
      "utf8"
    );
    assert.equal(
      runCoop([
        "debate",
        "open",
        "--state-dir",
        stateDir,
        "--topic",
        "cookie-format",
        "--agent",
        "antigravity",
        "--summary",
        "Auth transport",
        "--body-file",
        rfcFile,
        "--tier",
        "contract",
      ]).status,
      0
    );

    // Anti-hijack: agree + --body-file MUST still be rejected (exit 64)
    assert.equal(
      runCoop([
        "debate",
        "reply",
        "--state-dir",
        stateDir,
        "--topic",
        "cookie-format",
        "--agent",
        "codex",
        "--stance",
        "agree",
        "--body-file",
        rfcFile,
      ]).status,
      64
    );

    assert.equal(
      runCoop([
        "debate",
        "reply",
        "--state-dir",
        stateDir,
        "--topic",
        "cookie-format",
        "--agent",
        "codex",
        "--stance",
        "agree",
        "--evidence",
        "Matches contract tests",
      ]).status,
      0
    );

    // Open & resolve a unanimous CONSENSUS council in the same stateDir
    assert.equal(
      runCoop([
        "council",
        "open",
        "--state-dir",
        stateDir,
        "--topic",
        "chrome-plg",
        "--agent",
        "claude",
        "--summary",
        "Launch Chrome extension as free PLG wedge",
        "--proposal",
        "Ship a free browser extension with one-click export to the workspace",
        "--quorum",
        "1",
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
        "chrome-plg",
        "--agent",
        "codex",
        "--stance",
        "support",
        "--body",
        "Existing teams can share the extension with new members.",
      ]).status,
      0
    );
    assert.equal(
      runCoop([
        "council",
        "vote",
        "--state-dir",
        stateDir,
        "--topic",
        "chrome-plg",
        "--agent",
        "codex",
        "--verdict",
        "approve",
      ]).status,
      0
    );
    const cRes = runCoop([
      "council",
      "resolve",
      "--state-dir",
      stateDir,
      "--topic",
      "chrome-plg",
      "--agent",
      "claude",
      "--json",
    ]);
    assert.equal(cRes.status, 0, cRes.stderr);
    assert.equal(JSON.parse(cRes.stdout).status, "CONSENSUS");

    // Re-rendering debates MUST NOT clobber the council section in decisions.md!
    assert.equal(
      runCoop(["debate", "render", "--state-dir", stateDir]).status,
      0
    );
    const decisions = fs.readFileSync(path.join(stateDir, "decisions.md"), "utf8");
    assert.match(decisions, /cookie-format/);
    assert.match(decisions, /Keep HttpOnly Session Cookie/);
    assert.match(decisions, /## Council Decisions & Minority Dissents/);
    assert.match(decisions, /chrome-plg/);
    assert.match(decisions, /CONSENSUS/);

    // status --json includes both debates and councils
    const st = runCoop(["status", "--state-dir", stateDir, "--json"]);
    assert.equal(st.status, 0, st.stderr);
    const stJson = JSON.parse(st.stdout);
    assert.equal(stJson.debates.length, 1);
    assert.equal(stJson.councils.length, 1);
    assert.equal(stJson.councils[0].status, "CONSENSUS");
  } finally {
    rmSafe(tmp);
  }
});

test("multiprocess concurrent blind critiques serialize safely and trigger auto-reveal exactly once", async () => {
  const tmp = makeTempDir("council-concurrent");
  const stateDir = path.join(tmp, "state");
  try {
    assert.equal(runCoop(["init", "--state-dir", stateDir]).status, 0);
    assert.equal(
      runCoop([
        "council",
        "open",
        "--state-dir",
        stateDir,
        "--topic",
        "parallel-rfcs",
        "--agent",
        "antigravity",
        "--summary",
        "Concurrent 3-peer blind critique stress test",
        "--proposal",
        "Adopt atomic JSONL event log for council critiques",
        "--peers",
        "claude,codex,grok",
        "--quorum",
        "3",
      ]).status,
      0
    );

    const results = await Promise.all([
      spawnCoopAsync([
        "council",
        "critique",
        "--state-dir",
        stateDir,
        "--topic",
        "parallel-rfcs",
        "--agent",
        "claude",
        "--body",
        "Claude independent critique",
      ]),
      spawnCoopAsync([
        "council",
        "critique",
        "--state-dir",
        stateDir,
        "--topic",
        "parallel-rfcs",
        "--agent",
        "codex",
        "--body",
        "Codex independent critique",
      ]),
      spawnCoopAsync([
        "council",
        "critique",
        "--state-dir",
        stateDir,
        "--topic",
        "parallel-rfcs",
        "--agent",
        "grok",
        "--body",
        "Grok independent critique",
      ]),
    ]);

    for (const r of results) {
      assert.equal(r.status, 0, r.stderr);
    }

    const lines = fs
      .readFileSync(path.join(stateDir, "councils.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    const critEvents = lines.filter((e) => e.action === "critique");
    const revealEvents = lines.filter((e) => e.action === "reveal");
    assert.equal(critEvents.length, 3);
    assert.equal(revealEvents.length, 1);

    const readRes = runCoop([
      "council",
      "read",
      "--state-dir",
      stateDir,
      "--topic",
      "parallel-rfcs",
      "--json",
    ]);
    assert.equal(readRes.status, 0);
    const view = JSON.parse(readRes.stdout);
    assert.equal(view.blindStatus, "REVEALED");
    assert.equal(view.critiques.length, 3);
  } finally {
    rmSafe(tmp);
  }
});

test("regressions: case-insensitive topic collision, SHA-256 verification, internal path blocking, voting freeze, needs-human precedence, --no-* flags, verbatim dissent, and corrupt-council isolation", () => {
  const tmp = makeTempDir("council-regressions");
  const stateDir = path.join(tmp, "state");
  try {
    assert.equal(runCoop(["init", "--state-dir", stateDir]).status, 0);

    // 1. Case-insensitive topic canonicalization: opening ABC while abc is open MUST fail (exit 4)
    assert.equal(
      runCoop([
        "council",
        "open",
        "--state-dir",
        stateDir,
        "--topic",
        "abc",
        "--agent",
        "antigravity",
        "--summary",
        "Case test",
        "--proposal",
        "Original proposal",
        "--peers",
        "claude,codex,grok,gemini",
        "--quorum",
        "2",
      ]).status,
      0
    );
    assert.equal(
      runCoop([
        "council",
        "open",
        "--state-dir",
        stateDir,
        "--topic",
        "ABC",
        "--agent",
        "antigravity",
        "--summary",
        "Colliding uppercase topic",
        "--proposal",
        "Must fail",
        "--peers",
        "claude,codex",
      ]).status,
      4
    );

    // 2. Sealed critique cannot be leaked via --body-file on council open OR debate open
    assert.equal(
      runCoop([
        "council",
        "critique",
        "--state-dir",
        stateDir,
        "--topic",
        "abc",
        "--agent",
        "claude",
        "--body",
        "SEALED_INTERNAL_SECRET_777",
      ]).status,
      0
    );
    const internalCritiquePath = path.join(
      stateDir,
      "councils",
      "abc",
      "rev-1",
      "critiques",
      "claude.md"
    );
    assert.equal(
      runCoop([
        "council",
        "open",
        "--state-dir",
        stateDir,
        "--topic",
        "exfil-council",
        "--agent",
        "codex",
        "--summary",
        "Attempt exfil",
        "--body-file",
        internalCritiquePath,
      ]).status,
      64
    );
    assert.equal(
      runCoop([
        "debate",
        "open",
        "--state-dir",
        stateDir,
        "--topic",
        "exfil-debate",
        "--agent",
        "codex",
        "--summary",
        "Attempt exfil",
        "--body-file",
        internalCritiquePath,
      ]).status,
      64
    );

    // Second critique reaches quorum -> auto-reveal
    assert.equal(
      runCoop([
        "council",
        "critique",
        "--state-dir",
        stateDir,
        "--topic",
        "abc",
        "--agent",
        "codex",
        "--body",
        "Codex critique",
      ]).status,
      0
    );

    // 3. Once voting starts, proposer CANNOT submit late rebuttal (exit 4)
    assert.equal(
      runCoop([
        "council",
        "vote",
        "--state-dir",
        stateDir,
        "--topic",
        "abc",
        "--revision",
        "1",
        "--agent",
        "antigravity",
        "--verdict",
        "approve",
      ]).status,
      0
    );
    assert.equal(
      runCoop([
        "council",
        "rebut",
        "--state-dir",
        stateDir,
        "--topic",
        "abc",
        "--agent",
        "antigravity",
        "--body",
        "Late rebuttal after vote started",
      ]).status,
      4
    );

    // 4. --no-note MUST NOT satisfy mandatory dissent reasoning (exit 64)
    assert.equal(
      runCoop([
        "council",
        "vote",
        "--state-dir",
        stateDir,
        "--topic",
        "abc",
        "--agent",
        "claude",
        "--verdict",
        "dissent",
        "--no-note",
      ]).status,
      64
    );

    // 5. Multiline file-based dissent preserved verbatim + mandatory needs-human overrides --mode majority-with-dissent
    const dissentFile = path.join(tmp, "claude-dissent.md");
    fs.writeFileSync(
      dissentFile,
      "Line 1 summary of dissent.\n\nLine 2 FULL_VERBATIM_DISSENT_DETAIL_999 beyond first line.\n",
      "utf8"
    );
    assert.equal(
      runCoop([
        "council",
        "vote",
        "--state-dir",
        stateDir,
        "--topic",
        "abc",
        "--agent",
        "claude",
        "--verdict",
        "dissent",
        "--body-file",
        dissentFile,
      ]).status,
      0
    );
    assert.equal(
      runCoop([
        "council",
        "vote",
        "--state-dir",
        stateDir,
        "--topic",
        "abc",
        "--agent",
        "codex",
        "--verdict",
        "approve",
      ]).status,
      0
    );
    assert.equal(
      runCoop([
        "council",
        "vote",
        "--state-dir",
        stateDir,
        "--topic",
        "abc",
        "--agent",
        "grok",
        "--verdict",
        "approve",
      ]).status,
      0
    );
    assert.equal(
      runCoop([
        "council",
        "vote",
        "--state-dir",
        stateDir,
        "--topic",
        "abc",
        "--agent",
        "gemini",
        "--verdict",
        "needs-human",
        "--note",
        "Founder must weigh brand risk.",
      ]).status,
      0
    );

    // Explicit majority-with-dissent MUST be rejected when a needs-human vote exists (exit 4)
    assert.equal(
      runCoop([
        "council",
        "resolve",
        "--state-dir",
        stateDir,
        "--topic",
        "abc",
        "--agent",
        "antigravity",
        "--mode",
        "majority-with-dissent",
      ]).status,
      4
    );

    // Auto resolve yields NEEDS_HUMAN and preserves FULL verbatim dissent in BOTH board.md & decisions.md
    const rEsc = runCoop([
      "council",
      "resolve",
      "--state-dir",
      stateDir,
      "--topic",
      "abc",
      "--agent",
      "antigravity",
      "--json",
    ]);
    assert.equal(rEsc.status, 0, rEsc.stderr);
    assert.equal(JSON.parse(rEsc.stdout).status, "NEEDS_HUMAN");
    const boardTxt = fs.readFileSync(path.join(stateDir, "board.md"), "utf8");
    const decTxt = fs.readFileSync(path.join(stateDir, "decisions.md"), "utf8");
    assert.match(boardTxt, /FULL_VERBATIM_DISSENT_DETAIL_999/);
    assert.match(decTxt, /FULL_VERBATIM_DISSENT_DETAIL_999/);

    // 6. --no-new-evidence MUST NOT reopen frozen topic (exit 4)
    assert.equal(
      runCoop([
        "council",
        "open",
        "--state-dir",
        stateDir,
        "--topic",
        "abc",
        "--agent",
        "antigravity",
        "--summary",
        "Bypass with --no-new-evidence",
        "--proposal",
        "Should fail",
        "--no-new-evidence",
      ]).status,
      4
    );

    // 7. SHA-256 artifact integrity verification fails closed when artifact is tampered on disk (exit 4)
    fs.writeFileSync(internalCritiquePath, "TAMPERED_CONTENT", "utf8");
    assert.equal(
      runCoop([
        "council",
        "read",
        "--state-dir",
        stateDir,
        "--topic",
        "abc",
      ]).status,
      4
    );

    // 8. Valid-JSON schema corruption (bad vote verdict / incomplete reveal) fails closed on council
    //    WITHOUT breaking legacy debate open or status!
    const badEvent = JSON.stringify({
      schemaVersion: 1,
      ts: new Date().toISOString(),
      action: "vote",
      topicId: "abc",
      agent: "codex",
      verdict: "corrupted-verdict",
    });
    fs.appendFileSync(path.join(stateDir, "councils.jsonl"), badEvent + "\n", "utf8");
    assert.equal(
      runCoop(["council", "list", "--state-dir", stateDir]).status,
      4
    );

    // Legacy debate & status remain functional and report councilError cleanly
    const legacyDebate = runCoop([
      "debate",
      "open",
      "--state-dir",
      stateDir,
      "--topic",
      "legacy-d",
      "--agent",
      "ABC",
      "--summary",
      "Legacy debate still works",
      "--proposal",
      "Keep working",
    ]);
    assert.equal(legacyDebate.status, 0, legacyDebate.stderr);

    // Case-insensitive self-reply on debate MUST be blocked (exit 4)
    assert.equal(
      runCoop([
        "debate",
        "reply",
        "--state-dir",
        stateDir,
        "--topic",
        "legacy-d",
        "--agent",
        "abc",
        "--stance",
        "agree",
      ]).status,
      4
    );

    const stRes = runCoop(["status", "--state-dir", stateDir, "--json"]);
    assert.equal(stRes.status, 0, stRes.stderr);
    const stJson = JSON.parse(stRes.stdout);
    assert.ok(stJson.councilError);
  } finally {
    rmSafe(tmp);
  }
});

test("regressions round 2: roster vote quorum prevents rush-close consensus, --target-sha blocks stale votes after rebuttal, conflicting --proposal+--body-file rejected, --no-peers & --revision on reopen, multiline history dissents, and strict replay validation", () => {
  const tmp = makeTempDir("council-r2");
  const stateDir = path.join(tmp, "state");
  try {
    assert.equal(runCoop(["init", "--state-dir", stateDir]).status, 0);

    // 1. Opening with BOTH --proposal and --body-file rejected (exit 64)
    const bodyFile = path.join(tmp, "prop.md");
    fs.writeFileSync(bodyFile, "# Do X\n\nFull details of X.\n", "utf8");
    assert.equal(
      runCoop([
        "council",
        "open",
        "--state-dir",
        stateDir,
        "--topic",
        "conflict-open",
        "--agent",
        "a",
        "--summary",
        "Test conflict",
        "--proposal",
        "Original inline",
        "--body-file",
        bodyFile,
      ]).status,
      64
    );

    // 2. --no-peers yields empty roster (not ["false"])
    const openNoPeers = runCoop([
      "council",
      "open",
      "--state-dir",
      stateDir,
      "--topic",
      "no-peers-test",
      "--agent",
      "a",
      "--summary",
      "Negated list flag test",
      "--proposal",
      "Open roster",
      "--no-peers",
      "--json",
    ]);
    assert.equal(openNoPeers.status, 0, openNoPeers.stderr);
    assert.deepEqual(JSON.parse(openNoPeers.stdout).expectedPeers, []);

    // 3. Roster vote quorum prevents rush-closing CONSENSUS before peer c votes!
    assert.equal(
      runCoop([
        "council",
        "open",
        "--state-dir",
        stateDir,
        "--topic",
        "roster-quorum",
        "--agent",
        "a",
        "--summary",
        "Require all roster peers to vote",
        "--proposal",
        "Initial plan A",
        "--peers",
        "b,c",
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
        "roster-quorum",
        "--agent",
        "b",
        "--stance",
        "support",
        "--body",
        "Looks good",
      ]).status,
      0
    );
    const critC = runCoop([
      "council",
      "critique",
      "--state-dir",
      stateDir,
      "--topic",
      "roster-quorum",
      "--agent",
      "c",
      "--stance",
      "counter",
      "--body",
      "Wait for my vote",
      "--json",
    ]);
    assert.equal(critC.status, 0);
    const origTargetSha = JSON.parse(critC.stdout).activeTargetSha256;

    // Proposer submits revised proposal -> activeTargetSha256 changes!
    const revFile = path.join(tmp, "revised-plan.md");
    fs.writeFileSync(revFile, "# Revised Plan B\n\nChanged details.\n", "utf8");
    const rebRes = runCoop([
      "council",
      "rebut",
      "--state-dir",
      stateDir,
      "--topic",
      "roster-quorum",
      "--agent",
      "a",
      "--body",
      "Updated to Plan B",
      "--revised-file",
      revFile,
      "--json",
    ]);
    assert.equal(rebRes.status, 0, rebRes.stderr);
    const newTargetSha = JSON.parse(rebRes.stdout).activeTargetSha256;
    assert.notEqual(newTargetSha, origTargetSha);

    // Vote with STALE --target-sha (from before rebuttal) MUST fail (exit 4)
    assert.equal(
      runCoop([
        "council",
        "vote",
        "--state-dir",
        stateDir,
        "--topic",
        "roster-quorum",
        "--revision",
        "1",
        "--target-sha",
        origTargetSha,
        "--agent",
        "b",
        "--verdict",
        "approve",
      ]).status,
      4
    );

    // a and b vote on newTargetSha; c has NOT voted yet
    assert.equal(
      runCoop([
        "council",
        "vote",
        "--state-dir",
        stateDir,
        "--topic",
        "roster-quorum",
        "--revision",
        "1",
        "--target-sha",
        newTargetSha,
        "--agent",
        "a",
        "--verdict",
        "approve",
      ]).status,
      0
    );
    assert.equal(
      runCoop([
        "council",
        "vote",
        "--state-dir",
        stateDir,
        "--topic",
        "roster-quorum",
        "--revision",
        "1",
        "--target-sha",
        newTargetSha,
        "--agent",
        "b",
        "--verdict",
        "approve",
      ]).status,
      0
    );

    // Attempting to resolve BEFORE c votes MUST fail (VOTES_INCOMPLETE, exit 4)
    assert.equal(
      runCoop([
        "council",
        "resolve",
        "--state-dir",
        stateDir,
        "--topic",
        "roster-quorum",
        "--agent",
        "a",
      ]).status,
      4
    );
    // Even with --force, --mode consensus MUST fail while c is absent (exit 4)
    assert.equal(
      runCoop([
        "council",
        "resolve",
        "--state-dir",
        stateDir,
        "--topic",
        "roster-quorum",
        "--agent",
        "a",
        "--mode",
        "consensus",
        "--force",
      ]).status,
      4
    );

    // c casts multiline file-based dissent -> resolve yields MAJORITY_WITH_DISSENT
    const cDissent = path.join(tmp, "c-dissent.md");
    fs.writeFileSync(
      cDissent,
      "Summary line of C dissent.\n\nHISTORY_MULTILINE_DISSENT_PRESERVED_888.\n",
      "utf8"
    );
    assert.equal(
      runCoop([
        "council",
        "vote",
        "--state-dir",
        stateDir,
        "--topic",
        "roster-quorum",
        "--revision",
        "1",
        "--target-sha",
        newTargetSha,
        "--agent",
        "c",
        "--verdict",
        "dissent",
        "--body-file",
        cDissent,
      ]).status,
      0
    );
    const resolvedR1 = runCoop([
      "council",
      "resolve",
      "--state-dir",
      stateDir,
      "--topic",
      "roster-quorum",
      "--agent",
      "a",
      "--json",
    ]);
    assert.equal(resolvedR1.status, 0, resolvedR1.stderr);
    assert.equal(JSON.parse(resolvedR1.stdout).status, "MAJORITY_WITH_DISSENT");

    // Reopening with wrong --revision 999 fails (exit 4)
    assert.equal(
      runCoop([
        "council",
        "open",
        "--state-dir",
        stateDir,
        "--topic",
        "roster-quorum",
        "--revision",
        "999",
        "--agent",
        "a",
        "--summary",
        "Bad rev",
        "--proposal",
        "Should fail",
        "--new-evidence",
        "New proof",
      ]).status,
      4
    );

    // Reopening with matching --revision 1 preserves FULL multiline historical dissent in BOTH board.md & decisions.md
    assert.equal(
      runCoop([
        "council",
        "open",
        "--state-dir",
        stateDir,
        "--topic",
        "roster-quorum",
        "--revision",
        "1",
        "--agent",
        "a",
        "--summary",
        "Rev 2 with new evidence",
        "--proposal",
        "Plan C",
        "--new-evidence",
        "New benchmark",
        "--peers",
        "b,c",
      ]).status,
      0
    );
    const boardRev2 = fs.readFileSync(path.join(stateDir, "board.md"), "utf8");
    const decRev2 = fs.readFileSync(path.join(stateDir, "decisions.md"), "utf8");
    assert.match(boardRev2, /HISTORY_MULTILINE_DISSENT_PRESERVED_888/);
    assert.match(decRev2, /HISTORY_MULTILINE_DISSENT_PRESERVED_888/);

    // 4. Windows extended-length path (\\?\...) targeting internal critique is blocked (exit 64)
    if (process.platform === "win32") {
      const extPath = `\\\\?\\${path.join(stateDir, "councils", "roster-quorum", "rev-1", "critiques", "b.md")}`;
      assert.equal(
        runCoop([
          "council",
          "open",
          "--state-dir",
          stateDir,
          "--topic",
          "win-ext-exfil",
          "--agent",
          "b",
          "--summary",
          "Bypass attempt",
          "--body-file",
          extPath,
        ]).status,
        64
      );
    }

    // 5. Strict replay catches forged minorityDissents: [null] and isolates legacy debate/status
    const badStateDir = path.join(tmp, "bad-replay");
    assert.equal(runCoop(["init", "--state-dir", badStateDir]).status, 0);
    const forgedLog = [
      {
        schemaVersion: 1,
        ts: new Date().toISOString(),
        action: "open",
        topicId: "forged",
        agent: "a",
        summary: "s",
        proposal: "p",
        quorum: 2,
        expectedPeers: ["b", "c"],
      },
      {
        schemaVersion: 1,
        ts: new Date().toISOString(),
        action: "resolve",
        topicId: "forged",
        agent: "a",
        status: "NEEDS_HUMAN",
        mode: "explicit",
        decision: "d",
        minorityDissents: [null],
      },
    ];
    fs.writeFileSync(
      path.join(badStateDir, "councils.jsonl"),
      forgedLog.map((x) => JSON.stringify(x)).join("\n") + "\n",
      "utf8"
    );
    assert.equal(
      runCoop(["council", "list", "--state-dir", badStateDir]).status,
      4
    );
    // Legacy debate and status stay clean and report councilError
    assert.equal(
      runCoop([
        "debate",
        "open",
        "--state-dir",
        badStateDir,
        "--topic",
        "d1",
        "--agent",
        "a",
        "--summary",
        "s",
        "--proposal",
        "p",
      ]).status,
      0
    );
    const badSt = runCoop(["status", "--state-dir", badStateDir, "--json"]);
    assert.equal(badSt.status, 0);
    assert.ok(JSON.parse(badSt.stdout).councilError);
  } finally {
    rmSafe(tmp);
  }
});

test("regressions round 3: open-roster resolve --force stays replay-valid, paired artifact digests, safe identifiers, full outcome cross-check, reveal reason/TTL validation, and NTFS ADS stream blocking", () => {
  const tmp = makeTempDir("council-r3");
  const stateDir = path.join(tmp, "state");
  try {
    assert.equal(runCoop(["init", "--state-dir", stateDir]).status, 0);

    // 1. Open-roster council (no --peers, default quorum=2): 1 critique -> reveal --force -> 1 approve -> resolve --force
    //    MUST NOT brick subsequent council commands!
    assert.equal(
      runCoop([
        "council",
        "open",
        "--state-dir",
        stateDir,
        "--topic",
        "open-roster-force",
        "--agent",
        "a",
        "--summary",
        "Open roster forced close",
        "--proposal",
        "Ship v1.2",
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
        "open-roster-force",
        "--agent",
        "b",
        "--body",
        "Looks solid",
      ]).status,
      0
    );
    assert.equal(
      runCoop([
        "council",
        "reveal",
        "--state-dir",
        stateDir,
        "--topic",
        "open-roster-force",
        "--agent",
        "a",
        "--force",
      ]).status,
      0
    );
    assert.equal(
      runCoop([
        "council",
        "vote",
        "--state-dir",
        stateDir,
        "--topic",
        "open-roster-force",
        "--agent",
        "b",
        "--verdict",
        "approve",
      ]).status,
      0
    );
    const forcedRes = runCoop([
      "council",
      "resolve",
      "--state-dir",
      stateDir,
      "--topic",
      "open-roster-force",
      "--agent",
      "a",
      "--force",
      "--json",
    ]);
    assert.equal(forcedRes.status, 0, forcedRes.stderr);
    assert.equal(JSON.parse(forcedRes.stdout).status, "MAJORITY_WITH_DISSENT");

    // Subsequent council operations MUST succeed cleanly
    assert.equal(
      runCoop(["council", "list", "--state-dir", stateDir, "--json"]).status,
      0
    );
    assert.equal(
      runCoop([
        "council",
        "read",
        "--state-dir",
        stateDir,
        "--topic",
        "open-roster-force",
        "--json",
      ]).status,
      0
    );

    // 2. Windows NTFS ADS alias (councils.jsonl::$DATA) MUST be rejected (exit 64)
    if (process.platform === "win32") {
      const adsPath = `${path.join(stateDir, "councils.jsonl")}::$DATA`;
      assert.equal(
        runCoop([
          "council",
          "open",
          "--state-dir",
          stateDir,
          "--topic",
          "ads-exfil",
          "--agent",
          "a",
          "--summary",
          "ADS bypass",
          "--body-file",
          adsPath,
        ]).status,
        64
      );
    }

    // 3. Strict replay checks on forged JSONL variants:
    const sha = "a".repeat(64);
    const now = new Date().toISOString();
    const cases = [
      // (a) revisedSha256 without revisedRelPath
      [
        { schemaVersion: 1, ts: now, action: "open", topicId: "t1", agent: "a", summary: "s", proposal: "p", quorum: 1, expectedPeers: ["b"] },
        { schemaVersion: 1, ts: now, action: "critique", topicId: "t1", agent: "b", stance: "concern", summary: "c" },
        { schemaVersion: 1, ts: now, action: "reveal", topicId: "t1", agent: "system", reason: "quorum_met" },
        { schemaVersion: 1, ts: now, action: "rebut", topicId: "t1", agent: "a", summary: "r", revisedRelPath: null, revisedSha256: sha },
      ],
      // (b) unsafe agent identifier with traversal
      [
        { schemaVersion: 1, ts: now, action: "open", topicId: "t2", agent: "a", summary: "s", proposal: "p", quorum: 1, expectedPeers: [] },
        { schemaVersion: 1, ts: now, action: "critique", topicId: "t2", agent: "../other", stance: "concern", summary: "c" },
      ],
      // (c) premature timeout_reveal before ttlSec
      [
        { schemaVersion: 1, ts: now, action: "open", topicId: "t3", agent: "a", summary: "s", proposal: "p", quorum: 2, ttlSec: 600, expectedPeers: [] },
        { schemaVersion: 1, ts: now, action: "critique", topicId: "t3", agent: "b", stance: "concern", summary: "c" },
        { schemaVersion: 1, ts: now, action: "reveal", topicId: "t3", agent: "a", reason: "timeout_reveal" },
      ],
      // (d) unknown reveal reason
      [
        { schemaVersion: 1, ts: now, action: "open", topicId: "t4", agent: "a", summary: "s", proposal: "p", quorum: 2, expectedPeers: [] },
        { schemaVersion: 1, ts: now, action: "reveal", topicId: "t4", agent: "a", reason: "invented_reason" },
      ],
      // (e) revisedSummary set without revisedRelPath/revisedSha256
      [
        { schemaVersion: 1, ts: now, action: "open", topicId: "t5", agent: "a", summary: "s", proposal: "p", quorum: 1, expectedPeers: ["b"] },
        { schemaVersion: 1, ts: now, action: "critique", topicId: "t5", agent: "b", stance: "concern", summary: "c" },
        { schemaVersion: 1, ts: now, action: "reveal", topicId: "t5", agent: "system", reason: "quorum_met" },
        { schemaVersion: 1, ts: now, action: "rebut", topicId: "t5", agent: "a", summary: "r", revisedRelPath: null, revisedSha256: null, revisedSummary: "Hijacked decision" },
      ],
      // (f) duplicate case-insensitive expectedPeers ["b", "B"]
      [
        { schemaVersion: 1, ts: now, action: "open", topicId: "t6", agent: "a", summary: "s", proposal: "p", quorum: 2, expectedPeers: ["b", "B"] },
      ],
      // (g) non-positive ttlSec
      [
        { schemaVersion: 1, ts: now, action: "open", topicId: "t7", agent: "a", summary: "s", proposal: "p", quorum: 2, ttlSec: -1, expectedPeers: [] },
      ],
    ];

    for (let idx = 0; idx < cases.length; idx++) {
      const dir = path.join(tmp, `forged-${idx}`);
      assert.equal(runCoop(["init", "--state-dir", dir]).status, 0);
      fs.writeFileSync(
        path.join(dir, "councils.jsonl"),
        cases[idx].map((x) => JSON.stringify(x)).join("\n") + "\n",
        "utf8"
      );
      const listRes = runCoop(["council", "list", "--state-dir", dir]);
      assert.equal(listRes.status, 4, `Expected forged case #${idx} to fail closed with exit 4`);
    }

    // 4. Independent mutation of EVERY terminal field on a REAL valid voting history (both MAJORITY_WITH_DISSENT and NEEDS_HUMAN)
    const validBase = path.join(tmp, "valid-base");
    assert.equal(runCoop(["init", "--state-dir", validBase]).status, 0);
    assert.equal(
      runCoop(["council", "open", "--state-dir", validBase, "--topic", "m1", "--agent", "a", "--summary", "s", "--proposal", "p", "--peers", "b,c"]).status,
      0
    );
    assert.equal(runCoop(["council", "critique", "--state-dir", validBase, "--topic", "m1", "--agent", "b", "--body", "ok"]).status, 0);
    assert.equal(runCoop(["council", "critique", "--state-dir", validBase, "--topic", "m1", "--agent", "c", "--body", "no"]).status, 0);
    assert.equal(runCoop(["council", "vote", "--state-dir", validBase, "--topic", "m1", "--agent", "a", "--verdict", "approve"]).status, 0);
    assert.equal(runCoop(["council", "vote", "--state-dir", validBase, "--topic", "m1", "--agent", "b", "--verdict", "approve"]).status, 0);
    assert.equal(runCoop(["council", "vote", "--state-dir", validBase, "--topic", "m1", "--agent", "c", "--verdict", "dissent", "--note", "keep me"]).status, 0);
    assert.equal(runCoop(["council", "resolve", "--state-dir", validBase, "--topic", "m1", "--agent", "a"]).status, 0);

    const validEvents = fs
      .readFileSync(path.join(validBase, "councils.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    const validResolve = validEvents[validEvents.length - 1];
    const prefix = validEvents.slice(0, -1);

    const mutations = [
      { ...validResolve, decision: "Altered decision" },
      { ...validResolve, targetSha256: "b".repeat(64) },
      { ...validResolve, minorityDissents: [] },
      { ...validResolve, tally: undefined },
      { ...validResolve, forcedIncompleteRoster: "false" },
      // Also mutate NEEDS_HUMAN escalation with erased minorityDissents / wrong digest / contradictory status->DEFERRED
      { ...validResolve, status: "NEEDS_HUMAN", mode: "explicit-human-escalation", minorityDissents: [] },
      { ...validResolve, status: "NEEDS_HUMAN", mode: "explicit-human-escalation", targetSha256: "c".repeat(64) },
      { ...validResolve, status: "DEFERRED", mode: "human-escalation" },
      { ...validResolve, status: "DEFERRED", mode: "deferred", targetSha256: "d".repeat(64) },
      { ...validResolve, status: "DEFERRED", mode: "deferred", tally: undefined },
    ];
    for (let m = 0; m < mutations.length; m++) {
      const mDir = path.join(tmp, `mut-${m}`);
      assert.equal(runCoop(["init", "--state-dir", mDir]).status, 0);
      fs.cpSync(path.join(validBase, "councils"), path.join(mDir, "councils"), { recursive: true });
      fs.writeFileSync(
        path.join(mDir, "councils.jsonl"),
        [...prefix, mutations[m]].map((x) => JSON.stringify(x)).join("\n") + "\n",
        "utf8"
      );
      assert.equal(
        runCoop(["council", "list", "--state-dir", mDir]).status,
        4,
        `Expected terminal mutation #${m} to fail closed`
      );
    }

    // 5. Revised proposal decision binding: missing or altered revisedSummary with valid revised artifact MUST fail closed
    const revBase = path.join(tmp, "rev-bind-base");
    assert.equal(runCoop(["init", "--state-dir", revBase]).status, 0);
    assert.equal(
      runCoop(["council", "open", "--state-dir", revBase, "--topic", "rb1", "--agent", "a", "--summary", "s", "--proposal", "Keep A", "--peers", "b"]).status,
      0
    );
    assert.equal(runCoop(["council", "critique", "--state-dir", revBase, "--topic", "rb1", "--agent", "b", "--body", "needs B"]).status, 0);
    const revBodyFile = path.join(tmp, "rb1-rev.md");
    fs.writeFileSync(revBodyFile, "Replace A with B\n\nDetails.\n", "utf8");
    assert.equal(
      runCoop(["council", "rebut", "--state-dir", revBase, "--topic", "rb1", "--agent", "a", "--body", "ok", "--revised-file", revBodyFile]).status,
      0
    );
    const rbEvents = fs
      .readFileSync(path.join(revBase, "councils.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    const rebIdx = rbEvents.findIndex((e) => e.action === "rebut");
    for (const badSummary of [null, "", "Unrelated C"]) {
      const copyDir = path.join(tmp, `rb-mut-${String(badSummary)}`);
      assert.equal(runCoop(["init", "--state-dir", copyDir]).status, 0);
      fs.cpSync(path.join(revBase, "councils"), path.join(copyDir, "councils"), { recursive: true });
      const mutated = rbEvents.map((e, i) =>
        i === rebIdx ? { ...e, revisedSummary: badSummary } : e
      );
      fs.writeFileSync(
        path.join(copyDir, "councils.jsonl"),
        mutated.map((x) => JSON.stringify(x)).join("\n") + "\n",
        "utf8"
      );
      assert.equal(
        runCoop(["council", "list", "--state-dir", copyDir]).status,
        4,
        `Expected revisedSummary=${JSON.stringify(badSummary)} to fail closed`
      );
    }
  } finally {
    rmSafe(tmp);
  }
});

test("regressions round 4: council read enforces artifact binding, empty-heading proposals/revisions rejected at creation & replay, and invalid config councilTtlSec fails cleanly", () => {
  const tmp = makeTempDir("council-r4");
  try {
    // 1. council read MUST enforce artifact binding for both revisedSummary and proposal, regardless of --include-bodies
    const base = path.join(tmp, "read-bind");
    assert.equal(runCoop(["init", "--state-dir", base]).status, 0);
    assert.equal(
      runCoop([
        "council",
        "open",
        "--state-dir",
        base,
        "--topic",
        "rb1",
        "--agent",
        "a",
        "--summary",
        "s",
        "--proposal",
        "Keep A",
        "--peers",
        "b",
      ]).status,
      0
    );
    assert.equal(
      runCoop([
        "council",
        "critique",
        "--state-dir",
        base,
        "--topic",
        "rb1",
        "--agent",
        "b",
        "--body",
        "needs B",
      ]).status,
      0
    );
    const revFile = path.join(tmp, "rev.md");
    fs.writeFileSync(revFile, "Replace A with B\n\nDetails.\n", "utf8");
    assert.equal(
      runCoop([
        "council",
        "rebut",
        "--state-dir",
        base,
        "--topic",
        "rb1",
        "--agent",
        "a",
        "--body",
        "ok",
        "--revised-file",
        revFile,
      ]).status,
      0
    );
    assert.equal(
      runCoop([
        "council",
        "vote",
        "--state-dir",
        base,
        "--topic",
        "rb1",
        "--agent",
        "a",
        "--verdict",
        "approve",
      ]).status,
      0
    );
    assert.equal(
      runCoop([
        "council",
        "vote",
        "--state-dir",
        base,
        "--topic",
        "rb1",
        "--agent",
        "b",
        "--verdict",
        "approve",
      ]).status,
      0
    );
    assert.equal(
      runCoop([
        "council",
        "resolve",
        "--state-dir",
        base,
        "--topic",
        "rb1",
        "--agent",
        "a",
      ]).status,
      0
    );

    const events = fs
      .readFileSync(path.join(base, "councils.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));

    // (a) Tamper revisedSummary + resolve.decision while keeping revised.md & revisedSha256 intact
    const tamperedRevDir = path.join(tmp, "tampered-rev");
    assert.equal(runCoop(["init", "--state-dir", tamperedRevDir]).status, 0);
    fs.cpSync(path.join(base, "councils"), path.join(tamperedRevDir, "councils"), {
      recursive: true,
    });
    const tamperedRevEvents = events.map((ev) => {
      if (ev.action === "rebut") return { ...ev, revisedSummary: "Unrelated C" };
      if (ev.action === "resolve") return { ...ev, decision: "Unrelated C" };
      return ev;
    });
    fs.writeFileSync(
      path.join(tamperedRevDir, "councils.jsonl"),
      tamperedRevEvents.map((x) => JSON.stringify(x)).join("\n") + "\n",
      "utf8"
    );
    assert.equal(
      runCoop(["council", "list", "--state-dir", tamperedRevDir]).status,
      4
    );
    assert.equal(
      runCoop(["council", "read", "--state-dir", tamperedRevDir, "--topic", "rb1"]).status,
      4,
      "council read MUST reject tampered revisedSummary with include-bodies=true"
    );
    assert.equal(
      runCoop([
        "council",
        "read",
        "--state-dir",
        tamperedRevDir,
        "--topic",
        "rb1",
        "--include-bodies",
        "false",
      ]).status,
      4,
      "council read MUST reject tampered revisedSummary with include-bodies=false"
    );

    // (b) Tamper open.proposal while keeping proposal.md & bodySha256 intact
    const tamperedPropDir = path.join(tmp, "tampered-prop");
    assert.equal(runCoop(["init", "--state-dir", tamperedPropDir]).status, 0);
    fs.cpSync(path.join(base, "councils"), path.join(tamperedPropDir, "councils"), {
      recursive: true,
    });
    const tamperedPropEvents = events.slice(0, 2).map((ev) =>
      ev.action === "open" ? { ...ev, proposal: "Changed proposal" } : ev
    );
    fs.writeFileSync(
      path.join(tamperedPropDir, "councils.jsonl"),
      tamperedPropEvents.map((x) => JSON.stringify(x)).join("\n") + "\n",
      "utf8"
    );
    assert.equal(
      runCoop(["council", "read", "--state-dir", tamperedPropDir, "--topic", "rb1"]).status,
      4,
      "council read MUST reject tampered open.proposal with include-bodies=true"
    );
    assert.equal(
      runCoop([
        "council",
        "read",
        "--state-dir",
        tamperedPropDir,
        "--topic",
        "rb1",
        "--include-bodies",
        "false",
      ]).status,
      4,
      "council read MUST reject tampered open.proposal with include-bodies=false"
    );

    // 2. Proposals & revised proposals with only Markdown heading markers (no meaningful line) MUST be rejected at creation (exit 64) and replay (exit 4)
    const ehDir = path.join(tmp, "empty-heading");
    assert.equal(runCoop(["init", "--state-dir", ehDir]).status, 0);
    assert.equal(
      runCoop([
        "council",
        "open",
        "--state-dir",
        ehDir,
        "--topic",
        "eh1",
        "--agent",
        "a",
        "--summary",
        "Heading only",
        "--proposal",
        "###",
        "--peers",
        "b",
      ]).status,
      64,
      "council open --proposal '###' MUST fail with exit 64"
    );
    const headingFile = path.join(tmp, "heading-only.md");
    fs.writeFileSync(headingFile, "###\n##   \n#\n", "utf8");
    assert.equal(
      runCoop([
        "council",
        "open",
        "--state-dir",
        ehDir,
        "--topic",
        "eh2",
        "--agent",
        "a",
        "--summary",
        "Heading file",
        "--body-file",
        headingFile,
        "--peers",
        "b",
      ]).status,
      64,
      "council open --body-file with only heading markers MUST fail with exit 64"
    );
    // Open a real council, reveal critiques, and try rebutting with a heading-only revised-file
    assert.equal(
      runCoop([
        "council",
        "open",
        "--state-dir",
        ehDir,
        "--topic",
        "eh3",
        "--agent",
        "a",
        "--summary",
        "Real",
        "--proposal",
        "Real proposal",
        "--peers",
        "b",
      ]).status,
      0
    );
    assert.equal(
      runCoop([
        "council",
        "critique",
        "--state-dir",
        ehDir,
        "--topic",
        "eh3",
        "--agent",
        "b",
        "--body",
        "ok",
      ]).status,
      0
    );
    assert.equal(
      runCoop([
        "council",
        "rebut",
        "--state-dir",
        ehDir,
        "--topic",
        "eh3",
        "--agent",
        "a",
        "--body",
        "rebutting",
        "--revised-file",
        headingFile,
      ]).status,
      64,
      "council rebut --revised-file with only heading markers MUST fail with exit 64"
    );

    // Replay MUST also fail closed if a forged log + disk artifact has '###' with matching SHA-256 and forged summary/proposal
    const forgedHeadingDir = path.join(tmp, "forged-heading");
    assert.equal(runCoop(["init", "--state-dir", forgedHeadingDir]).status, 0);
    const forgedPropPath = path.join(
      forgedHeadingDir,
      "councils",
      "fh1",
      "rev-1",
      "proposal.md"
    );
    fs.mkdirSync(path.dirname(forgedPropPath), { recursive: true });
    fs.writeFileSync(forgedPropPath, "###", "utf8");
    const hash3 = crypto.createHash("sha256").update("###", "utf8").digest("hex");
    const now = new Date().toISOString();
    const forgedHeadingEvents = [
      {
        schemaVersion: 1,
        ts: now,
        action: "open",
        topicId: "fh1",
        agent: "a",
        summary: "Changed",
        proposal: "Changed",
        bodyRelPath: "councils/fh1/rev-1/proposal.md",
        bodySha256: hash3,
        expectedPeers: ["b"],
        quorum: 1,
        reversible: true,
        ttlSec: 600,
      },
      {
        schemaVersion: 1,
        ts: now,
        action: "critique",
        topicId: "fh1",
        agent: "b",
        stance: "support",
        summary: "ok",
      },
      {
        schemaVersion: 1,
        ts: now,
        action: "reveal",
        topicId: "fh1",
        agent: "system",
        reason: "quorum_met",
      },
      {
        schemaVersion: 1,
        ts: now,
        action: "vote",
        topicId: "fh1",
        agent: "b",
        verdict: "approve",
        targetSha256: hash3,
      },
    ];
    fs.writeFileSync(
      path.join(forgedHeadingDir, "councils.jsonl"),
      forgedHeadingEvents.map((x) => JSON.stringify(x)).join("\n") + "\n",
      "utf8"
    );
    assert.equal(
      runCoop(["council", "list", "--state-dir", forgedHeadingDir]).status,
      4,
      "council list MUST reject heading-only artifact with forged summary/proposal"
    );
    assert.equal(
      runCoop(["council", "read", "--state-dir", forgedHeadingDir, "--topic", "fh1"]).status,
      4,
      "council read MUST reject heading-only artifact with forged summary/proposal"
    );

    // 3. Invalid councilTtlSec in config.json MUST report a clean config error (exit 64), not log corruption (exit 4)
    const badCfgDir = path.join(tmp, "bad-cfg");
    assert.equal(runCoop(["init", "--state-dir", badCfgDir]).status, 0);
    const cfgPath = path.join(badCfgDir, "config.json");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    cfg.councilTtlSec = -5;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
    const badCfgRes = runCoop([
      "council",
      "open",
      "--state-dir",
      badCfgDir,
      "--topic",
      "cfg1",
      "--agent",
      "a",
      "--summary",
      "s",
      "--proposal",
      "Valid proposal",
      "--peers",
      "b",
    ]);
    assert.equal(badCfgRes.status, 64);
    assert.match(badCfgRes.stderr, /councilTtlSec/i);

    // 4. Symlinked/aliased stateDir (models macOS /var -> /private/var and Windows 8.3 RUNNER~1 -> runneradmin) MUST work while internal symlink escapes remain blocked
    const realState = path.join(tmp, "real-state-dir");
    const linkState = path.join(tmp, "linked-state-dir");
    fs.mkdirSync(realState, { recursive: true });
    fs.symlinkSync(
      realState,
      linkState,
      process.platform === "win32" ? "junction" : "dir"
    );
    assert.equal(runCoop(["init", "--state-dir", linkState]).status, 0);
    const openViaLink = runCoop([
      "council",
      "open",
      "--state-dir",
      linkState,
      "--topic",
      "link-ok",
      "--agent",
      "a",
      "--summary",
      "Symlinked stateDir",
      "--proposal",
      "Proposal under aliased stateDir",
      "--peers",
      "b",
    ]);
    assert.equal(openViaLink.status, 0, openViaLink.stderr);
    assert.equal(
      runCoop([
        "council",
        "critique",
        "--state-dir",
        linkState,
        "--topic",
        "link-ok",
        "--agent",
        "b",
        "--body",
        "Looks good",
      ]).status,
      0
    );
    assert.equal(
      runCoop([
        "council",
        "vote",
        "--state-dir",
        linkState,
        "--topic",
        "link-ok",
        "--agent",
        "a",
        "--verdict",
        "approve",
      ]).status,
      0
    );
    assert.equal(
      runCoop([
        "council",
        "vote",
        "--state-dir",
        linkState,
        "--topic",
        "link-ok",
        "--agent",
        "b",
        "--verdict",
        "approve",
      ]).status,
      0
    );
    assert.equal(
      runCoop([
        "council",
        "resolve",
        "--state-dir",
        linkState,
        "--topic",
        "link-ok",
        "--agent",
        "a",
      ]).status,
      0
    );
    assert.equal(
      runCoop([
        "council",
        "read",
        "--state-dir",
        linkState,
        "--topic",
        "link-ok",
      ]).status,
      0
    );
    // Internal symlink escape inside aliased stateDir MUST STILL fail closed (exit 4)
    const outsideEscape = path.join(tmp, "outside-escape");
    fs.mkdirSync(outsideEscape, { recursive: true });
    const escapeTopicDir = path.join(realState, "councils", "esc-topic");
    fs.mkdirSync(path.dirname(escapeTopicDir), { recursive: true });
    fs.symlinkSync(
      outsideEscape,
      escapeTopicDir,
      process.platform === "win32" ? "junction" : "dir"
    );
    const escRes = runCoop([
      "council",
      "open",
      "--state-dir",
      linkState,
      "--topic",
      "esc-topic",
      "--agent",
      "a",
      "--summary",
      "Escape test",
      "--proposal",
      "Should fail",
      "--peers",
      "b",
    ]);
    assert.equal(escRes.status, 4);
    assert.match(escRes.stderr, /STORAGE_SYMLINK_ESCAPE/);
  } finally {
    rmSafe(tmp);
  }
});
