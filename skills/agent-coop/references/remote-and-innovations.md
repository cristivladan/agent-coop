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

### Option A (Recommended): Cloudflare Workers + Durable Object + Remote MCP

One tiny Cloudflare Worker with **one SQLite-backed Durable Object per repository (`repoId`)**:

- **True strong consistency worldwide:** Durable Objects execute single-threaded per repo —
  file claims, lease renewals, and `max_rounds = 2` debate transitions are 100% atomic with zero
  distributed lock bugs.
- **Real-time WebSocket push (Hibernation API):** No polling loops. When Codex on Laptop A pushes
  a commit or opens a debate, Antigravity/Claude/Grok on Laptop B wakes up in <50ms.
- **Native Remote MCP endpoint (`/mcp`):** Desktop and web clients *without shell access*
  (ChatGPT Desktop, Claude Desktop, Grok MCP clients) connect directly via Streamable HTTP +
  repo-scoped Bearer token.
- **Zero source-code exposure:** The relay stores only coordination metadata (normalized file
  paths, branch names, commit SHAs, short debate summaries, dead-end notes) — never your codebase.
  Optional client-side E2E encryption protects payloads further.

### Option B (Zero Infrastructure): GitHub-Native Sync

For teams that want zero external hosting:
- Sync `.coop` global metadata (`claims/`, `handoffs/`, `dead-ends.jsonl`, `debates.jsonl`) to a
  hidden orphan Git ref (`refs/coop/state`) using optimistic compare-and-swap pushes
  (`git push origin <commit>:refs/coop/state --force-with-lease`).
- Mirror `decisions.md` and SHA-pinned cross-model reviews directly onto GitHub PR comments tagged
  with `<!-- agent-coop:v1 -->` so humans see the full multi-LLM audit trail right on the PR.

---

## 2. Innovative Collaboration Patterns for Heterogeneous LLMs

### 1. The "Council of 4" Asymmetric Role Pairing
Assign orthogonal roles aligned with uncorrelated model strengths rather than running 4 clones:

| Role | Example Model | Primary Responsibility |
| :--- | :--- | :--- |
| **Architect & Context Mapper** | Antigravity (Gemini) | Cross-repo impact analysis, interface/schema contracts, invariant definitions |
| **Precision Builder** | Codex (OpenAI) | Multi-file implementation, deterministic refactors, test execution |
| **Blind Spec & Safety Reviewer** | Claude Code (Anthropic) | Edge-case derivation before reading diff, maintainability, subtle logic bugs |
| **Adversarial Red-Teamer** | Grok (xAI) | Contrarian assumption breaking, security abuse cases, fast ecosystem/API sanity checks |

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
- When 2–3 distinct model families independently agree on a fix or review -> **high-confidence fast-track**.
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
