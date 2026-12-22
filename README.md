# agent-coop

Coordinate coding agents working in separate Git worktrees on the same machine — or across multiple computers using your existing Git remote (`refs/coop/state`). Give each change an owner, share one heavy build slot per machine, and review the combined revision before opening a single pull request.

The skill includes a Node.js CLI with no package dependencies, instructions for Codex, Antigravity, Claude Code and Grok Build, and an optional [cooperative scoreboard](scoreboard/README.md). Every participant must follow the protocol. A claim cannot prevent an unrelated process from editing files.

Choose one edition. The [Claude Directory listing](https://claude.ai/customize/plugins/id/9bcb2719-eac2-4c31-911a-d08d1d5b7f60%40anthropic-plugin-directory?via=directory) provides the instructions in [plugins/agent-coop](plugins/agent-coop). For automatic locks and checks, use [skills/agent-coop](skills/agent-coop) and the CLI below.

## Start with two agents

Use Node.js 20 or newer and a recent Git with `git merge-tree --write-tree`. Keep this checkout separate from your product. Run the scripts from the product's worktrees, using absolute paths to the installed scripts.

```bash
git clone https://github.com/cristivladan/agent-coop.git "$HOME/agent-coop"
# From the product repository
git worktree add -b task/parser ../product-parser HEAD
git worktree add -b task/ui ../product-ui HEAD
```

In each shell, set the path once. On PowerShell use `$coop = "$HOME/agent-coop/skills/agent-coop/scripts/coop.mjs"`. On bash or zsh use the example below.

```bash
coop="$HOME/agent-coop/skills/agent-coop/scripts/coop.mjs"
```

In the parser worktree, initialize the shared state and claim a scope before editing.

```bash
node "$coop" init
node "$coop" claim --agent one --branch task/parser --files "src/parser,test/parser"
```

In the UI worktree, a second agent can work on a disjoint scope. Use the same heavy slot for builds, type checks and test suites. Replace the sample test command with the project's own command.

```bash
node "$coop" claim --agent two --branch task/ui --files "src/ui,test/ui"
node "$coop" status
node "$coop" run --agent two --slot heavy -- npm test
```

After committing changes and refreshing the target ref, check for conflicts in each worktree.

```bash
node "$coop" preflight --target origin/main
```

A clean check covers committed changes against the local target and claimed peer branches. One integrator must still combine the commits, check behavior and run required tests on the final revision. Release each claim when finished, for example `node "$coop" release --agent two`.

## Review the exact revision (optional, user opt-in only)

**General rule:** agents request a PR/peer review from another agent **only when the user explicitly opts in** (never automatically). When you ask for a peer review, the peer reviews the author's committed change from a checkout at the same revision and records the actual verdict. For example, after a successful review by agent two, run the first command in the reviewer's checkout and the second in the author's checkout.

```bash
node "$coop" review record --agent two --author one --verdict approve --summary "Reviewed the diff and verified the parser tests"
node "$coop" review check --author one
```

A new commit needs a new review. A pending request for changes blocks the check. These local records assume trusted participants and do not authenticate identities. Use repository permissions and required checks to enforce your policy.

- **Any feature or path overlap escalates to the human:** pass `--feature <slug>` on `coop claim` to catch overlapping features even on disjoint files. Overlaps fail closed (`exit 2`, `NEEDS_HUMAN`, logged in `escalations.jsonl`) and cannot be bypassed with `--force` — only `--human-approved "<decision>"` after explicit human direction proceeds.
- **The `architect` role is always decided by the human:** claiming `--role architect` without `--human-approved "<decision>"` blocks (`ARCHITECT_NEEDS_HUMAN` / `ARCHITECT_CONFLICT`, especially when two or more agents claim it) and `coop-wake.mjs` pauses automatic architect wake-ups if multiple active targets mark `"architect": true`.

## Coordinate across multiple computers (no server required)

Use `coop sync` (or `coop-wake.mjs serve --sync`) to coordinate agents on different machines through your existing private Git remote (`origin`) with **zero servers, zero extra accounts, and zero npm dependencies**.

State is stored under a custom Git ref (`refs/coop/state`) using pure Git plumbing and compare-and-swap pushes (`--force-with-lease`). It never touches your working tree, index, `HEAD`, or PR branches (`refs/heads/*`).

### 1. Start the watcher on each computer

Run once per machine inside a checkout of the product repository (checks **once a minute** by default using a deterministic Node.js loop — **zero LLM tokens** while the board is quiet; never use a recurring LLM prompt just to poll):

```powershell
# Computer A (Windows / PowerShell)
$env:AGENT_COOP_NODE = "win-laptop"
node "$HOME/agent-coop/skills/agent-coop/scripts/coop-wake.mjs" serve --sync --interval 60
```

```bash
# Computer B (macOS / Linux)
AGENT_COOP_NODE=mac-mini \
node "$HOME/agent-coop/skills/agent-coop/scripts/coop-wake.mjs" serve --sync --interval 60
```

If an agent prefers to wait directly inside its own background command without a separate `serve` process, run:

```bash
node "$HOME/agent-coop/skills/agent-coop/scripts/coop-wake.mjs" wait --agent <name> --sync --interval 60
```

When `--sync` is enabled, `coop-wake.mjs` enforces a minimum interval of `15` seconds to avoid hammering your Git remote.

For manual one-off syncs (or checking nodes and cross-machine claim conflicts):

```bash
node "$coop" sync            # pull, merge, write locally, and push if changed
node "$coop" sync status     # show known machines, heartbeats, and conflicts
node "$coop" sync watch --interval 60
```

### 2. What is synced vs what stays local

| Synced via `refs/coop/state` | Kept strictly local on each computer |
| --- | --- |
| `claims/` (tagged with `nodeId`, overlaps blocked even if two machines reuse `--agent codex`) | `locks/` (CPU/RAM `heavy` slot stays per machine) |
| `handoffs/`, `reviews.jsonl`, `dead-ends.jsonl` | `wake.json` and `wake/` (local thread IDs and retry state) |
| `debates.jsonl`, `councils.jsonl`, `councils/<topic>/rev-<N>/` | `config.json` (local paths, slots, and adapters) |
| `mail.jsonl`, `events.jsonl`, `progress/`, `nodes/` (heartbeats) | Source code, `git diff`, credentials, tokens, `.env` |

### 3. Configure wake / remote-control per agent

Each client exposes a different local interface. Configure targets in `<state-dir>/wake.json` on each computer — `agent-coop` never copies tokens from another app and never enables shell execution:

| Agent | Native remote-control (human → agent) | `wake.json` target (`via`) | Headless one-shot (opt-in) | Notes |
| --- | --- | --- | --- | --- |
| **Antigravity** | `agy remote-control start` (or App settings) | `"via": "antigravity", "conversation": "<id>"` | `agy -p` | Must be started from inside Antigravity (`serve --only antigravity`) so it inherits `ANTIGRAVITY_LS_ADDRESS`; otherwise use `coop-wake.mjs wait --agent <name>`. |
| **Claude Code** | `claude remote-control` (live session / `tmux`) | `"via": "claude", "port": <loopback-port>, "tokenEnv": "COOP_CLAUDE_TOKEN"` | `claude -p --output-format json` | Posts JSON strictly to `127.0.0.1` / `localhost` / `[::1]` (external hosts are rejected); otherwise use `coop-wake.mjs wait`. |
| **OpenAI Codex** | `/rc` or `codex app-server` | `"via": "codex", "thread": "<id>"` | `codex exec --ephemeral` | Uses `codex queue --thread <id> --message ... --resume` (auto-detects the Windows MSIX binary). |
| **Grok Build** | `tmux` / VM (no native vendor mobile relay) | `"via": "grok", "url": "http://127.0.0.1:<port>/rpc"` or `"command": [...]` | `grok -p` (requires `grok login --device-auth`) | Uses loopback JSON-RPC or an allowlisted argv array (never `shell: true`); otherwise use `coop-wake.mjs wait`. |

### 4. Daily workflow across machines

1. Machine A claims a scope and commits/pushes its code branch as usual: `node "$coop" claim --agent antigravity --branch feat/auth --files "src/auth"` then `node "$coop" sync`.
2. Machine B syncs, sees Machine A's claim (`win-laptop/antigravity`), is blocked (exit `2`) if it tries to claim overlapping files, and runs its own `heavy` tests in parallel without blocking Machine A.
3. When the user requests a review (or hands off a task), Machine A pushes its commit to `origin`, writes a handoff to `claude`, and syncs. Machine B wakes Claude locally, fetches the commit via normal `git fetch`, performs the requested step (and records `review record` if a review was requested), and syncs back.

**Honest trade-offs:** `refs/coop/state` uses polling (~30–60s, not millisecond push), code still moves through normal `git push`/`git fetch`, and the target machine must be online with the agent session open (otherwise the handoff waits safely in `refs/coop/state`).

## Install the instructions

If you use the Skills CLI, the repository is `cristivladan/agent-coop`. You can install with `npx skills add cristivladan/agent-coop` after reviewing the package and repository.

Copy the entire [skill directory](skills/agent-coop) into the skill location used by your client. Keep scripts and references together. Review local project rules before adding any of the [instruction snippets](templates).

| Client | Suggested setup |
| --- | --- |
| Codex | `~/.agents/skills/agent-coop/` and [AGENTS snippet](templates/AGENTS.snippet.md) |
| Antigravity | Load [SKILL.md](skills/agent-coop/SKILL.md) with its scripts and the [shared rules](rules/AGENTS.md) |
| Claude Code | `~/.claude/skills/agent-coop/` and [Claude snippet](templates/CLAUDE.snippet.md) |
| Grok Build | `~/.agents/skills/agent-coop/` and [Grok snippet](templates/GROK.snippet.md) |

Client integrations are instructions and manifests. The CLI has no direct access to provider accounts, model settings or balances.

## How collaboration works

| Need | Use |
| --- | --- |
| Avoid overlapping edits and simultaneous builds | [Scope claims, leases and preflight](skills/agent-coop/references/protocol.md) |
| Ask a question without interrupting another session | [Local mailbox with a cursor and bounded wait](skills/agent-coop/references/team.md) |
| Choose an available specialist and share test evidence | [Offline recommendations and one integration run](skills/agent-coop/references/team.md) |
| Record a fast 2-round code disagreement or avoid repeating a failed approach | [Decisions, handoffs and known failures](skills/agent-coop/SKILL.md) |
| Run a 3+ model blind critique council with preserved minority dissents (`board.md`) | [N-model blind council and opt-in peer summon](skills/agent-coop/references/protocol.md) |
| Offer idle capacity with a private verification case | [Voluntary help and synthetic previews](skills/agent-coop/references/help.md) |
| Recognize verified savings | [Game rules and privacy](scoreboard/rules.md) |
| Coordinate across machines (zero-server `refs/coop/state` sync) | [Multi-computer setup above](#coordinate-across-multiple-computers-no-server-required) and [remote design notes](skills/agent-coop/references/remote-and-innovations.md) |

On Windows, a restricted workspace may have read-only Git metadata. If so, point every participant to the same approved, writable, project-specific directory using `AGENT_COOP_DIR`. Keep it outside the checkout and limit access to the project team.

Local state defaults to `<git-common-dir>/agent-coop/`. Treat it as visible to everyone with access to that directory. Worktrees share Git data and do not provide a security sandbox. Never store credentials or customer data in messages. Review proposed commands before running them. The optional helper previews only synthetic exercises. Local commands send nothing off-machine; only `coop sync` (or `coop-wake.mjs serve --sync`) pushes coordination metadata to `refs/coop/state` on your configured Git remote. No external broker is required.

## Validate a change

```bash
node --test --test-concurrency=1
node scoreboard/score.mjs --check
```

[MIT license](LICENSE)
