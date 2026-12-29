import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  findClaimConflicts,
  isSyncedRelPath,
  mergeJsonl,
  mergeSnapshots,
  STATE_REF,
  syncState,
  writeLocalSyncedFiles,
} from '../skills/agent-coop/scripts/coop-sync.mjs';

const coopScript = join(import.meta.dirname, '../skills/agent-coop/scripts/coop.mjs');

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim();
}

function setupTwoMachines() {
  const root = mkdtempSync(join(tmpdir(), 'coop-sync-test-'));
  const bare = join(root, 'origin.git');
  const pcA = join(root, 'pc-a');
  const pcB = join(root, 'pc-b');

  git(root, 'init', '--bare', bare);
  git(root, 'clone', bare, pcA);
  git(pcA, 'config', 'user.name', 'Tester');
  git(pcA, 'config', 'user.email', 'tester@example.com');
  writeFileSync(join(pcA, 'README.md'), 'hello\n');
  git(pcA, 'add', 'README.md');
  git(pcA, 'commit', '-m', 'init');
  git(pcA, 'push', '-u', 'origin', 'HEAD:main');
  git(bare, 'symbolic-ref', 'HEAD', 'refs/heads/main');

  git(root, 'clone', bare, pcB);
  git(pcB, 'config', 'user.name', 'Tester');
  git(pcB, 'config', 'user.email', 'tester@example.com');

  return { root, bare, pcA, pcB };
}

