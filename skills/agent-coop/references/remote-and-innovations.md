# Remote Collaboration (Over the Internet) & Innovative Multi-LLM Patterns

`agent-coop` v1 coordinates any mix of **Antigravity (Gemini)**, **OpenAI Codex (ChatGPT)**,
**Claude Code (Anthropic)**, and **Grok (xAI)** on a single machine via `<git-common-dir>/agent-coop/`.

This document specifies how to extend the exact same protocol **over the internet** (across laptops,
cloud sandboxes, CI runners, and web/desktop clients) and outlines next-generation multi-model
collaboration patterns.

---

## 1. Hybrid Architecture for Over-the-Internet Collaboration

CPU/RAM contention is always **machine-local**, while file claims, PR merge queues, Context
Capsules, dead-end caches, and `decisions.md` are **repository-global**.

The cleanest distributed design splits the protocol into two planes:

```text
+-------------------------------------------------------------------+
|                     GLOBAL COORDINATION PLANE                     |
|  Claims · PR Merge Queue · Dead-End Cache · Handoffs · Decisions  |
|   Backend A: Cloudflare Worker + Durable Object (real-time + MCP) |
|   Backend B: GitHub-native refs/coop/state + PR comments (0-ops)  |
+---------------------------------+---------------------------------+
                                  |
        +-------------------------+-------------------------+
        v                                                   v
+-------------------------------+       +-------------------------------+
| Machine A (Windows Laptop)    |       | Machine B (macOS / Cloud CI)  |
| Local Plane: heavy-slot lock  |       | Local Plane: heavy-slot lock  |
| - Antigravity (Gemini)        |       | - Claude Code (Anthropic)     |
| - Codex (OpenAI)              |       | - Grok (xAI / Red-Team)       |
+-------------------------------+       +-------------------------------+
```

### Option A (Recommended for v2): Cloudflare Workers + Durable Object + Remote MCP

One lightweight Cloudflare Worker with **one SQLite-backed Durable Object per repository (`repoId`)**:

- **Strong per-repo serialization:** Durable Objects execute requests sequentially per repo over SQLite transactions — file claims, lease renewals, idempotent operations (via client `idempotencyKey`), and `max_rounds = 2` debate transitions stay consistent without race conditions.
- **Monotonic fencing tokens:** Every acquired lease increments a monotonic `fencingToken` returned to the client and verified on guarded writes, protecting against delayed or partitioned clients.
- **Per-agent authentication:** Issue repo-scoped, agent-scoped tokens (not one shared anonymous secret) so audit logs and claims are cryptographically attributable per agent.
- **Real-time WebSocket push (Hibernation API):** Reduces polling overhead by waking connected clients promptly when a peer commits, releases a claim, or opens a debate.
- **Native Remote MCP endpoint (`/mcp`):** Desktop and web clients *without shell access* (ChatGPT Desktop, Claude Desktop, Grok MCP clients) connect directly via Streamable HTTP.
- **Metadata-only relay:** Stores coordination metadata (normalized paths, branch names, commit SHAs, short debate summaries, dead-end notes) — never your source code. Optional client-side encryption protects payloads further.

### Option B (Shipped in `coop-sync.mjs` — Zero Infrastructure): Git-Native Sync

Implemented in `skills/agent-coop/scripts/coop-sync.mjs` (`coop.mjs sync` / `coop-wake.mjs serve --sync`):
- Syncs global metadata (`claims/`, `handoffs/`, `progress/`, `nodes/`, `reviews.jsonl`, `dead-ends.jsonl`, `debates.jsonl`, `councils.jsonl`, `councils/<topic>/rev-<N>/`, `mail.jsonl`, `events.jsonl`) to a hidden orphan Git ref (`refs/coop/state`) via pure Git plumbing (never touches working tree, index, `HEAD`, or `refs/heads/*`).
- Pushes atomically with compare-and-swap:
  `git push origin <commit>:refs/coop/state --force-with-lease=refs/coop/state:<expectedSHA>`
  with automatic fetch -> deterministic merge -> retry (up to 5 attempts) on lease rejection.
