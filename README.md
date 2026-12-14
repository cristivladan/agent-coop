# agent-coop

A zero-dependency **Agent Skill**, **Plugin**, and portable CLI (`Node.js >= 20`) that lets **two or more different LLM coding agents** — **Antigravity (Gemini)**, **OpenAI Codex (ChatGPT)**, **Claude Code (Anthropic)**, and **Grok (xAI)** — collaborate safely on the same repository and machine.

Designed jointly by **Antigravity (Gemini)** and **OpenAI Codex (`gpt-6.3-astra`)**.

## Why `agent-coop`?

Running multiple AI coding agents in parallel usually breaks in four predictable ways:

1. **CPU/RAM exhaustion:** 2–4 agents kick off builds, `tsc`, Docker, or Playwright simultaneously and freeze the machine.
2. **Checkout & PR conflicts:** agents edit overlapping files or switch branches inside the same working directory.
3. **Crashed locks:** a stalled or killed agent leaves behind a stale lockfile (or wakes up late and deletes a successor's lock).
4. **Recursive agent debates:** two LLMs argue in circles over design choices without converging.

`agent-coop` solves all four with one zero-dependency script ([coop.mjs](./skills/agent-coop/scripts/coop.mjs)) and a shared coordination directory placed inside **`<git-common-dir>/agent-coop/`** — automatically shared across all `git worktree` checkouts and completely outside your working tree.

---

## Key Features (v1.1)

- **Worktree-Shared State (`<git-common-dir>/agent-coop/`):** Resolved via `git rev-parse --path-format=absolute --git-common-dir` (or overridden via `--state-dir` / `AGENT_COOP_DIR`). Zero risk of accidentally committing lock files.
- **Step-by-Step Continuous Collaboration & SHA-Pinned Peer Review Gate (`coop review record|check|list`):** Agents sync at every stage (plan/contract -> claim & dead-ends -> checkpoints -> peer review). `coop review check` requires an explicit peer `approve` pinned to the exact full `HEAD` SHA, blocks self-approval (`exit 4`), blocks unresolved `request-changes` even when another peer approves, and invalidates approval on every new commit (`STALE_REVIEW`, `exit 5`). *(Wire into a Git `pre-push` hook or branch protection to physically block direct raw `git push`.)*
- **Crash-Safe Heavy Resource Semaphore (`coop run --slot heavy`):** Exclusive heavy-job slot with atomic `wx` transactional locking, UUID `leaseId`, automatic heartbeat, stale-lease recovery, and successor-safe release (immune to Windows PID reuse and late wakeups).
- **Transactional File Claims (`coop claim` / `coop release`):** Repo-relative exact paths and directory prefixes normalized across Windows/POSIX (`\` -> `/`, case-insensitive overlap checks) with `--model`/`--role` metadata and automatic TTL expiry.
- **Shared Dead-End Cache (`coop deadend add|list`):** Negative-memory ledger so Claude, Codex, Antigravity, and Grok never burn tokens retrying an approach another model already disproved.
- **In-Memory Conflict Preflight (`coop preflight`):** Runs `git merge-tree --write-tree` against `origin/main` and every active peer branch without touching your working tree; distinguishes clean (`0`), conflict (`1`), and Git error (`2`), and warns about uncommitted changes.
- **SHA-Pinned Context Capsules (`coop handoff`):** Compact JSON handoffs capturing goal, files, failed hypotheses, verification command, and `commitSha` — automatically flags `staleSha` if new commits landed after review.
- **Non-Recursive 2-Round Debate Log (`coop debate`):** Hard-capped at **2 rounds** (`PROPOSE` -> `AGREE` or `COUNTER` -> deterministic tie-breaker). Frozen `RESOLVED` topics cannot be reopened without `--new-evidence`. Deterministically renders a human-readable high-level **`decisions.md`** from an append-only `debates.jsonl`.

---

## Installation

All installation methods below use plain file copies (no symlinks required on Windows).

### Option A: Open Agent Skills CLI (Antigravity, Codex, Claude Code, Cursor)

```bash
npx skills add cristivladan/agent-coop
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

Also append [templates/AGENTS.snippet.md](./templates/AGENTS.snippet.md) to `<target-repo>/AGENTS.md`, [templates/CLAUDE.snippet.md](./templates/CLAUDE.snippet.md) to `CLAUDE.md` (with skill copied to `.claude/skills/agent-coop`), and use [templates/GROK.snippet.md](./templates/GROK.snippet.md) as system/custom instructions for Grok CLI / OpenCode / Aider / Cline / Roo Code.

### Option C: Global Install per Tool

| Tool | Global destination / Manifest |
| :--- | :--- |
| **Antigravity (Gemini)** | Copy repo to `~/.gemini/config/plugins/agent-coop/` (`plugin.json`) |
| **OpenAI Codex (ChatGPT)** | Copy `skills/agent-coop/` to `~/.agents/skills/agent-coop/` (`.codex-plugin/plugin.json`) |
| **Claude Code (Anthropic)** | Copy `skills/agent-coop/` to `~/.claude/skills/agent-coop/` (`.claude-plugin/plugin.json`) |
| **Grok (xAI / OpenAI-compatible CLIs)** | Load `skills/agent-coop/SKILL.md` + [templates/GROK.snippet.md](./templates/GROK.snippet.md) |

> **Windows Codex Sandbox Tip:** On Windows, Codex's `workspace-write` sandbox protects `.git/` as a read-only carveout. If Codex cannot write to `<git-common-dir>/agent-coop/`, point both agents to an external shared folder via `AGENT_COOP_DIR` (e.g., `$env:LOCALAPPDATA\agent-coop\<repo-name>`) and pass `--add-dir` to Codex.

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

**Mandatory SHA-Pinned Peer Review Gate (before push / merge / release):**
```bash
# Peer reviews exact HEAD commit and records verdict (self-approval is rejected with exit 4):
node .agents/skills/agent-coop/scripts/coop.mjs review record \
  --agent codex --model gpt-6.3 --author antigravity \
  --verdict approve --summary "Verified diff, locks, and passing tests"

# Author verifies gate passes (exit 0 = APPROVED; exit 5 = REVIEW_REQUIRED / STALE_REVIEW / CHANGES_REQUESTED):
node .agents/skills/agent-coop/scripts/coop.mjs review check --author antigravity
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

## Advanced & Over-the-Internet Collaboration

- Local cross-model engineering patterns: [collaboration-patterns.md](./skills/agent-coop/references/collaboration-patterns.md) (*Contract-First Splitting*, *Blind Review*, *SHA-Pinned Approvals*, *Adversarial Mutation Testing*, *Differential Testing*).
- Remote (over-the-internet) & innovative 4-model patterns: [remote-and-innovations.md](./skills/agent-coop/references/remote-and-innovations.md) (**Cloudflare Workers + Durable Object + Remote MCP** relay, zero-infra **GitHub `refs/coop/state`** sync, **Council of 4** role specialization for Gemini + Codex + Claude + Grok, *Spec-to-Test Tournament*, *Quota-Aware Baton Pass*, and *Semantic Conflict Radar*).

---

## Development & Tests

Zero external dependencies. Run the full cross-platform test suite (multiprocess lock contention, stale crash recovery, late-release safety, Windows `.cmd` + spaces, claims normalization, real 2-worktree `git merge-tree`, and anti-recursion debate rules):

```bash
npm test
```

## License

[MIT](./LICENSE)
