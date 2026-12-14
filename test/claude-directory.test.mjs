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

test('the Claude community submission contains only its instructions, icon and manifest', () => {
  assert.deepEqual(list(subfolder).sort(), ['.claude-plugin/icon.png', manifest, skill]);
  const text = read(subfolder, skill);
  assert.match(text, /^---\r?\nname: agent-coop\r?\ndescription: [^\r\n]+\r?\n---/);
  const pkg = JSON.parse(read(subfolder, manifest));
  assert.deepEqual(Object.keys(pkg).sort(), ['author', 'description', 'icon', 'name', 'version']);
  assert.equal(pkg.icon, './.claude-plugin/icon.png');
  const icon = readFileSync(join(subfolder, pkg.icon));
  assert.equal(icon.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const width = icon.readUInt32BE(16);
  assert.equal(width, icon.readUInt32BE(20));
  assert.ok(width >= 512 && width <= 2048 && icon.length < 2_000_000);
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
