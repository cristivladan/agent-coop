# Agent Coop Protocol Specification (v1.2)

## 1. Shared State Location

`coop.mjs` resolves the coordination directory in this priority order:

1. `--state-dir <path>` CLI flag
2. `AGENT_COOP_DIR` environment variable
3. `<git-common-dir>/agent-coop/` from `git rev-parse --path-format=absolute --git-common-dir`
4. Fallback (outside Git): `<cwd>/.agent-coop/`

Using `<git-common-dir>/agent-coop/` guarantees that all `git worktree` checkouts of a repository share one state directory while keeping every coordination file outside tracked working trees. If `git rev-parse` fails with any error other than "not a git repository" (e.g., `dubious ownership` or a broken `.git` pointer), `coop.mjs` exits `2` rather than silently fragmenting state across worktrees.

## 2. Directory Layout

```text
<state-dir>/
├── config.json          # Tuning parameters (slots, TTLs, maxDebateRounds)
├── locks/
│   ├── .txn.lock/       # Short-lived atomic populated-dir meta-lock (lease-<UUID>.json)
│   └── heavy-slot-1.lock # Lease-protected heavy resource slot
├── claims/
│   └── <agent>.json     # Active normalized repo-relative paths + branch + expiry
├── handoffs/
│   └── <id>.json        # Versioned Context Capsule (with commitSha)
├── councils/
│   └── <topic>/rev-<N>/ # Rich Markdown bodies for proposals, critiques, rebuttals & votes
├── debates.jsonl        # Append-only immutable 2-round code debate event log
├── councils.jsonl       # Append-only fail-closed N-model blind council event log
├── dead-ends.jsonl      # Append-only shared negative memory log
├── reviews.jsonl        # Append-only SHA-pinned peer review verdicts
├── events.jsonl         # Append-only audit trail (commands & prompts redacted)
├── board.md             # Deterministically rendered Ad-Hoc Proposal & Council Board
└── decisions.md         # Deterministically rendered Debates + Council Decisions & Dissents
```

## 3. Concurrency & Crash-Recovery Guarantees