function stateDirOf(repoDir) {
  const common = git(repoDir, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  return join(common, 'agent-coop');
}

function runCoop(cwd, args, env = {}) {
  try {
    const stdout = execFileSync(process.execPath, [coopScript, ...args], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return { status: err.status ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? err.message };
  }
}

test('isSyncedRelPath allows coordination metadata only and blocks machine-local files', () => {
  assert.equal(isSyncedRelPath('claims/win--codex.json'), true);
  assert.equal(isSyncedRelPath('handoffs/pr42.json'), true);
  assert.equal(isSyncedRelPath('reviews.jsonl'), true);
  assert.equal(isSyncedRelPath('councils/pricing/rev-1/proposal.md'), true);
  assert.equal(isSyncedRelPath('locks/heavy-slot-1.lock'), false);
  assert.equal(isSyncedRelPath('wake.json'), false);
  assert.equal(isSyncedRelPath('wake/ag.json'), false);
  assert.equal(isSyncedRelPath('config.json'), false);
  assert.equal(isSyncedRelPath('sync-state.json'), false);
  assert.equal(isSyncedRelPath('../secrets.json'), false);
  assert.equal(isSyncedRelPath('src/index.ts'), false);
});

test('mergeJsonl unions records deterministically and fails closed on corrupted JSONL', () => {
  const r1 = JSON.stringify({ reviewId: 'r1', ts: '2026-12-22T10:00:00Z', verdict: 'approve' });
  const r2 = JSON.stringify({ reviewId: 'r2', ts: '2026-12-22T10:01:00Z', verdict: 'request-changes' });
  const merged = mergeJsonl('reviews.jsonl', Buffer.from(`${r1}\n`), Buffer.from(`${r1}\n${r2}\n`)).toString('utf8');
  const rows = merged.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((r) => r.reviewId), ['r1', 'r2']);
  assert.throws(() => mergeJsonl('reviews.jsonl', Buffer.from('{bad\n'), null), /Corrupted JSONL/);
});

test('two computers sync claims, handoffs, and reviews via refs/coop/state without touching working trees or leaking local locks', () => {
  const env = setupTwoMachines();
  try {
    const headA = git(env.pcA, 'rev-parse', 'HEAD');
    const headB = git(env.pcB, 'rev-parse', 'HEAD');
    const stateA = stateDirOf(env.pcA);
    const stateB = stateDirOf(env.pcB);

    // Initialize local-only files that MUST never leave Machine A.
    mkdirSync(join(stateA, 'locks'), { recursive: true });
    mkdirSync(join(stateA, 'wake'), { recursive: true });
    writeFileSync(join(stateA, 'locks', 'heavy-slot-1.lock'), JSON.stringify({ agent: 'codex', secret: 'local' }));
    writeFileSync(join(stateA, 'wake.json'), JSON.stringify({ targets: [{ name: 'c', thread: 'private-thread' }] }));
    writeFileSync(join(stateA, 'wake', 'c.json'), JSON.stringify({ tries: 1 }));
    writeFileSync(join(stateA, 'config.json'), JSON.stringify({ maxHeavySlots: 1 }));

    // Machine A claims src/auth as codex, writes a handoff, and syncs.
    assert.equal(runCoop(env.pcA, ['claim', '--agent', 'codex', '--branch', 'feat/auth', '--files', 'src/auth'], { AGENT_COOP_NODE: 'win-laptop' }).status, 0);
    assert.equal(runCoop(env.pcA, ['handoff', 'write', '--id', 'h1', '--from', 'codex', '--to', 'claude', '--goal', 'Review auth'], { AGENT_COOP_NODE: 'win-laptop' }).status, 0);

    const pushA = syncState({ cwd: env.pcA, stateDir: stateA, remote: 'origin', nodeId: 'win-laptop' });
    assert.equal(pushA.pushed, true);
    assert.ok(pushA.remoteSha);

    // Remote ref contains metadata only; zero branches added on origin; working tree clean.
    const remoteTree = git(env.bare, 'ls-tree', '-r', '--name-only', STATE_REF).split('\n').filter(Boolean);
    assert.ok(remoteTree.includes('claims/win-laptop--codex.json'));
    assert.ok(remoteTree.includes('handoffs/h1.json'));
    assert.ok(remoteTree.includes('nodes/win-laptop.json'));
    assert.ok(!remoteTree.some((p) => p.startsWith('locks/') || p.startsWith('wake') || p === 'config.json'));
    assert.equal(git(env.bare, 'for-each-ref', '--format=%(refname)', 'refs/heads/'), 'refs/heads/main');
    assert.equal(git(env.pcA, 'status', '--porcelain'), '');
    assert.equal(git(env.pcA, 'rev-parse', 'HEAD'), headA);

    // Machine B syncs, sees A's handoff & claim, and is blocked even if reusing --agent codex!
    const pullB = syncState({ cwd: env.pcB, stateDir: stateB, remote: 'origin', nodeId: 'mac-mini' });
    assert.equal(pullB.pushed, true); // pushes mac-mini heartbeat
    assert.equal(existsSync(join(stateB, 'handoffs', 'h1.json')), true);
    assert.equal(existsSync(join(stateB, 'claims', 'win-laptop--codex.json')), true);
    assert.equal(existsSync(join(stateB, 'locks', 'heavy-slot-1.lock')), false);
    assert.equal(existsSync(join(stateB, 'wake.json')), false);

    const blocked = runCoop(env.pcB, ['claim', '--agent', 'codex', '--branch', 'feat/login', '--files', 'src/auth/login.ts'], { AGENT_COOP_NODE: 'mac-mini' });
    assert.equal(blocked.status, 2);
    assert.match(blocked.stdout + blocked.stderr, /win-laptop\/codex/);

    // Machine B claims a disjoint path, writes a blocking review, and Machine A receives it after sync.
    assert.equal(runCoop(env.pcB, ['claim', '--agent', 'codex', '--branch', 'feat/ui', '--files', 'src/ui'], { AGENT_COOP_NODE: 'mac-mini' }).status, 0);
    assert.equal(runCoop(env.pcB, ['review', 'record', '--agent', 'claude', '--author', 'codex', '--verdict', 'request-changes', '--summary', 'Add edge test'], { AGENT_COOP_NODE: 'mac-mini' }).status, 0);
    syncState({ cwd: env.pcB, stateDir: stateB, remote: 'origin', nodeId: 'mac-mini' });

    // Machine A also records a separate approve review before pulling B's update (concurrent merge!).
    const rA = JSON.stringify({ schemaVersion: 1, reviewId: 'rev-a', ts: '2026-12-22T12:00:00Z', commitSha: headA, author: 'codex', reviewer: 'grok', verdict: 'approve', summary: 'looks good' });
    writeFileSync(join(stateA, 'reviews.jsonl'), `${rA}\n`);
    const resA = syncState({ cwd: env.pcA, stateDir: stateA, remote: 'origin', nodeId: 'win-laptop' });
    assert.equal(resA.pushed, true);
    const reviewsOnA = readFileSync(join(stateA, 'reviews.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(reviewsOnA.some((r) => r.verdict === 'request-changes'));
    assert.ok(reviewsOnA.some((r) => r.reviewId === 'rev-a'));

    // Release propagation: A releases its claim -> sync -> B no longer holds A's claim.
    assert.equal(runCoop(env.pcA, ['release', '--agent', 'codex'], { AGENT_COOP_NODE: 'win-laptop' }).status, 0);
    syncState({ cwd: env.pcA, stateDir: stateA, remote: 'origin', nodeId: 'win-laptop' });
    assert.ok(!git(env.bare, 'ls-tree', '-r', '--name-only', STATE_REF).includes('claims/win-laptop--codex.json'));
    syncState({ cwd: env.pcB, stateDir: stateB, remote: 'origin', nodeId: 'mac-mini' });
    assert.equal(existsSync(join(stateB, 'claims', 'win-laptop--codex.json')), false);

    // Working tree on B untouched too; coop sync status CLI reports both nodes.
    assert.equal(git(env.pcB, 'status', '--porcelain'), '');
    assert.equal(git(env.pcB, 'rev-parse', 'HEAD'), headB);
    const statusRes = runCoop(env.pcB, ['sync', 'status', '--json'], { AGENT_COOP_NODE: 'mac-mini' });
    assert.equal(statusRes.status, 0);
    const status = JSON.parse(statusRes.stdout);
    assert.deepEqual(status.nodes.map((n) => n.nodeId), ['mac-mini', 'win-laptop']);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test('regression: synced files larger than 1 MiB (default execFileSync maxBuffer) still pull', () => {
  const env = setupTwoMachines();
  try {
    const stateA = stateDirOf(env.pcA);
    const stateB = stateDirOf(env.pcB);
    mkdirSync(stateA, { recursive: true });
    // ~1.5 MiB of valid JSONL, like a long-lived events.jsonl.
    const pad = 'x'.repeat(200);
    const lines = [];
    for (let i = 0; i < 7000; i++) lines.push(JSON.stringify({ id: `e${i}`, ts: `2026-12-23T00:00:${String(i % 60).padStart(2, '0')}Z`, pad }));
    const big = `${lines.join('\n')}\n`;
    assert.ok(Buffer.byteLength(big) > 1024 * 1024);
    writeFileSync(join(stateA, 'events.jsonl'), big);
    const pushA = syncState({ cwd: env.pcA, stateDir: stateA, remote: 'origin', nodeId: 'win-laptop' });
    assert.equal(pushA.pushed, true);
    // Before the fix this threw: "git cat-file blob <sha> failed" (ENOBUFS).
    syncState({ cwd: env.pcB, stateDir: stateB, remote: 'origin', nodeId: 'mac-mini' });
    const pulled = readFileSync(join(stateB, 'events.jsonl'), 'utf8').trim().split('\n');
    assert.equal(pulled.length, 7000);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test('mergeSnapshots respects owner authority for released claims and detects cross-node conflicts', () => {
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const claimA = Buffer.from(JSON.stringify({ agent: 'codex', nodeId: 'win', paths: ['src/auth'], expiresAt: future }));
  const claimB = Buffer.from(JSON.stringify({ agent: 'codex', nodeId: 'mac', paths: ['src/auth/login.ts'], expiresAt: future }));
  const local = new Map();
  const remote = new Map([['claims/win--codex.json', claimA], ['claims/mac--codex.json', claimB]]);

  // From win's perspective, win released its own claim -> removed, while mac's remote claim stays.
  const winMerged = mergeSnapshots({ localFiles: local, remoteFiles: remote, myNodeId: 'win' });
  assert.equal(winMerged.has('claims/win--codex.json'), false);
  assert.equal(winMerged.has('claims/mac--codex.json'), true);

  // If mac's claim disappeared from remote, win drops its stale local copy too.
  const remoteReleased = mergeSnapshots({
    localFiles: new Map([['claims/mac--codex.json', claimB]]),
    remoteFiles: new Map(),
    myNodeId: 'win',
  });
  assert.equal(remoteReleased.has('claims/mac--codex.json'), false);

  // Conflict detector catches path overlap, feature overlap, and architect role collisions across distinct nodes.
  const conflicts = findClaimConflicts(new Map([['claims/win--codex.json', claimA], ['claims/mac--codex.json', claimB]]));
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].type, 'path_overlap');
  assert.equal(conflicts[0].needsHuman, true);
  assert.equal(conflicts[0].ownerA, 'win/codex');
  assert.equal(conflicts[0].ownerB, 'mac/codex');

  const featA = Buffer.from(JSON.stringify({ agent: 'codex', nodeId: 'win', role: 'architect', feature: 'billing', paths: ['src/a.ts'], expiresAt: future }));
  const featB = Buffer.from(JSON.stringify({ agent: 'claude', nodeId: 'mac', role: 'architect', feature: 'billing', paths: ['src/b.ts'], expiresAt: future }));
  const govConflicts = findClaimConflicts(new Map([['claims/win--codex.json', featA], ['claims/mac--claude.json', featB]]));
  assert.ok(govConflicts.some((c) => c.type === 'architect_conflict' && c.needsHuman === true));
  assert.ok(govConflicts.some((c) => c.type === 'feature_overlap' && c.feature === 'billing' && c.needsHuman === true));
  assert.equal(isSyncedRelPath('escalations.jsonl'), true);
  assert.equal(isSyncedRelPath('handoffs/h-large.md'), true);
  assert.equal(isSyncedRelPath('reviews/rev-123.md'), true);
  assert.equal(isSyncedRelPath('messages/msg-123.md'), true);
  assert.equal(isSyncedRelPath('reviews/../secret.md'), false);
  assert.equal(isSyncedRelPath('wake/reviews/audit.sessions.json'), false);
});

test('regression: coop-sync transfers markdown artifacts across nodes and fails closed on symlinks escaping stateDir', () => {
  const env = setupTwoMachines();
  try {
    const stateA = stateDirOf(env.pcA);
    const stateB = stateDirOf(env.pcB);
    const headA = git(env.pcA, 'rev-parse', 'HEAD');

    // 1. Real markdown artifacts (review report, handoff body, mailbox body) sync cleanly to Machine B.
    const bigReview = 'SYNC_REVIEW_BODY ' + 'evidence '.repeat(80);
    assert.equal(
      runCoop(env.pcA, [
        'review', 'record', '--agent', 'codex', '--author', 'antigravity',
        '--sha', headA, '--verdict', 'approve', '--summary', bigReview,
      ], { AGENT_COOP_NODE: 'win-laptop' }).status,
      0,
    );
    const bigGoal = 'SYNC_HANDOFF_BODY ' + 'detail '.repeat(80);
    assert.equal(
      runCoop(env.pcA, [
        'handoff', 'write', '--id', 'h-sync-md', '--from', 'antigravity', '--to', 'codex',
        '--goal', bigGoal,
      ], { AGENT_COOP_NODE: 'win-laptop' }).status,
      0,
    );
    mkdirSync(join(stateA, 'messages'), { recursive: true });
    writeFileSync(join(stateA, 'messages', 'msg-sync.md'), 'SYNC_MAIL_BODY\n');

    const pushed = syncState({ cwd: env.pcA, stateDir: stateA, remote: 'origin', nodeId: 'win-laptop' });
    assert.equal(pushed.pushed, true);
    syncState({ cwd: env.pcB, stateDir: stateB, remote: 'origin', nodeId: 'mac-mini' });
    assert.equal(readFileSync(join(stateB, 'messages', 'msg-sync.md'), 'utf8'), 'SYNC_MAIL_BODY\n');
    const handoffReadB = runCoop(env.pcB, ['handoff', 'read', '--id', 'h-sync-md', '--json'], { AGENT_COOP_NODE: 'mac-mini' });
    assert.equal(handoffReadB.status, 0, handoffReadB.stderr);
    assert.match(JSON.parse(handoffReadB.stdout).body, /SYNC_HANDOFF_BODY/);
    const reviewCheckB = runCoop(env.pcB, ['review', 'check', '--author', 'antigravity', '--sha', headA, '--json'], { AGENT_COOP_NODE: 'mac-mini' });
    assert.equal(reviewCheckB.status, 0, reviewCheckB.stderr);
    const reviewObjB = JSON.parse(reviewCheckB.stdout);
    assert.equal(reviewObjB.status, 'APPROVED');
    assert.ok(reviewObjB.reviews[0]?.reportPath && existsSync(reviewObjB.reviews[0].reportPath), 'synced review report artifact must exist on Machine B');
    assert.match(readFileSync(reviewObjB.reviews[0].reportPath, 'utf8'), /SYNC_REVIEW_BODY/);

    // 2. External symlink/junction planted under stateDir must fail closed and NEVER leak secret into refs/coop/state.
    const externalDir = join(env.root, 'outside-secrets');
    mkdirSync(externalDir, { recursive: true });
    const secretFile = join(externalDir, 'secret.md');
    writeFileSync(secretFile, 'TOP_SECRET_OUTSIDE_STATE_DIR\n');

    let plantedFileSymlink = false;
    try {
      symlinkSync(secretFile, join(stateA, 'reviews', 'leaked.md'), 'file');
      plantedFileSymlink = true;
    } catch {
      // On Windows without Developer Mode / symlink privilege, test directory junction on messages/ instead.
      rmSync(join(stateA, 'messages'), { recursive: true, force: true });
      symlinkSync(externalDir, join(stateA, 'messages'), 'junction');
    }

    assert.throws(
      () => syncState({ cwd: env.pcA, stateDir: stateA, remote: 'origin', nodeId: 'win-laptop' }),
      /Unsafe symlink|escapes state directory/,
    );
    const remoteTree = git(env.bare, 'ls-tree', '-r', '--name-only', STATE_REF);
    assert.equal(remoteTree.includes('reviews/leaked.md'), false, 'symlinked review file must never reach remote state ref');
    assert.equal(remoteTree.includes('messages/secret.md'), false, 'junctioned external file must never reach remote state ref');
    if (plantedFileSymlink) {
      // Also verify directory junction is rejected even on platforms supporting file symlinks.
      rmSync(join(stateA, 'reviews', 'leaked.md'), { force: true });
      rmSync(join(stateA, 'messages'), { recursive: true, force: true });
      symlinkSync(externalDir, join(stateA, 'messages'), process.platform === 'win32' ? 'junction' : 'dir');
      assert.throws(
        () => syncState({ cwd: env.pcA, stateDir: stateA, remote: 'origin', nodeId: 'win-laptop' }),
        /Unsafe symlink|escapes state directory/,
      );
    }

    // 3. Direct write-side containment test: invoke writeLocalSyncedFiles directly (bypassing readLocalSyncedFiles)
    // when an ancestor dir (councils/) is a symlink/junction outside stateDir -> MUST reject BEFORE creating nested
    // directories or writing any file into outsideWriteTarget.
    const stateWrite = join(env.root, 'direct-write-state');
    mkdirSync(stateWrite, { recursive: true });
    const outsideWriteTarget = join(env.root, 'outside-write-target');
    mkdirSync(outsideWriteTarget, { recursive: true });
    symlinkSync(outsideWriteTarget, join(stateWrite, 'councils'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(
      () => writeLocalSyncedFiles(
        stateWrite,
        new Map([['councils/pricing/rev-1/proposal.md', Buffer.from('NESTED_COUNCIL_BODY\n')]]),
        'linux-box',
      ),
      /Unsafe symlink|escapes state directory/,
    );
    assert.deepEqual(
      readdirSync(outsideWriteTarget),
      [],
      'writeLocalSyncedFiles must validate ancestors BEFORE mkdirSync and never create nested dirs or files outside stateDir',
    );
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});
