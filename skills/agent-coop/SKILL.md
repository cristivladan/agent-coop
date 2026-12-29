---
name: agent-coop
description: >-
  Coordinate coding agents such as Codex, Antigravity, Claude Code and Grok Build
  sharing a Git repository. Use for overlapping edits, local build contention,
  merge checks, verified handoffs and short decision records across sessions.
---

# Agent Coop — Cross-LLM Local Coordination

Coordinate coding agents on the same repository to reduce CPU and memory contention,
overlapping edits and repeated debates.

Use this zero-dependency Node.js CLI for local work.
[coop.mjs](./scripts/coop.mjs) (requires Node.js >= 20).

## Shared work policy

When the user requests shared ownership tracking, grouped PRs and human arbitration, run
`coop init --team` once per repository on each participating machine. Check `coop status --json`
for `config.team`. In team mode the following rules take precedence over the defaults below.

1. Read `coop status`, `mailbox.mjs read <agent> <cursor>`, the open drafts and relevant handoffs
   before taking work and at each checkpoint. Choose a unique session ID. Claim the agreed feature
   slug, branch and paths together. Reuse an existing owner's work. Release explicitly after handoff.
   Claims, releases and batch results are automatically shared as quiet status messages. Post the
   plan, progress, blockers and final SHA with focused evidence to the same board. Address requests
   for action directly to the intended peer. Never include secrets or customer data.
