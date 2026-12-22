/**
 * agent-coop Safe CLI Peer Summoner (zero dependencies).
 *
 * Opt-in, explicit peer invocation with safety guarantees:
 * 1. Dry-run by default: NEVER spawns a subprocess unless `--execute` is explicitly passed.
 * 2. Safe argument validation & stdin delivery:
 *    - Rejects `shell: true` adapters (`exit 64`).
 *    - Validates `--model` and `--effort` against safe identifier patterns.
 *    - On Windows, rejects `.cmd`/`.bat` adapters when any argument contains cmd.exe
 *      metacharacters (`"&|<>^()%!\r\n`) so batch wrappers cannot be command-injected.
 *    - Delivers prompts exclusively via stdin; rejects internal `<stateDir>/councils/`
 *      paths as `--prompt-file`.
 * 3. Blind-critique & revision preserving:
 *    - Builds critique prompts through `buildCouncilView(..., peer)` so sealed critiques
 *      are never leaked, and includes `--revision <N>` in every generated command.
 *    - Includes full proposal & revised proposal in `--task vote` prompts, and `--state-dir`
 *      in `--task review` prompts.
 * 4. Process-tree timeout termination (`taskkill /T /F` on Windows, process group kill on POSIX)
 *    + bounded pipe close + redacted audit logging.
 */

import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import {
  canonicalTopicKey,
  assertExternalInputPath,
  assertNotInsideStateDir,
  getCouncilPaths,
  readCouncilsStrict,
  replayCouncils,
  buildCouncilView,
} from "./council.mjs";

const MAX_PROMPT_BYTES = 512 * 1024;
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const DEFAULT_TIMEOUT_SEC = 300;
const MAX_TIMEOUT_SEC = 3600;
const SAFE_OPTION_RE = /^[a-zA-Z0-9._:/@-]{1,128}$/;
const UNSAFE_BATCH_META_RE = /["&|<>^()%!\r\n]/;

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

function validateSafeOptionValue(val, label, CliError) {
  if (!val) return null;
  if (!SAFE_OPTION_RE.test(val)) {
    throw new CliError(
      `Invalid ${label} "${val}": contains disallowed characters (allowed: letters, digits, . _ : / @ -).`,
      64
    );
  }
  return val;
}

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

function buildAdapterArgv(adapter, { model, effort, CliError }) {
  const errCtor =
    CliError ||
    class FallbackCliError extends Error {
      constructor(m, code) {
        super(m);
        this.exitCode = code;
      }
    };
  const args = [...adapter.args];
  const effectiveModel = validateSafeOptionValue(
    model || adapter.defaultModel,
    "--model",
    errCtor
  );
  const effectiveEffort = validateSafeOptionValue(
    effort || adapter.defaultEffort,
    "--effort",
    errCtor
  );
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

function resolveExecutableForCwd(rawCmd, cwd, resolveWindowsExecutable) {
  const hasSep = rawCmd.includes("\\") || rawCmd.includes("/");
  const candidate =
    hasSep && !path.isAbsolute(rawCmd) ? path.resolve(cwd, rawCmd) : rawCmd;
  const resolved = resolveWindowsExecutable(candidate);
  if (resolved.cmd.includes(path.sep) || resolved.cmd.includes("/")) {
    return {
      cmd: resolved.cmd,
      isBatch: resolved.isBatch,
      found: isRunnableFile(resolved.cmd),
    };
  }
  const pathEnv = process.env.PATH || process.env.Path || "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === "win32" ? ["", ".exe", ".com", ".cmd", ".bat"] : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = path.join(dir, resolved.cmd + ext);
      if (isRunnableFile(full)) {
        const lower = full.toLowerCase();
        return {
          cmd: full,
          isBatch: lower.endsWith(".cmd") || lower.endsWith(".bat"),
          found: true,
        };
      }
    }
  }
  return { cmd: resolved.cmd, isBatch: resolved.isBatch, found: false };
}

