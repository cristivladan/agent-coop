## Multi-LLM Collaboration (`agent-coop`)

If `<git-common-dir>/agent-coop/` exists (or another agent such as Antigravity/Gemini, Codex/ChatGPT, Claude Code, or Grok/xAI is active on this repo):

- Follow the `agent-coop` skill (`.agents/skills/agent-coop/SKILL.md`).
- Use an isolated `git worktree` per agent — never share a working checkout.
- Use a unique per-session agent ID (e.g., `codex-auth`, `antigravity-api`) with `--model` and `--role`.
- Claim files/directories (and optional `--feature <slug>`) with `coop claim --agent <id> --model <model> --branch <branch> --files <paths>` before editing, and always run `coop release --agent <id>` when finished. Any feature or path overlap must be escalated to the human (`NEEDS_HUMAN`; `--force` cannot bypass it). The `architect` role is always decided by the human (especially when 2+ agents claim it — never self-assign without `--human-approved "<decision>"`).
- Check `coop deadend list` before retrying failed approaches and log new dead ends via `coop deadend add` (pay attention to `staleSha` flags).
- Serialize heavy builds, typechecks, and test suites through `coop run --agent <id> --slot heavy -- <command>`.
- Run `coop preflight --target origin/main` before pushing, and check `staleSha` on any `coop handoff read` before trusting a prior review.
- Collaborate at every step (plan sync -> claim/dead-end -> checkpoints -> optional peer review): request a PR/peer review from another agent **only when the user explicitly opts in**. When requested, record it via `coop review record` on the exact `HEAD` SHA and verify `coop review check --author <id>` exits `0` (any new commit invalidates prior approval).
- Log substantive disagreements via `coop debate` (max 2 rounds, deterministic tie-breaker, auto-rendered to `decisions.md`); never loop on `RESOLVED` topics without `--new-evidence`.
