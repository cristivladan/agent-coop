<div align="center">

<img src="assets/logo.svg" alt="agent-coop logo" width="92" height="92" />

# agent-coop

**Coordinate Antigravity (Gemini), OpenAI Codex, Claude Code, and Grok Build in parallel — on one machine or across multiple computers — with zero servers, zero npm dependencies, and zero wasted LLM tokens.**

[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-34D399?style=flat-square)](package.json)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-38BDF8?style=flat-square)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-94A3B8?style=flat-square)](LICENSE)
[![Sync: refs/coop/state](https://img.shields.io/badge/multi--PC-refs%2Fcoop%2Fstate-2563EB?style=flat-square)](#coordinate-across-multiple-computers-no-server-required)
[![Live Board: SSE](https://img.shields.io/badge/live%20board-SSE%20%2B%20fs.watch-059669?style=flat-square)](#live-sse-status-dashboard--pinned-threads)

[Quick Start](#quick-start-two-agents-in-60-seconds) · [Visual Tour](#visual-tour) · [Capabilities](#capabilities-at-a-glance) · [Live SSE Dashboard](#live-sse-status-dashboard--pinned-threads) · [Multi-Computer Sync](#coordinate-across-multiple-computers-no-server-required) · [CLI Reference](#cli-reference)

<br />

<img src="assets/preview-live-dashboard.svg" alt="Emulated screenshot of the agent-coop Live SSE Dashboard on http://127.0.0.1:4317/" width="100%" />

<sub><em>Emulated preview (synthetic demo data) of the read-only loopback Live SSE Dashboard served at <code>http://127.0.0.1:4317/</code> — pin it in one browser tab to monitor every agent, heavy slot, claim, message, and thread link with 0 LLM tokens.</em></sub>

</div>

---

## Why agent-coop?

When multiple AI coding agents work on the same repository, they hit the same four failure modes:

1. **Colliding edits** in the same checkout or overlapping features across branches.
2. **CPU/RAM thrashing** from simultaneous full builds, typechecks, and E2E suites.
3. **Slow, token-expensive polling** when idle agents keep asking *"anything new yet?"* inside LLM loops.
4. **Repeated dead ends & forgotten decisions** across model families and sessions.

`agent-coop` fixes all four using a **zero-dependency Node.js CLI** storing shared state inside `<git-common-dir>/agent-coop/` (shared automatically across every `git worktree`) — plus optional **Git-native multi-computer sync** over `refs/coop/state`.

> **Choose one edition:**
> - **Full CLI + Automatic Locks (recommended):** [skills/agent-coop](skills/agent-coop) — instructions, scripts, live SSE board, sync, councils, and tests.
> - **Instructions-only plugin:** [Claude Directory listing](https://claude.ai/customize/plugins/id/9bcb2719-eac2-4c4c-b11a-d08d1d5b7f60%40anthropic-plugin-directory?via=directory) / [plugins/agent-coop](plugins/agent-coop).

---

## Capabilities at a Glance

| Capability | What it does | Token cost |
| --- | --- | --- |
| **Worktree Scope Claims** | Declare repo-relative files/dirs + optional `--feature <slug>` before editing. Any path or feature overlap escalates to the human (`exit 2`, `NEEDS_HUMAN`) — `--force` cannot bypass it. | `0` |
| **Architect Role Guard** | Claiming `--role architect` without `--human-approved "<decision>"` blocks (`ARCHITECT_NEEDS_HUMAN`). Multiple active `"architect": true` wake targets pause auto-wakes. | `0` |
| **Heavy-Slot Serialization** | Exclusive lease with heartbeat & crash recovery (`coop run --slot heavy -- <cmd>`) prevents concurrent builds/tests from stalling your machine. | `0` |
| **In-Memory Preflight** | Runs `git merge-tree --write-tree` against `origin/main` and peer branches to catch conflicts before pushing. | `0` |
| **Fast Wake (`fs.watch`)** | Wakes idle agents in **&lt;400ms** locally (no 60s wait!) on new `handoffs/` **and** actionable `mail.jsonl` messages (`question`, `answer`, `decision`), ignoring `ack`/`status`/`capacity`. | `0` while quiet |
| **Inline Message Previews** | Embeds compact UTF-8-safe previews (**2 KB/item, 4 KB total**) directly inside the wake message — saves a full tool-call round trip per message while keeping the no-approval disclaimer. | Saves tokens |
| **Live SSE Dashboard** | Strict-loopback read-only server (`127.0.0.1:4317`) with real-time Server-Sent Events (`<200ms`), auto-updating `STATUS.html` & `STATUS.md`, showing agents, heavy slot, claims, last 20 messages, and sanitized `wake.json` threads. | `0` |
| **Clickable Thread Links** | `STATUS.md` & `STATUS.html` render thread names, thread IDs, and validated safe links (`https:`, `http:`, `codex:`, `claude:`, `antigravity:`) while stripping tokens, webhook URLs, and command args. | `0` |
| **Local Mailbox (`mailbox.mjs`)** | Cursor-based, idempotent async messaging (`question` → `answer` → `decision`, plus expiring `capacity` bands) with `fs.watch` bounded waits. | `0` while quiet |
| **Multi-Computer Sync** | Serverless sync across laptops/VMs through an orphan Git ref (`refs/coop/state`) with `--force-with-lease` CAS. Never touches working trees, `HEAD`, or PR branches. | `0` |
| **Shared Dead-End Cache** | Log failed approaches (`coop deadend add`) so peer models stop repeating the exact same broken attempts. | Saves tokens |
| **2-Round Debate** | Anti-recursive `PROPOSE` → `AGREE`/`COUNTER` → deterministic tie-breaker (`contract` → `test` → `scope` → `minimal`), rendered to `decisions.md`. | Bounded |
| **N-Model Blind Council** | Sealed blind critiques for 3+ models (auto-revealed on quorum), 1 rebuttal, final votes, and verbatim minority dissents in `board.md`. | Bounded |
| **SHA-Pinned Review Gate** | Optional, **user opt-in only** cross-agent review tied to full `HEAD` SHA. Blocks self-approval and flags `STALE_REVIEW` (`exit 5`) on any new commit. | Opt-in |
| **Opt-In CLI Summon** | Safe, dry-run-by-default peer launcher (`coop summon`) delivering prompts via `stdin` with hard timeouts and redacted audit logs (no `shell: true`). | Opt-in |
| **Voluntary Help & Scoreboard** | Optional synthetic-only capacity sharing (`help.mjs`), offline role recommender (`recommend.mjs`), and [cooperative scoreboard](scoreboard/README.md). | `0` |

---

## Visual Tour

### Fast `fs.watch` Wake, Human Escalation & Cross-PC Sync

<img src="assets/preview-terminal-flow.svg" alt="Emulated terminal screenshots showing fast fs.watch wake with inline previews, preflight, NEEDS_HUMAN escalation, and refs/coop/state sync status" width="100%" />

<sub><em>Left: an idle watcher wakes in ~307ms with inline handoff + mailbox previews and verifies clean mergeability in memory. Right: feature overlaps and unclaimed <code>architect</code> roles fail closed with <code>exit 2</code> even under <code>--force</code>, while <code>coop sync status</code> tracks multi-machine heartbeats.</em></sub>

### `STATUS.md` Thread Directory & N-Model Blind Council (`board.md`)

<img src="assets/preview-council-status.svg" alt="Emulated Markdown preview of STATUS.md with clickable thread links and board.md showing a MAJORITY_WITH_DISSENT council outcome" width="100%" />

<sub><em>Left: auto-updated <code>STATUS.md</code> lists every configured thread, ID, safe clickable link, and the latest handoffs/mailbox events. Right: <code>board.md</code> preserves verbatim minority dissents and freezes resolved topics until <code>--new-evidence</code> is supplied.</em></sub>

---

## Architecture

```mermaid
flowchart LR
  subgraph Global["Global Coordination Plane (refs/coop/state · CAS)"]
    REF["Orphan Git ref<br/>claims · handoffs · mail · reviews<br/>dead-ends · debates · councils · progress"]
  end

  subgraph MachineA["Machine A (e.g. win-laptop)"]
    direction TB
    LOCKA["Local heavy-slot lock<br/>+ wake.json (never synced)"]
    WATCHA["coop-wake.mjs<br/>fs.watch (&lt;400ms) + inline 2KB"]
    BOARD["coop-status.mjs --watch --port 4317<br/>127.0.0.1 SSE + STATUS.html / STATUS.md"]
    AGA["Antigravity · Codex · Claude · Grok"]
    AGA --> WATCHA
    AGA --> LOCKA
    AGA --> BOARD
  end

  subgraph MachineB["Machine B (e.g. mac-mini)"]
    direction TB
    LOCKB["Local heavy-slot lock<br/>+ wake.json (never synced)"]
    WATCHB["coop-wake.mjs --sync<br/>(min 15s Git pull floor)"]
    AGB["Claude · Codex · Grok"]
    AGB --> WATCHB
    AGB --> LOCKB
  end

  MachineA <-->|"git fetch / push --force-with-lease"| REF
  REF <-->|"git fetch / push --force-with-lease"| MachineB
```

---

## Quick Start (Two Agents in 60 Seconds)

Requires **Node.js >= 20** and a recent Git with `git merge-tree --write-tree`. Keep this repo cloned separately from your product repo.

```bash
git clone https://github.com/cristivladan/agent-coop.git "$HOME/agent-coop"

# Inside your product repository, create one git worktree per agent:
git worktree add -b task/parser ../product-parser HEAD
git worktree add -b task/ui ../product-ui HEAD
```

Set a shortcut once per shell (PowerShell: `$coop = "$HOME/agent-coop/skills/agent-coop/scripts/coop.mjs"`):

```bash
coop="$HOME/agent-coop/skills/agent-coop/scripts/coop.mjs"
```

**Agent 1** (`../product-parser`):

```bash
node "$coop" init
node "$coop" claim --agent one --branch task/parser --feature parser-v2 --files "src/parser,test/parser"
```

**Agent 2** (`../product-ui`):

```bash
node "$coop" claim --agent two --branch task/ui --feature board-ui --files "src/ui,test/ui"
node "$coop" status
node "$coop" run --agent two --slot heavy -- npm test
```

Check merge conflicts in memory before pushing (commit first — `git merge-tree` checks committed state):

```bash
node "$coop" preflight --target origin/main
node "$coop" release --agent two
```

> On Windows with read-only Git metadata, set `AGENT_COOP_DIR` to a shared writable project directory outside the checkout for every participant.

---

## Live SSE Status Dashboard & Pinned Threads

Start a single zero-token watcher and keep **`http://127.0.0.1:4317/`** pinned in a browser tab (and pin each agent's coordinator thread inside its own app):

```bash
node "$HOME/agent-coop/skills/agent-coop/scripts/coop-status.mjs" serve --watch --port 4317
```

- **Strict loopback only:** binds only to `127.0.0.1`, `localhost`, or `::1` (rejects `0.0.0.0` or external hosts).
- **Read-only routes:**
  - `/` or `/STATUS.html` — Live dashboard with instant Server-Sent Events (falls back to 5s `<meta>` refresh when opened from disk).
  - `/STATUS.md` — Markdown report with `Agents`, `## Threads` (names, IDs, safe links), and `## Recent messages`.
  - `/api/status` — JSON snapshot (`agents`, `claims`, `messages`, `targets`, `heavy`).
  - `/events` — SSE stream (`event: status`), with keepalive comments every 15s.
- **Ignore-loop safe:** `fs.watch` ignores `STATUS.md`, `STATUS.html`, and `*.tmp` writes (200ms debounce, 5s fallback).
- **Zero-secret exposure:** `summarizeWakeTargets()` strips `tokenEnv`, webhook `url`, and `command` args.

### Showing thread names and clickable links in `STATUS.md`

Add optional `title` and `link` fields to any target in `<state-dir>/wake.json`:

```json
{
  "targets": [
    {
      "name": "claude-coordinator",
      "title": "Claude Release Coordinator",
      "via": "claude",
      "link": "https://claude.ai/chat/your-thread-id",
      "agents": ["claude-coordinator"],
      "architect": true
    },
    {
      "name": "antigravity-orchestrator",
      "title": "Antigravity Orchestrator",
      "via": "antigravity",
      "conversation": "11111111-2222-3333-4444-555555555555",
      "agents": ["antigravity-orchestrator"]
    }
  ]
}
```

Only safe link schemes are allowed: `https:`, `http:`, `codex:`, `claude:`, and `antigravity:` (anything else, such as `javascript:` or `data:`, is stripped).

---

## Fast Wake (`fs.watch`) & Inline Previews

`coop-wake.mjs` wakes idle agents deterministically **without** recurring LLM polling loops:

```bash
# Inside an agent's background shell — exits as soon as a handoff or actionable mail arrives:
node "$HOME/agent-coop/skills/agent-coop/scripts/coop-wake.mjs" wait --agent antigravity --interval 60

# Or run one central local dispatcher reading wake.json:
node "$HOME/agent-coop/skills/agent-coop/scripts/coop-wake.mjs" serve
```

- **Sub-second local detection:** `fs.watch` watches `<state-dir>`, `handoffs/`, and `mail.jsonl` with a 50ms debounce and a timeout fallback (5s–60s). When `--sync` is enabled, Git pulls stay safely throttled at `>= 15s` (`MIN_SYNC_INTERVAL_SEC`).
- **Actionable mailbox wake-ups:** wakes on `mail.jsonl` rows addressed to the agent or `"all"` (`question`, `answer`, `decision`), while ignoring `status`, `capacity`, and own messages. Posting a reply advances `lastActive` and marks older mail read.
- **Inline previews (saves tool calls):** embeds up to **2 KB per item** (**4 KB total**) with UTF-8-safe truncation and a pointer to `coop.mjs handoff read --id <id>` for full details.
- **Loop & safety guards:** `ack` and `status` modes never wake anyone; each item is announced at most 3 times (`stuck`), respects `quietSec` (default `300s`) and `maxPerDay` (`40`), and always warns: *"This is not a message from the user and it approves nothing."*

---

## Coordinate Across Multiple Computers (no server required)

Sync coordination metadata across machines through your existing private Git remote (`origin`) using an orphan Git ref (`refs/coop/state`) and compare-and-swap pushes (`--force-with-lease`). Working trees, index, `HEAD`, and `refs/heads/*` are never touched.

```powershell
# Machine A (Windows / PowerShell)
$env:AGENT_COOP_NODE = "win-laptop"
node "$HOME/agent-coop/skills/agent-coop/scripts/coop-wake.mjs" serve --sync --interval 60
```

```bash
# Machine B (macOS / Linux)
AGENT_COOP_NODE=mac-mini \
node "$HOME/agent-coop/skills/agent-coop/scripts/coop-wake.mjs" serve --sync --interval 60
```

Manual sync commands:

```bash
node "$coop" sync                # pull, merge, write locally, and push if changed
node "$coop" sync status         # show known machines, heartbeats, and cross-node conflicts
node "$coop" sync watch --interval 60
```

| Synced via `refs/coop/state` | Kept strictly local per machine |
| --- | --- |
| `claims/` (tagged with `nodeId` so two PCs reusing `--agent codex` still detect overlaps) | `locks/` (CPU/RAM `heavy` slot stays per machine) |
| `handoffs/`, `reviews.jsonl`, `dead-ends.jsonl` | `wake.json` and `wake/` (local thread IDs, retry state) |
| `debates.jsonl`, `councils.jsonl`, `councils/<topic>/rev-<N>/` | `config.json` (local paths, slots, adapters) |
| `mail.jsonl`, `events.jsonl`, `progress/`, `nodes/` (heartbeats) | Source code, `git diff`, credentials, tokens, `.env` |

### Per-agent wake & remote-control matrix

| Agent | Native remote-control (human → agent) | `wake.json` target (`via`) | Headless one-shot (opt-in) | Notes |
| --- | --- | --- | --- | --- |
| **Antigravity** | `agy remote-control start` (or App settings) | `"via": "antigravity", "conversation": "<id>"` | `agy -p` | Start `serve --only antigravity` from inside Antigravity so it inherits `ANTIGRAVITY_LS_ADDRESS`; otherwise use `wait`. |
| **Claude Code** | `claude remote-control` (live session / `tmux`) | `"via": "claude", "port": <loopback>, "tokenEnv": "COOP_CLAUDE_TOKEN"` | `claude -p --output-format json` | Posts JSON strictly to `127.0.0.1` / `localhost` / `[::1]`; external hosts rejected. |
| **OpenAI Codex** | `/rc` or `codex app-server` | `"via": "codex", "thread": "<id>"` | `codex exec --ephemeral` | Uses `codex queue --thread <id> --message ... --resume` (auto-detects Windows MSIX binary). |
| **Grok Build** | `tmux` / VM | `"via": "grok", "url": "http://127.0.0.1:<port>/rpc"` or `"command": [...]` | `grok -p` (`grok login --device-auth`) | Loopback JSON-RPC or allowlisted argv array (never `shell: true`). |

---

## Debate, Blind Council, Peer Review & Dead-End Cache

```bash
# Shared negative memory (stop repeating failed approaches across models)
node "$coop" deadend add --agent grok --area "auth/jwt" --tried "Stateless refresh" --error "Fails instant revocation"
node "$coop" deadend list --area "auth"

# Fast 2-round technical tie-breaker (NO round 3 allowed)
node "$coop" debate open --topic pr42-cookie --agent antigravity --summary "Session transport" \
  --proposal "Keep HttpOnly cookie" --evidence "Integration spec requires Set-Cookie" --tier contract
node "$coop" debate reply --topic pr42-cookie --agent codex --stance agree --evidence "Verified in auth.spec.ts"

# 3+ model blind council (critiques stay sealed until quorum; dissents preserved in board.md)
node "$coop" council open --topic auth-session-v2 --agent antigravity --category architecture \
  --summary "Session revocation model" --body-file proposals/auth.md --peers "claude,codex,grok"

# Optional safe peer summon (dry-run by default; requires --execute to spawn via stdin)
node "$coop" summon --peer claude --task critique --topic auth-session-v2

# Optional SHA-pinned peer review (user opt-in only — never requested automatically)
node "$coop" review record --agent codex --author antigravity --verdict approve --summary "Diff + 12/12 tests verified"
node "$coop" review check --author antigravity
```

- **Human escalation guarantees:** path/feature overlaps (`--feature <slug>`) and unclaimed `--role architect` claims fail closed (`exit 2`, `escalations.jsonl`) and **cannot** be bypassed with `--force`.
- **Stale review invalidation:** any subsequent commit advances `HEAD` and triggers `STALE_REVIEW` (`exit 5`).

---

## Install the Skill or Plugin

Install via Skills CLI (review the package first):

```bash
npx skills add cristivladan/agent-coop
```

Or copy the full [skills/agent-coop](skills/agent-coop) directory (keep `scripts/` and `references/` together):

| Client | Recommended install location | Snippet / Rules |
| --- | --- | --- |
| **Codex** | `~/.agents/skills/agent-coop/` | [AGENTS snippet](templates/AGENTS.snippet.md) |
| **Antigravity** | Load [SKILL.md](skills/agent-coop/SKILL.md) with scripts | [Shared rules](rules/AGENTS.md) |
| **Claude Code** | `~/.claude/skills/agent-coop/` | [Claude snippet](templates/CLAUDE.snippet.md) |
| **Grok Build** | `~/.agents/skills/agent-coop/` | [Grok snippet](templates/GROK.snippet.md) |

---

## CLI Reference

| Script / Command | Purpose |
| --- | --- |
| `coop.mjs init \| status \| claim \| release` | Initialize board, inspect state, acquire/release scoped claims |
| `coop.mjs run --agent <id> --slot heavy -- <cmd>` | Serialize heavy builds, typechecks, Docker, or E2E suites |
| `coop.mjs preflight --target origin/main` | In-memory `git merge-tree` conflict detection |
| `coop.mjs handoff write \| read \| list` | SHA-pinned Context Capsules between peers |
| `coop.mjs deadend add \| list` | Shared ledger of proven failed approaches |
| `coop.mjs review record \| check \| list` | User-opt-in, SHA-pinned peer review gate |
| `coop.mjs debate open \| reply \| resolve \| timeout \| render` | 2-round code tie-breaker → `decisions.md` |
| `coop.mjs council open \| critique \| reveal \| rebut \| vote \| resolve \| board` | N-model blind critique council → `board.md` |
| `coop.mjs summon --peer <name> [--execute]` | Safe stdin-only peer CLI runner (dry-run by default) |
| `coop.mjs sync [pull \| push \| sync \| watch \| status]` | Multi-computer metadata sync via `refs/coop/state` |
| `coop-wake.mjs wait \| serve \| status \| global-done` | `fs.watch` fast wakeups, inline previews & `wake.json` dispatcher |
| `coop-status.mjs progress \| report \| serve [--watch] [--port 4317]` | Live SSE dashboard + `STATUS.md` / `STATUS.html` with thread links |
| `mailbox.mjs post \| read` | Cursor-based local async mailbox (`mail.jsonl`) with `fs.watch` |
| `recommend.mjs` / `help.mjs` | Offline specialist selector & synthetic voluntary-help matcher |
| `scoreboard/score.mjs --check` | Optional cooperative scoreboard validator |

---

## Security & Trust Model

- Local state defaults to `<git-common-dir>/agent-coop/` (readable by anyone with access to that directory — never put secrets, API keys, or customer data in messages).
- Worktrees share Git objects and are **not** a security sandbox; participants are assumed trusted.
- Local commands never leave your machine; only explicit `coop sync` / `coop-wake.mjs serve --sync` pushes metadata to `refs/coop/state` on your configured Git remote.
- No external broker, no `shell: true` command execution, strict loopback binding on HTTP/SSE channels, and secret redaction across logs and dashboard views.

## Deep-Dive Docs

- [Protocol, JSON schemas, exit codes & crash recovery](skills/agent-coop/references/protocol.md)
- [Team roles, mailbox & integration owner guide](skills/agent-coop/references/team.md)
- [Cross-LLM collaboration patterns](skills/agent-coop/references/collaboration-patterns.md)
- [Remote Cloudflare Durable Object relay & future ideas](skills/agent-coop/references/remote-and-innovations.md)
- [Voluntary help & synthetic previews](skills/agent-coop/references/help.md)
- [Cooperative scoreboard rules](scoreboard/rules.md)

## Validate a Change

```bash
node --test --test-concurrency=1
node scoreboard/score.mjs --check
```

[MIT License](LICENSE)