- **Transactional Meta-Lock (`.txn.lock/lease-<UUID>.json`):** Installed atomically by pre-populating a staging directory with `lease-<UUID>.json` and calling `renameSync` into `.txn.lock` (so a live lock directory is never empty). Both normal release and stale recovery only unlink the exact `lease-<UUID>.json` filename and then call `rmdirSync` (which the kernel atomically rejects with `ENOTEMPTY` if a successor's lease file exists), eliminating TOCTOU deletion of a successor's lock.
- **Sanitized Command Logging:** `coop run` records only the executable basename and argument count (or `shell (redacted)` for `--shell` invocations) in lock files and `events.jsonl` so CLI flags, inline `KEY=VALUE` env assignments, and tokens are never persisted to disk.
- **Lease-Protected Slot Locks (`heavy-slot-N.lock`):** Every acquisition mints a random UUID `leaseId` and runs a background heartbeat (`ttlSec / 3`).
  - Stale takeover compares `Date.now() - heartbeatAtMs > ttlSec * 1000` inside `.txn.lock`.
  - Release verifies `current.leaseId === myLeaseId` inside `.txn.lock`. A stalled former owner waking up late **cannot** delete a successor's lock, and Windows PID reuse cannot misidentify ownership.
- **Atomic Writes:** All JSON and Markdown writes use temp file + `renameSync` with transient Windows `EPERM`/`EBUSY` retry backoff.

## 4. Path Normalization for Claims

- Backslashes (`\`) are converted to `/`, duplicate slashes and `.` segments are collapsed.
- Absolute paths and `..` escapes are rejected (exit `64`).
- Overlap checks treat exact matches, root `.`, and directory prefix containment (`src/auth` vs `src/auth/login.ts`) as overlapping.
- When `caseInsensitivePaths: true` (default), comparisons are case-insensitive so Windows and Linux/WSL peers agree.

## 5. Debate State Machine & Anti-Recursion Rules

- **Max Rounds (`2`):**
  - Round 1: `debate open` (`PROPOSE`)
  - Round 2: `debate reply --stance agree` (immediate `RESOLVED`) OR `--stance counter`
  - Round 3 is **rejected** (`exit 4`, `MAX_ROUNDS_EXCEEDED`). Call `debate resolve` instead.
- **No Self-Reply:** An agent cannot reply to its own last entry (`exit 4`).
- **Frozen Topics:** Once `RESOLVED`, `debate open` on the same `--topic` fails (`exit 4`) unless `--new-evidence "<concrete failure>"` is supplied (opening revision `N + 1`).
- **Deterministic Tie-Breaker:** `contract (4) > test (3) > scope (2) > minimal (1)`. Equal tier resolves via `--scope-owner`, otherwise closes cleanly as `UNRESOLVED` (no infinite loop).
- **Honest Timeouts:** `debate timeout` produces `PROVISIONAL_TIMEOUT` only when `--reversible true` AND Round 1 has `contract` or `test` tier proof; otherwise `UNRESOLVED_TIMEOUT`.

## 6. N-Model Blind Council & Ad-Hoc Proposal Board (`councils.jsonl` -> `board.md`)

For N >= 3 model architecture, product, UX, or strategy decisions where binary 2-round tie-breakers truncate nuance or hide legitimate objections:

- **Rich Markdown Artifacts (`--body-file`) & Integrity:** Proposals, critiques, rebuttals, revised proposals, and vote notes accept UTF-8 Markdown files (<= 512 KiB, NUL-byte rejected), stored atomically under `councils/<canonical-topic>/rev-<N>/` with SHA-256 digests recorded in `councils.jsonl` and verified on every read (`ARTIFACT_INTEGRITY_ERROR`, `exit 4`). Topic IDs are canonicalized case-insensitively across filesystems. Event schemas and state transitions fail closed (`exit 4`) on any corruption.
- **Cooperative Blind Sealing (`SEALED` -> `REVEALED`):**
  - While `phase === "CRITIQUE"`, neither `coop council read`, `coop council list`, `board.md`, `decisions.md`, nor `coop summon` exposes another peer's stance, summary, body, or file path. A caller passing `--agent <self>` sees only its own critique unsealed. Generic file inputs (`--body-file`, `--revised-file`, `--prompt-file`) reject internal `<stateDir>/councils/` paths (symlink/junction safe).
  - Once `submittedCount >= quorum`, critique + auto-reveal are appended in a **single atomic write** (`reason: "quorum_met"`), transitioning the topic to `REBUTTAL` so all critiques unlock simultaneously.
  - *Trust boundary note:* Like `coop review`, blind sealing is a cooperative protocol guard against accidental anchoring across local agents; `--agent` is self-declared and `<stateDir>` is readable by local OS users with directory access.
- **Strict Anti-Recursion & Vote Integrity:**
  - Proposer cannot critique own proposal (`SELF_CRITIQUE_FORBIDDEN`, `exit 4`) and cannot be listed in `--peers` (`exit 64`). `council open` accepts either `--proposal` or `--body-file` (not both) so voted body and recorded decision text never diverge.
  - At most 1 critique per peer (`DUPLICATE_CRITIQUE`, `exit 4`), at most 1 rebuttal by the proposer (blocked once voting starts: `VOTING_ALREADY_STARTED`, `exit 4`), and at most 1 final vote per participant (`DUPLICATE_VOTE`, `exit 4`).
  - Every vote binds to the exact `activeTargetSha256` (proposal or revised proposal digest). Passing `--revision <N>` and `--target-sha <sha256>` enforces preconditions inside the transaction lock (`STALE_REVISION` / `STALE_VOTE_TARGET`, `exit 4`), preventing slow peers from landing votes on a newer revision or unseen revised proposal.
  - When `--peers` is explicit, only participants (proposer or listed peers) may critique, vote, or resolve (`PEER_NOT_IN_ROSTER`, `exit 4`), and **all listed peers must vote** before closing (`VOTES_INCOMPLETE`, `exit 4`) unless `--force` is passed (which records `absentPeers` explicitly and can never claim unanimous `CONSENSUS`).
  - Transaction commits verify lease ownership (`assertLeaseHeld`) immediately before every atomic rename.
- **Transparent Outcomes & Preserved Dissents:**
  - Votes: `approve`, `approve-with-caveat`, `dissent`, `needs-human` (the last three require `--note` or `--body-file`; `--no-note` / `--no-new-evidence` never coerce to `"false"`).
  - `council resolve` checks mandatory `needs-human` escalation before approval modes, refuses `--decision` overrides on voted `CONSENSUS` / `MAJORITY_WITH_DISSENT` (`VOTED_DECISION_IMMUTABLE`, `exit 64`), and produces one of four frozen terminal states:
    - `CONSENSUS` — unanimous approval with >= 1 non-proposer approval (forging consensus over any dissent fails with `exit 4`).
    - `MAJORITY_WITH_DISSENT` — strict majority approval with every minority dissent preserved verbatim in `board.md` and `decisions.md`.
    - `NEEDS_HUMAN` — any `needs-human` escalation or deadlock/tie (surfaced in a top `## [NEEDS_HUMAN]` section of `board.md`).
    - `DEFERRED` — explicitly postponed without circular debate.
  - Frozen topics reject further mutations (`exit 4`) and reopen to `rev N + 1` only with `--new-evidence` while preserving prior revision history in renders.

## 7. Safe Opt-In Peer Summon (`coop summon`)

- **Dry-Run by Default:** `coop summon` previews the resolved adapter, argv, executable availability, and prompt without spawning any process unless `--execute` is explicitly provided (`--execute false` stays dry-run; unexpected positional args exit `64`).
- **Safe Arguments & Stdin Delivery:** Only allowlisted local adapters (`claude`, `codex`, or user-configured `summonAdapters` in `config.json`) may run; `shell: true` adapters are rejected (`exit 64`). `--model` and `--effort` are restricted to safe identifier characters; on Windows, `.cmd`/`.bat` adapters refuse unsafe `cmd.exe` metacharacters (`UNSAFE_BATCH_ARG`, `exit 64`). Prompts are piped exclusively via `stdin` and relative adapter paths resolve against `--cwd`.
- **Blind-Critique & Revision Preserving:** Critique prompts read through the caller-scoped blind view, vote prompts include the full original and revised proposals, review prompts include `--state-dir`, and council prompts pin `--revision <N>`.
- **Process-Tree Timeout & Redacted Logs:** Enforces `--timeout` (default 300s, max 3600s; terminates the process tree via `taskkill /T /F` on Windows or process-group kill on POSIX, exiting `3`), writes output atomically to `--out-file`, returns a ready-to-paste `fallbackPrompt` if the binary is missing (`exit 1`), and redacts custom adapter args in `status`/`init` and prompt text in `events.jsonl`.

## 8. SHA-Pinned Peer Review Gate (`reviews.jsonl`)

- Every review event is written atomically (temp file + `renameSync` inside `.txn.lock`) with `{ schemaVersion: 1, reviewId, ts, commitSha, author, reviewer, model, verdict, summary }`. Reads fail closed (`exit 4`) if any line in `reviews.jsonl` is corrupted so a torn line can never silently drop a blocking `request-changes` verdict.
- **Canonical Full SHA:** Inside Git, `--sha` (or default `HEAD`) is resolved via `git rev-parse --verify <ref>^{commit}` to a lowercase 40-character SHA. Passing an explicit empty `--sha ""` fails with exit `64` instead of falling back to `HEAD`. Outside Git, a full 40-character hex SHA is required.
- **Strict Anti-Self-Approval & Author Matching:** `--author` is required unless unambiguously inferred from a single active claim matching the current Git branch; `reviewer === author` (case-insensitive) is rejected with exit `4` (`SELF_REVIEW_FORBIDDEN`) and any recorded event with `ev.reviewer === ev.author` is ignored under all `--author` queries. Approvals only count when `ev.author` matches the checked `--author`, while any non-self `request-changes` on the target SHA blocks the gate regardless of `--author`.
- **Per-Reviewer Latest Verdict:** `coop review check` evaluates the latest verdict per non-author reviewer on the exact target SHA:
  - Any reviewer whose latest verdict is `request-changes` fails the gate (`CHANGES_REQUESTED`, exit `5`), even if another peer approved.
  - Otherwise, at least one peer `approve` on the exact SHA passes (`APPROVED`, exit `0`).
  - Approvals on older SHAs fail with `STALE_REVIEW` (exit `5`); missing reviews fail with `REVIEW_REQUIRED` (exit `5`).
- **Enforcement Note:** `coop review check` is a cooperative CLI check; it cannot physically prevent a direct raw `git push` unless wired into a Git `pre-push` hook or server-side branch protection.

## 9. Exit Codes

| Code | Meaning |
| :---: | :--- |
| `0` | Success / preflight clean / peer review approved |
| `1` | Preflight conflict detected, handoff/council missing, missing summon binary, or child command exited `1` |
| `2` | Claim blocked by overlap (without `--force`) or Git preflight/resolution error |
| `3` | Timed out waiting for resource lock / transaction lock / `summon` timeout |
| `4` | Debate / council / protocol / self-review rule violation (`MAX_ROUNDS_EXCEEDED`, `CRITIQUES_SEALED`, `TOPIC_FROZEN`, `SELF_REVIEW_FORBIDDEN`, `SELF_CRITIQUE_FORBIDDEN`) |
| `5` | Peer review gate failed (`REVIEW_REQUIRED`, `STALE_REVIEW`, or `CHANGES_REQUESTED`) |
| `64` | Invalid CLI usage / missing required flags / unsafe adapter |
