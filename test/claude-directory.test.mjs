import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const subfolder = join(root, 'plugins', 'agent-coop');
const manifest = '.claude-plugin/plugin.json';
const skill = 'skills/agent-coop/SKILL.md';
const read = (dir, path) => readFileSync(join(dir, path), 'utf8');

function list(dir, prefix = '') {
  return readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
    const path = prefix + entry.name;
    assert.ok(!entry.isSymbolicLink(), path);
    return entry.isDirectory() ? list(join(dir, entry.name), path + '/') : [path];
  });
}

test('the Claude community submission contains only instructions and its own manifest', () => {
  assert.deepEqual(list(subfolder).sort(), [manifest, skill]);
  const text = read(subfolder, skill);
  assert.match(text, /^---\r?\nname: agent-coop\r?\ndescription: [^\r\n]+\r?\n---/);
  const pkg = JSON.parse(read(subfolder, manifest));
  assert.deepEqual(Object.keys(pkg).sort(), ['author', 'description', 'name', 'version']);
  assert.equal(pkg.name, 'agent-coop');
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  for (const body of [text, read(subfolder, manifest)]) {
    assert.doesNotMatch(body, /\x00|^#!|\$[A-Z_]|process\.env|\.mjs\b|\b(?:npx|npm|node)\s|api[_-]?key/im);
    assert.ok(Buffer.byteLength(body) < 250 * 1024);
  }
});

test('both Claude manifests identify the publisher', () => {
  for (const dir of [root, subfolder]) {
    const pkg = JSON.parse(read(dir, manifest));
    assert.equal(pkg.author?.name, 'cristivladan');
  }
});
