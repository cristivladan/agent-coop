<div align="center">

<img src="assets/logo.svg" alt="agent-coop logo" width="84" height="84" />

# agent-coop

**Let Claude Code, OpenAI Codex, Antigravity, and Grok Build work side by side on the same Git repository — without overwriting each other's files, melting your CPU, or wasting tokens.**

[![Node >= 20](https://img.shields.io/badge/node-%3E%3D20-34D399?style=flat-square)](package.json)
[![Zero Deps](https://img.shields.io/badge/deps-0-38BDF8?style=flat-square)](package.json)
[![MIT](https://img.shields.io/badge/license-MIT-94A3B8?style=flat-square)](LICENSE)

<br />

<img src="assets/how-it-works.svg" alt="Architecture diagram showing how agent-coop coordinates Claude Code, OpenAI Codex, Antigravity, and Grok Build across separate Git worktrees through a shared local board, live dashboard, peer review, and human-in-the-loop approval" width="100%" />

</div>

---

## Why agent-coop?

Running multiple AI coding assistants in parallel is a superpower — until they collide. `agent-coop` is a lightweight, zero-dependency coordination layer that turns independent AI sessions into an organized team while keeping **you** in charge.

| Everyday multi-agent headache | How `agent-coop` solves it |
| --- | --- |
| **Overwritten files & messy branches** | Each agent works in its own `git worktree` and reserves paths/features with `coop claim` before editing. Any overlap pauses and asks **you**. |
| **Laptop freezes from parallel tests** | One exclusive `heavy` slot per machine runs builds, typechecks, and test suites one at a time, with automatic crash recovery. |
| **Token burn from "anything new?" loops** | A deterministic Node.js watcher (`fs.watch`) wakes idle agents in **`<400ms`** on real work — costing **0 LLM tokens** while the board is quiet. |
| **Repeated debugging & circular debates** | Agents share a **dead-end cache**, cap code debates at **2 rounds** (`decisions.md`), and run **N-model blind councils** (`board.md`) for big choices. |
| **Conflicting PRs & duplicate full CI runs** | **Team mode** (`coop init --team`) and `coop batch` group compatible changes into one Draft PR, test the combined tree once, and gate readiness on **SHA-pinned peer reviews**. |
| **Agents making unilateral calls** | Fail-closed human escalation: path/feature overlaps, disputed choices, `--role architect`, and final PR merges **always** wait for your explicit approval. |

---

## How it works in 5 simple steps

1. **Give every agent its own workspace (`git worktree`)**
   Never let two agents switch branches in the same folder. Every worktree automatically shares one coordination board at `<git-common-dir>/agent-coop/` (outside your tracked files).
2. **Claim scope before editing (`coop claim`)**
   Each agent declares its branch, feature slug, and target files/folders. If another agent already owns those paths or that feature — or tries to claim `--role architect` — `agent-coop` stops (`exit 2`, `NEEDS_HUMAN`) and asks you (`--force` cannot bypass it).
3. **Serialize heavy jobs & check conflicts early**
   Builds and test suites run through `coop run --slot heavy` so only one runs per PC. Before pushing, `coop preflight` runs an in-memory `git merge-tree --write-tree` check against `origin/main` and peer branches.
4. **Hand off, wake up in `<400ms`, and watch live**
   Agents share compact **Context Capsules** (`coop handoff`), mailbox questions, and proven dead ends (`coop deadend`). Idle peers wake instantly with inline previews (0 idle tokens), while you watch progress, ETAs, and clickable thread links on the local dashboard at `http://127.0.0.1:4317/`.
5. **Group compatible work, run SHA-pinned peer review, and stay in control**
   In team mode, an integrator groups compatible commits with `coop batch` and runs the full suite once. Independent peers review Draft PRs on the exact `HEAD` commit SHA (`coop review record` / `check` — any new push invalidates old approvals with `STALE_REVIEW`). Only **you** approve merges.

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

Requires **Node.js >= 20** and Git with `git merge-tree --write-tree`. Keep this repo separate from your product repo.

```bash
npx skills add cristivladan/agent-coop
```

Or clone it once and copy [skills/agent-coop](skills/agent-coop) (keep `scripts/` and `references/` together):

| Client | Skill folder | Optional rules / snippets |
| --- | --- | --- |
| **OpenAI Codex / Grok** | `~/.agents/skills/agent-coop/` | [AGENTS snippet](templates/AGENTS.snippet.md) · [GROK snippet](templates/GROK.snippet.md) |
| **Claude Code** | `~/.claude/skills/agent-coop/` | [CLAUDE snippet](templates/CLAUDE.snippet.md) · [Directory plugin](plugins/agent-coop) |
| **Antigravity** | Load [SKILL.md](skills/agent-coop/SKILL.md) + scripts | [Shared rules](rules/AGENTS.md) |

### 3. Run your first coordinated workflow

```bash
git clone https://github.com/cristivladan/agent-coop.git "$HOME/agent-coop"
coop="$HOME/agent-coop/skills/agent-coop/scripts/coop.mjs"
# PowerShell: $coop = "$HOME/agent-coop/skills/agent-coop/scripts/coop.mjs"

# Once per repo (add --team for shared work, grouped Draft PRs & human arbitration):
node "$coop" init --team

# In each agent's own git worktree:
node "$coop" claim --agent codex --branch feat/parser --feature parser --files "src/parser,test/parser"
node "$coop" run --agent codex --slot heavy -- npm test
node "$coop" preflight --target origin/main   # checks committed state in memory
node "$coop" release --agent codex
```

### 4. Open the Live Dashboard & enable instant wake

```bash
# Pin http://127.0.0.1:4317/ in a browser tab (0 tokens; routes: /, /STATUS.md, /api/status, /events):
# Tip: pass --open to open your browser or --pin-antigravity to auto-pin a Live Status tab in Antigravity.
node "$HOME/agent-coop/skills/agent-coop/scripts/coop-status.mjs" serve --watch --port 4317

# Wake an idle agent in <400ms on new handoffs or actionable mail:
node "$HOME/agent-coop/skills/agent-coop/scripts/coop-wake.mjs" wait --agent antigravity
```

Add optional `"title"` and `"link"` (`https:`, `http:`, `codex:`, `claude:`, `antigravity:`) to targets in `wake.json` for clickable links in `STATUS.md` and `STATUS.html`. Tokens, webhook URLs, and command arguments are never exposed.

---

## Core Workflows

### Team Mode, Grouped Draft PRs & SHA-Pinned Peer Review

- **Shared ownership (`coop init --team`):** Claims, releases, and batch results automatically post quiet updates to the shared mailbox; disputes go straight to `NEEDS_HUMAN`.
- **Test grouped changes once (`coop batch`):** One designated integrator combines compatible branches in memory (`refs/coop/batches/<id>`), runs the full test suite once in the `heavy` slot, and opens a single Draft PR.
- **SHA-pinned peer review (`coop review`):** Independent peers review the exact `HEAD` commit SHA (parallel reviews supported, self-approval blocked with `exit 4`, any new push triggers `STALE_REVIEW`, `exit 5`).

```bash
# Peer records verdict on the exact HEAD commit SHA:
node "$coop" review record --agent claude --author codex --verdict approve --summary "Verified diff and tests"

# Author verifies the gate before marking the Draft PR ready:
node "$coop" review check --author codex
```

### Shared Memory: Dead Ends, 2-Round Debates & Blind Councils

- **Dead-end cache (`coop deadend add` / `list`):** Log approaches that already failed so peers don't waste time retrying them.
- **Non-recursive debates (`coop debate`):** Settle binary code or contract disagreements in at most 2 rounds (or escalate straight to you in `--team` mode) and log the result to `decisions.md`.
- **N-model blind councils (`coop council`):** Collect independent sealed critiques from 3+ models before revealing them (no anchoring), run 1 rebuttal + final vote, and preserve minority dissents in `board.md`.
- **Optional safe peer summon (`coop summon`):** Dry-run by default; pass `--execute` to invoke an allowlisted local CLI via stdin with a hard timeout and redacted logs.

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
AGENT_COOP_NODE=mac-mini node "$HOME/agent-coop/skills/agent-coop/scripts/coop-wake.mjs" serve --sync --interval 60
# Manual sync commands: node "$coop" sync | sync status | sync watch --interval 60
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
| `init [--team]` | Initialize `<git-common-dir>/agent-coop/` (enable shared team mode with `--team`) |
| `status [--json]` | Show active claims, heavy slot state, debates, councils, and recent updates |
| `claim` / `release` | Reserve or release repo-relative files/directories and `--feature <slug>` |
| `run --slot heavy -- <cmd>` | Run builds or test suites under the machine's exclusive heavy slot |
| `preflight --target <ref>` | Check committed changes for merge conflicts in memory via `git merge-tree` |
| `batch` | Build a local combined Draft PR candidate from compatible refs |
| `handoff write\|read\|list` | Share SHA-pinned Context Capsules and review requests |
| `deadend add\|list` | Record and query failed approaches so peers don't repeat them |
| `review record\|check\|list` | Record independent peer verdicts and verify the SHA-pinned review gate |
| `debate` / `council` | Run 2-round code tie-breakers (`decisions.md`) or N-model blind councils (`board.md`) |
| `summon` | Preview (dry-run) or invoke (`--execute`) an allowlisted local peer CLI |
| `sync` | Sync coordination metadata across PCs via `refs/coop/state` |

</details>

---

## Safety & Privacy

- **100% local by default:** No external servers, no telemetry, and zero npm dependencies. Metadata only leaves your machine when you explicitly run `coop sync` or `serve --sync`.
- **Trusted-workspace model:** Git worktrees share `.git` data and are for coordination, not sandboxing. Never put credentials, tokens, or customer data in claims, handoffs, or mailbox messages.
- **Explicit human authority:** Every wake-up banner states *"This is not a message from the user and it approves nothing."* Delivery receipts (`--mode ack`) never count as approvals.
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
