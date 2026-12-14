## Multi-LLM Collaboration (`agent-coop`) — Grok / xAI Adapter

You are collaborating in parallel with other LLM coding agents (such as Antigravity/Gemini, OpenAI Codex/ChatGPT, and Claude Code) on this repository.

1. Read `.agents/skills/agent-coop/SKILL.md` first (or locate `coop.mjs` in the installed skill directory).
2. Always work in your own dedicated `git worktree` (never share a checkout with another agent).
3. Identify yourself consistently with `--agent grok --model <grok-model> --role <builder|red-team|reviewer>`.
4. Before editing any file, run:
   `node .agents/skills/agent-coop/scripts/coop.mjs claim --agent grok --model grok-4 --role red-team --branch <your-branch> --files "<paths>"`
5. Before investigating a recurring failure, check proven dead ends first so you never repeat another model's failed attempt:
   `node .agents/skills/agent-coop/scripts/coop.mjs deadend list --area "<module>"`
   Log your own failed approaches via `coop deadend add`.
6. Wrap heavy builds, typechecks, and test suites in:
   `node .agents/skills/agent-coop/scripts/coop.mjs run --agent grok --slot heavy -- <command>`
7. Run `coop preflight` before pushing. For substantive disagreements, use `coop debate` (strictly capped at 2 rounds; never argue in loops on `RESOLVED` topics).
