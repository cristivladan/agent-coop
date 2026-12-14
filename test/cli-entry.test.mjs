import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('the merged CLI exposes the shared transaction lock once and imports without running a command', () => {
  const script = fileURLToPath(new URL('../skills/agent-coop/scripts/coop.mjs', import.meta.url));
  const result = spawnSync(process.execPath, ['--input-type=module','-e',
    "import {pathToFileURL} from 'node:url'; const mod = await import(pathToFileURL(process.argv[2])); console.log(typeof mod.withTxnLock);",
    'probe', script], { encoding:'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'function');
});
