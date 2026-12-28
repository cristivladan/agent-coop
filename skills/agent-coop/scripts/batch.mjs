// Local Git objects and immutable manifests. Nothing checks out, pushes or
// updates a user's branch. Fetch PR heads into named refs before planning.
import { createHash } from 'node:crypto';
import { readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const file = (dir, id) => join(dir, 'batches', id + '.json');
const anchor = id => 'refs/coop/batches/' + id;
const diagnostic = result => [result.error?.message, result.stderr, result.stdout].filter(Boolean).join('\n')
  || 'Git exited with status ' + result.status;
function read(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}

function repository({ runGit, CliError }, cwd) {
  function git(...args) {
    const r = runGit(args, cwd);
    if (r.status !== 0) throw new CliError('git ' + args[0] + ' failed: ' + diagnostic(r), 2);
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
  const inputs = refs.map(pin).sort((a, b) => a.sha < b.sha ? -1 : a.sha > b.sha ? 1 : 0);
  if (inputs.length < 2 || new Set([target, ...inputs].map(p => p.sha)).size !== inputs.length + 1) {
    throw new CliError('Select at least two distinct heads and a distinct base.', 64);
  }
  const id = digest([target.sha, ...inputs.map(p => p.sha)]);
  const manifest = file(stateDir, id);
  const batch = { id, agent, base: target, inputs, head: target.sha };
  function anchored() {
    const r = tools.runGit(['show-ref', '--verify', '--quiet', anchor(id)], cwd);
    if (r.status !== 0 && r.status !== 1) throw new CliError('Cannot check batch anchor. ' + diagnostic(r), 2);
    return r.status === 0;
  }
  function matches(old) {
    return old.agent === agent && JSON.stringify([old.base, old.inputs]) === JSON.stringify([target, inputs]);
  }
  function previous() {
    const old = read(manifest);
    if (!old) return null;
    if (old.id !== id || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(old.head)) {
      throw new CliError('Invalid batch manifest.', 2);
    }
    if (anchored()) return old;
    // An unanchored intent is not a reservation. Recover the exact object
    // for the original caller if available, otherwise rebuild after a crash.
    return matches(old) && tools.runGit(['cat-file', '-t', old.head], cwd).stdout === 'commit' ? old : null;
  }
  // Build outside the short board lock. Only the transaction winner publishes.
  const prior = previous();
  for (const { sha, ref } of prior ? [] : inputs) {
    const result = tools.runGit(['merge-tree', '--write-tree', batch.head, sha], cwd);
    if (result.status !== 0) {
      if (result.status !== 1 || result.error) {
        throw new CliError('git merge-tree failed for ' + ref + '. ' + diagnostic(result), 2);
      }
      withTxnLock(stateDir, (paths, cfg, fence) => {
        appendJsonLineAtomic(paths.escalationsLog, { id, agent, ts: new Date().toISOString(),
          status: 'NEEDS_HUMAN', kind: 'batch_conflict', base: target, inputs, ref });
        announce(paths, fence, agent, 'NEEDS_HUMAN batch ' + id + ' blocked on ' + ref);
      });
      throw new CliError('NEEDS_HUMAN: cannot combine ' + ref + '. ' + diagnostic(result), 2);
    }
    const tree = result.stdout.split(/\s/)[0];
    batch.head = git('commit-tree', tree, '-p', batch.head, '-p', sha, '-m', 'Integrate ' + ref + ' at ' + sha);
  }
  return withTxnLock(stateDir, (paths, cfg, fence) => {
    const old = previous();
    if (old && !matches(old)) {
      appendJsonLineAtomic(paths.escalationsLog, { id, agent, ts: new Date().toISOString(),
        status: 'NEEDS_HUMAN', kind: 'batch_owner_or_refs', owner: old.agent, base: target, inputs });
      announce(paths, fence, agent, 'NEEDS_HUMAN owner or refs differ for batch ' + id + ' owned by ' + old.agent);
      throw new CliError('NEEDS_HUMAN: this set already has an owner and pinned refs. See batch ' + id, 2);
    }
    if (prior && !old) throw new CliError('Batch manifest disappeared during planning.', 2);
    const candidate = old || batch;
    current(candidate);
    const exists = anchored();
    if (exists && (!old || pin(anchor(id)).sha !== candidate.head)) throw new CliError('Invalid batch anchor.', 2);
    // Persist the intent first. A retry can finish an interrupted create.
    // All refs passed check-ref-format. Verify the inputs and anchor in one
    // Git transaction so a concurrent fetch cannot publish a stale candidate.
    fence();
    if (!old) atomicWriteJson(manifest, candidate);
    const checks = [target, ...inputs].map(p => 'verify ' + p.ref + ' ' + p.sha);
    checks.push((exists ? 'verify ' : 'create ') + anchor(id) + ' ' + candidate.head);
    const transaction = tools.runGit(['update-ref', '--stdin'], cwd, checks.join('\n') + '\n');
    fence();
    if (transaction.status !== 0) {
      let cleanup = '';
      try {
        if (!exists && !anchored()) tools.retryFs(() => { fence(); unlinkSync(manifest); });
      } catch (error) {
        if (error.code !== 'ENOENT') cleanup = ' Cleanup failed: ' + error.message;
      }
      throw new CliError('Cannot pin batch. Check refs and retry. ' + diagnostic(transaction) + cleanup, 2);
    }
    if (!exists) announce(paths, fence, agent, 'Combined batch ' + id + ' HEAD ' + candidate.head + ' from ' + inputs.map(p => p.ref).join(', '));
    return candidate;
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
    if (pin(anchor(id)).sha !== batch.head) throw new CliError('Batch anchor lost.', 2);
  };
  validate();
  const key = digest([id, batch.head, command, context, process.platform, process.arch, process.version]);
  const receipt = file(stateDir, 'run-' + key);
  const record = (state, code) => withTxnLock(stateDir, (paths, cfg, fence) => {
    if (cfg.maxHeavySlots !== 1) throw new CliError('Batch runs require a single heavy slot.', 2);
    fence();
    if (!ownsSlot(paths)) throw new CliError('Heavy lease lost.', 2);
    const old = read(receipt);
    if (state === 'running' && old) {
      if (old.key !== key || old.head !== batch.head) throw new CliError('Invalid batch receipt.', 2);
      if (old.state === 'passed' && old.code === 0) return false;
      if (!retry) throw new CliError('Prior run failed or was interrupted. Inspect it before --retry.', 2);
    }
    atomicWriteJson(receipt, { id, agent, key, head: batch.head, state, code, at: new Date().toISOString() });
    announce(paths, fence, agent, 'Batch ' + id + ' ' + state + ' HEAD ' + batch.head + ' run ' + key);
    return true;
  });
  if (!record('running')) {
    process.stderr.write('[agent-coop] Reusing passed batch ' + key + '\n');
    return 0;
  }
  let code;
  try { code = await execute(); }
  catch (err) {
    record('failed', err.exitCode || 1);
    throw err;
  }
  // A failure remains a failure even if its diagnostics leave the tree dirty.
  if (code !== 0) {
    record('failed', code);
    return code;
  }
  try { validate(); }
  catch (err) {
    record('invalid', 2);
    throw err;
  }
  record('passed', 0);
  return 0;
}
