/**
 * agent-coop Safe CLI Peer Summoner (zero dependencies).
 *
 * Opt-in, explicit peer invocation with bank-grade safety guarantees:
 * 1. Dry-run by default: NEVER spawns a subprocess unless `--execute` is explicitly passed.
 * 2. No shell interpolation: always spawns allowlisted executables with `shell: false`
 *    (or Windows `.cmd` safe wrapper) and delivers the assembled prompt exclusively via stdin.
 * 3. Blind-critique preserving: when summoning for `--task critique --topic <id>`, reads the
 *    council through `buildCouncilView(..., peer)` so sealed critiques are NEVER leaked into
 *    the summoned peer's prompt!
 * 4. Hard timeout guard + sanitized audit logging (no prompt text or secrets in `events.jsonl`).
 */

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  getCouncilPaths,
  readCouncilsStrict,
  replayCouncils,
  buildCouncilView,
} from "./council.mjs";

const MAX_PROMPT_BYTES = 512 * 1024;
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const DEFAULT_TIMEOUT_SEC = 300;
const MAX_TIMEOUT_SEC = 3600;

const VALID_TASKS = new Set(["critique", "rebut", "vote", "review", "custom"]);

const BUILTIN_ADAPTERS = {
  claude: {
    cmd: "claude",
    args: ["-p", "--no-session-persistence"],
    modelFlag: "--model",
    effortFlag: "--effort",
  },
  codex: {
    cmd: "codex",
    args: ["exec", "--ephemeral", "--skip-git-repo-check"],
    modelFlag: "-m",
    effortConfigKey: "model_reasoning_effort",
  },
};

function validateAdapter(name, adapter, CliError) {
  if (!adapter || typeof adapter !== "object" || Array.isArray(adapter)) {
    throw new CliError(`Invalid summon adapter "${name}": expected object.`, 64);
  }
  if (typeof adapter.cmd !== "string" || !adapter.cmd.trim()) {
    throw new CliError(
      `Invalid summon adapter "${name}": "cmd" must be a non-empty string.`,
      64
    );
  }
  if (adapter.shell === true) {
    throw new CliError(
      `Unsafe summon adapter "${name}": shell execution is forbidden; provide executable path + args array.`,
      64
    );
  }
  if (
    adapter.args !== undefined &&
    (!Array.isArray(adapter.args) ||
      !adapter.args.every((a) => typeof a === "string"))
  ) {
    throw new CliError(
      `Invalid summon adapter "${name}": "args" must be an array of strings.`,
      64
    );
  }
  return {
    cmd: adapter.cmd.trim(),
    args: Array.isArray(adapter.args) ? [...adapter.args] : [],
    modelFlag: typeof adapter.modelFlag === "string" ? adapter.modelFlag : null,
    effortFlag: typeof adapter.effortFlag === "string" ? adapter.effortFlag : null,
    effortConfigKey:
      typeof adapter.effortConfigKey === "string"
        ? adapter.effortConfigKey
        : null,
    defaultModel:
      typeof adapter.defaultModel === "string" ? adapter.defaultModel : null,
    defaultEffort:
      typeof adapter.defaultEffort === "string" ? adapter.defaultEffort : null,
  };
}

function resolveAdapter(peer, adapterName, cfg, CliError) {
  const customMap =
    cfg && typeof cfg.summonAdapters === "object" && cfg.summonAdapters
      ? cfg.summonAdapters
      : {};
  const requested = (adapterName || peer || "").toLowerCase();
  if (Object.prototype.hasOwnProperty.call(customMap, requested)) {
    return {
      name: requested,
      adapter: validateAdapter(requested, customMap[requested], CliError),
    };
  }
  // Match builtin by exact name or prefix (e.g. "claude-opus" -> "claude")
  for (const key of Object.keys(BUILTIN_ADAPTERS)) {
    if (requested === key || requested.startsWith(`${key}-`)) {
      return {
        name: key,
        adapter: validateAdapter(key, BUILTIN_ADAPTERS[key], CliError),
      };
    }
  }
  throw new CliError(
    `No summon adapter configured for "${requested}". Configure "summonAdapters.${requested}" in config.json or pass --adapter claude|codex.`,
    64
  );
}

