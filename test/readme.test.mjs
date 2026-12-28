import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const readmePath = resolve(root, "README.md");
const diagramPath = resolve(root, "assets", "how-it-works.svg");

test("README explains how agent-coop works with an embedded visual diagram and valid local links", () => {
  const readme = readFileSync(readmePath, "utf8");

  // Embeds the architecture visual diagram
  assert.match(readme, /src="assets\/how-it-works\.svg"/);
  assert.ok(existsSync(diagramPath), "assets/how-it-works.svg must exist");

  // Covers friendly explanation, quick start, both editions, and core references
  assert.match(readme, /## Why agent-coop\?/);
  assert.match(readme, /## How it works in 5 simple steps/);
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

test("assets/how-it-works.svg is self-contained, accessible, and documents key workflow pillars", () => {
  const svg = readFileSync(diagramPath, "utf8");

  assert.match(svg, /^<svg\b[^>]*\bxmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(svg, /\bviewBox="0 0 \d+ \d+"/);
  assert.match(svg, /\brole="img"/);
  assert.match(svg, /\baria-label="[^"]+"/);
  assert.match(svg, /<\/svg>\s*$/);

  // Must remain safe, offline-friendly SVG with no scripts or external asset loads
  assert.doesNotMatch(svg, /<script\b/i);
  assert.doesNotMatch(svg, /\b(?:xlink:)?href="https?:/i);

  // Key workflow concepts are present in the diagram
  for (const label of [
    "How agent-coop Works",
    "Claude Code",
    "OpenAI Codex",
    "Antigravity",
    "Grok Build",
    ".git/agent-coop/",
    "Heavy Test Slot",
    "Instant Wake",
    "Live Dashboard",
    "You Stay in Control",
  ]) {
    assert.ok(svg.includes(label), `Expected diagram label missing: ${label}`);
  }
});
