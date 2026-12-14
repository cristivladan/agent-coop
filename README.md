# agent-coop

A zero-dependency **Agent Skill**, **Plugin**, and portable CLI (`Node.js >= 20`) that lets **two or more different LLM coding agents** (e.g., **Antigravity / Gemini**, **OpenAI Codex / ChatGPT**, **Claude Code**) collaborate safely on the same repository and machine.

Designed jointly by **Antigravity (Gemini)** and **OpenAI Codex (`gpt-6.3-astra`)**.

## Why `agent-coop`?

Running multiple AI coding agents in parallel usually breaks in four predictable ways:

1. **CPU/RAM exhaustion:** 2–4 agents kick off builds, `tsc`, Docker, or Playwright simultaneously and freeze the machine.
2. **Checkout & PR conflicts:** agents edit overlapping files or switch branches inside the same working directory.
3. **Crashed locks:** a stalled or killed agent leaves behind a stale lockfile (or wakes up late and deletes a successor's lock).
4. **Recursive agent debates:** two LLMs argue in circles over design choices without converging.

`agent-coop` solves all four with one zero-dependency script ([coop.mjs](./skills/agent-coop/scripts/coop.mjs)) and a shared coordination directory placed inside **`<git-common-dir>/agent-coop/`** — automatically shared across all `git worktree` checkouts and completely outside your working tree.

---

## Key Features (v1)

- **Worktree-Shared State (`<git-common-dir>/agent-coop/`):** Resolved via `git rev-parse --path-format=absolute --git-common-dir` (or overridden via `--state-dir` / `AGENT_COOP_DIR`). Zero risk of accidentally committing lock files.
- **Crash-Safe Heavy Resource Semaphore (`coop run --slot heavy`):** Exclusive heavy-job slot with atomic `wx` transactional locking, UUID `leaseId`, automatic heartbeat, stale-lease recovery, and successor-safe release (immune to Windows PID reuse and late wakeups).
- **Transactional File Claims (`coop claim` / `coop release`):** Repo-relative exact paths and directory prefixes normalized across Windows/POSIX (`\` -> `/`, case-insensitive overlap checks) with automatic TTL expiry.
- **In-Memory Conflict Preflight (`coop preflight`):** Runs `git merge-tree --write-tree` against `origin/main` and every active peer branch without touching your working tree; distinguishes clean (`0`), conflict (`1`), and Git error (`2`), and warns about uncommitted changes.
- **SHA-Pinned Context Capsules (`coop handoff`):** Compact JSON handoffs capturing goal, files, failed hypotheses, verification command, and `commitSha` — automatically flags `staleSha` if new commits landed after review.
- **Non-Recursive 2-Round Debate Log (`coop debate`):** Hard-capped at **2 rounds** (`PROPOSE` -> `AGREE` or `COUNTER` -> deterministic tie-breaker). Frozen `RESOLVED` topics cannot be reopened without `--new-evidence`. Deterministically renders a human-readable high-level **`decisions.md`** from an append-only `debates.jsonl`.

---

## Installation

All installation methods below use plain file copies (no symlinks required on Windows).

### Option A: Open Agent Skills CLI (Antigravity, Codex, Claude Code, Cursor)

```bash
npx skills add <your-github-user>/agent-coop
```

### Option B: Workspace Copy (Shared Across Antigravity & Codex)

**PowerShell (Windows):**
```powershell
Copy-Item -Recurse -Force .\skills\agent-coop <target-repo>\.agents\skills\agent-coop
```

**macOS / Linux:**
```bash
mkdir -p <target-repo>/.agents/skills
cp -R ./skills/agent-coop <target-repo>/.agents/skills/agent-coop
```

Also append [templates/AGENTS.snippet.md](./templates/AGENTS.snippet.md) to `<target-repo>/AGENTS.md` (and optionally [templates/CLAUDE.snippet.md](./templates/CLAUDE.snippet.md) to `CLAUDE.md` + copy the skill to `.claude/skills/agent-coop`).

### Option C: Global Install per Tool

| Tool | Global destination |
| :--- | :--- |
| **Antigravity (Plugin)** | Copy entire repo to `~/.gemini/config/plugins/agent-coop/` |
| **OpenAI Codex (Global Skill)** | Copy `skills/agent-coop/` to `~/.agents/skills/agent-coop/` |
| **Claude Code (Global Skill)** | Copy `skills/agent-coop/` to `~/.claude/skills/agent-coop/` |

---

## Quickstart (Two-Agent Walkthrough)

Always give each agent its own `git worktree`:

```bash
git worktree add ../repo-codex -b feat/codex-task
git worktree add ../repo-antigravity -b feat/antigravity-task
```

From **either** worktree, initialize once:

```bash
node .agents/skills/agent-coop/scripts/coop.mjs init
```

**Agent 1 (Antigravity worktree):**
```bash
node .agents/skills/agent-coop/scripts/coop.mjs claim --agent antigravity --branch feat/antigravity-task --files "src/auth,test/auth"
node .agents/skills/agent-coop/scripts/coop.mjs run --agent antigravity --slot heavy -- npm test
node .agents/skills/agent-coop/scripts/coop.mjs preflight --target origin/main
```

**Agent 2 (Codex worktree, in parallel):**
```bash
node .agents/skills/agent-coop/scripts/coop.mjs claim --agent codex --branch feat/codex-task --files "src/billing,test/billing"
node .agents/skills/agent-coop/scripts/coop.mjs run --agent codex --slot heavy -- npm test
node .agents/skills/agent-coop/scripts/coop.mjs status
```

**Non-Recursive Debate (max 2 rounds -> `decisions.md`):**
```bash
# Round 1
node .agents/skills/agent-coop/scripts/coop.mjs debate open \
  --topic auth-cookie-format --agent antigravity \
  --summary "Session transport in API middleware" \
  --proposal "Keep HttpOnly cookie with rotation" \
  --evidence "Integration suite verifies Set-Cookie header" \
  --tier contract --reversible false

# Round 2 (agree OR single counter; Round 3 is rejected with exit 4)
node .agents/skills/agent-coop/scripts/coop.mjs debate reply \
  --topic auth-cookie-format --agent codex \
  --stance counter \
  --proposal "Switch to Authorization Bearer header" \
  --evidence "Simpler unit test fixture" \
  --tier minimal

# Deterministic tie-breaker closes cleanly (contract > test > scope > minimal)
node .agents/skills/agent-coop/scripts/coop.mjs debate resolve \
  --topic auth-cookie-format --agent antigravity
```

---

## Advanced Cross-LLM Patterns

See [collaboration-patterns.md](./skills/agent-coop/references/collaboration-patterns.md) for:
- **Contract-First Splitting** (zero conflicts by construction)
- **Blind Review** (eliminates anchoring bias across model families)
- **SHA-Pinned Approvals** (automatic invalidation on new commits)
- **Adversarial Mutation Testing** (catch weak tests in an isolated worktree)
- **Differential Testing** (simple reference vs optimized implementation)

---

## Development & Tests

Zero external dependencies. Run the full cross-platform test suite (multiprocess lock contention, stale crash recovery, late-release safety, Windows `.cmd` + spaces, claims normalization, real 2-worktree `git merge-tree`, and anti-recursion debate rules):

```bash
npm test
```

## License

[MIT](./LICENSE)