function buildAdapterArgv(adapter, { model, effort }) {
  const args = [...adapter.args];
  const effectiveModel = model || adapter.defaultModel;
  const effectiveEffort = effort || adapter.defaultEffort;
  if (effectiveModel && adapter.modelFlag) {
    args.push(adapter.modelFlag, effectiveModel);
  }
  if (effectiveEffort) {
    if (adapter.effortFlag) {
      args.push(adapter.effortFlag, effectiveEffort);
    } else if (adapter.effortConfigKey) {
      args.push("-c", `${adapter.effortConfigKey}=${effectiveEffort}`);
    }
  }
  return [adapter.cmd, ...args];
}

function isRunnableFile(filePath) {
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return false;
    }
    if (process.platform !== "win32") {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function executableExists(rawCmd, resolveWindowsExecutable) {
  const resolved = resolveWindowsExecutable(rawCmd);
  if (resolved.cmd.includes(path.sep) || resolved.cmd.includes("/")) {
    return isRunnableFile(resolved.cmd);
  }
  const pathEnv = process.env.PATH || process.env.Path || "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const candidates =
    process.platform === "win32"
      ? [resolved.cmd, `${resolved.cmd}.exe`, `${resolved.cmd}.cmd`, `${resolved.cmd}.bat`]
      : [resolved.cmd];
  for (const dir of dirs) {
    for (const c of candidates) {
      if (isRunnableFile(path.join(dir, c))) {
        return true;
      }
    }
  }
  return false;
}

function buildSummonPrompt({
  task,
  peer,
  topicId,
  author,
  commitSha,
  stateDir,
  extraPrompt,
  readJsonLinesStrict,
  CliError,
}) {
  if (task === "custom") {
    if (!extraPrompt || !extraPrompt.trim()) {
      throw new CliError(
        'summon --task custom requires --prompt "<text>" or --prompt-file <path>.',
        64
      );
    }
    return extraPrompt;
  }

  if (task === "review") {
    const lines = [
      `You are "${peer}" performing an independent blind peer review in agent-coop.`,
      `Target commit SHA: ${commitSha || "(resolve HEAD)"}`,
      author ? `Author: ${author}` : null,
      `Shared state directory: ${stateDir}`,
      "",
      "Instructions:",
      "1. Independently inspect the diff and tests for the target commit SHA.",
      "2. Record your real verdict via:",
      `   coop review record --agent ${peer}${author ? ` --author ${author}` : ""} --sha ${commitSha || "<HEAD>"} --verdict approve|request-changes --summary "<findings>"`,
      extraPrompt ? `\nAdditional context:\n${extraPrompt}` : null,
    ].filter((l) => l !== null);
    return lines.join("\n") + "\n";
  }

  // Council tasks: critique, rebut, vote
  if (!topicId) {
    throw new CliError(
      `summon --task ${task} requires --topic <council-topic-id>.`,
      64
    );
  }
  const cp = getCouncilPaths(stateDir);
  const events = readCouncilsStrict(
    cp.councilsLog,
    readJsonLinesStrict,
    CliError
  );
  const topics = replayCouncils(events);
  const topic = topics.get(topicId);
  if (!topic) {
    throw new CliError(`Council "${topicId}" does not exist.`, 4);
  }

  // Build caller-scoped view so sealed peer critiques are NEVER exposed!
  const view = buildCouncilView(stateDir, topic, peer, true);

  if (task === "critique") {
    const lines = [
      `You are "${peer}" participating in an agent-coop Blind Council Critique.`,
      `Topic: ${view.topicId} (rev ${view.revision}) | Category: ${view.category} | Proposer: ${view.proposer}`,
      `Blind Status: ${view.blindStatus} (other peers' critiques are sealed to prevent anchoring).`,
      "",
      "## Proposal Summary",
      view.summary,
      "",
      "## Proposal Body",
      view.body || view.proposal,
      "",
      "## Your Task",
      "Provide an independent, adversarial critique with concrete evidence and counter-proposals.",
      `Submit your critique via:`,
      `  coop council critique --state-dir "${stateDir}" --topic ${view.topicId} --agent ${peer} --stance support|concern|counter --body-file <your-critique.md>`,
      extraPrompt ? `\nAdditional instructions:\n${extraPrompt}` : null,
    ].filter((l) => l !== null);
    return lines.join("\n") + "\n";
  }

  if (task === "rebut") {
    if (!view.revealed) {
      throw new CliError(
        `CRITIQUES_SEALED: Cannot summon rebuttal on "${topicId}" before critiques are revealed.`,
        4
      );
    }
    const critiqueBlocks = view.critiques
      .map(
        (c) =>
          `### Critique by ${c.agent} [${c.stance}]\n${c.body || c.summary}`
      )
      .join("\n\n");
    const lines = [
      `You are "${peer}" (proposer) writing the single allowed rebuttal for council "${view.topicId}".`,
      "",
      "## Original Proposal",
      view.body || view.proposal,
      "",
      "## Revealed Peer Critiques",
      critiqueBlocks || "(none)",
      "",
      "## Your Task",
      "Address each critique honestly, accept stronger points, rebut weak ones with evidence, and submit via:",
      `  coop council rebut --state-dir "${stateDir}" --topic ${view.topicId} --agent ${peer} --body-file <your-rebuttal.md>`,
      extraPrompt ? `\nAdditional instructions:\n${extraPrompt}` : null,
    ].filter((l) => l !== null);
    return lines.join("\n") + "\n";
  }

  // task === "vote"
  if (!view.revealed) {
    throw new CliError(
      `CRITIQUES_SEALED: Cannot summon vote on "${topicId}" before critiques are revealed.`,
      4
    );
  }
  const critiqueSummary = view.critiques
    .map((c) => `- ${c.agent} [${c.stance}]: ${c.summary}`)
    .join("\n");
  const lines = [
    `You are "${peer}" casting your final council vote on "${view.topicId}" (rev ${view.revision}).`,
    "",
    "## Proposal Summary",
    view.summary,
    "",
    "## Critiques",
    critiqueSummary || "(none)",
    view.rebuttal
      ? `\n## Proposer Rebuttal\n${view.rebuttal.body || view.rebuttal.summary}`
      : "",
    "",
    "## Your Task",
    "Cast one verdict (`approve`, `approve-with-caveat`, `dissent`, or `needs-human`) via:",
    `  coop council vote --state-dir "${stateDir}" --topic ${view.topicId} --agent ${peer} --verdict <verdict> --note "<reason>"`,
    extraPrompt ? `\nAdditional instructions:\n${extraPrompt}` : null,
  ].filter((l) => l !== null);
  return lines.join("\n") + "\n";
}

function spawnWithStdinTimeout({
  argv,
  cwd,
  stdinText,
  timeoutSec,
  resolveWindowsExecutable,
  quoteForCmdExe,
}) {
  return new Promise((resolve, reject) => {
    const [rawCmd, ...args] = argv;
    const resolved = resolveWindowsExecutable(rawCmd);
    let child;
    if (process.platform === "win32" && resolved.isBatch) {
      const comspec = process.env.ComSpec || "cmd.exe";
      const fullCmdLine = [resolved.cmd, ...args].map(quoteForCmdExe).join(" ");
      child = spawn(comspec, ["/d", "/s", "/c", `"${fullCmdLine}"`], {
        cwd,
        stdio: ["pipe", "pipe", "pipe"],
        windowsVerbatimArguments: true,
        windowsHide: true,
      });
    } else {
      child = spawn(resolved.cmd, args, {
        cwd,
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
      });
    }

    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let timedOut = false;
    const startMs = Date.now();

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 2000).unref();
    }, timeoutSec * 1000);
    timer.unref();

    child.stdout.on("data", (chunk) => {
      if (stdoutBytes + chunk.length <= MAX_OUTPUT_BYTES) {
        stdout += chunk.toString("utf8");
        stdoutBytes += chunk.length;
      } else {
        truncated = true;
      }
    });
    child.stderr.on("data", (chunk) => {
      if (stderrBytes + chunk.length <= MAX_OUTPUT_BYTES) {
        stderr += chunk.toString("utf8");
        stderrBytes += chunk.length;
      } else {
        truncated = true;
      }
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({
        exitCode: timedOut ? 3 : signal ? 128 : (code ?? 1),
        timedOut,
        truncated,
        durationMs: Date.now() - startMs,
        stdout,
        stderr,
      });
    });

    child.stdin.on("error", () => {
      // ignore EPIPE if child closes stdin early
    });
    child.stdin.end(stdinText, "utf8");
  });
}

