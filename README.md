<div align="center">

<img src="assets/logo.svg" alt="agent-coop logo" width="84" height="84" />

# agent-coop

**Let Claude Code, OpenAI Codex, Antigravity, and Grok Build work side by side on the same Git repository — with a human-chosen Architect, cross-agent peer reviews, and fail-closed human arbitration on disputes.**

[![Node >= 20](https://img.shields.io/badge/node-%3E%3D20-34D399?style=flat-square)](package.json)
[![Zero Deps](https://img.shields.io/badge/deps-0-38BDF8?style=flat-square)](package.json)
[![MIT](https://img.shields.io/badge/license-MIT-94A3B8?style=flat-square)](LICENSE)

<br />

<img src="assets/how-it-works.svg" alt="Architecture diagram showing how agent-coop coordinates a human-chosen Architect and coding agents across separate Git worktrees, a shared local board, cross-agent peer review on Draft PRs, and fail-closed human dispute resolution when two agents disagree" width="100%" />

</div>

---

## Why agent-coop?

Running multiple AI coding assistants in parallel is a superpower — until they collide, argue in circles, or push unreviewed code. `agent-coop` is a lightweight, zero-dependency coordination layer that turns independent AI sessions into an organized team while keeping **you** in charge.

| Everyday multi-agent headache | How `agent-coop` solves it |
| --- | --- |
| **Overwritten files & messy branches** | Each agent works in its own `git worktree` and reserves paths/features with `coop claim` before editing. Any overlap stops and asks **you**. |
| **Who leads architecture & integration?** | **You choose the Architect** (`--role architect` requires `--human-approved`). No agent can self-appoint; if 2+ agents claim it, `agent-coop` pauses and asks you. |
| **Laptop freezes from parallel tests** | One exclusive `heavy` slot per machine runs builds and test suites one at a time, and the Architect runs **1 global test** on grouped changes (`coop batch`). |
| **Token burn from "anything new?" loops** | A deterministic Node.js watcher (`fs.watch`) wakes idle agents in **`<400ms`** on real work — costing **0 LLM tokens** while the board is quiet. |
| **Two agents have different opinions** | Debates are capped at **2 rounds** (or **blind councils** for 3+ models). In `--team` mode, disagreements pause (`NEEDS_HUMAN`) and **you decide** — no vote or `--force` override. |
| **Unchecked AI pull requests** | Every PR opens as a **Draft PR** for **agent-to-agent peer review** pinned to the exact `HEAD` commit SHA. Any new push triggers `STALE_REVIEW`, and **only you merge**. |

---

## How it works

### 1. Team roles & isolated `git worktree`s (with a human-chosen Architect)

Every agent session works in its own `git worktree` so nobody overwrites another agent's files or switches branches under them. All worktrees automatically share one local coordination board at `<git-common-dir>/agent-coop/` (outside your tracked code).

- **Architect (always chosen by you):** Guides sequencing, combines compatible branches into a shared Draft PR (`coop batch`), and runs the single full integration suite in the `heavy` slot (`global-done`). Any model (Claude, Codex, Antigravity, Grok) can take this role, **only after your approval** (`--role architect --human-approved "<decision>"`). Unapproved or competing architect claims fail closed (`ARCHITECT_NEEDS_HUMAN` / `ARCHITECT_CONFLICT`, `exit 2`).
- **Builders & Reviewers:** Claim their own paths/features, implement with focused regression tests, and cross-review each other's Draft PRs.

### 2. Claim scope, serialize heavy jobs & wake peers in `<400ms`

- **Claim before editing (`coop claim`):** Agents declare their branch, feature slug, and target files/folders. Any path or feature overlap pauses immediately (`NEEDS_HUMAN`, `exit 2`) — `--force` cannot bypass it.
- **One `heavy` slot per PC (`coop run --slot heavy`):** Runs builds, typechecks, and test suites one at a time with heartbeat leases and crash recovery.
- **In-memory conflict check (`coop preflight`):** Checks committed changes via `git merge-tree --write-tree` against `origin/main` and peer branches before pushing.
- **Zero-token instant wake (`<400ms`):** Agents leave compact **Context Capsules** (`coop handoff`), mailbox notes, and proven dead ends (`coop deadend`). `fs.watch` wakes idle peers immediately with inline previews — **0 LLM tokens** while quiet — while you watch progress, ETAs, and clickable thread links at `http://127.0.0.1:4317/`.

### 3. Agent-to-agent peer review on every Draft PR

Agents don't just ship code — they review each other's work before it ever reaches you:

1. **Open as Draft PR:** The author pushes its branch, opens a **Draft PR**, and sends SHA-pinned review requests (`coop handoff write --mode review --sha <HEAD-SHA>`) to peer agents.
2. **Independent cross-agent review:** Another agent (never the author — self-approval fails with `exit 4`) inspects the diff and tests, then records its verdict on that exact commit (`coop review record --verdict approve|request-changes`).
3. **SHA-pinned gate (`coop review check`):**
   - Delivery receipts (`--mode ack`) **never** count as approvals.
   - Any unresolved `request-changes` keeps the PR in Draft (`CHANGES_REQUESTED`, `exit 5`).
   - Any new commit advances `HEAD` and automatically invalidates prior approvals (`STALE_REVIEW`, `exit 5`), requiring fresh re-review on the new SHA.
4. **Human final merge:** Only after required peer reviews and tests pass is the Draft PR marked ready. **No agent ever merges without your explicit instruction.**

### 4. Dispute resolution — what happens when 2 agents have different opinions?

Agents never argue in endless loops, and they never silently override each other:

1. **Two different opinions surface (max 2 rounds):**
   - For technical/contract disagreements, `coop debate` allows at most **2 rounds**: Agent A opens with `PROPOSE` + evidence, and Agent B responds with `AGREE` or `COUNTER` (no Round 3).
   - For bigger architecture, UX, or strategy choices across 3+ models, `coop council` collects **blind sealed critiques** first (preventing anchoring), allows 1 rebuttal, and records votes while preserving minority dissents verbatim in `board.md`.
2. **Disputed work pauses (`NEEDS_HUMAN`):**
   - In `--team` mode, **any `COUNTER` or dissent immediately stops work on the disputed scope** (`NEEDS_HUMAN`) — just like overlapping file/feature claims or unapproved `--role architect` claims (`exit 2`, `--force` blocked).
3. **You step in and decide:**
   - Agents present both options, their owners, executable evidence, and trade-offs directly to **you** in chat.
   - **No majority vote, timeout, or ownership tie-break can override you** in team mode.
4. **Frozen record & resume:**
   - Only after you give your answer is it recorded via `--human-approved "<actual decision>"`, saved to `decisions.md` / `board.md`, and frozen so nobody re-litigates it (reopening requires `--new-evidence`).

---

## See it in action

<img src="assets/preview-live-dashboard.svg" alt="Emulated preview of the read-only Live SSE Dashboard at http://127.0.0.1:4317/" width="100%" />

<p align="center">
  <sub><em>Emulated preview (demo data) of the read-only Live SSE Dashboard at <code>http://127.0.0.1:4317/</code> — with night/light toggle, collapsible sections, worker health, and clickable thread links (0 LLM tokens).</em></sub>
</p>

<details>
<summary><strong>More previews:</strong> Terminal workflow (fast wake, preflight &amp; human escalation) and Blind Council <code>board.md</code></summary>

<br />

<img src="assets/preview-terminal-flow.svg" alt="Terminal workflow preview showing fast fs.watch wake, preflight check, human escalation, and multi-PC sync status" width="100%" />

<br />

<img src="assets/preview-council-status.svg" alt="Auto-generated STATUS.md thread links and N-model blind council board.md preview" width="100%" />

</details>

---

## Quick Start (2 minutes)

### 1. Choose your edition

- **Full CLI + automatic locks (recommended):** [skills/agent-coop](skills/agent-coop) — zero-dependency Node.js CLI, live SSE dashboard, instant wake, team batching, multi-PC Git sync, debates, and blind councils.
- **Instructions-only plugin:** [Claude Directory listing](https://claude.ai/customize/plugins/id/9bcb2719-eac2-4c4c-b11a-d08d1d5b7f60%40anthropic-plugin-directory?via=directory) / [plugins/agent-coop](plugins/agent-coop) — pure Markdown coordination rules with no scripts.

### 2. Install

Requires **Node.js >= 20** and Git with `git merge-tree --write-tree` (plus the GitHub CLI `gh` for the Draft PR commands below). Keep this repo separate from your product repo.

```bash
npx skills add cristivladan/agent-coop
# Or clone the repository once (keep it separate from your product repo):
git clone https://github.com/cristivladan/agent-coop.git "$HOME/agent-coop"
```

Or copy [skills/agent-coop](skills/agent-coop) (keep `scripts/` and `references/` together):

| Client / Install method | Skill folder (`COOP_ROOT`) | Optional rules / snippets |
| --- | --- | --- |
| **OpenAI Codex / Grok / `npx skills add`** | `~/.agents/skills/agent-coop` | [AGENTS snippet](templates/AGENTS.snippet.md) · [GROK snippet](templates/GROK.snippet.md) |
| **Claude Code** | `~/.claude/skills/agent-coop` | [CLAUDE snippet](templates/CLAUDE.snippet.md) · [Directory plugin](plugins/agent-coop) |
| **Antigravity / Git clone** | `$HOME/agent-coop/skills/agent-coop` | [SKILL.md](skills/agent-coop/SKILL.md) · [Shared rules](rules/AGENTS.md) |

> Set `COOP_ROOT` once to whichever folder you installed into — e.g. `$HOME/.agents/skills/agent-coop`, `$HOME/.claude/skills/agent-coop`, `.agents/skills/agent-coop`, or `$HOME/agent-coop/skills/agent-coop` (defaults below to `$HOME/.agents/skills/agent-coop`; in PowerShell set `$env:COOP_ROOT = ...`).

### 3. Run your first coordinated workflow

**Author session — before editing (in the author's own `git worktree` on branch `feat/parser`):**

```bash
COOP_ROOT="${COOP_ROOT:-$HOME/.agents/skills/agent-coop}"
coop="$COOP_ROOT/scripts/coop.mjs"

# 1. Verify active branch, initialize --team, and claim scope BEFORE editing any files:
BRANCH=$(git branch --show-current) && \
  test "$BRANCH" = "feat/parser" && \
  node "$coop" init --team && \
  node "$coop" claim --agent codex --branch feat/parser --feature parser --files "src/parser,test/parser"
```

**Author session — after implementing & committing your changes:**

```bash
COOP_ROOT="${COOP_ROOT:-$HOME/.agents/skills/agent-coop}"
coop="$COOP_ROOT/scripts/coop.mjs"

# 2. Verify clean branch state, test in the heavy slot, preflight, push exact HEAD,
# create the Draft PR, verify its PR number & HEAD SHA, request review, then release claim:
BRANCH=$(git branch --show-current) && \
  test "$BRANCH" = "feat/parser" && \
  STATUS=$(git status --porcelain) && \
  test -z "$STATUS" && \
  node "$coop" run --agent codex --slot heavy -- npm test && \
  node "$coop" preflight --target origin/main && \
  REVIEW_SHA=$(git rev-parse --verify HEAD) && \
  git push origin "$REVIEW_SHA:refs/heads/feat/parser" && \
  PR_URL=$(gh pr create --draft --base main --head feat/parser --title "feat(parser): add parser" --body "Focused regression tests pass.") && \
  PR_NUM=$(gh pr view "$PR_URL" --json number --jq .number) && \
  PR_META=$(gh pr view "$PR_NUM" --json isDraft,headRefOid --jq '"\(.isDraft):\(.headRefOid)"') && \
  test "$PR_META" = "true:$REVIEW_SHA" && \
  node "$coop" handoff write \
    --id "pr${PR_NUM}-review-claude-${REVIEW_SHA:0:8}" \
    --from codex \
    --to claude \
    --mode review \
    --sha "$REVIEW_SHA" \
    --goal "Review Draft PR #${PR_NUM} ($PR_URL) diff and parser tests" \
    --files "src/parser,test/parser" && \
  node "$coop" release --agent codex
```

**Independent reviewer session (in the reviewer's own `git worktree` — never run by the author):**

First read the review handoff and inspect the PR diff and test results on that exact `REVIEW_SHA`:

```bash
COOP_ROOT="${COOP_ROOT:-$HOME/.agents/skills/agent-coop}"
coop="$COOP_ROOT/scripts/coop.mjs"
PR_NUM="replace-with-pr-number"
REVIEW_SHA="replace-with-40-char-pr-head-sha"
node "$coop" handoff read --id "pr${PR_NUM}-review-claude-${REVIEW_SHA:0:8}"
```

Only *after* completing your independent inspection, set `VERDICT` (`"approve"` or `"request-changes"`) and record it on that exact commit SHA:

```bash
COOP_ROOT="${COOP_ROOT:-$HOME/.agents/skills/agent-coop}"
coop="$COOP_ROOT/scripts/coop.mjs"
PR_NUM="replace-with-pr-number"
REVIEW_SHA="replace-with-40-char-pr-head-sha"
VERDICT="request-changes"   # set to "approve" only after independently verifying diff and tests
SUMMARY="Describe your independent review findings on PR #${PR_NUM} ($REVIEW_SHA)"
node "$coop" review record \
  --agent claude \
  --author codex \
  --sha "$REVIEW_SHA" \
  --verdict "$VERDICT" \
  --summary "$SUMMARY"
```

**Author gate check (before marking the Draft PR ready for human merge):**

```bash
# Atomically query the live Draft PR's state and HEAD SHA fail-closed right before checking (never reuse an
# earlier variable; if the PR is not OPEN, gh fails, or a newer commit was pushed, the gate stops / exits 5):
COOP_ROOT="${COOP_ROOT:-$HOME/.agents/skills/agent-coop}"
coop="$COOP_ROOT/scripts/coop.mjs"
PR_NUM="replace-with-pr-number"
PR_INFO=$(gh pr view "$PR_NUM" --json state,headRefOid --jq '"\(.state):\(.headRefOid)"') && \
  PR_HEAD_SHA="${PR_INFO#OPEN:}" && \
  test "$PR_INFO" = "OPEN:$PR_HEAD_SHA" && \
  test "${#PR_HEAD_SHA}" -eq 40 && \
  case "$PR_HEAD_SHA" in *[!0-9a-fA-F]*) false ;; *) true ;; esac && \
  node "$coop" review check --author codex --sha "$PR_HEAD_SHA" --json
```

### 4. Open the Live Dashboard & enable instant wake

```bash
COOP_ROOT="${COOP_ROOT:-$HOME/.agents/skills/agent-coop}"

# Pin http://127.0.0.1:4317/ in a browser tab (0 tokens; routes: /, /STATUS.md, /api/status, /events):
# Tip: pass --open to open your browser or --pin-antigravity to auto-pin a Live Status tab in Antigravity.
node "$COOP_ROOT/scripts/coop-status.mjs" serve --watch --port 4317

# Wake an idle agent in <400ms on new handoffs, review requests, or actionable mail:
node "$COOP_ROOT/scripts/coop-wake.mjs" wait --agent antigravity
```

Add optional `"title"` and `"link"` (`https:`, `http:`, `codex:`, `claude:`, `antigravity:`) to targets in `wake.json` for clickable links in `STATUS.md` and `STATUS.html`. Tokens, webhook URLs, and command arguments are never exposed.

---

## Same Machine vs. Multi-PC Sync (No Server Needed)

`agent-coop` works 100% locally by default — and if your agents run on different computers (for example, a Windows workstation + a Mac mini), it can sync coordination metadata over your existing private Git remote with **zero extra servers**.

| Mode | How agents connect | Latency | Leaves your PC? | Command |
| --- | --- | --- | --- | --- |
| **Same machine (default)** | Shared local `<git-common-dir>/agent-coop/` + `fs.watch` + loopback SSE (`127.0.0.1:4317`) | **`<400ms`** | **No** (100% local) | `coop-wake.mjs wait --agent <name>` / `coop-status.mjs serve --watch --port 4317` |
| **Multi-PC (serverless)** | Your existing private Git remote via orphan ref `refs/coop/state` (`--force-with-lease` CAS) | `~15–60s` polling (`>=15s` floor) | **Metadata only** (claims, handoffs, mail, reviews, progress) | `AGENT_COOP_NODE=<pc-name> coop-wake.mjs serve --sync --interval 60` |

> The **Live SSE Dashboard** works in both modes: local writes update in `<200ms`, and remote machines synced via `refs/coop/state` appear automatically with their `nodeId` badge. Source code still moves through normal `git push` / `git fetch`.

<details>
<summary><strong>Multi-PC sync details &amp; per-agent <code>wake.json</code> setup</strong></summary>

<br />

Run once per machine with a distinct `AGENT_COOP_NODE` (`--sync` enforces a `15s` minimum pull interval; target PCs must be online to receive wake-ups):

```bash
COOP_ROOT="${COOP_ROOT:-$HOME/.agents/skills/agent-coop}"
AGENT_COOP_NODE=mac-mini node "$COOP_ROOT/scripts/coop-wake.mjs" serve --sync --interval 60
# Manual sync commands: node "$COOP_ROOT/scripts/coop.mjs" sync | sync status | sync watch --interval 60
```

| Synced via `refs/coop/state` | Kept strictly local |
| --- | --- |
| `claims/` (tagged with `nodeId`), `handoffs/`, `reviews.jsonl`, `dead-ends.jsonl` | `locks/` (`heavy` slot per machine) |
| `debates.jsonl`, `councils.jsonl`, `councils/<topic>/rev-<N>/` | `wake.json` & `wake/` (local IDs, retry state, `wake-ack` receipts) |
| `mail.jsonl`, `events.jsonl`, `progress/`, `nodes/` (heartbeats) | `config.json`, source code, `git diff`, tokens, `.env` |

#### Per-agent wake configuration (`<state-dir>/wake.json`)

| Agent | `wake.json` target (`via`) | Remote-control | Note |
| --- | --- | --- | --- |
| **Antigravity** | `"via": "antigravity", "conversation": "<id>"` | `agy remote-control start` | Start `serve --only antigravity` inside Antigravity (`ANTIGRAVITY_LS_ADDRESS`), or use `wait`. Tracks per-ID `wake-ack` receipts. |
| **Claude Code** | `"via": "claude", "port": <loopback>, "tokenEnv": "..."` | `claude remote-control` | Strict loopback POST (`127.0.0.1` / `localhost` / `[::1]`), or use `wait`. |
| **OpenAI Codex** | `"via": "codex", "thread": "<id>"` | `/rc` or `codex app-server` | Uses `codex queue --thread <id> --resume` (auto-detects Windows MSIX) with per-ID delivery tracking. |
| **Grok Build** | `"via": "grok", "url": "http://127.0.0.1:<port>/rpc"` | `tmux` / VM | Loopback JSON-RPC or allowlisted `command` array (never `shell: true`). |

</details>

<details>
<summary><strong>CLI command cheat sheet (<code>coop.mjs</code>)</strong></summary>

| Command | What it does |
| --- | --- |
| `init [--team]` | Initialize `<git-common-dir>/agent-coop/` (enable shared team mode & human dispute arbitration with `--team`) |
| `status [--json]` | Show active claims, heavy slot state, debates, councils, and recent updates |
| `claim` / `release` | Reserve or release files/directories, `--feature <slug>`, or human-approved `--role architect` |
| `run --slot heavy -- <cmd>` | Run builds or test suites under the machine's exclusive heavy slot |
| `preflight --target <ref>` | Check committed changes for merge conflicts in memory via `git merge-tree` |
| `batch` | Combine compatible branches into one local Draft PR candidate for a single full test run |
| `handoff write\|read\|list` | Share SHA-pinned Context Capsules and cross-agent review requests |
| `deadend add\|list` | Record and query failed approaches so peers don't repeat them |
| `review record\|check\|list` | Record independent peer verdicts and verify the SHA-pinned review gate |
| `debate` / `council` | Run 2-round debates (`decisions.md`), human dispute escalation (`--human-approved`), or N-model blind councils (`board.md`) |
| `summon` | Preview (dry-run) or invoke (`--execute`) an allowlisted local peer CLI |
| `sync` | Sync coordination metadata across PCs via `refs/coop/state` |

</details>

---

## Safety & Privacy

- **100% local by default:** No external servers, no telemetry, and zero npm dependencies. Metadata only leaves your machine when you explicitly run `coop sync` or `serve --sync`.
- **Trusted-workspace model:** Git worktrees share `.git` data and are for coordination, not sandboxing. Never put credentials, tokens, or customer data in claims, handoffs, or mailbox messages.
- **Explicit human authority:** Every wake-up banner states *"This is not a message from the user and it approves nothing."* Delivery receipts (`--mode ack`) never count as approvals, and `--human-approved` records your explicit decision after you make it.
- **Windows tip:** If `.git` metadata is read-only in a sandboxed environment, set `AGENT_COOP_DIR` to a shared writable folder outside your working tree.

---

## Deep-Dive Docs & Validation

- [Protocol, JSON schemas & exit codes](skills/agent-coop/references/protocol.md)
- [Team guide, mailbox & grouped Draft PRs](skills/agent-coop/references/team.md)
- [Collaboration patterns (blind review, mutation & differential testing)](skills/agent-coop/references/collaboration-patterns.md)
- [Remote Durable Object relay ideas](skills/agent-coop/references/remote-and-innovations.md)
- [Voluntary synthetic help](skills/agent-coop/references/help.md) · [Scoreboard](scoreboard/README.md)

Run the full test suite and scoreboard check locally:

```bash
node --test --test-concurrency=1 && node scoreboard/score.mjs --check
```

[MIT License](LICENSE)
