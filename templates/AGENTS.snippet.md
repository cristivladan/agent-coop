## Multi-LLM Collaboration (`agent-coop`)

If `<git-common-dir>/agent-coop/` exists (or another agent such as Antigravity/Gemini, Codex/ChatGPT, Claude Code, or Grok/xAI is active on this repo):

- Follow the `agent-coop` skill (`.agents/skills/agent-coop/SKILL.md`).
- Use an isolated `git worktree` per agent — never share a working checkout.
- Claim files/directories with `coop claim --agent <name> --branch <branch> --files <paths>` before editing, and release when done.
- Serialize heavy builds, typechecks, and test suites through `coop run --agent <name> --slot heavy -- <command>`.
- Run `coop preflight` before pushing or opening a PR.
- Log substantive disagreements via `coop debate` (max 2 rounds, deterministic tie-breaker, auto-rendered to `decisions.md`); never loop on `RESOLVED` topics without new executable evidence.