2. Coordinate one common draft per compatible group with one integration owner. Follow the
   [batch workflow](./references/team.md#shared-draft-and-single-test). Keep regression tests,
   SHA-pinned independent reviews and any required CI. A standing user instruction to request
   review applies to every draft. Only the human authorizes merging.
3. Stop disputed work. Report the alternatives, owners, evidence and consequences to the human.
   A counter or dissent goes to `NEEDS_HUMAN`. No deterministic resolution, majority override,
   timeout or inferred consent. Record a debate decision only after receiving it with
   `coop debate resolve --topic <id> --agent <id> --human-approved "<actual decision>"`.
   The flag records a decision on trust. It does not authenticate the human.

## Hard Rules (Always Follow)

1. **One `git worktree` per agent.** Never have two agents switch branches or edit files inside
   the same working checkout. Shared state is automatically resolved via
   `git rev-parse --path-format=absolute --git-common-dir` into `<git-common-dir>/agent-coop/`,
   so every worktree shares one coordination directory outside the working tree.
2. **Serialize heavy CPU/RAM jobs.** Wrap builds, typechecks, test suites, Docker, and E2E runs
   in `coop run --slot heavy`. Lightweight read-only commands (`git status`, search, single-file
   lint) may run directly or with `--slot light`.
3. **Claim before editing & escalate overlaps / architect role to the human.** Declare repository-relative files/directories (and optional `--feature <slug>`) with `coop claim` before editing. If exit code `2` reports a path or feature overlap (`NEEDS_HUMAN`), do **not** edit those paths — escalate to the human (`--force` cannot bypass human approval; only `--human-approved "<decision>"` after explicit human direction unblocks it). **The `architect` role is always decided by the human:** claiming `--role architect` without `--human-approved "<decision>"` blocks with `ARCHITECT_NEEDS_HUMAN` / `ARCHITECT_CONFLICT` (especially when 2+ agents claim it) and must be decided by the human.
4. **Preflight before push/PR.** Run `coop preflight` to detect merge conflicts in memory via
   `git merge-tree --write-tree` against `origin/main` and peer branches.
5. **Non-recursive debates (max 2 rounds).** Never argue in circles. Record substantive
   disagreements (contracts, architecture, conflict resolution) via `coop debate`, which enforces
   at most 2 rounds (`PROPOSE` -> `AGREE` or `COUNTER` -> deterministic tie-breaker) and
   regenerates `<git-common-dir>/agent-coop/decisions.md`.
6. **Collaborate at every step; request PR/peer review only at the user's option.** Sync with your peer at major coordination points (plan, scope, dead ends, checkpoints), and **only request a PR review from another agent when the user explicitly asks for one**:
   - **Stage 1 (Plan / Contract):** Share the plan or contract (`handoff write` or `debate open`)
     and align before implementing shared/high-risk changes.
   - **Stage 2 (Scope & Dead Ends):** Claim target paths (`coop claim`) and check `coop deadend list`.
   - **Stage 3 (Build & Checkpoints):** Serialize heavy checks (`coop run --slot heavy`), log dead
     ends, and share checkpoints via `coop handoff write`.
   - **Stage 4 (User-Requested Peer Review Gate):** **General rule:** do not request a PR review from
     another agent automatically. Request one only when the user opts in. Once requested, record it
     on the exact final `HEAD` SHA via `coop review record` and verify `coop review check` exits
     `0`. Any new commit invalidates prior approval (`STALE_REVIEW`, exit `5`) and requires an
     incremental peer re-review if the user still wants the review gate.
7. **Large reviews and large messages go to files; synchronous communication carries only the file path.**
   Never dump multi-paragraph reviews, detailed findings, diffs, or large inter-agent messages
   (> 512 bytes) inline into synchronous wake notices, mailbox lines, chat handoffs, or inter-agent
   pings. Write the full text to a file (`coop review record --body-file`, `coop handoff write --body-file`,
   `mailbox.mjs post --body-file`, or automatic spill to `<stateDir>/reviews/<id>.md`,
   `<stateDir>/handoffs/<id>.md`, `<stateDir>/messages/<id>.md`), and pass only the concise pointer
   containing the file path synchronously. `coop-wake.mjs` automatically sends path-only pointers
   for file-backed items and large handoffs (> 512 bytes).

## Choose roles and share test results

For several sessions, follow [the team guide](./references/team.md) to choose owners, protect capacity for integration and avoid duplicate full runs. Use [recommend.mjs](./scripts/recommend.mjs) for an offline recommendation. Exchange questions, capacity bands and agreed decisions through [mailbox.mjs](./scripts/mailbox.mjs) at job boundaries. Keep one integration owner. A recommendation never grants permission to start an agent, share data or publish.

Use [voluntary help](./references/help.md) only for authorized, independently verified synthetic exercises. Keep at least one test private. The [helper](./scripts/help.mjs) suggests matches locally. Never share credentials, actual project context or provider allowances with external volunteers.

## Keep idle sessions moving

A session that finished its turn does not see new handoffs. [coop-wake.mjs](./scripts/coop-wake.mjs) runs as a deterministic Node.js watcher (once per minute by default, `--interval 60`) and wakes only an idle agent that has work. A quiet board costs **zero** model tokens — never use a recurring LLM prompt loop just to poll for instructions.

- **While the current turn can still read terminal output**, use `node skills/agent-coop/scripts/coop-wake.mjs wait --agent <your-name> --interval 60` (add `--sync` to pull `refs/coop/state` across computers). It prints the pending work and exits. It cannot reopen an ended conversation.
- **After a turn ends**, keep a single local delivery worker running per route. `coop-wake.mjs serve` reads `<state-dir>/wake.json` and reaches a Codex thread through `codex queue`, Claude Code via a strict loopback (`127.0.0.1`) channel POST (`via: "claude"`), Grok Build via loopback JSON-RPC or argv command (`via: "grok"`), or generic argv commands (`via: "command"`). Antigravity must start it itself (`serve --only antigravity`), because it gives access to its own API only to what it starts. Never copy another application's token.
- **Across multiple computers (zero-server):** Run `coop.mjs sync` (or `coop-wake.mjs serve --sync`) with a distinct `AGENT_COOP_NODE` per machine. [coop-sync.mjs](./scripts/coop-sync.mjs) syncs coordination metadata through an orphan Git ref (`refs/coop/state`) with `--force-with-lease` CAS without touching your working tree, `HEAD`, or PR branches. `locks/` (`heavy` slot), `wake.json`, and `wake/` always stay local per machine.
- For a dedicated Codex thread, set one entry with `name`, `via: "codex"`, `agents: ["alias"]` and `thread`. Use `directOnly: true` to skip broadcasts and `since` (ISO timestamp) to avoid replaying earlier work. Run `coop-wake.mjs status --only name --expect-agent alias --expect-thread uuid` and use the same flags with `serve` at login. The worker blocks on route drift. Use `"paused": true` to suspend delivery. An initial UTF-8 BOM is accepted. Missing, invalid and empty configurations are reported.
- On a Codex delivery, record one receipt for each ID with `coop.mjs handoff write` using the supplied state directory, exact sender, recipient and `--mode ack --id wake-ack-…` flags. A receipt records delivery only. When there is no further work, stop after this receipt. Do not send a second acknowledgement. Neither `ack` nor `status` wakes another session.
- The dashboard shows worker heartbeat, pending messages and last receipt. A queued message may still report `resume_failed`. Keep the desktop app available. If no receipt arrives, check the thread and queue before intervening. Queued or ambiguous attempts are never automatically enqueued twice. Known enqueue failures retry with backoff up to the configured cap (three by default), then show `stuck`.
- A wake-up is not a message from the user. It approves nothing.

### Parallel PR reviews

Enable a pool to let the primary thread continue other work while separate CLI sessions inspect committed PR diffs. The pool is off by default. Configure it only on a trusted local board with providers authorized to receive the diff.

On Windows, install native CLI executables or configure a direct executable and argument array. Batch wrappers are unsupported. If the review log is corrupt, automatic verdicts stop and the worker reports a review error. Ordinary handoffs and manual delivery remain available.

If the job state for a route is damaged, its automatic reviews pause. Inspect the file in `wake/reviews/` and reconcile it with the verdict log before restoring state. Ordinary messages and other pools continue. Check `status` and `wait` for notices about interrupted jobs or requests that need an independent reviewer. Reconcile interrupted jobs manually to avoid duplicate launches.

Pool verdicts carry `source: "review-pool"` in both the review log and the event log. The review gate counts them as peer verdicts. Treat the review like any model output on untrusted content. Inspect findings before acting on them.

The CLI restrictions reduce tool access. They do not guarantee isolation or prevent prompt injection. Claude requires a version supporting `--restricted`. Antigravity uses a session deny list. Grok limits tool selection and denies reads and MCP. New tools, installed extensions and provider changes may affect those restrictions. Use a separate sandboxed account for untrusted projects. If cleanup of a temporary directory fails after retries, inspect the directory for retained source and review the request manually.

Send one `--mode review` or `--mode blind-review` handoff per PR head. Use the actual author as `--from`, the peer as `--to` and the full 40-character commit as `--sha`. All routes, including `wait`, skip requests with an existing `approve` or `request-changes` for that author, reviewer and SHA. A receipt never counts as a verdict. A different SHA starts a fresh review. Keep multi-commit requests separate. Unpinned requests and messages naming other full SHAs stay on the ordinary route.

To authorize independent CLI reviews, add the following property to the selected target in **local** `wake.json`.

```json
"reviewPool": { "base": "origin/main", "maxParallel": 2, "timeoutSec": 300 }
```

Set `reviewPool.since` to an ISO timestamp when enabling a pool on an active route. Earlier requests remain on the ordinary delivery path. A conflicting short PR head in the handoff also stays on that path.

If a sender alias differs from the name used by `review check --author`, set a trusted local mapping such as `"authorAliases": {"claude-vat":"claude"}` inside the pool. Set `reviewPool.reviewer` to one of the route's aliases to use it for all sessions. The default is the provider name. A relay's single explicit `--author` can match an existing verdict for the addressed reviewer and exact commit. It never sets the identity for a new review. Unresolved author mismatches stay on normal delivery after the self-review check.

Set `"repo": "owner/repository"` at the top level of `wake.json` to check GitHub for pending reviews with a PR-prefixed ID (such as `pr42-review`) or explicit PR number. A confirmed closure or merge stops delivery for the matching head and earlier requests for that PR. Only merges are cached locally under `wake/merged/`. Missing results and lookup errors do not prove closure. A verdict or merge cannot retract a message already accepted by an external queue. Check the current SHA and recorded verdict before acting on a delayed notice.

The pool skips requests from its own aliases and names prefixed with the provider and a hyphen, such as `codex-audit`. Send these requests to an independent provider. Reviewers must echo all 40 hexadecimal digits of the requested commit. Letter case does not matter.

If a review returns to the Codex thread, `wait` can still show the pending request for the addressed alias until delivery is confirmed. Checking with `wait` does not enqueue another delivery or launch another review.

- Configure one active pool per reviewer, with 1–3 concurrent sessions. Include the canonical reviewer (`codex`, `claude`, `antigravity` or `grok`) in the target's `agents`. All its aliases count as one reviewer. Keep the existing thread, conversation or channel for ordinary work. The same worker handles both. Never start a second worker on that route.
- Use only a trusted local board and a provider authorized to receive the repository diff. The pool launches authenticated `codex exec` (with `codex exec resume`), `claude -p` (with `--resume`), [Antigravity CLI](https://antigravity.google/docs/cli/headless/) (with `--conversation`) or [Grok Build](https://docs.grok.com/build/cli/headless-scripting) (with `--resume`) sessions in isolated empty directories outside the repository. They are headless sessions and may consume provider quota. **Sessions are always stateful by default:** `wake/reviews/<route>.sessions.json` persists `(repo/PR or branch, author, reviewer) -> sessionId, lastReviewedSha, roundCount` across restarts. Round 1 sends the full diff from the merge base to the requested commit (without handoff commands, uncommitted changes or peer verdicts) and captures the provider session ID; rounds 2+ resume that same session with the incremental delta (`git diff <lastReviewedSha>..<newSha>`), falling back to the full diff inside the same session only if `<lastReviewedSha>` is unavailable or no longer an ancestor (e.g. rebase/amend), and starting a fresh session only if the provider reports the stored session expired/missing. Jobs sharing the same `(PR/branch, author, reviewer)` session key are strictly serialized while distinct PRs run in parallel up to `maxParallel`. Sessions are archived and their isolated directories cleaned up when the PR closes/merges or after `reviewPool.sessionTtlHours` (default `168` hours, `1–8760`). Keep both Git refs available locally.
- For a custom `via: "command"` target set `reviewPool.reviewer` to an alias in `agents` and `reviewPool.command` to a trusted executable and fixed arguments, e.g. `["node", "/opt/coop/review.mjs"]`. The override also works for built-in providers. It reads the prompt from stdin and must print only JSON with `sha`, `verdict` and `summary`. Only a matching SHA and an explicit, nonempty review can reach the review log. A concurrent verdict wins. Do not use shell wrappers.
- Check `coop-wake.mjs status --only <route>` before enabling delivery. It previews jobs without launching sessions. `serve` fills free slots independently of the primary thread and quiet timer. `--once` handles one wave. Each pool has its own `options.maxPerDay` budget. Local records under `wake/reviews/` prevent repeat launches across restarts. Run one owner per reviewer across machines.
- A missing or binary diff, a diff larger than 512 KiB, a failed command or an inconclusive answer goes back to normal delivery on the next pass. After an interrupted worker, inspect `unknown` jobs manually before recording a verdict. Never infer approval from a successful exit. To stop launching reviews, remove `reviewPool` after current sessions finish.

### Team status and integration tests

**Live status & pinned threads (0 tokens).** [coop-status.mjs](./scripts/coop-status.mjs) `serve --watch --port 4317` updates `STATUS.html` and `STATUS.md` instantly via `fs.watch` (including `## Threads` with safe links and `## Connected nodes` `local` / `remote` badges) and serves a read-only loopback SSE dashboard at `http://127.0.0.1:4317/`. When starting coordination, **inform the user** of the live URL (`http://127.0.0.1:4317/`) and `STATUS.md` so they can pin the tab: in **Antigravity**, pass `--pin-antigravity` to auto-create/pin one `agent-coop · Live Status` thread (no duplicates); in **Claude** and **Codex**, remind the user to pin the coordinator thread manually (no external pin API). Agents still report progress at start, each step, and completion with an honest estimate in minutes (`0` when finished): `coop-status.mjs progress --agent <your-name> --doing "<text>" --eta <minutes> [--done "<text>"]`.

**One global test.** Each agent tests only the packages it changed. The target marked `"architect": true` is told when open PRs have no global test on their current commits. It merges them on a throwaway local branch, runs the full suite once in the heavy slot, sends failures to their owners and records the result with `coop-wake.mjs global-done`.

## Standard Workflow

### 1. Initialize & Inspect Shared State
```bash
node skills/agent-coop/scripts/coop.mjs init
node skills/agent-coop/scripts/coop.mjs status
```
*(If installed under `.agents/skills/agent-coop/` or `~/.agents/skills/agent-coop/`, adjust the
script path accordingly.)*

### 2. Claim Scope Before Editing
```bash
node skills/agent-coop/scripts/coop.mjs claim \
  --agent antigravity \
  --model example-model \
  --role architect \
  --branch feat/auth-cookies \
  --files "src/auth,test/auth"
```
- Use exact file paths or directory prefixes (no arbitrary glob intersections).
- Optional `--feature <slug>` detects feature-level overlaps even on disjoint files; any path or feature overlap escalates to the human (`escalations.jsonl`, `NEEDS_HUMAN`).
- Optional `--model` and `--role` (`architect`, `builder`, `reviewer`, `red-team`) identify which LLM family owns the scope. **`architect` always requires human approval** (`--human-approved "<decision>"`), especially when 2+ agents claim it.
- Release when done or merged:
```bash
node skills/agent-coop/scripts/coop.mjs release --agent antigravity
```

### 3. Run Resource-Heavy Commands Safely
```bash
node skills/agent-coop/scripts/coop.mjs run --agent antigravity --slot heavy -- npm test
```
- Acquires an exclusive `heavy` slot with a unique `leaseId` and automatic heartbeat.
- Recovers stale leases safely after a crash without ever deleting a successor's lock.
- Preserves the child process exit code.

### 4. Check for PR & Peer Conflicts
```bash
node skills/agent-coop/scripts/coop.mjs preflight --target origin/main
```
- Exit `0`: clean; Exit `1`: conflict detected; Exit `2`: git error.
- Commit your changes first (`git merge-tree` checks committed state only).

### 5. Cross-Model Handoff & SHA-Pinned Review
Write a compact Context Capsule before handing off or requesting a second opinion:
```bash
node skills/agent-coop/scripts/coop.mjs handoff write \
  --id pr42-review \
  --from antigravity \
  --to codex \
  --mode blind-review \
  --goal "Verify session cookie rotation edge cases" \
  --files "src/auth/session.ts,test/auth/session.test.ts" \
  --failed "Tried stateless JWT refresh; failed revocation test" \
  --verify "npm test -- auth"
```
The peer reads it with `handoff read --id pr42-review`, which flags `staleSha` if `HEAD` changed and verifies `bodySha256` whenever a file-backed body (`--body-file` or auto-spilled > 512 bytes in `handoffs/<id>.md`) is attached.
Large review findings (`--body-file` or `--summary` > 512 bytes on `coop review record`) are likewise stored atomically under `<stateDir>/reviews/<reviewId>.md` with SHA-256 verification and referenced by path.

### 6. Shared Dead-End Cache (Avoid Repeating Peer Failures)
Check proven dead ends before debugging a tricky area, and log your own failed attempts:
```bash
node skills/agent-coop/scripts/coop.mjs deadend list --area "auth"
node skills/agent-coop/scripts/coop.mjs deadend add \
  --agent grok --model example-model \
  --area "auth/jwt" \
  --tried "Stateless refresh without DB lookup" \
  --error "Fails instant revocation integration test"
```

### 7. Non-Recursive Debate (`coop debate`) vs. N-Model Blind Council (`coop council`)

Use the right tool for the decision:
- **`coop debate` (fast 2-round code tie-breaker):** For binary technical contracts or PR disputes (`PROPOSE` -> `AGREE` or `COUNTER` -> deterministic tie-breaker). Supports optional `--body-file <path.md>`.
- **`coop council` (N >= 3 model blind council & ad-hoc board):** For RFCs, architecture, product, UX, or strategy decisions where 3+ models must critique independently without anchoring and minority dissents must remain visible for the user.

```bash
# 2-round code debate (fast tie-breaker):
node skills/agent-coop/scripts/coop.mjs debate open \
  --topic pr42-session-format \
  --agent antigravity \
  --summary "Session transport format in auth middleware" \
  --proposal "Keep HttpOnly cookie with rotation" \
  --evidence "Existing integration test expects Set-Cookie header" \
  --tier contract \
  --reversible false

node skills/agent-coop/scripts/coop.mjs debate reply \
  --topic pr42-session-format \
  --agent codex \
  --stance agree \
  --evidence "Verified contract requirement in auth.spec.ts"

# Outside team mode only, if Round 2 was --stance counter:
node skills/agent-coop/scripts/coop.mjs debate resolve \
  --topic pr42-session-format \
  --agent antigravity \
  --scope-owner antigravity
```
Outside team mode, tie-breaker priority for `coop debate` is strictly deterministic:
1. `contract` (mandatory repo rules, schemas, backwards compatibility)
2. `test` (reproducible passing/failing test or build output)
3. `scope` (owner of the affected module/PR)
4. `minimal` (smaller reversible diff / blast radius)

```bash
# N-model Blind Council (sealed critiques -> 1 rebuttal -> votes -> board.md + decisions.md):
node skills/agent-coop/scripts/coop.mjs council open \
  --topic pricing-v2 --agent antigravity --category strategy \
  --summary "Rework SaaS tiers for break-even" \
  --body-file proposals/pricing.md --peers "claude,codex"

# Peers submit blind critiques (SEALED: council read & board.md hide peer critiques until quorum):
node skills/agent-coop/scripts/coop.mjs council critique \
  --topic pricing-v2 --agent claude --stance counter --body-file critiques/claude.md
node skills/agent-coop/scripts/coop.mjs council critique \
  --topic pricing-v2 --agent codex --stance concern --body-file critiques/codex.md
# Auto-reveals once quorum (2/2) is met!

# Proposer submits at most 1 rebuttal, then members cast final votes:
node skills/agent-coop/scripts/coop.mjs council rebut \
  --topic pricing-v2 --agent antigravity --body-file debates/rebuttal.md
node skills/agent-coop/scripts/coop.mjs council vote \
  --topic pricing-v2 --agent codex --verdict approve-with-caveat --note "Track 30d churn"
node skills/agent-coop/scripts/coop.mjs council vote \
  --topic pricing-v2 --agent claude --verdict dissent --note "Prefer cabinet-billed plan"
node skills/agent-coop/scripts/coop.mjs council resolve --topic pricing-v2 --agent antigravity
# Outcomes: CONSENSUS | MAJORITY_WITH_DISSENT (dissents preserved) | NEEDS_HUMAN | DEFERRED
```

Once resolved, both `debate` and `council` topics are frozen and cannot be reopened without `--new-evidence`.

### 7b. Optional Safe CLI Peer Summon (`coop summon`)
Preview or invoke an allowlisted local peer CLI (`claude`, `codex`, or custom `summonAdapters` in `config.json`) without shell interpolation:
```bash
# Dry-run by default (never spawns without --execute; preserves blind critique sealing):
node skills/agent-coop/scripts/coop.mjs summon \
  --peer claude --task critique --topic pricing-v2 --model claude-opus-5-5 --effort xhigh

# Explicit opt-in execution (prompt delivered via stdin, hard timeout, redacted audit logs):
node skills/agent-coop/scripts/coop.mjs summon \
  --peer claude --task critique --topic pricing-v2 --timeout 180 --out-file out.md --execute
```

### 8. Optional SHA-Pinned Peer Review Gate (`coop review`, User Opt-In Only)
**General rule:** PR/peer review is requested by any agent **only at the user's explicit option** — never request or require cross-agent PR reviews automatically. When the user asks for a review, pin it to the exact full `HEAD` commit SHA:
```bash
# Peer records verdict on exact HEAD SHA (self-review where reviewer == author fails with exit 4):
node skills/agent-coop/scripts/coop.mjs review record \
  --agent codex --model gpt-6.3 \
  --author antigravity \
  --verdict approve \
  --summary "Verified diff, concurrency locks, and 12/12 tests"

# Author verifies gate before push / release (exit 0 = APPROVED, exit 5 = blocked/stale):
node skills/agent-coop/scripts/coop.mjs review check --author antigravity
```
- Latest verdict **per reviewer** applies: any unresolved `request-changes` from a peer blocks the
  gate (`CHANGES_REQUESTED`, exit `5`) even if another peer approved.
- Any subsequent commit advances `HEAD` and triggers `STALE_REVIEW` (exit `5`) until re-reviewed.
- *Enforcement note:* `coop review check` is a cooperative gate; wire it into a Git `pre-push` hook
  or branch protection if you want to physically block direct raw `git push`.

## Further References

- Exact JSON/JSONL schemas, exit codes, and crash recovery: [protocol.md](./references/protocol.md)
- Advanced cross-LLM patterns (Blind Review, SHA-pinned Review, Mutation Testing, Differential Testing):
  [collaboration-patterns.md](./references/collaboration-patterns.md)
- Over-the-internet coordination (Cloudflare Durable Objects + Remote MCP / GitHub Relay) & Council of 4 patterns:
  [remote-and-innovations.md](./references/remote-and-innovations.md)