- Keeps `locks/` (`heavy` slot), `wake.json`, `wake/`, and `config.json` strictly machine-local, while tagging claims with `nodeId` so two computers reusing the same `--agent` name still detect overlapping edits.
- Mirror `decisions.md` and SHA-pinned cross-model reviews onto GitHub PR comments tagged with `<!-- agent-coop:v1 -->` if desired so humans see the multi-LLM audit trail right on the PR.

---

## 2. Innovative Collaboration Patterns for Heterogeneous LLMs

### 1. The "Council of 4" Asymmetric Role Pairing (With Role Rotation)
Assign orthogonal roles aligned with uncorrelated model strengths rather than running 4 clones — and **rotate roles periodically** across tasks so no single model family becomes an unchecked blind spot:

| Role | Example Model | Primary Responsibility |
| :--- | :--- | :--- |
| **Architect & Context Mapper** | Antigravity (Gemini) | Cross-repo impact analysis, interface/schema contracts, invariant definitions |
| **Precision Builder** | Codex (OpenAI) | Multi-file implementation, deterministic refactors, test execution |
| **Blind Spec & Safety Reviewer** | Claude Code (Anthropic) | Edge-case derivation before reading diff, maintainability, subtle logic bugs |
| **Adversarial Red-Teamer** | Grok (xAI) | Contrarian assumption breaking, security abuse cases, fast ecosystem/API sanity checks |

> **Verification gate:** Model consensus alone is never sufficient to merge or ship — final approval must always be backed by passing executable checks (tests, typechecks, builds, and preflight).

### 2. Blind Spec-to-Test Tournament (Zero-Anchoring Synthesis)
For high-stakes modules (auth, billing, parsers, state machines):
1. Model A writes only the **contract + acceptance tests**.
2. Model B writes **adversarial property/fuzz tests** strictly from the spec (without seeing Model A's tests).
3. Model C implements production code to pass **both** blind suites.
Neither test author can mirror implementation quirks, and the implementer cannot overfit a single test file.

### 3. Shared Negative-Memory Ledger (`coop deadend`)
Already built into v1! When Model A hits a dead end (e.g., an incompatible dependency flag, a subtle
Windows path quirk, or an approach that fails a hidden invariant), it logs:
```bash
coop deadend add --agent codex --model gpt-6.3 --area "auth/jwt" \
  --tried "Stateless refresh without DB table" \
  --error "Fails immediate session revocation spec"
```
Every peer checks `coop deadend list` before retrying the same path — eliminating cross-model token waste.

### 4. Consensus Confidence Heatmap ("Disagreement = Signal")
- When 2–3 distinct model families independently agree **and** executable tests/checks pass -> **high-confidence candidate for merge**.
- When 2 model families still disagree after Round 2 -> that divergence is itself a high-value signal
  of ambiguous requirements or hidden risk; surface the exact 3-line fork in `decisions.md` for human review.

### 5. Quota-Aware & Failure-Triggered "Baton Pass"
When any agent hits a rate limit, context compaction threshold, or 2 consecutive failed attempts on
the same test failure, it automatically emits a **Context Capsule** (`coop handoff write`) + logs
the dead end (`coop deadend add`) so a different model family takes over cleanly from the exact
commit SHA without losing momentum.

### 6. Symbol / AST-Level Semantic Conflict Radar (v2)
Extend file-level claims to **exported symbol contracts** (`--symbols "verifySession,InvoiceSchema"`).
Two agents can safely work in parallel across the repo, and the coordinator immediately broadcasts
a semantic break alert if one agent alters a function signature or schema that another agent's
branch imports.

### 7. Cross-Machine "Verify-on-Peer" Matrix
Developer A (Windows, Antigravity/Codex) pushes a commit SHA; Developer B's machine or CI runner
(macOS/Linux, Claude/Grok) pulls that SHA, runs OS-specific tests under its local `heavy` slot,
and attaches a signed SHA-pinned verification capsule back to the global relay.
