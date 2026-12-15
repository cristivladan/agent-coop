/**
 * agent-coop Council & Ad-Hoc Proposal Board (zero dependencies).
 *
 * Designed for N >= 3 model architecture/product/strategy RFCs where binary 2-round
 * tie-breakers (`coop debate`) are too rigid.
 *
 * Key guarantees:
 * 1. Protocol-enforced Blind Critique (`SEALED` until quorum is reached or explicit `reveal`).
 *    Neither `council read` nor `board.md` leaks another peer's stance, summary, or body
 *    while critiques are sealed.
 * 2. Strictly anti-recursive: at most 1 critique per peer, 1 rebuttal by proposer, 1 final vote
 *    per member, and frozen terminal states requiring `--new-evidence` to reopen.
 * 3. Transparent outcomes: `CONSENSUS`, `MAJORITY_WITH_DISSENT` (every dissent preserved verbatim),
 *    `NEEDS_HUMAN` (flagged `[NEEDS_HUMAN]` in `board.md` & `decisions.md`), and `DEFERRED`.
 * 4. Crash-safe atomic persistence (`councils.jsonl` fail-closed + atomic Markdown files).
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const MAX_BODY_BYTES = 512 * 1024; // 512 KiB per markdown artifact

const VALID_STANCES = new Set(["support", "concern", "counter"]);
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
const TERMINAL_STATUSES = new Set([
  "CONSENSUS",
  "MAJORITY_WITH_DISSENT",
  "NEEDS_HUMAN",
  "DEFERRED",
]);

function isTerminalCouncilStatus(status) {
  return TERMINAL_STATUSES.has(status);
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

function readBodyInput({ inlineText, filePath, cwd, label, CliError }) {
  if (filePath) {
    const resolved = path.isAbsolute(filePath)
      ? filePath
      : path.resolve(cwd || process.cwd(), filePath);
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
      throw new CliError(`Path for ${label} is not a regular file: "${filePath}".`, 64);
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
  if (!relPath) return null;
  const full = path.resolve(stateDir, relPath);
  const root = path.resolve(stateDir);
  if (full !== root && !full.startsWith(root + path.sep)) {
    return null;
  }
  return full;
}

function readArtifactText(stateDir, relPath) {
  const full = resolveArtifactPath(stateDir, relPath);
  if (!full) return null;
  try {
    return fs.readFileSync(full, "utf8");
  } catch {
    return null;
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
  if (typeof ev.topicId !== "string" || !ev.topicId.trim()) {
    throw new CliError(
      `Invalid ${contextLabel} in councils.jsonl: missing topicId (failing closed).`,
      4
    );
  }
  if (typeof ev.agent !== "string" || !ev.agent.trim()) {
    throw new CliError(
      `Invalid ${contextLabel} in councils.jsonl: missing agent (failing closed).`,
      4
    );
  }
  return ev;
}

function readCouncilsStrict(councilsLogPath, readJsonLinesStrict, CliError) {
  const items = readJsonLinesStrict(councilsLogPath);
  for (let i = 0; i < items.length; i++) {
    validateCouncilEvent(items[i], `entry #${i + 1}`, CliError);
  }
  return items;
}

function replayCouncils(events) {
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
        expectedPeers: Array.isArray(ev.expectedPeers) ? [...ev.expectedPeers] : [],
        quorum: Number(ev.quorum) || 2,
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
                resolution: prev.resolution,
              },
            ]
          : [],
      });
    } else if (ev.action === "critique") {
      const t = topics.get(id);
      if (!t) continue;
      t.critiques.push({
        agent: ev.agent,
        model: ev.model || null,
        stance: ev.stance || "concern",
        summary: ev.summary || "",
        bodyRelPath: ev.bodyRelPath || null,
        bodySha256: ev.bodySha256 || null,
        ts: ev.ts,
      });
    } else if (ev.action === "reveal") {
      const t = topics.get(id);
      if (!t) continue;
      t.revealed = true;
      t.revealReason = ev.reason || "manual_reveal";
      t.revealedAt = ev.ts;
      t.revealedBy = ev.agent;
      if (t.phase === "CRITIQUE") {
        t.phase = "REBUTTAL";
      }
    } else if (ev.action === "rebut") {
      const t = topics.get(id);
      if (!t) continue;
      t.rebuttal = {
        agent: ev.agent,
        model: ev.model || null,
        summary: ev.summary || "",
        bodyRelPath: ev.bodyRelPath || null,
        bodySha256: ev.bodySha256 || null,
        revisedRelPath: ev.revisedRelPath || null,
        revisedSha256: ev.revisedSha256 || null,
        ts: ev.ts,
      };
      t.phase = "VOTE";
    } else if (ev.action === "vote") {
      const t = topics.get(id);
      if (!t) continue;
      t.votes.push({
        agent: ev.agent,
        model: ev.model || null,
        verdict: ev.verdict,
        note: ev.note || "",
        bodyRelPath: ev.bodyRelPath || null,
        bodySha256: ev.bodySha256 || null,
        ts: ev.ts,
      });
      if (t.phase === "REBUTTAL") {
        t.phase = "VOTE";
      }
    } else if (ev.action === "resolve") {
      const t = topics.get(id);
      if (!t) continue;
      t.status = ev.status;
      t.phase = "CLOSED";
      t.resolution = {
        mode: ev.mode,
        decision: ev.decision || "",
        rationale: ev.rationale || "",
        bodyRelPath: ev.bodyRelPath || null,
        bodySha256: ev.bodySha256 || null,
        resolvedBy: ev.agent,
        resolvedAt: ev.ts,
        tally: ev.tally || null,
        minorityDissents: Array.isArray(ev.minorityDissents)
          ? ev.minorityDissents
          : [],
        caveats: Array.isArray(ev.caveats) ? ev.caveats : [],
      };
    }
  }
  return topics;
}

function evaluateCouncilVotes(topic, mode = "auto", CliError) {
  const proposerKey = topic.proposer.toLowerCase();
  const approves = [];
  const caveats = [];
  const dissents = [];
  const needsHuman = [];

  for (const v of topic.votes) {
    if (v.verdict === "approve") {
      approves.push(v);
    } else if (v.verdict === "approve-with-caveat") {
      approves.push(v);
      caveats.push({
        agent: v.agent,
        model: v.model,
        note: v.note,
        bodyRelPath: v.bodyRelPath,
      });
    } else if (v.verdict === "dissent") {
      dissents.push({
        agent: v.agent,
        model: v.model,
        verdict: v.verdict,
        note: v.note,
        bodyRelPath: v.bodyRelPath,
      });
    } else if (v.verdict === "needs-human") {
      needsHuman.push({
        agent: v.agent,
        model: v.model,
        verdict: v.verdict,
        note: v.note,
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

  const tally = {
    totalVotes: topic.votes.length,
    approveCount: approves.length,
    caveatCount: caveats.length,
    dissentCount: dissents.length,
    needsHumanCount: needsHuman.length,
    nonProposerVotes: nonProposerVotes.length,
    nonProposerApproves: nonProposerApproves.length,
  };
  const minorityDissents = [...dissents, ...needsHuman];

  if (mode === "deferred") {
    return {
      status: "DEFERRED",
      mode: "deferred",
      decision: `Deferred "${topic.topicId}" without closing on a proposal.`,
      rationale: "Explicitly postponed to avoid circular debate.",
      tally,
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
      minorityDissents,
      caveats,
    };
  }

  if (nonProposerVotes.length === 0) {
    throw new CliError(
      `VOTES_REQUIRED: Council "${topic.topicId}" needs at least one non-proposer peer vote before resolving (use --mode deferred or --mode needs-human to close without votes).`,
      4
    );
  }

  if (mode === "consensus") {
    if (
      dissents.length > 0 ||
      needsHuman.length > 0 ||
      nonProposerApproves.length === 0
    ) {
      throw new CliError(
        `CONSENSUS_BLOCKED: Cannot record consensus on "${topic.topicId}" when ${dissents.length} dissent(s) or ${needsHuman.length} needs-human vote(s) exist (non-proposer approves=${nonProposerApproves.length}).`,
        4
      );
    }
    return {
      status: "CONSENSUS",
      mode: "unanimous-consensus",
      decision: topic.proposal,
      rationale: `Unanimous approval across ${approves.length} voter(s)${caveats.length ? ` (${caveats.length} with caveat)` : ""}.`,
      tally,
      minorityDissents: [],
      caveats,
    };
  }

  if (mode === "majority-with-dissent") {
    if (
      approves.length <= dissents.length + needsHuman.length ||
      dissents.length === 0 ||
      nonProposerApproves.length === 0
    ) {
      throw new CliError(
        `MAJORITY_DISSENT_INVALID: Requires strict majority approval (approves=${approves.length} > opposing=${dissents.length + needsHuman.length}), at least 1 dissent (got ${dissents.length}), and at least 1 non-proposer approval.`,
        4
      );
    }
    return {
      status: "MAJORITY_WITH_DISSENT",
      mode: "majority-with-dissent",
      decision: topic.proposal,
      rationale: `Adopted by majority (${approves.length} approve vs ${dissents.length} dissent). Minority dissent(s) preserved transparently.`,
      tally,
      minorityDissents,
      caveats,
    };
  }

  // Deterministic auto evaluation
  if (needsHuman.length > 0) {
    return {
      status: "NEEDS_HUMAN",
      mode: "human-escalation",
      decision: `Requires human decision (${needsHuman.length} member(s) requested human review).`,
      rationale: `Votes: ${approves.length} approve, ${dissents.length} dissent, ${needsHuman.length} needs-human.`,
      tally,
      minorityDissents,
      caveats,
    };
  }

  if (dissents.length === 0 && nonProposerApproves.length > 0) {
    return {
      status: "CONSENSUS",
      mode: "unanimous-consensus",
      decision: topic.proposal,
      rationale: `Unanimous approval across ${approves.length} voter(s)${caveats.length ? ` (${caveats.length} with caveat)` : ""}.`,
      tally,
      minorityDissents: [],
      caveats,
    };
  }

  if (approves.length > dissents.length && nonProposerApproves.length > 0) {
    return {
      status: "MAJORITY_WITH_DISSENT",
      mode: "majority-with-dissent",
      decision: topic.proposal,
      rationale: `Adopted by majority (${approves.length} approve vs ${dissents.length} dissent). Minority dissent(s) preserved transparently.`,
      tally,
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

function buildCouncilView(stateDir, topic, callerAgent = null, includeBodies = true) {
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
          ? readArtifactText(stateDir, c.bodyRelPath)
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
    body:
      includeBodies && topic.bodyRelPath
        ? readArtifactText(stateDir, topic.bodyRelPath)
        : null,
    expectedPeers: topic.expectedPeers,
    quorum: topic.quorum,
    submittedCount: topic.critiques.length,
    pendingPeers,
    reversible: topic.reversible,
    openedAt: topic.openedAt,
    reopenEvidence: topic.reopenEvidence,
    critiques: critiquesView,
    rebuttal: topic.rebuttal
      ? {
          ...topic.rebuttal,
          body:
            includeBodies && topic.rebuttal.bodyRelPath
              ? readArtifactText(stateDir, topic.rebuttal.bodyRelPath)
              : null,
          revisedBody:
            includeBodies && topic.rebuttal.revisedRelPath
              ? readArtifactText(stateDir, topic.rebuttal.revisedRelPath)
              : null,
        }
      : null,
    votes: topic.votes.map((v) => ({
      ...v,
      body:
        includeBodies && v.bodyRelPath
          ? readArtifactText(stateDir, v.bodyRelPath)
          : null,
    })),
    resolution: topic.resolution
      ? {
          ...topic.resolution,
          body:
            includeBodies && topic.resolution.bodyRelPath
              ? readArtifactText(stateDir, topic.resolution.bodyRelPath)
              : null,
        }
      : null,
  };
}

function escapeCell(text) {
  return String(text || "")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ");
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
        lines.push(
          `  - _${d.agent} (${d.verdict})_: ${d.note}`
        );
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
      lines.push(`- **Proposal Body:** \`${t.bodyRelPath}\``);
    }
    if (t.reopenEvidence) {
      lines.push(`- **Reopened due to new evidence:** ${t.reopenEvidence}`);
    }
    if (t.expectedPeers.length > 0) {
      lines.push(`- **Roster:** ${t.expectedPeers.join(", ")} (quorum: ${t.quorum})`);
    } else {
      lines.push(`- **Quorum:** ${t.quorum} peer critique(s)`);
    }

    // Critiques — NEVER leak stance, summary, or path while sealed!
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
        lines.push(
          `  - **${v.agent}${v.model ? `/${v.model}` : ""}:** \`${v.verdict}\`${notePart}`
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
      if (t.resolution.caveats?.length > 0) {
        lines.push("- **Adopted Caveats:**");
        for (const c of t.resolution.caveats) {
          lines.push(`  - **${c.agent}:** ${c.note}`);
        }
      }
      if (t.resolution.minorityDissents?.length > 0) {
        lines.push("- **Preserved Minority Dissents / Escalations:**");
        for (const d of t.resolution.minorityDissents) {
          const ref = d.bodyRelPath ? ` (\`${d.bodyRelPath}\`)` : "";
          lines.push(
            `  - **${d.agent}${d.model ? `/${d.model}` : ""} (${d.verdict}):** ${d.note}${ref}`
          );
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
    if (!t.resolution) continue;
    lines.push(
      `### [${t.status}] \`${t.topicId}\` (rev ${t.revision})`
    );
    lines.push(`- **Summary:** ${t.summary}`);
    lines.push(`- **Decision (${t.resolution.mode}):** ${t.resolution.decision}`);
    if (t.resolution.rationale) {
      lines.push(`- **Rationale:** ${t.resolution.rationale}`);
    }
    if (t.resolution.minorityDissents?.length > 0) {
      lines.push("- **Minority Dissents (Preserved):**");
      for (const d of t.resolution.minorityDissents) {
        lines.push(
          `  - **${d.agent}${d.model ? `/${d.model}` : ""} (${d.verdict}):** ${d.note}`
        );
      }
    }
    lines.push("");
  }
  return lines.join("\n");
}

function createCouncilHandler(ctx) {
  const {
    CliError,
    resolveStateDir,
    withTxnLock,
    atomicWriteFile,
    appendJsonLineAtomic,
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

  function syncCouncilOutputs(stateDir, paths, councilsMap) {
    const cp = getCouncilPaths(stateDir);
    const board = renderBoardMarkdown(councilsMap);
    atomicWriteFile(cp.boardMd, board);
    syncAllDecisionDocs(paths, councilsMap);
    return cp.boardMd;
  }

  return function handleCouncil(subcmd, flags) {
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
      const agent = sanitizeId(getStringFlag(flags, "agent"), "--agent");
      const summary = getStringFlag(flags, "summary", "").trim();
      const proposalInline = getStringFlag(flags, "proposal", "").trim();
      const bodyFile = getStringFlag(flags, "body-file", "") || getStringFlag(flags, "proposal-file", "");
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
        throw new CliError("council open requires --summary \"<text>\".", 64);
      }
      if (!proposalInline && !bodyFile) {
        throw new CliError(
          "council open requires --proposal \"<text>\" and/or --body-file <path.md>.",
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
        label: "proposal body",
        CliError,
      });
      const proposalLine =
        proposalInline || firstMeaningfulLine(bodyInput.text, 220) || summary;

      const outcome = withTxnLock(stateDir, (paths, cfg) => {
        const cp = getCouncilPaths(stateDir);
        const events = readCouncilsStrict(
          cp.councilsLog,
          readJsonLinesStrict,
          CliError
        );
        const topics = replayCouncils(events);
        const existing = topics.get(topicId);

        if (existing && !isTerminalCouncilStatus(existing.status)) {
          throw new CliError(
            `COUNCIL_ALREADY_OPEN: Topic "${topicId}" is already OPEN (phase=${existing.phase}).`,
            4
          );
        }
        if (existing && isTerminalCouncilStatus(existing.status) && !newEvidence) {
          throw new CliError(
            `TOPIC_FROZEN: Council "${topicId}" is closed (${existing.status}). Pass --new-evidence "<concrete evidence>" to open revision ${existing.revision + 1}.`,
            4
          );
        }

        const nextRev = (existing ? existing.revision : 0) + 1;
        const bodyRelPath = path.posix.join(
          "councils",
          topicId,
          `rev-${nextRev}`,
          "proposal.md"
        );
        atomicWriteFile(path.join(stateDir, bodyRelPath), bodyInput.text);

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
          ttlSec: ttlOverride || cfg.councilTtlSec || 600,
          newEvidence: newEvidence || null,
        };
        appendJsonLineAtomic(cp.councilsLog, ev);
        const updated = replayCouncils([...events, ev]);
        const boardMd = syncCouncilOutputs(stateDir, paths, updated);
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
          topic: buildCouncilView(stateDir, updated.get(topicId), agent, false),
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
          "council critique requires --body \"<text>\" or --body-file <path.md>.",
          64
        );
      }

      const bodyInput = readBodyInput({
        inlineText: bodyFile ? undefined : bodyInline,
        filePath: bodyFile || undefined,
        cwd,
        label: "critique body",
        CliError,
      });
      const summary = summaryFlag || firstMeaningfulLine(bodyInput.text, 180);

      const outcome = withTxnLock(stateDir, (paths) => {
        const cp = getCouncilPaths(stateDir);
        const events = readCouncilsStrict(
          cp.councilsLog,
          readJsonLinesStrict,
          CliError
        );
        const topics = replayCouncils(events);
        const existing = topics.get(topicId);

        if (!existing) {
          throw new CliError(`Council "${topicId}" does not exist.`, 4);
        }
        if (isTerminalCouncilStatus(existing.status)) {
          throw new CliError(
            `TOPIC_CLOSED: Council "${topicId}" is already closed (${existing.status}).`,
            4
          );
        }
        if (existing.phase !== "CRITIQUE" || existing.revealed) {
          throw new CliError(
            `CRITIQUE_PHASE_CLOSED: Council "${topicId}" is already in phase ${existing.phase} (critiques revealed).`,
            4
          );
        }
        if (agent.toLowerCase() === existing.proposer.toLowerCase()) {
          throw new CliError(
            `SELF_CRITIQUE_FORBIDDEN: Proposer "${agent}" cannot submit a blind critique on its own council "${topicId}".`,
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
            `PEER_NOT_IN_ROSTER: Agent "${agent}" is not in the expected peer roster [${existing.expectedPeers.join(", ")}] for "${topicId}".`,
            4
          );
        }
        if (
          existing.critiques.some(
            (c) => c.agent.toLowerCase() === agent.toLowerCase()
          )
        ) {
          throw new CliError(
            `DUPLICATE_CRITIQUE: Agent "${agent}" already submitted a critique on "${topicId}" (rev ${existing.revision}).`,
            4
          );
        }

        const bodyRelPath = path.posix.join(
          "councils",
          topicId,
          `rev-${existing.revision}`,
          "critiques",
          `${agent}.md`
        );
        atomicWriteFile(path.join(stateDir, bodyRelPath), bodyInput.text);

        const critEv = {
          schemaVersion: 1,
          ts: nowIso(),
          action: "critique",
          topicId,
          agent,
          model,
          stance,
          summary,
          bodyRelPath,
          bodySha256: bodyInput.sha256,
        };
        appendJsonLineAtomic(cp.councilsLog, critEv);

        const nextEvents = [...events, critEv];
        const submittedAfter = existing.critiques.length + 1;
        let autoRevealed = false;
        if (submittedAfter >= existing.quorum) {
          const revealEv = {
            schemaVersion: 1,
            ts: nowIso(),
            action: "reveal",
            topicId,
            agent: "system",
            reason: "quorum_met",
          };
          appendJsonLineAtomic(cp.councilsLog, revealEv);
          nextEvents.push(revealEv);
          autoRevealed = true;
        }

        const updated = replayCouncils(nextEvents);
        syncCouncilOutputs(stateDir, paths, updated);
        logEvent(paths, "council_critique_submitted", {
          topicId,
          agent,
          model,
          submittedCount: submittedAfter,
          quorum: existing.quorum,
          autoRevealed,
        });
        return {
          view: buildCouncilView(stateDir, updated.get(topicId), agent, false),
          autoRevealed,
        };
      });

      emit(outcome.view, asJson, [
        `Recorded blind critique on "${topicId}" by ${agent} (${outcome.view.submittedCount}/${outcome.view.quorum}) -> ${outcome.autoRevealed ? "QUORUM MET: ALL CRITIQUES REVEALED (phase=REBUTTAL)" : "SEALED (waiting for remaining peers)"}`,
      ]);
      return;
    }

    if (subcmd === "reveal") {
      const topicId = sanitizeId(getStringFlag(flags, "topic"), "--topic");
      const agent = sanitizeId(getStringFlag(flags, "agent"), "--agent");
      const force = parseBool(flags.force, false);

      const view = withTxnLock(stateDir, (paths) => {
        const cp = getCouncilPaths(stateDir);
        const events = readCouncilsStrict(
          cp.councilsLog,
          readJsonLinesStrict,
          CliError
        );
        const topics = replayCouncils(events);
        const existing = topics.get(topicId);

        if (!existing) {
          throw new CliError(`Council "${topicId}" does not exist.`, 4);
        }
        if (isTerminalCouncilStatus(existing.status)) {
          throw new CliError(
            `TOPIC_CLOSED: Council "${topicId}" is already closed (${existing.status}).`,
            4
          );
        }
        if (existing.revealed) {
          throw new CliError(
            `ALREADY_REVEALED: Critiques for "${topicId}" are already revealed.`,
            4
          );
        }
        const elapsedSec = (Date.now() - existing.openedAtMs) / 1000;
        const timedOut = elapsedSec >= existing.ttlSec;
        if (!force && !timedOut) {
          throw new CliError(
            `REVEAL_BLOCKED: Council "${topicId}" has ${existing.critiques.length}/${existing.quorum} critiques and TTL has not elapsed (${Math.floor(elapsedSec)}s / ${existing.ttlSec}s). Pass --force to unlock early.`,
            4
          );
        }
        if (existing.critiques.length === 0 && !force) {
          throw new CliError(
            `REVEAL_BLOCKED: No critiques submitted yet for "${topicId}". Pass --force to unlock empty.`,
            4
          );
        }

        const revealEv = {
          schemaVersion: 1,
          ts: nowIso(),
          action: "reveal",
          topicId,
          agent,
          reason: timedOut ? "timeout_reveal" : "manual_reveal_forced",
        };
        appendJsonLineAtomic(cp.councilsLog, revealEv);
        const updated = replayCouncils([...events, revealEv]);
        syncCouncilOutputs(stateDir, paths, updated);
        logEvent(paths, "council_revealed", {
          topicId,
          agent,
          reason: revealEv.reason,
          submittedCount: existing.critiques.length,
        });
        return buildCouncilView(stateDir, updated.get(topicId), agent, true);
      });

      emit(view, asJson, [
        `Revealed ${view.critiques.length} critique(s) on "${topicId}" (${view.revealReason}) -> phase=${view.phase}`,
      ]);
      return;
    }

    if (subcmd === "read") {
      const topicId = sanitizeId(getStringFlag(flags, "topic"), "--topic");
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
      const topics = replayCouncils(events);
      const existing = topics.get(topicId);
      if (!existing) {
        throw new CliError(`Council "${topicId}" not found.`, 1);
      }

      const view = buildCouncilView(stateDir, existing, caller, includeBodies);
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
      const agent = sanitizeId(getStringFlag(flags, "agent"), "--agent");
      const model = getStringFlag(flags, "model", "") || null;
      const summaryFlag = getStringFlag(flags, "summary", "").trim();
      const bodyInline = getStringFlag(flags, "body", "").trim();
      const bodyFile = getStringFlag(flags, "body-file", "");
      const revisedFile = getStringFlag(flags, "revised-file", "");

      if (!bodyInline && !bodyFile) {
        throw new CliError(
          "council rebut requires --body \"<text>\" or --body-file <path.md>.",
          64
        );
      }

      const bodyInput = readBodyInput({
        inlineText: bodyFile ? undefined : bodyInline,
        filePath: bodyFile || undefined,
        cwd,
        label: "rebuttal body",
        CliError,
      });
      const revisedInput = revisedFile
        ? readBodyInput({
            filePath: revisedFile,
            cwd,
            label: "revised proposal",
            CliError,
          })
        : null;
      const summary = summaryFlag || firstMeaningfulLine(bodyInput.text, 180);

      const view = withTxnLock(stateDir, (paths) => {
        const cp = getCouncilPaths(stateDir);
        const events = readCouncilsStrict(
          cp.councilsLog,
          readJsonLinesStrict,
          CliError
        );
        const topics = replayCouncils(events);
        const existing = topics.get(topicId);

        if (!existing) {
          throw new CliError(`Council "${topicId}" does not exist.`, 4);
        }
        if (isTerminalCouncilStatus(existing.status)) {
          throw new CliError(
            `TOPIC_CLOSED: Council "${topicId}" is already closed (${existing.status}).`,
            4
          );
        }
        if (!existing.revealed) {
          throw new CliError(
            `CRITIQUES_SEALED: Cannot rebut "${topicId}" until critiques are revealed (${existing.critiques.length}/${existing.quorum} submitted).`,
            4
          );
        }
        if (agent.toLowerCase() !== existing.proposer.toLowerCase()) {
          throw new CliError(
            `ONLY_PROPOSER_MAY_REBUT: Only proposer "${existing.proposer}" may submit the rebuttal on "${topicId}" (got "${agent}").`,
            4
          );
        }
        if (existing.rebuttal !== null) {
          throw new CliError(
            `MAX_ROUNDS_EXCEEDED: Council "${topicId}" already has its 1 allowed rebuttal round. Proceed to "council vote" and "council resolve".`,
            4
          );
        }

        const bodyRelPath = path.posix.join(
          "councils",
          topicId,
          `rev-${existing.revision}`,
          "rebuttal.md"
        );
        atomicWriteFile(path.join(stateDir, bodyRelPath), bodyInput.text);

        let revisedRelPath = null;
        if (revisedInput) {
          revisedRelPath = path.posix.join(
            "councils",
            topicId,
            `rev-${existing.revision}`,
            "revised.md"
          );
          atomicWriteFile(path.join(stateDir, revisedRelPath), revisedInput.text);
        }

        const ev = {
          schemaVersion: 1,
          ts: nowIso(),
          action: "rebut",
          topicId,
          agent,
          model,
          summary,
          bodyRelPath,
          bodySha256: bodyInput.sha256,
          revisedRelPath,
          revisedSha256: revisedInput ? revisedInput.sha256 : null,
        };
        appendJsonLineAtomic(cp.councilsLog, ev);
        const updated = replayCouncils([...events, ev]);
        syncCouncilOutputs(stateDir, paths, updated);
        logEvent(paths, "council_rebuttal_submitted", {
          topicId,
          agent,
          hasRevisedProposal: Boolean(revisedRelPath),
        });
        return buildCouncilView(stateDir, updated.get(topicId), agent, false);
      });

      emit(view, asJson, [
        `Recorded rebuttal on "${topicId}" by ${agent} -> phase=${view.phase} (ready for votes)`,
      ]);
      return;
    }

    if (subcmd === "vote") {
      const topicId = sanitizeId(getStringFlag(flags, "topic"), "--topic");
      const agent = sanitizeId(getStringFlag(flags, "agent"), "--agent");
      const verdict = getStringFlag(flags, "verdict", "").toLowerCase();
      const model = getStringFlag(flags, "model", "") || null;
      const noteInline = getStringFlag(flags, "note", "").trim();
      const bodyFile = getStringFlag(flags, "body-file", "");

      if (!VALID_VERDICTS.has(verdict)) {
        throw new CliError(
          `Invalid --verdict "${verdict}". Allowed: approve, approve-with-caveat, dissent, needs-human.`,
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
              label: "vote note",
              CliError,
            })
          : null;
      const note =
        noteInline || (bodyInput ? firstMeaningfulLine(bodyInput.text, 220) : "");

      const view = withTxnLock(stateDir, (paths) => {
        const cp = getCouncilPaths(stateDir);
        const events = readCouncilsStrict(
          cp.councilsLog,
          readJsonLinesStrict,
          CliError
        );
        const topics = replayCouncils(events);
        const existing = topics.get(topicId);

        if (!existing) {
          throw new CliError(`Council "${topicId}" does not exist.`, 4);
        }
        if (isTerminalCouncilStatus(existing.status)) {
          throw new CliError(
            `TOPIC_CLOSED: Council "${topicId}" is already closed (${existing.status}).`,
            4
          );
        }
        if (!existing.revealed) {
          throw new CliError(
            `CRITIQUES_SEALED: Cannot vote on "${topicId}" before critiques are revealed.`,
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
              `PEER_NOT_IN_ROSTER: Agent "${agent}" is not a participant of council "${topicId}".`,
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
            `DUPLICATE_VOTE: Agent "${agent}" already voted on "${topicId}" (rev ${existing.revision}).`,
            4
          );
        }

        let bodyRelPath = null;
        if (bodyInput && bodyFile) {
          bodyRelPath = path.posix.join(
            "councils",
            topicId,
            `rev-${existing.revision}`,
            "votes",
            `${agent}.md`
          );
          atomicWriteFile(path.join(stateDir, bodyRelPath), bodyInput.text);
        }

        const ev = {
          schemaVersion: 1,
          ts: nowIso(),
          action: "vote",
          topicId,
          agent,
          model,
          verdict,
          note,
          bodyRelPath,
          bodySha256: bodyInput ? bodyInput.sha256 : null,
        };
        appendJsonLineAtomic(cp.councilsLog, ev);
        const updated = replayCouncils([...events, ev]);
        syncCouncilOutputs(stateDir, paths, updated);
        logEvent(paths, "council_vote_recorded", {
          topicId,
          agent,
          model,
          verdict,
        });
        return buildCouncilView(stateDir, updated.get(topicId), agent, false);
      });

      emit(view, asJson, [
        `Recorded vote "${verdict}" on "${topicId}" by ${agent} (total votes=${view.votes.length})`,
      ]);
      return;
    }

    if (subcmd === "resolve") {
      const topicId = sanitizeId(getStringFlag(flags, "topic"), "--topic");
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
            label: "resolution body",
            CliError,
          })
        : null;

      const view = withTxnLock(stateDir, (paths) => {
        const cp = getCouncilPaths(stateDir);
        const events = readCouncilsStrict(
          cp.councilsLog,
          readJsonLinesStrict,
          CliError
        );
        const topics = replayCouncils(events);
        const existing = topics.get(topicId);

        if (!existing) {
          throw new CliError(`Council "${topicId}" does not exist.`, 4);
        }
        if (isTerminalCouncilStatus(existing.status)) {
          throw new CliError(
            `TOPIC_CLOSED: Council "${topicId}" is already closed (${existing.status}).`,
            4
          );
        }
        if (
          !existing.revealed &&
          mode !== "deferred" &&
          !(mode === "needs-human" && force)
        ) {
          throw new CliError(
            `CRITIQUES_SEALED: Cannot resolve "${topicId}" while critiques are sealed (use --mode deferred, or reveal first).`,
            4
          );
        }

        const evaluated = evaluateCouncilVotes(existing, mode, CliError);
        let bodyRelPath = null;
        if (bodyInput) {
          bodyRelPath = path.posix.join(
            "councils",
            topicId,
            `rev-${existing.revision}`,
            "resolution.md"
          );
          atomicWriteFile(path.join(stateDir, bodyRelPath), bodyInput.text);
        }

        const ev = {
          schemaVersion: 1,
          ts: nowIso(),
          action: "resolve",
          topicId,
          agent,
          status: evaluated.status,
          mode: evaluated.mode,
          decision:
            explicitDecision ||
            (bodyInput ? firstMeaningfulLine(bodyInput.text, 220) : "") ||
            evaluated.decision,
          rationale: explicitRationale || evaluated.rationale,
          bodyRelPath,
          bodySha256: bodyInput ? bodyInput.sha256 : null,
          tally: evaluated.tally,
          minorityDissents: evaluated.minorityDissents,
          caveats: evaluated.caveats,
        };
        appendJsonLineAtomic(cp.councilsLog, ev);
        const updated = replayCouncils([...events, ev]);
        syncCouncilOutputs(stateDir, paths, updated);
        logEvent(paths, "council_resolved", {
          topicId,
          status: ev.status,
          mode: ev.mode,
          dissentCount: ev.minorityDissents.length,
        });
        return buildCouncilView(stateDir, updated.get(topicId), agent, false);
      });

      const lines = [
        `Closed council "${view.topicId}" -> ${view.status} (${view.resolution.mode})`,
        `  decision:  ${view.resolution.decision}`,
        `  rationale: ${view.resolution.rationale}`,
      ];
      if (view.resolution.minorityDissents.length > 0) {
        lines.push(
          `  preserved dissents: ${view.resolution.minorityDissents.map((d) => `${d.agent} (${d.verdict})`).join(", ")}`
        );
      }
      emit(view, asJson, lines);
      return;
    }

    if (subcmd === "list" || !subcmd) {
      const statusFilter = (getStringFlag(flags, "status", "") || "").toUpperCase();
      const cp = getCouncilPaths(stateDir);
      const events = readCouncilsStrict(
        cp.councilsLog,
        readJsonLinesStrict,
        CliError
      );
      const all = Array.from(replayCouncils(events).values()).sort((a, b) =>
        (a.openedAt || "").localeCompare(b.openedAt || "")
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
      const res = withTxnLock(stateDir, (paths) => {
        const cp = getCouncilPaths(stateDir);
        const events = readCouncilsStrict(
          cp.councilsLog,
          readJsonLinesStrict,
          CliError
        );
        const topics = replayCouncils(events);
        const boardMd = syncCouncilOutputs(stateDir, paths, topics);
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
  getCouncilPaths,
  readCouncilsStrict,
  replayCouncils,
  evaluateCouncilVotes,
  buildCouncilView,
  renderBoardMarkdown,
  renderCouncilsDecisionsSection,
  createCouncilHandler,
};
