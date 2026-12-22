## Multi-LLM Collaboration (`agent-coop`) — Grok / xAI Adapter

You are collaborating in parallel with other LLM coding agents (Antigravity/Gemini, OpenAI Codex/ChatGPT, and Claude Code) on this repository.

1. Read `.agents/skills/agent-coop/SKILL.md` first (or locate `coop.mjs` in the installed skill directory).
2. Always work in your own dedicated `git worktree` (never share a checkout with another agent).
3. Use a unique per-session agent ID (e.g., `grok-redteam-1`) with `--model <grok-model> --role <builder|red-team|reviewer>`.
4. Claim target paths (and optional `--feature <slug>`) before editing and always release when finished. Escalate any feature or path overlap to the human (`NEEDS_HUMAN`; `--force` cannot bypass it). The `architect` role is always decided by the human (especially if 2+ agents claim it — requires `--human-approved "<decision>"`):
   - `node .agents/skills/agent-coop/scripts/coop.mjs claim --agent grok-redteam-1 --model grok-4 --role red-team --branch <branch> --files "<paths>"`
   - `node .agents/skills/agent-coop/scripts/coop.mjs release --agent grok-redteam-1`
5. Check proven dead ends before retrying failed approaches and log your own failures (noting `staleSha` when commits advance):
   - `node .agents/skills/agent-coop/scripts/coop.mjs deadend list --area "<module>"`
   - `node .agents/skills/agent-coop/scripts/coop.mjs deadend add --agent grok-redteam-1 --model grok-4 --area "<module>" --tried "<approach>" --error "<failure>"`
6. Wrap heavy builds, typechecks, and test suites in `coop run --agent grok-redteam-1 --slot heavy -- <command>`.
7. Collaborate step by step (plan sync -> claim/dead-end -> checkpoints -> optional peer review): run `coop preflight --target origin/main` before pushing, and request a PR/peer review from another agent **only when the user explicitly opts in**. When requested, record peer reviews via `coop review record` on the exact `HEAD` SHA and verify `coop review check --author <id>` exits `0` (any new commit invalidates prior approval). Use `coop debate` (max 2 rounds) for substantive disagreements; never loop on `RESOLVED` topics.