function assertBatchSafeArgs(resolvedCmd, args, CliError) {
  if (process.platform !== "win32" || !resolvedCmd.isBatch) return;
  for (const part of [resolvedCmd.cmd, ...args]) {
    if (UNSAFE_BATCH_META_RE.test(String(part))) {
      throw new CliError(
        `UNSAFE_BATCH_ARG: Windows batch (.cmd/.bat) adapter refuses unsafe cmd.exe metacharacters in argument "${String(part).slice(0, 40)}". Use a native .exe executable instead.`,
        64
      );
    }
  }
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
      `   coop review record --state-dir "${stateDir}" --agent ${peer}${author ? ` --author ${author}` : ""} --sha ${commitSha || "<HEAD>"} --verdict approve|request-changes --summary "<findings>"`,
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
  const topics = replayCouncils(events, CliError, stateDir);
  const topic = topics.get(canonicalTopicKey(topicId));
  if (!topic) {
    throw new CliError(`Council "${topicId}" does not exist.`, 4);
  }

  // Build caller-scoped view so sealed peer critiques are NEVER exposed!
  const view = buildCouncilView(stateDir, topic, peer, true, CliError);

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
      `Submit your critique pinned to revision ${view.revision} via:`,
      `  coop council critique --state-dir "${stateDir}" --topic ${view.topicId} --revision ${view.revision} --agent ${peer} --stance support|concern|counter --body-file <your-critique.md>`,
      extraPrompt ? `\nAdditional instructions:\n${extraPrompt}` : null,
    ].filter((l) => l !== null);
    return lines.join("\n") + "\n";
  }

  if (task === "rebut") {
    if (!view.revealed) {
      throw new CliError(
        `CRITIQUES_SEALED: Cannot summon rebuttal on "${topic.topicId}" before critiques are revealed.`,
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
      `You are "${peer}" (proposer) writing the single allowed rebuttal for council "${view.topicId}" (rev ${view.revision}).`,
      "",
      "## Original Proposal",
      view.body || view.proposal,
      "",
      "## Revealed Peer Critiques",
      critiqueBlocks || "(none)",
      "",
      "## Your Task",
      "Address each critique honestly, accept stronger points, rebut weak ones with evidence, and submit via:",
      `  coop council rebut --state-dir "${stateDir}" --topic ${view.topicId} --revision ${view.revision} --agent ${peer} --body-file <your-rebuttal.md>`,
      extraPrompt ? `\nAdditional instructions:\n${extraPrompt}` : null,
    ].filter((l) => l !== null);
    return lines.join("\n") + "\n";
  }

  // task === "vote" — include FULL proposal, revised proposal (if any), critiques & rebuttal!
  if (!view.revealed) {
    throw new CliError(
      `CRITIQUES_SEALED: Cannot summon vote on "${topic.topicId}" before critiques are revealed.`,
      4
    );
  }
  const critiqueSummary = view.critiques
    .map((c) => `### ${c.agent} [${c.stance}]\n${c.body || c.summary}`)
    .join("\n\n");
  const lines = [
    `You are "${peer}" casting your final council vote on "${view.topicId}" (rev ${view.revision}, target digest ${view.activeTargetSha256.slice(0, 12)}).`,
    "",
    "## Proposal Summary",
    view.summary,
    "",
    "## Original Proposal Body",
    view.body || view.proposal,
    view.rebuttal?.revisedBody
      ? `\n## Revised Proposal Body (Voting Target)\n${view.rebuttal.revisedBody}`
      : null,
    "",
    "## Revealed Critiques",
    critiqueSummary || "(none)",
    view.rebuttal
      ? `\n## Proposer Rebuttal\n${view.rebuttal.body || view.rebuttal.summary}`
      : null,
    "",
    "## Your Task",
    `Cast one verdict (\`approve\`, \`approve-with-caveat\`, \`dissent\`, or \`needs-human\`) pinned to revision ${view.revision} and target digest ${view.activeTargetSha256} via:`,
    `  coop council vote --state-dir "${stateDir}" --topic ${view.topicId} --revision ${view.revision} --target-sha ${view.activeTargetSha256} --agent ${peer} --verdict <verdict> --note "<reason>"`,
    extraPrompt ? `\nAdditional instructions:\n${extraPrompt}` : null,
  ].filter((l) => l !== null);
  return lines.join("\n") + "\n";
}

function killProcessTree(child) {
  if (!child || !child.pid) return null;
  if (process.platform === "win32") {
    let killedByTree = false;
    try {
      const tk = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 5000,
      });
      killedByTree = tk.status === 0;
    } catch {
      killedByTree = false;
    }
    if (!killedByTree) {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
    return null;
  }
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
  }
  // Keep SIGKILL escalation referenced until child exits (cleared in finish())
  const escalateTimer = setTimeout(() => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  }, 500);
  return escalateTimer;
}

