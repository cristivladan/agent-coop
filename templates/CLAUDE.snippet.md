## Multi-LLM Collaboration (`agent-coop`)

When coordinating with another coding agent (Antigravity/Gemini, Codex/ChatGPT, Grok/xAI, or another Claude Code instance) on this repository:

- Read and follow `.claude/skills/agent-coop/SKILL.md` (or `.agents/skills/agent-coop/SKILL.md`).
- Work inside a dedicated `git worktree`; shared coordination state lives in `<git-common-dir>/agent-coop/`.
- Claim your repo-relative paths before editing (`coop claim`), wrap heavy builds/tests in `coop run --slot heavy`, and run `coop preflight` before pushing.
- Use `coop debate` (max 2 rounds) for substantive technical disagreements and record Context Capsules via `coop handoff` for cross-model reviews.
