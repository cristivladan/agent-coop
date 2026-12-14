# Agent Coop Multi-LLM Coordination Rule

When working in a Git repository where `<git-common-dir>/agent-coop/` exists, or when the user indicates another LLM agent (such as Codex/ChatGPT, Claude Code, or Grok/xAI) is working in parallel on the same machine or repository:

1. Activate and follow the `agent-coop` skill before editing shared files, running heavy builds/tests, or pushing PR updates.
2. Always work in an isolated `git worktree` rather than sharing a checkout with another active agent.
3. Wrap heavy CPU/memory commands (builds, full test suites, typechecks, E2E) in `coop run --slot heavy`.
4. Claim target repo-relative paths with `coop claim` before editing and release them when finished.
5. Record substantive cross-agent disagreements through `coop debate` (strictly capped at 2 rounds) and never reopen a `RESOLVED` topic without new executable evidence.
