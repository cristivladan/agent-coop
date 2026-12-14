---
name: agent-coop
description: >-
  Coordinate two or more LLM coding agents (such as Antigravity/Gemini, OpenAI Codex/ChatGPT,
  Claude Code, and Grok/xAI) sharing the same local repository or machine. Use this skill whenever
  working in parallel with another agent/model, when `<git-common-dir>/agent-coop/` exists, or when
  asked to prevent CPU/RAM contention, avoid PR merge conflicts, share failed dead ends, perform
  cross-model reviews, or record non-recursive high-level decisions between agents.
---

# Agent Coop — Cross-LLM Local Coordination

Coordinate multiple AI coding agents safely on the same repository without CPU/RAM thrashing,
branch clobbering, PR merge conflicts, or recursive agent debates.

All coordination commands run through the zero-dependency Node.js CLI:
[coop.mjs](./scripts/coop.mjs) (requires Node.js >= 20).

## Hard Rules (Always Follow)

1. **One `git worktree` per agent.** Never have two agents switch branches or edit files inside
   the same working checkout. Shared state is automatically resolved via
   `git rev-parse --path-format=absolute --git-common-dir` into `<git-common-dir>/agent-coop/`,
   so every worktree shares one coordination directory outside the working tree.
2. **Serialize heavy CPU/RAM jobs.** Wrap builds, typechecks, test suites, Docker, and E2E runs
   in `coop run --slot heavy`. Lightweight read-only commands (`git status`, search, single-file
   lint) may run directly or with `--slot light`.
3. **Claim before editing.** Declare repository-relative files/directories with `coop claim`
   before editing. If exit code `2` reports an active overlap with another agent, do not edit
   those paths — work on disjoint paths, coordinate via a Context Capsule, or open a debate.
4. **Preflight before push/PR.** Run `coop preflight` to detect merge conflicts in memory via
   `git merge-tree --write-tree` against `origin/main` and peer branches.
5. **Non-recursive debates (max 2 rounds).** Never argue in circles. Record substantive
   disagreements (contracts, architecture, conflict resolution) via `coop debate`, which enforces
   at most 2 rounds (`PROPOSE` -> `AGREE` or `COUNTER` -> deterministic tie-breaker) and
   regenerates `<git-common-dir>/agent-coop/decisions.md`.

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
  --model gemini-4 \
  --role architect \
  --branch feat/auth-cookies \
  --files "src/auth,test/auth"
```
- Use exact file paths or directory prefixes (no arbitrary glob intersections).
- Optional `--model` and `--role` (`architect`, `builder`, `reviewer`, `red-team`) identify which LLM family owns the scope.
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
The peer reads it with `handoff read --id pr42-review`, which flags `staleSha` if `HEAD` changed.

### 6. Shared Dead-End Cache (Avoid Repeating Peer Failures)
Check proven dead ends before debugging a tricky area, and log your own failed attempts:
```bash
node skills/agent-coop/scripts/coop.mjs deadend list --area "auth"
node skills/agent-coop/scripts/coop.mjs deadend add \
  --agent grok --model grok-4 \
  --area "auth/jwt" \
  --tried "Stateless refresh without DB lookup" \
  --error "Fails instant revocation integration test"
```

### 7. Non-Recursive Debate & High-Level `decisions.md`
Only open a debate for substantive disagreements (never formatting or style):
```bash
# Round 1: Propose
node skills/agent-coop/scripts/coop.mjs debate open \
  --topic pr42-session-format \
  --agent antigravity \
  --summary "Session transport format in auth middleware" \
  --proposal "Keep HttpOnly cookie with rotation" \
  --evidence "Existing integration test expects Set-Cookie header" \
  --tier contract \
  --reversible false

# Round 2 (Peer): Either agree OR send one concrete counter
node skills/agent-coop/scripts/coop.mjs debate reply \
  --topic pr42-session-format \
  --agent codex \
  --stance agree \
  --evidence "Verified contract requirement in auth.spec.ts"

# If Round 2 was --stance counter, close deterministically (NO Round 3 allowed):
node skills/agent-coop/scripts/coop.mjs debate resolve \
  --topic pr42-session-format \
  --agent antigravity \
  --scope-owner antigravity
```
Tie-breaker priority is strictly deterministic:
1. `contract` (mandatory repo rules, schemas, backwards compatibility)
2. `test` (reproducible passing/failing test or build output)
3. `scope` (owner of the affected module/PR)
4. `minimal` (smaller reversible diff / blast radius)

Once `RESOLVED`, a topic is frozen and cannot be reopened without `--new-evidence`.

## Further References

- Exact JSON/JSONL schemas, exit codes, and crash recovery: [protocol.md](./references/protocol.md)
- Advanced cross-LLM patterns (Blind Review, SHA-pinned Review, Mutation Testing, Differential Testing):
  [collaboration-patterns.md](./references/collaboration-patterns.md)
- Over-the-internet coordination (Cloudflare Durable Objects + Remote MCP / GitHub Relay) & Council of 4 patterns:
  [remote-and-innovations.md](./references/remote-and-innovations.md)
