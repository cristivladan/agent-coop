import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const readmePath = resolve(root, "README.md");
const diagramPath = resolve(root, "assets", "how-it-works.svg");

function findUnsafeBashPatterns(block) {
  const nonCommentLines = block
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
  const violations = [];
  if (/(?:^|[\s=])<[a-z0-9_|.-]+>/i.test(nonCommentLines)) {
    violations.push("unquoted-placeholder-redirection");
  }
  // `test ... "$(cmd)"` swallows cmd's exit code (e.g., failing `git status` with empty stdout passes `test -z`)
  if (/\btest\b[^\n]*\$\(/m.test(nonCommentLines)) {
    violations.push("command-substitution-inside-test");
  }
  return violations;
}

function findUnsafeSvgPatterns(svg) {
  const violations = [];
  if (/<script\b/i.test(svg)) {
    violations.push("script-tag");
  }
  if (/<foreignObject\b/i.test(svg)) {
    violations.push("foreign-object");
  }
  if (/\bon[a-z]+\s*=/i.test(svg)) {
    violations.push("inline-event-handler");
  }
  if (/\bjavascript\s*:/i.test(svg)) {
    violations.push("javascript-uri");
  }
  if (/<!ENTITY\b/i.test(svg)) {
    violations.push("xml-entity");
  }
  // Reject any href / xlink:href / src attribute that does not target an internal #fragment
  if (/\b(?:xlink:href|href|src)\s*=\s*(?:"\s*(?!#)|'\s*(?!#)|(?![#"'\s]))/i.test(svg)) {
    violations.push("external-attribute-reference");
  }
  // Reject CSS external resource loads (@import or any url(...) not targeting an internal #fragment)
  if (/@import\b/i.test(svg)) {
    violations.push("css-import");
  }
  if (/\burl\(\s*(?:"\s*(?!#)|'\s*(?!#)|(?![#"'\s]))/i.test(svg)) {
    violations.push("css-external-url");
  }
  return violations;
}

test("README explains how agent-coop works with an embedded visual diagram and valid local links", () => {
  const readme = readFileSync(readmePath, "utf8");

  // Embeds the architecture visual diagram
  assert.match(readme, /src="assets\/how-it-works\.svg"/);
  assert.ok(existsSync(diagramPath), "assets/how-it-works.svg must exist");

  // Covers friendly explanation, Architect role, cross-agent peer review, dispute arbitration, and quick start
  assert.match(readme, /## Why agent-coop\?/);
  assert.match(readme, /## How it works/);
  assert.match(readme, /Architect/i);
  assert.match(readme, /Agent-to-agent peer review/i);
  assert.match(readme, /Dispute resolution/i);
  assert.match(readme, /--human-approved/);
  assert.match(readme, /## Quick Start/);
  assert.match(readme, /coop\.mjs/);
  assert.match(readme, /coop-status\.mjs/);
  assert.match(readme, /coop-wake\.mjs/);

  // Every relative image src in README.md resolves to a file in the repository
  for (const [, src] of readme.matchAll(/<img\b[^>]*\bsrc="([^"]+)"/g)) {
    if (/^https?:\/\//i.test(src)) continue;
    const clean = src.split("#")[0].split("?")[0];
    assert.ok(existsSync(resolve(root, clean)), `Missing image referenced in README.md: ${src}`);
  }

  // Every relative Markdown link in README.md resolves to a file or directory in the repository
  for (const [, target] of readme.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^(?:https?:|mailto:|#)/i.test(target)) continue;
    const clean = target.split("#")[0].split("?")[0];
    if (!clean) continue;
    assert.ok(existsSync(resolve(root, clean)), `Broken relative link in README.md: ${target}`);
  }
});

test("README Quick Start separates author and independent reviewer steps and pins review commands to PR HEAD SHA", () => {
  const readme = readFileSync(readmePath, "utf8");
  const codeBlocks = [...readme.matchAll(/```(?:bash|sh)\r?\n([\s\S]*?)```/g)].map((m) => m[1]);

  // Guard against copy-pasteable author blocks that unconditionally record a peer's approval,
  // unquoted <placeholder> shell redirections, command substitutions inside `test`, and hardcoded clone paths
  for (const block of codeBlocks) {
    assert.ok(
      !(block.includes("claim ") && block.includes("review record")),
      "Author workflow snippet must not include peer 'review record' in the same code block",
    );
    assert.deepEqual(
      findUnsafeBashPatterns(block),
      [],
      `Unsafe shell pattern found in README bash snippet:\n${block}`,
    );
    if (block.includes("scripts/coop")) {
      assert.match(block, /^\s*COOP_ROOT="\$\{COOP_ROOT:-/m, "CLI snippets must honor configurable COOP_ROOT");
      assert.doesNotMatch(
        block,
        /\$HOME\/agent-coop\/skills\/agent-coop\/scripts\//,
        "CLI snippets must use $COOP_ROOT rather than hardcoding the separate git clone path",
      );
    }
  }

  // Author pre-edit block must claim scope BEFORE editing/committing
  const claimBlock = codeBlocks.find((b) => b.includes("claim ") && b.includes("init --team"));
  assert.ok(claimBlock, "README must have a dedicated pre-edit block for init --team and claim");
  assert.match(
    claimBlock,
    /BRANCH=\$\(git branch --show-current\)\s*&&[\s\S]*test "\$BRANCH" = "feat\/parser"\s*&&[\s\S]*init --team\s*&&[\s\S]*claim\b/,
  );
  assert.ok(
    !claimBlock.includes("git push") && !claimBlock.includes("handoff write"),
    "Claim block must stay separate from post-commit push/handoff so scope is claimed before editing",
  );
  assert.match(readme, /before editing[\s\S]*claim scope BEFORE editing/i);

  // Author post-commit block must verify clean branch fail-closed (capturing STATUS before test -z),
  // chain tests/preflight/push/Draft PR creation/PR SHA verification/handoff/release
  const authorHandoffBlock = codeBlocks.find(
    (b) => b.includes("handoff write") && b.includes("--mode review") && b.includes("--sha"),
  );
  assert.ok(authorHandoffBlock, "README must show author requesting review with 'handoff write --mode review --sha'");
  assert.doesNotMatch(
    authorHandoffBlock,
    /git push(?:\s+-u)?\s+origin feat\/parser\b/,
    "Author snippet must push the resolved REVIEW_SHA explicitly rather than a branch name that could differ from HEAD",
  );
  assert.match(authorHandoffBlock, /^\s*coop="\$COOP_ROOT\/scripts\/coop\.mjs"/m);
  assert.match(
    authorHandoffBlock,
    /BRANCH=\$\(git branch --show-current\)\s*&&[\s\S]*test "\$BRANCH" = "feat\/parser"\s*&&[\s\S]*STATUS=\$\(git status --porcelain\)\s*&&[\s\S]*test -z "\$STATUS"\s*&&[\s\S]*run\b[\s\S]*--slot heavy[\s\S]*&&[\s\S]*preflight\b[\s\S]*&&[\s\S]*REVIEW_SHA=\$\(git rev-parse --verify HEAD\)\s*&&[\s\S]*git push origin "\$REVIEW_SHA:refs\/heads\/feat\/parser"\s*&&[\s\S]*gh pr create --draft[\s\S]*&&[\s\S]*PR_NUM=\$\(gh pr view "\$PR_URL" --json number --jq \.number\)\s*&&[\s\S]*PR_META=\$\(gh pr view "\$PR_NUM" --json isDraft,headRefOid[\s\S]*&&[\s\S]*test "\$PR_META" = "true:\$REVIEW_SHA"\s*&&[\s\S]*handoff write[\s\S]*--sha "\$REVIEW_SHA"[\s\S]*&&[\s\S]*release\b/,
  );

  // Independent reviewer blocks must separate handoff read/inspection from review record, initialize $coop via $COOP_ROOT, use quoted VERDICT, and pin --sha
  const reviewerReadBlock = codeBlocks.find((b) => b.includes("handoff read"));
  assert.ok(reviewerReadBlock, "README must include a reviewer 'handoff read' snippet");
  assert.match(reviewerReadBlock, /^\s*coop="\$COOP_ROOT\/scripts\/coop\.mjs"/m);
  assert.ok(!reviewerReadBlock.includes("review record"), "Reviewer handoff read should be separate from recording the verdict");

  const reviewerRecordBlock = codeBlocks.find((b) => b.includes("review record"));
  assert.ok(reviewerRecordBlock, "README must include a separate independent reviewer verdict snippet");
  assert.match(reviewerRecordBlock, /^\s*coop="\$COOP_ROOT\/scripts\/coop\.mjs"/m);
  assert.match(reviewerRecordBlock, /VERDICT="request-changes"/);
  assert.match(reviewerRecordBlock, /review record[\s\S]*--sha\s+"\$REVIEW_SHA"[\s\S]*--verdict\s+"\$VERDICT"/);
  assert.doesNotMatch(reviewerRecordBlock, /--verdict\s+"?approve"?(?:\s|$)/);
  assert.match(readme, /Independent reviewer session[\s\S]*never run by the author/i);

  // Author gate check block must initialize $coop, capture PR_STATE fail-closed, query live headRefOid, and chain review check with &&
  const checkBlock = codeBlocks.find((b) => b.includes("review check"));
  assert.ok(checkBlock, "README must include an author 'review check' snippet");
  assert.match(checkBlock, /^\s*coop="\$COOP_ROOT\/scripts\/coop\.mjs"/m);
  assert.match(
    checkBlock,
    /PR_STATE=\$\(gh pr view "\$PR_NUM" --json state --jq \.state\)\s*&&[\s\S]*test "\$PR_STATE" = "OPEN"\s*&&[\s\S]*PR_HEAD_SHA=\$\(gh pr view "\$PR_NUM" --json headRefOid --jq \.headRefOid\)\s*&&[\s\S]*test -n "\$PR_HEAD_SHA"\s*&&[\s\S]*review check\b[^\n]*--sha\s+"\$PR_HEAD_SHA"/,
  );
});

test("Bash snippet guard rejects command substitution inside test (swallowing exit code on empty stdout)", () => {
  assert.ok(
    findUnsafeBashPatterns(`test -z "$(git status --porcelain)" && echo pushed`).includes(
      "command-substitution-inside-test",
    ),
  );
  assert.ok(
    findUnsafeBashPatterns(`test "$(git branch --show-current)" = "feat/parser"`).includes(
      "command-substitution-inside-test",
    ),
  );
  assert.ok(
    findUnsafeBashPatterns(`node "$coop" review record --verdict <approve|request-changes>`).includes(
      "unquoted-placeholder-redirection",
    ),
  );
  assert.deepEqual(
    findUnsafeBashPatterns(`STATUS=$(git status --porcelain) && test -z "$STATUS"`),
    [],
  );
});

test("assets/how-it-works.svg is self-contained, accessible, and documents key workflow pillars", () => {
  const svg = readFileSync(diagramPath, "utf8");

  assert.match(svg, /^<svg\b[^>]*\bxmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(svg, /\bviewBox="0 0 \d+ \d+"/);
  assert.match(svg, /\brole="img"/);
  assert.match(svg, /\baria-label="[^"]+"/);
  assert.match(svg, /<\/svg>\s*$/);

  assert.deepEqual(findUnsafeSvgPatterns(svg), []);

  // Key workflow concepts are present in the diagram: Architect, agents, board, peer review, and human dispute arbitration
  for (const label of [
    "How agent-coop Works",
    "Architect Agent",
    "OpenAI Codex",
    "Antigravity",
    "Claude / Grok",
    ".git/agent-coop/",
    "Heavy Test Slot",
    "Instant Wake",
    "Live Dashboard",
    "Agent-to-Agent Review",
    "You Approve &amp; Merge",
    "Dispute Resolution &amp; Human Intervention",
    "Two Different Opinions",
    "NEEDS_HUMAN",
    "--human-approved",
  ]) {
    assert.ok(svg.includes(label), `Expected diagram label missing: ${label}`);
  }
});

test("SVG self-containment check rejects single-quoted external refs, CSS external loads, and scripts", () => {
  assert.ok(findUnsafeSvgPatterns(`<svg><script>alert(1)</script></svg>`).includes("script-tag"));
  assert.ok(findUnsafeSvgPatterns(`<svg><image href='https://cdn.example/x.png'/></svg>`).includes("external-attribute-reference"));
  assert.ok(findUnsafeSvgPatterns(`<svg><use xlink:href='//cdn.example/s.svg#id'/></svg>`).includes("external-attribute-reference"));
  assert.ok(findUnsafeSvgPatterns(`<svg><image href=https://cdn.example/x.png /></svg>`).includes("external-attribute-reference"));
  assert.ok(findUnsafeSvgPatterns(`<svg><style>@import url('https://fonts.example/f.css');</style></svg>`).includes("css-import"));
  assert.ok(findUnsafeSvgPatterns(`<svg><rect style="fill: url('https://cdn.example/p.png')"/></svg>`).includes("css-external-url"));
  assert.ok(findUnsafeSvgPatterns(`<svg><rect style="fill: url(http://cdn.example/p.png)"/></svg>`).includes("css-external-url"));
  assert.ok(findUnsafeSvgPatterns(`<svg><rect style="fill: url(relative/bg.png)"/></svg>`).includes("css-external-url"));
  assert.ok(findUnsafeSvgPatterns(`<svg><image href='relative/img.png'/></svg>`).includes("external-attribute-reference"));
  assert.ok(findUnsafeSvgPatterns(`<svg><rect onload="evil()"/></svg>`).includes("inline-event-handler"));
  assert.ok(findUnsafeSvgPatterns(`<svg><foreignObject><div/></foreignObject></svg>`).includes("foreign-object"));
  assert.ok(findUnsafeSvgPatterns(`<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg/>`).includes("xml-entity"));

  // Safe local fragment refs and XML namespace declarations remain allowed
  assert.deepEqual(
    findUnsafeSvgPatterns(`<svg xmlns="http://www.w3.org/2000/svg"><use href="#icon"/><rect fill="url(#bg)"/></svg>`),
    [],
  );
});
