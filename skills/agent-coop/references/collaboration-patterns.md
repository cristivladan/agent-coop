# Cross-LLM Collaboration Patterns

Different LLM families (e.g., Gemini, GPT/Codex, Claude) have **uncorrelated blind spots**.
Beyond locking CPU/RAM and preventing Git conflicts, these 5 patterns produce measurably better
code with lower token waste.

## 1. Contract-First Splitting (Zero Conflicts by Construction)

Before writing implementation code in parallel:
1. One agent defines the shared contract (TypeScript interfaces, SQL migration, OpenAPI spec)
   plus failing acceptance tests on a base branch.
2. Freeze the contract via a commit (or resolve any disagreement in 1–2 rounds via `coop debate`).
3. Both agents branch into separate `git worktree` checkouts and claim disjoint directories
   (e.g., `src/server` vs `src/client`).

## 2. Blind Review (Eliminates Anchoring Bias)

Standard code review biases the second model toward the author's mental model.
1. Author writes a `handoff write --mode blind-review` containing the requirement, acceptance
   criteria, and target files — **without** explaining their implementation rationale.
2. Reviewer independently lists expected edge cases, security invariants, and failure modes
   from the spec first, **then** inspects the diff against that checklist.

## 3. SHA-Pinned Approvals

Every review/handoff recorded via `coop handoff write` captures `commitSha` (`git rev-parse HEAD`).
When checking `coop handoff read --id <id>`, if `staleSha: true` is reported because new commits
landed afterward, treat the prior approval as invalidated and re-verify only the incremental diff.

## 4. Adversarial Mutation Testing (Isolated Worktree)

When verifying critical code (auth, billing, parsers, migrations):
1. Reviewer checks out the author's SHA in its own worktree.
2. Reviewer introduces 1–2 realistic subtle bugs (inverted condition, dropped boundary check,
   missing await) and runs the author's test suite via `coop run --slot heavy`.
3. If the tests still pass, the test suite has a real gap — report the surviving mutant in a
   Context Capsule so the author adds a regression test. Discard the temporary mutation cleanly.

## 5. Differential Testing

For complex algorithms, calculators, or performance refactors:
- Model A writes a tiny, obviously-correct brute-force reference implementation.
- Model B writes the optimized production implementation.
- A shared test feeds randomized/boundary inputs to both and asserts exact output equivalence.

## 6. N-Model Blind Council (Triad / Council War Room)

When 3 or more LLM families evaluate an RFC, architecture shift, UX redesign, or product/business plan:
1. Proposer opens a council with a full Markdown body (`coop council open --body-file ... --peers "claude,codex"`).
2. Each peer writes an independent red-team critique (`coop council critique --body-file ...`). Because critiques stay **mechanically `SEALED`** in both `council read` and `board.md` until quorum is reached, Model C cannot anchor on Model B's critique.
3. Once quorum is met, critiques unlock simultaneously. The proposer gets **one** rebuttal round (`coop council rebut`), followed by final member votes (`coop council vote`).
4. `coop council resolve` records `CONSENSUS`, `MAJORITY_WITH_DISSENT` (keeping every dissenting rationale visible in `board.md` and `decisions.md`), `NEEDS_HUMAN` (flagging founder/product taste calls at the top of `board.md`), or `DEFERRED` — never looping past one rebuttal round.

## High-Risk Second-Opinion Trigger

Reserve cross-model review for changes touching high-risk paths (`auth/`, `payments/`,
`migrations/`, `security/`, `concurrency/`, public API contracts) rather than formatting or
routine CRUD.
