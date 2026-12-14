# Agent Coop Protocol Specification (v1)

## 1. Shared State Location

`coop.mjs` resolves the coordination directory in this priority order:

1. `--state-dir <path>` CLI flag
2. `AGENT_COOP_DIR` environment variable
3. `<git-common-dir>/agent-coop/` from `git rev-parse --path-format=absolute --git-common-dir`
4. Fallback (outside Git): `<cwd>/.agent-coop/`

Using `<git-common-dir>/agent-coop/` guarantees that all `git worktree` checkouts of a repository share one state directory while keeping every coordination file outside tracked working trees.

## 2. Directory Layout

```text
<state-dir>/
├── config.json          # Tuning parameters (slots, TTLs, maxDebateRounds)
├── locks/
│   ├── .txn.lock        # Short-lived atomic meta-lock (O_CREAT|O_EXCL)
│   └── heavy-slot-1.lock # Lease-protected heavy resource slot
├── claims/
│   └── <agent>.json     # Active normalized repo-relative paths + branch + expiry
├── handoffs/
│   └── <id>.json        # Versioned Context Capsule (with commitSha)
├── debates.jsonl        # Append-only immutable debate event log
├── events.jsonl         # Append-only audit trail
└── decisions.md         # Deterministically rendered high-level summary
```

## 3. Concurrency & Crash-Recovery Guarantees

- **Transactional Meta-Lock (`.txn.lock`):** Acquired with `fs.openSync(path, "wx")` only for millisecond-scale JSON metadata updates (never held while running user commands). Stale `.txn.lock` files are reaped via atomic `renameSync` before unlink.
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

## 6. Exit Codes

| Code | Meaning |
| :---: | :--- |
| `0` | Success / preflight clean |
| `1` | Preflight conflict detected, handoff missing, or child command exited `1` |
| `2` | Claim blocked by overlap (without `--force`) or Git preflight error |
| `3` | Timed out waiting for resource lock / transaction lock |
| `4` | Debate / protocol rule violation (`MAX_ROUNDS_EXCEEDED`, frozen topic, self-reply) |
| `64` | Invalid CLI usage / missing required flags |
