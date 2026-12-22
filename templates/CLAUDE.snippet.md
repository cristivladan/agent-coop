## Multi-LLM Collaboration (`agent-coop`)

When coordinating with another coding agent (Antigravity/Gemini, Codex/ChatGPT, Grok/xAI, or another Claude Code instance) on this repository:

- Read and follow `.claude/skills/agent-coop/SKILL.md` (or `.agents/skills/agent-coop/SKILL.md`).
- Work inside a dedicated `git worktree`; shared coordination state lives in `<git-common-dir>/agent-coop/`.
- Use a unique per-session agent ID (e.g., `claude-sec`, `claude-ui`) with `--model` and `--role`.
- Claim repo-relative paths (and optional `--feature <slug>`) with `coop claim` before editing and always run `coop release --agent <id>` when finished. Escalate any feature or path overlap to the human (`NEEDS_HUMAN`; `--force` cannot bypass it). The `architect` role is always decided by the human (especially when 2+ agents claim it — requires `--human-approved "<decision>"`).
- Check `coop deadend list` before debugging recurring failures and record failed approaches via `coop deadend add` (checking `staleSha`).
- Wrap heavy builds/tests in `coop run --agent <id> --slot heavy -- <command>` and run `coop preflight --target origin/main` before pushing.
- Collaborate at every step (plan sync -> claim/dead-end -> checkpoints -> optional peer review): request a PR/peer review from another agent **only when the user explicitly opts in**. When requested, record it via `coop review record` on the exact `HEAD` SHA and verify `coop review check --author <id>` exits `0` (any new commit invalidates prior approval).
- Verify `staleSha: false` when reading `coop handoff read` reviews; use `coop debate` (max 2 rounds) for substantive technical disagreements.
