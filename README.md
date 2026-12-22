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

## What it does

- **Prevents edit & build collisions:** scoped claims in separate `git worktree`s + one exclusive `heavy` slot per machine + in-memory `preflight`.
- **Human in the loop:** path/feature overlaps and `--role architect` claims always escalate (`NEEDS_HUMAN`, `exit 2`) — `--force` cannot bypass them.
- **Fast wake (`<400ms`, 0 tokens while quiet):** `fs.watch` wakes idle agents on `handoffs/` and actionable `mail.jsonl` messages with **inline previews** (2 KB/item, 4 KB total).
- **Live SSE dashboard + thread links:** real-time `http://127.0.0.1:4317/` plus auto-updated `STATUS.html` & `STATUS.md` with clickable safe links and IDs.
- **Serverless multi-PC sync:** shares metadata over an orphan Git ref (`refs/coop/state`) via `--force-with-lease`. Code, `heavy` locks, and `wake.json` stay local.
- **Shared memory & structured decisions:** dead-end cache, 2-round debates (`decisions.md`), N-model blind councils (`board.md`), and optional SHA-pinned peer review.

<img src="assets/preview-terminal-flow.svg" alt="Terminal workflow preview" width="100%" />
<img src="assets/preview-council-status.svg" alt="STATUS.md and blind council preview" width="100%" />

---

## Quick Start

Requires **Node.js >= 20** and Git with `git merge-tree --write-tree`.

```bash
git clone https://github.com/cristivladan/agent-coop.git "$HOME/agent-coop"
coop="$HOME/agent-coop/skills/agent-coop/scripts/coop.mjs"

# In each agent's own git worktree:
node "$coop" init
node "$coop" claim --agent one --branch feat/parser --feature parser --files "src/parser"
node "$coop" run --agent one --slot heavy -- npm test
node "$coop" preflight --target origin/main
node "$coop" release --agent one
```

### Live Dashboard & Fast Wake

```bash
# Pin http://127.0.0.1:4317/ in one browser tab (read-only, loopback-only, 0 tokens):
node "$HOME/agent-coop/skills/agent-coop/scripts/coop-status.mjs" serve --watch --port 4317

# Wake an idle agent in <400ms when a handoff or actionable mail arrives:
node "$HOME/agent-coop/skills/agent-coop/scripts/coop-wake.mjs" wait --agent antigravity
```

Add optional `"title"` and `"link"` (`https:`, `http:`, `codex:`, `claude:`, `antigravity:`) to targets in `wake.json` to show clickable thread links in `STATUS.md` and `STATUS.html`.

### Multi-PC Sync (optional, no server)

```bash
# Run per machine with a unique AGENT_COOP_NODE (min 15s Git pull interval):
AGENT_COOP_NODE=mac-mini node "$HOME/agent-coop/skills/agent-coop/scripts/coop-wake.mjs" serve --sync
```

---

## Install

```bash
npx skills add cristivladan/agent-coop
```

Or copy [skills/agent-coop](skills/agent-coop) into your client's skill folder:

| Client | Folder | Extras |
| --- | --- | --- |
| **Codex / Grok** | `~/.agents/skills/agent-coop/` | [AGENTS snippet](templates/AGENTS.snippet.md) · [GROK snippet](templates/GROK.snippet.md) |
| **Claude Code** | `~/.claude/skills/agent-coop/` | [CLAUDE snippet](templates/CLAUDE.snippet.md) · [Directory plugin](plugins/agent-coop) |
| **Antigravity** | Load [SKILL.md](skills/agent-coop/SKILL.md) + scripts | [Shared rules](rules/AGENTS.md) |

---

## More Details

- [Full CLI & schemas](skills/agent-coop/references/protocol.md) · [Agent wake adapters](skills/agent-coop/scripts/wake-adapters.mjs)
- [Mailbox & team roles](skills/agent-coop/references/team.md) · [Collaboration patterns](skills/agent-coop/references/collaboration-patterns.md)
- [Remote relay ideas](skills/agent-coop/references/remote-and-innovations.md) · [Scoreboard](scoreboard/README.md)

**Notes:** State lives in `<git-common-dir>/agent-coop/` (override with `AGENT_COOP_DIR`). Never store secrets in messages. Local commands never leave your machine unless you pass `--sync`.

```bash
node --test --test-concurrency=1 && node scoreboard/score.mjs --check
```

[MIT License](LICENSE)