function createSummonHandler(ctx) {
  const {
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
  } = ctx;

  return async function handleSummon(flags) {
    const cwd = getStringFlag(flags, "cwd")
      ? path.resolve(getStringFlag(flags, "cwd"))
      : process.cwd();
    const stateDir = resolveStateDir({
      stateDir: getStringFlag(flags, "state-dir"),
      cwd,
    });
    const asJson = parseBool(flags.json, false);
    const peer = sanitizeId(getStringFlag(flags, "peer"), "--peer");
    const adapterFlag = getStringFlag(flags, "adapter", "");
    const task = getStringFlag(flags, "task", "custom").toLowerCase();
    const topicId = getStringFlag(flags, "topic")
      ? sanitizeId(getStringFlag(flags, "topic"), "--topic")
      : null;
    const author = getStringFlag(flags, "author")
      ? sanitizeId(getStringFlag(flags, "author"), "--author")
      : null;
    const model = getStringFlag(flags, "model", "") || null;
    const effort = getStringFlag(flags, "effort", "") || null;
    const outFile = getStringFlag(flags, "out-file", "") || null;
    const execute = parseBool(flags.execute, false);
    const dryRun = parseBool(flags["dry-run"], !execute);

    if (execute && parseBool(flags["dry-run"], false)) {
      throw new CliError("Cannot pass both --execute and --dry-run.", 64);
    }
    if (!VALID_TASKS.has(task)) {
      throw new CliError(
        `Invalid --task "${task}". Allowed: critique, rebut, vote, review, custom.`,
        64
      );
    }

    const timeoutSec =
      flags.timeout !== undefined
        ? Math.floor(
            parsePositiveNumber(getStringFlag(flags, "timeout"), "--timeout")
          )
        : DEFAULT_TIMEOUT_SEC;
    if (timeoutSec > MAX_TIMEOUT_SEC) {
      throw new CliError(
        `--timeout (${timeoutSec}s) exceeds maximum allowed (${MAX_TIMEOUT_SEC}s).`,
        64
      );
    }

    let extraPrompt = getStringFlag(flags, "prompt", "");
    const promptFile = getStringFlag(flags, "prompt-file", "");
    if (promptFile) {
      const resolved = path.isAbsolute(promptFile)
        ? promptFile
        : path.resolve(cwd, promptFile);
      let stat;
      try {
        stat = fs.statSync(resolved);
      } catch (err) {
        throw new CliError(
          `Cannot read --prompt-file "${promptFile}": ${err.message}`,
          64
        );
      }
      if (!stat.isFile() || stat.size > MAX_PROMPT_BYTES) {
        throw new CliError(
          `Invalid --prompt-file "${promptFile}": must be a regular file <= ${MAX_PROMPT_BYTES} bytes.`,
          64
        );
      }
      extraPrompt = fs.readFileSync(resolved, "utf8");
    }

    let commitSha = null;
    if (task === "review") {
      const hasShaFlag = Object.prototype.hasOwnProperty.call(flags, "sha");
      commitSha = resolveCommitSha(getStringFlag(flags, "sha"), cwd, hasShaFlag);
    }

    const cfg = loadConfig(stateDir);
    const { name: adapterName, adapter } = resolveAdapter(
      peer,
      adapterFlag,
      cfg,
      CliError
    );
    const argv = buildAdapterArgv(adapter, { model, effort });
    const commandLabel = sanitizeCommandLabel({ cmdArgs: argv });
    const prompt = buildSummonPrompt({
      task,
      peer,
      topicId,
      author,
      commitSha,
      stateDir,
      extraPrompt,
      readJsonLinesStrict,
      CliError,
    });
    const found = executableExists(argv[0], resolveWindowsExecutable);

    if (dryRun || !execute) {
      const preview = {
        executed: false,
        dryRun: true,
        peer,
        adapter: adapterName,
        task,
        topicId,
        commitSha,
        commandLabel,
        executableFound: found,
        argv,
        timeoutSec,
        outFile: outFile ? path.resolve(cwd, outFile) : null,
        promptBytes: Buffer.byteLength(prompt, "utf8"),
        promptPreview: prompt.slice(0, 600),
      };
      emit(preview, asJson, [
        `[DRY-RUN] Summon preview for peer "${peer}" (adapter=${adapterName}, task=${task})`,
        `  command:    ${commandLabel} (executableFound=${found})`,
        `  timeout:    ${timeoutSec}s | promptBytes: ${preview.promptBytes}`,
        `  note:       Re-run with --execute to invoke this peer CLI non-interactively.`,
      ]);
      return;
    }

    if (!found) {
      const fallback = {
        executed: false,
        dryRun: false,
        peer,
        adapter: adapterName,
        task,
        topicId,
        executableFound: false,
        error: `Executable "${argv[0]}" not found in PATH or configured location.`,
        fallbackPrompt: prompt,
      };
      emit(fallback, asJson, [
        `[agent-coop] Peer executable "${argv[0]}" was not found. Paste the prompt below into ${peer}'s interactive session:`,
        "---",
        prompt.trimEnd(),
        "---",
      ]);
      process.exitCode = 1;
      return;
    }

    const runResult = await spawnWithStdinTimeout({
      argv,
      cwd,
      stdinText: prompt,
      timeoutSec,
      resolveWindowsExecutable,
      quoteForCmdExe,
    });

    let writtenOutFile = null;
    if (outFile && runResult.stdout) {
      writtenOutFile = path.isAbsolute(outFile)
        ? outFile
        : path.resolve(cwd, outFile);
      atomicWriteFile(writtenOutFile, runResult.stdout);
    }

    if (fs.existsSync(stateDir)) {
      const paths = ensureStateLayout(stateDir);
      logEvent(paths, "peer_summoned", {
        peer,
        adapter: adapterName,
        task,
        topicId,
        commandLabel,
        exitCode: runResult.exitCode,
        timedOut: runResult.timedOut,
        durationMs: runResult.durationMs,
      });
    }

    const payload = {
      executed: true,
      dryRun: false,
      peer,
      adapter: adapterName,
      task,
      topicId,
      commandLabel,
      exitCode: runResult.exitCode,
      timedOut: runResult.timedOut,
      truncated: runResult.truncated,
      durationMs: runResult.durationMs,
      outFile: writtenOutFile,
      stdout: writtenOutFile ? undefined : runResult.stdout,
      stderr: runResult.stderr || undefined,
    };

    emit(payload, asJson, [
      `Summoned peer "${peer}" (${adapterName}, task=${task}) -> exit=${runResult.exitCode}${runResult.timedOut ? " (TIMED OUT)" : ""} in ${runResult.durationMs}ms`,
      ...(writtenOutFile ? [`  output written to: ${writtenOutFile}`] : []),
      ...(!writtenOutFile && runResult.stdout.trim()
        ? ["--- peer output ---", runResult.stdout.trimEnd()]
        : []),
    ]);
    process.exitCode = runResult.exitCode;
  };
}

export {
  BUILTIN_ADAPTERS,
  VALID_TASKS,
  validateAdapter,
  resolveAdapter,
  buildAdapterArgv,
  buildSummonPrompt,
  createSummonHandler,
};