function spawnWithStdinTimeout({
  resolvedExec,
  args,
  cwd,
  stdinText,
  timeoutSec,
  quoteForCmdExe,
}) {
  return new Promise((resolve, reject) => {
    const useProcessGroup = process.platform !== "win32";
    let child;
    if (process.platform === "win32" && resolvedExec.isBatch) {
      const comspec = process.env.ComSpec || "cmd.exe";
      const fullCmdLine = [resolvedExec.cmd, ...args]
        .map(quoteForCmdExe)
        .join(" ");
      child = spawn(comspec, ["/d", "/s", "/c", `"${fullCmdLine}"`], {
        cwd,
        stdio: ["pipe", "pipe", "pipe"],
        windowsVerbatimArguments: true,
        windowsHide: true,
      });
    } else {
      child = spawn(resolvedExec.cmd, args, {
        cwd,
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        detached: useProcessGroup,
        windowsHide: true,
      });
    }

    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    let postTimeoutTimer = null;
    let escalateTimer = null;
    const startMs = Date.now();

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (postTimeoutTimer) clearTimeout(postTimeoutTimer);
      // On POSIX timeout, keep the 500ms process-group SIGKILL escalation timer
      // alive even if the direct parent exited on SIGTERM, so SIGTERM-ignoring
      // descendants are still terminated.
      if (escalateTimer && !result.timedOut) {
        clearTimeout(escalateTimer);
      }
      try {
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        if (result.timedOut) {
          child.unref();
        }
      } catch {
        // ignore
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      escalateTimer = killProcessTree(child);
      // Bound completion even if an orphaned descendant inherited stdio handles
      postTimeoutTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        finish({
          exitCode: 3,
          timedOut: true,
          truncated,
          durationMs: Date.now() - startMs,
          stdout,
          stderr,
        });
      }, 1500);
      postTimeoutTimer.unref();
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
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (postTimeoutTimer) clearTimeout(postTimeoutTimer);
      reject(err);
    });

    child.on("close", (code, signal) => {
      finish({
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

  return async function handleSummon(flags, extraPositionals = []) {
    if (extraPositionals.length > 0) {
      throw new CliError(
        `Unexpected positional argument(s) for summon: ${extraPositionals.join(", ")}. Pass boolean flags as --execute or --execute=false.`,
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
    if (outFile) {
      assertNotInsideStateDir(outFile, stateDir, "--out-file", CliError);
    }
    const resolvedOutFile = outFile
      ? path.isAbsolute(outFile)
        ? outFile
        : path.resolve(cwd, outFile)
      : null;
    if (resolvedOutFile) {
      assertNotInsideStateDir(resolvedOutFile, stateDir, "--out-file", CliError);
    }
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
      assertExternalInputPath(promptFile, stateDir, "--prompt-file", CliError);
      const resolved = path.isAbsolute(promptFile)
        ? promptFile
        : path.resolve(cwd, promptFile);
      assertExternalInputPath(resolved, stateDir, "--prompt-file", CliError);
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
    const argv = buildAdapterArgv(adapter, { model, effort, CliError });
    const resolvedExec = resolveExecutableForCwd(
      argv[0],
      cwd,
      resolveWindowsExecutable
    );
    const execArgs = argv.slice(1);
    assertBatchSafeArgs(resolvedExec, execArgs, CliError);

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
        executableFound: resolvedExec.found,
        argv: [resolvedExec.cmd, ...execArgs],
        timeoutSec,
        outFile: outFile ? path.resolve(cwd, outFile) : null,
        promptBytes: Buffer.byteLength(prompt, "utf8"),
        promptPreview: prompt.slice(0, 600),
      };
      emit(preview, asJson, [
        `[DRY-RUN] Summon preview for peer "${peer}" (adapter=${adapterName}, task=${task})`,
        `  command:    ${commandLabel} (executableFound=${resolvedExec.found})`,
        `  timeout:    ${timeoutSec}s | promptBytes: ${preview.promptBytes}`,
        `  note:       Re-run with --execute to invoke this peer CLI non-interactively.`,
      ]);
      return;
    }

    if (!resolvedExec.found) {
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
      resolvedExec,
      args: execArgs,
      cwd,
      stdinText: prompt,
      timeoutSec,
      quoteForCmdExe,
    });

    let writtenOutFile = null;
    if (resolvedOutFile && runResult.stdout) {
      writtenOutFile = resolvedOutFile;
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
  spawnWithStdinTimeout,
  BUILTIN_ADAPTERS,
  VALID_TASKS,
  SAFE_OPTION_RE,
  validateSafeOptionValue,
  validateAdapter,
  resolveAdapter,
  buildAdapterArgv,
  buildSummonPrompt,
  createSummonHandler,
};
