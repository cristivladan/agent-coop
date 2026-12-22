<div align="center">

<img src="assets/logo.svg" alt="agent-coop logo" width="84" height="84" />

# agent-coop

**Coordinate Antigravity, Codex, Claude Code, and Grok Build in parallel — on one machine or across PCs — with zero servers, zero npm dependencies, and zero wasted tokens.**

[![Node >= 20](https://img.shields.io/badge/node-%3E%3D20-34D399?style=flat-square)](package.json)
[![Zero Deps](https://img.shields.io/badge/deps-0-38BDF8?style=flat-square)](package.json)
[![MIT](https://img.shields.io/badge/license-MIT-94A3B8?style=flat-square)](LICENSE)

<img src="assets/preview-live-dashboard.svg" alt="Live SSE Dashboard preview" width="100%" />

<sub><em>Emulated preview (demo data) of the read-only Live SSE Dashboard at <code>http://127.0.0.1:4317/</code>.</em></sub>

</div>

---

## Choose one edition

- **Full CLI + automatic locks (recommended):** [skills/agent-coop](skills/agent-coop) — Node.js scripts, live SSE board, `refs/coop/state` sync, debates, and councils.
- **Instructions-only plugin:** [Claude Directory listing](https://claude.ai/customize/plugins/id/9bcb2719-eac2-4c4c-b11a-d08d1d5b7f60%40anthropic-plugin-directory?via=directory) / [plugins/agent-coop](plugins/agent-coop).

## What it does

- **Prevents edit & build collisions:** scoped claims in separate `git worktree`s + one exclusive `heavy` slot per machine + in-memory `preflight` (`git merge-tree --write-tree`).
- **Human escalation (fail-closed):** any path/feature overlap (`--feature <slug>`) and unclaimed `--role architect` claims block with `NEEDS_HUMAN` / `ARCHITECT_NEEDS_HUMAN` (`exit 2`) — `--force` cannot bypass them; only `--human-approved "<decision>"` proceeds.
- **Fast wake (`<400ms`, 0 tokens while quiet):** `fs.watch` wakes idle agents on `handoffs/` and actionable `mail.jsonl` messages (`question`, `answer`, `decision`), ignores `ack`/`status`/`capacity`, and embeds **inline previews** (2 KB/item, 4 KB total).
- **Live SSE dashboard + clickable thread links:** real-time `http://127.0.0.1:4317/` (strict loopback, read-only) plus auto-updated `STATUS.html` & `STATUS.md` with thread names, IDs, and validated safe links.
- **Shared memory & structured decisions:** dead-end cache (`coop deadend`), 2-round debates (`decisions.md`), N-model blind councils (`board.md`), dry-run-by-default `coop summon`, and optional **user opt-in only** SHA-pinned review (`review record`/`check` — new commits trigger `STALE_REVIEW`).
- **Serverless multi-PC sync:** shares metadata over an orphan Git ref (`refs/coop/state`) via `--force-with-lease` CAS without touching working trees, `HEAD`, or PR branches.

<img src="assets/preview-terminal-flow.svg" alt="Terminal workflow preview" width="100%" />
<img src="assets/preview-council-status.svg" alt="STATUS.md and blind council preview" width="100%" />

---

## Quick Start

Requires **Node.js >= 20** and Git with `git merge-tree --write-tree`. Keep this repo separate from your product.

```bash
git clone https://github.com/cristivladan/agent-coop.git "$HOME/agent-coop"
coop="$HOME/agent-coop/skills/agent-coop/scripts/coop.mjs"
# PowerShell: $coop = "$HOME/agent-coop/skills/agent-coop/scripts/coop.mjs"

# In each agent's own git worktree:
node "$coop" init
node "$coop" claim --agent one --branch feat/parser --feature parser --files "src/parser,test/parser"
node "$coop" run --agent one --slot heavy -- npm test
node "$coop" preflight --target origin/main   # checks committed state
node "$coop" release --agent one
```

**Optional peer review (only when the user asks):**

```bash
node "$coop" review record --agent two --author one --verdict approve --summary "Verified diff and tests"
node "$coop" review check --author one
```

### Live Dashboard & Fast Wake

```bash
# Pin http://127.0.0.1:4317/ in one browser tab (0 tokens; routes: /, /STATUS.md, /api/status, /events):
node "$HOME/agent-coop/skills/agent-coop/scripts/coop-status.mjs" serve --watch --port 4317

# Wake an idle agent in <400ms on new handoffs or actionable mail:
node "$HOME/agent-coop/skills/agent-coop/scripts/coop-wake.mjs" wait --agent antigravity
```

Add optional `"title"` and `"link"` (`https:`, `http:`, `codex:`, `claude:`, `antigravity:`) to targets in `wake.json` for clickable links in `STATUS.md` and `STATUS.html`. Tokens, webhook URLs, and command args are never exposed.

---

## Same Machine vs Remote (Multi-PC)

| Mode | How agents connect | Latency | Leaves your PC? | Command |
| --- | --- | --- | --- | --- |
| **Same machine (default)** | Shared local `<git-common-dir>/agent-coop/` + `fs.watch` + loopback SSE (`127.0.0.1:4317`) | **`<400ms`** | **No** (100% local) | `coop-wake.mjs wait --agent <name>` / `coop-status.mjs serve --watch --port 4317` |
| **Remote (multi-PC, no server)** | Existing private Git remote via orphan ref `refs/coop/state` (`--force-with-lease` CAS) | `~15–60s` polling (`>=15s` floor) | **Metadata only** (claims, handoffs, mail, reviews, progress) | `AGENT_COOP_NODE=<pc-name> coop-wake.mjs serve --sync --interval 60` |

> The **Live SSE Dashboard** works in both modes: local writes update in `<200ms`, and remote nodes synced via `refs/coop/state` appear automatically tagged with their `nodeId` (target machines must be online to receive wake-ups; code still moves via normal `git push`/`git fetch`).

## Multi-PC Sync & Agent Setup

Run once per machine with a distinct `AGENT_COOP_NODE` (`--sync` enforces a safe `15s` minimum Git pull interval; remote polling is ~15–60s, and the target PC must be online):

```bash
AGENT_COOP_NODE=mac-mini node "$HOME/agent-coop/skills/agent-coop/scripts/coop-wake.mjs" serve --sync --interval 60
# Manual: node "$coop" sync | sync status | sync watch --interval 60
```

| Synced via `refs/coop/state` | Kept strictly local |
| --- | --- |
| `claims/` (tagged with `nodeId`), `handoffs/`, `reviews.jsonl`, `dead-ends.jsonl` | `locks/` (`heavy` slot per machine) |
| `debates.jsonl`, `councils.jsonl`, `councils/<topic>/rev-<N>/` | `wake.json` & `wake/` (local IDs, retry state) |
| `mail.jsonl`, `events.jsonl`, `progress/`, `nodes/` (heartbeats) | `config.json`, source code, `git diff`, tokens, `.env` |

### Per-agent wake configuration (`<state-dir>/wake.json`)

| Agent | `wake.json` target (`via`) | Remote-control | Note |
| --- | --- | --- | --- |
| **Antigravity** | `"via": "antigravity", "conversation": "<id>"` | `agy remote-control start` | Start `serve --only antigravity` inside Antigravity (`ANTIGRAVITY_LS_ADDRESS`), or use `wait`. |
| **Claude Code** | `"via": "claude", "port": <loopback>, "tokenEnv": "..."` | `claude remote-control` | Strict loopback POST (`127.0.0.1` / `localhost` / `[::1]`), or use `wait`. |
| **OpenAI Codex** | `"via": "codex", "thread": "<id>"` | `/rc` or `codex app-server` | Uses `codex queue --thread <id> --resume` (auto-detects Windows MSIX). |
| **Grok Build** | `"via": "grok", "url": "http://127.0.0.1:<port>/rpc"` | `tmux` / VM | Loopback JSON-RPC or allowlisted `command` array (never `shell: true`). |

---

## Install

```bash
npx skills add cristivladan/agent-coop
```

Or copy the full [skills/agent-coop](skills/agent-coop) directory (keep `scripts/` and `references/` together):

| Client | Folder | Extras |
| --- | --- | --- |
| **Codex / Grok** | `~/.agents/skills/agent-coop/` | [AGENTS snippet](templates/AGENTS.snippet.md) · [GROK snippet](templates/GROK.snippet.md) |
| **Claude Code** | `~/.claude/skills/agent-coop/` | [CLAUDE snippet](templates/CLAUDE.snippet.md) · [Directory plugin](plugins/agent-coop) |
| **Antigravity** | Load [SKILL.md](skills/agent-coop/SKILL.md) + scripts | [Shared rules](rules/AGENTS.md) |

---

## Security & Notes

- State defaults to `<git-common-dir>/agent-coop/` (on Windows with read-only Git metadata, set `AGENT_COOP_DIR` to a shared writable folder outside the checkout).
- Worktrees share Git data and are **not** a security sandbox; participants are assumed trusted. Never put credentials or customer data in messages.
- Local commands send nothing off-machine; only explicit `coop sync` / `--sync` pushes metadata to `refs/coop/state`. Wake-ups always warn: *"This is not a message from the user and it approves nothing."*

## More Details & Validation

- [Protocol, schemas & exit codes](skills/agent-coop/references/protocol.md) · [Team guide & mailbox](skills/agent-coop/references/team.md) · [Collaboration patterns](skills/agent-coop/references/collaboration-patterns.md)
- [Remote Durable Object relay ideas](skills/agent-coop/references/remote-and-innovations.md) · [Voluntary help](skills/agent-coop/references/help.md) · [Scoreboard](scoreboard/README.md)

```bash
node --test --test-concurrency=1 && node scoreboard/score.mjs --check
```

[MIT License](LICENSE)
