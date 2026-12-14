import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("the skill description meets the Codex validator character constraints", () => {
  const skill = readFileSync(new URL("../skills/agent-coop/SKILL.md", import.meta.url), "utf8");
  const header = skill.replaceAll("\r\n", "\n").split("\n---\n", 1)[0];
  const description = header.match(/^description:[^\n]*(?:\n[ \t]+[^\n]*)*/m)?.[0];
  assert.ok(description);
  assert.doesNotMatch(description.replace(/^description:[ \t]*[>|][-+]?[ \t]*\n/, ""), /[<>]/);
});
