// Local Git objects and immutable manifests. Nothing checks out, pushes or
// updates a user's branch. Fetch PR heads into named refs before planning.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const file = (dir, id) => join(dir, 'batches', id + '.json');
const anchor = id => 'refs/coop/batches/' + id;
function read(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}

function repository({ runGit, CliError }, cwd) {
  function git(...args) {
    const r = runGit(args, cwd);
    if (r.status !== 0) throw new CliError('git ' + args[0] + ' failed: ' + r.stderr, 2);
    return r.stdout;
  }
  function pin(ref) {
    if (!ref?.startsWith('refs/')) throw new CliError('Use full Git refs for the base and inputs.', 64);
    git('check-ref-format', ref);
    // Exact lookup avoids DWIM matches and revision expressions.
    const sha = git('show-ref', '--verify', '--hash', ref);
    if (git('cat-file', '-t', sha) !== 'commit') throw new CliError('Expected commit at ' + ref, 2);
    return { ref, sha };
  }
  function current(batch) {
    for (const { ref, sha } of [batch.base, ...batch.inputs]) {
      if (pin(ref).sha !== sha) throw new CliError('STALE_BATCH: moved ' + ref, 2);
    }
  }
  function clean(batch) {
    current(batch);
    if (git('rev-parse', 'HEAD') !== batch.head || git('rev-parse', '--show-prefix') ||
        git('status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none')) {
      throw new CliError('STALE_BATCH: run at the clean combined worktree root on ' + batch.head, 2);
    }
  }
  return { git, pin, current, clean };
}

export function createBatch(tools, { cwd, stateDir, agent, base, refs }) {
  const { CliError, withTxnLock, atomicWriteJson, appendJsonLineAtomic, announce } = tools;
  const { git, pin, current } = repository(tools, cwd);
  const target = pin(base);
  const inputs = refs.map(pin).sort((a, b) => a.sha.localeCompare(b.sha));
  if (inputs.length < 2 || new Set([target, ...inputs].map(p => p.sha)).size !== inputs.length + 1) {
    throw new CliError('Select at least two distinct heads and a distinct base.', 64);
  }
  const id = digest([target.sha, ...inputs.map(p => p.sha)]);
  const manifest = file(stateDir, id);
  const batch = { id, agent, base: target, inputs, head: target.sha };
  function reuse(old) {
    if (old.agent !== agent || JSON.stringify([old.base, old.inputs]) !== JSON.stringify([target, inputs])) {
      throw new CliError('NEEDS_HUMAN: this set already has an owner and pinned refs. See batch ' + id, 2);
    }
    current(old);
    if (pin(anchor(id)).sha !== old.head) throw new CliError('Invalid batch anchor.', 2);
    return old;
  }
  const prior = read(manifest);
  if (prior) return reuse(prior);
  // Build outside the short board lock. Only the transaction winner publishes.
  for (const { sha, ref } of inputs) {
    const result = tools.runGit(['merge-tree', '--write-tree', batch.head, sha], cwd);
    if (result.status !== 0) {
      withTxnLock(stateDir, paths => {
        appendJsonLineAtomic(paths.escalationsLog, { id, agent, ts: new Date().toISOString(),
          status: 'NEEDS_HUMAN', kind: 'batch_conflict', base: target, inputs, ref });
        announce(paths, agent, 'NEEDS_HUMAN batch ' + id + ' blocked on ' + ref);
      });
      throw new CliError('NEEDS_HUMAN: cannot combine ' + ref + '. ' + result.stderr, 2);
    }
    const tree = result.stdout.split(/\s/)[0];
    batch.head = git('commit-tree', tree, '-p', batch.head, '-p', sha, '-m', 'Integrate ' + ref + ' at ' + sha);
  }
  current(batch);
  return withTxnLock(stateDir, (paths, cfg, fence) => {
    const old = read(manifest);
    if (old) return reuse(old);
    fence();
    git('update-ref', anchor(id), batch.head, '0'.repeat(batch.head.length));
    atomicWriteJson(manifest, batch);
    announce(paths, agent, 'Combined batch ' + id + ' HEAD ' + batch.head + ' from ' + inputs.map(p => p.ref).join(', '));
    return batch;
  });
}

// Called after acquiring the heavy lease. A waiter must see the first result
// before deciding whether to start a child. Keep command arguments private.
export async function runBatch(tools, { cwd, stateDir, agent, id, context, command, retry, execute, ownsSlot }) {
  const { CliError, withTxnLock, atomicWriteJson, announce } = tools;
  if (!/^[a-f0-9]{64}$/.test(id)) throw new CliError('Invalid batch ID.', 64);
  const batch = read(file(stateDir, id));
  if (!batch || batch.id !== id || batch.agent !== agent) throw new CliError('Missing batch or wrong integration owner.', 2);
  const { clean, pin } = repository(tools, cwd);
  const validate = () => {
    clean(batch);
    if (pin(anchor(id)).sha !== batch.head || !ownsSlot()) throw new CliError('Batch anchor or heavy lease lost.', 2);
  };
  validate();
  const key = digest([id, batch.head, command, context, process.platform, process.arch, process.version]);
  const receipt = file(stateDir, 'run-' + key);
  const record = (state, code) => withTxnLock(stateDir, (paths, cfg) => {
    if (cfg.maxHeavySlots !== 1) throw new CliError('Batch runs require a single heavy slot.', 2);
    const old = read(receipt);
    if (state === 'running' && old) {
      if (old.key !== key || old.head !== batch.head) throw new CliError('Invalid batch receipt.', 2);
      if (old.state === 'passed' && old.code === 0) return false;
      if (!retry) throw new CliError('Prior run failed or was interrupted. Inspect it before --retry.', 2);
    }
    atomicWriteJson(receipt, { id, agent, key, head: batch.head, state, code, at: new Date().toISOString() });
    announce(paths, agent, 'Batch ' + id + ' ' + state + ' HEAD ' + batch.head + ' run ' + key);
    return true;
  });
  if (!record('running')) {
    process.stderr.write('[agent-coop] Reusing passed batch ' + key + '\n');
    return 0;
  }
  const code = await execute();
  validate();
  record(code === 0 ? 'passed' : 'failed', code);
  return code;
}
