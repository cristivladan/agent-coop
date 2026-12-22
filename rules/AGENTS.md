# Agent Coop Multi-LLM Coordination Rule

When working in a Git repository where `<git-common-dir>/agent-coop/` exists, or when the user indicates another LLM agent (such as Codex/ChatGPT, Claude Code, or Grok/xAI) is working in parallel on the same machine or repository:

1. Activate and follow the `agent-coop` skill before editing shared files, running heavy builds/tests, or pushing PR updates.
2. Always work in an isolated `git worktree` rather than sharing a checkout with another active agent.
3. Wrap heavy CPU/memory commands (builds, full test suites, typechecks, E2E) in `coop run --slot heavy`.
4. Claim target repo-relative paths (and optional `--feature <slug>`) with `coop claim` before editing and release them when finished. **Mandatory human escalation:** any feature or path overlap must be escalated to the human (`NEEDS_HUMAN`, logged in `escalations.jsonl`) — `--force` cannot bypass it. **Architect role:** the architect is **always** decided by the human; if 1 or more agents claim `--role architect` without `--human-approved "<decision>"` (especially if 2+ agents claim it), stop and ask the human.
5. Record substantive cross-agent disagreements through `coop debate` (strictly capped at 2 rounds) and never reopen a `RESOLVED` topic without new executable evidence.
6. Collaborate step by step with your peer (plan/contract sync -> claim & dead-end check -> checkpoints -> optional SHA-pinned peer review). **General rule:** request a PR/peer review from another agent **only when the user explicitly opts in** (never trigger or block on cross-agent PR reviews automatically without user direction). When the user requests a review, record it via `coop review record` on the exact `HEAD` SHA and verify `coop review check` exits `0`; any new commit invalidates prior approval and requires re-review.
