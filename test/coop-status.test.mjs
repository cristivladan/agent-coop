import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { buildStatus, ensureAntigravityStatusThread, markdown, page, recentMessages, safeThreadLink, startLiveServer, startupNotice, summarizeNodes, summarizeWakeTargets } from '../skills/agent-coop/scripts/coop-status.mjs';

const now = Date.parse('2026-12-19T08:00:00Z');
const at = (min) => new Date(now - min * 60_000).toISOString();
const board = (events = [], locks = []) => ({ events, locks, handoffs: [] });
const one = (over) => buildStatus({ board: board(), now, ...over });

test('each agent shows its recent results, its work and its own estimate counted down', () => {
  const [a] = one({
    board: board([{ ts: at(2), type: 'review_recorded', reviewer: 'a', verdict: 'approve', commitSha: 'abcdef1234' }, { ts: at(30), type: 'handoff_written', fromAgent: 'a', toAgent: 'b', id: 'old', mode: 'plan' }]),
    claims: [{ agent: 'a', branch: 'x', expiresAt: at(-30), paths: ['p'] }],
    commits: { x: { at: now - 60_000, sha: '1234567', subject: 'Fix it' } },
    progress: [{ agent: 'a', doing: 'Tests', etaMin: 20, at: at(5) }],
  });
  assert.equal(a.state, 'working');
  assert.deepEqual(a.done, ['commit 1234567 Fix it', 'review approve abcdef12']);
  assert.equal(a.doing, 'Tests');
  assert.equal(a.left, 'about 15 min');
});

test('no estimate is invented, and a passed one says so', () => {
  assert.equal(one({ board: board([{ ts: at(1), type: 'claim_acquired', agent: 'a' }]) })[0].left, 'no estimate given');
  assert.equal(one({ progress: [{ agent: 'a', doing: 'x', etaMin: 5, at: at(20) }] })[0].left, 'past its estimate by 15 min');
  assert.equal(one({ progress: [{ agent: 'a', doing: 'x', etaMin: 0, at: at(1) }] })[0].state, 'done');
});

test('an agent in the heavy slot is working, one silent with a claim is quiet, an old one is left out', () => {
  const rows = one({
    board: board([{ ts: at(40), type: 'claim_acquired', agent: 'q' }, { ts: at(400), type: 'claim_acquired', agent: 'old' }], [{ agent: 'h', startedAt: at(12) }]),
    claims: [{ agent: 'q', branch: 'b', expiresAt: at(-5) }],
  });
  assert.deepEqual(rows.map((r) => [r.agent, r.state]), [['h', 'working'], ['q', 'quiet']]);
  assert.equal(rows[0].heavy, '12 min');
});

test('text from an agent cannot break the table or the page', () => {
  const rows = one({ progress: [{ agent: 'a', doing: 'x | <img src=x onerror=1>', etaMin: 5, at: at(1) }] });
  assert.equal(markdown(rows, now).split('\n').find((l) => l.startsWith('| a ')).split(' | ').length, 5);
  assert.doesNotMatch(page(rows, now), /<img/);
});

test('multi-node status shows each nodeId while keeping the 5-column table', () => {
  const rows = one({
    claims: [
      { agent: 'codex', nodeId: 'win-laptop', branch: 'feat/a', expiresAt: at(-30), paths: ['a'] },
      { agent: 'claude', nodeId: 'mac-mini', branch: 'feat/b', expiresAt: at(-30), paths: ['b'] },
    ],
  });
  const md = markdown(rows, now);
  assert.match(md, /codex \(win-laptop\)/);
  assert.match(md, /claude \(mac-mini\)/);
  assert.equal(md.split('\n').find((l) => l.includes('win-laptop')).split(' | ').length, 5);
  assert.match(page(rows, now), /win-laptop/);
});

test('the command line keeps the last progress of an agent and refuses one without an estimate', () => {
  const dir = mkdtempSync(join(tmpdir(), 'coop-status-'));
  const cli = (...args) => execFileSync(process.execPath, [join(import.meta.dirname, '../skills/agent-coop/scripts/coop-status.mjs'), ...args, '--state-dir', dir], { encoding: 'utf8', stdio: 'pipe' });
  try {
    cli('progress', '--agent', 'a', '--doing', 'first', '--eta', '30');
    cli('progress', '--agent', 'a', '--doing', 'second', '--eta', '10', '--done', 'first');
    const [row] = JSON.parse(cli('report', '--json'));
    assert.deepEqual([row.doing, row.left, row.done], ['second', 'about 10 min', ['first']]);
    assert.throws(() => cli('progress', '--agent', 'a', '--doing', 'x'));
    assert.throws(() => cli('progress', '--agent', '../x', '--doing', 'x', '--eta', '1'));
    cli('serve', '--once');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('markdown and html render thread names, IDs and safe links while rejecting unsafe schemes and redacting secrets', () => {
  assert.equal(safeThreadLink('https://claude.ai/chat/abc'), 'https://claude.ai/chat/abc');
  assert.equal(safeThreadLink('javascript:alert(1)'), '');
  const targets = summarizeWakeTargets({
    targets: [
      {
        name: 'antigravity-orchestrator',
        title: 'ContaDuo Master Orchestrator',
        via: 'antigravity',
        conversation: 'c572a67d-80d3-4c4c-b047-5804212cef88',
        agents: ['antigravity-orchestrator'],
        tokenEnv: 'SECRET_TOKEN',
        url: 'http://127.0.0.1:9999/secret',
        command: ['node', '-e', 'secret'],
      },
      {
        name: 'claude-coordinator',
        title: 'Claude Coordinator',
        via: 'claude',
        link: 'https://claude.ai/chat/example-123',
        agents: ['claude-coordinator'],
      },
      {
        name: 'evil',
        title: 'Evil <img src=x>',
        via: 'command',
        link: 'javascript:alert(1)',
        agents: ['evil'],
      },
    ],
  });
  assert.equal(targets[0].threadId, 'c572a67d-80d3-4c4c-b047-5804212cef88');
  assert.equal('tokenEnv' in targets[0], false);
  assert.equal('command' in targets[0], false);
  assert.equal('url' in targets[0], false);
  assert.equal(targets[2].link, '');

  const messages = recentMessages({
    handoffs: [{ id: 'h1', mode: 'plan', fromAgent: 'codex', toAgent: 'claude-coordinator', goal: 'Ship it', createdAt: at(1) }],
    mail: [{ id: 'm1', kind: 'question', topic: 'api', from: 'antigravity', to: 'all', text: 'Ready?', at: now - 10_000 }],
  });
  assert.deepEqual(messages.map((m) => m.id), ['m1', 'h1']);

  const rows = one({ progress: [{ agent: 'claude-coordinator', doing: 'Tests', etaMin: 5, at: at(1) }] });
  const md = markdown(rows, now, { targets, messages });
  assert.match(md, /## Threads/);
  assert.match(md, /\[Claude Coordinator\]\(https:\/\/claude\.ai\/chat\/example-123\)/);
  assert.match(md, /\[claude-coordinator\]\(https:\/\/claude\.ai\/chat\/example-123\)/);
  assert.match(md, /c572a67d-80d3-4c4c-b047-5804212cef88/);
  assert.match(md, /## Recent messages/);
  assert.match(md, /Ready\?/);

  const html = page(rows, now, { targets, messages, live: true });
  assert.match(html, /href="https:\/\/claude\.ai\/chat\/example-123"/);
  assert.doesNotMatch(html, /javascript:/);
  assert.doesNotMatch(html, /<img/);
  assert.doesNotMatch(html, /SECRET_TOKEN/);
});

test('startLiveServer serves status HTML/MD/JSON over loopback and streams SSE updates on disk change', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'coop-live-'));
  let live;
  const controller = new AbortController();
  try {
    mkdirSync(join(dir, 'handoffs'));
    writeFileSync(join(dir, 'wake.json'), JSON.stringify({
      targets: [{ name: 'claude-coordinator', title: 'Claude Coord', via: 'claude', link: 'https://claude.ai/chat/c1', agents: ['claude-coordinator'] }],
    }));
    live = await startLiveServer({ dir, port: 0, host: '127.0.0.1', debounceMs: 40, fallbackMs: 60_000 });

    const htmlRes = await fetch(live.url);
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /EventSource\('\/events'\)/);

    const mdRes = await fetch(`${live.url}STATUS.md`);
    assert.equal(mdRes.status, 200);
    assert.match(await mdRes.text(), /Claude Coord/);

    const sseRes = await fetch(`${live.url}events`, { signal: controller.signal });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const readUntil = async (needle) => {
      const deadline = Date.now() + 4000;
      while (!buffer.includes(needle) && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
      }
      assert.ok(buffer.includes(needle), `Expected SSE stream to include "${needle}", got: ${buffer.slice(0, 400)}`);
    };

    await readUntil('event: status');
    writeFileSync(join(dir, 'mail.jsonl'), `${JSON.stringify({ id: 'live-m1', topic: 'sync', from: 'codex', to: 'all', kind: 'question', text: 'SSE updated!', at: Date.now(), seq: 1 })}\n`);
    await readUntil('SSE updated!');

    const mdAfter = readFileSync(join(dir, 'STATUS.md'), 'utf8');
    assert.match(mdAfter, /SSE updated!/);

    await assert.rejects(() => startLiveServer({ dir, port: 0, host: '0.0.0.0' }), /non-loopback/);
  } finally {
    controller.abort();
    if (live) await live.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('summarizeNodes marks local vs remote heartbeats and renders them in STATUS.md, HTML, and live SSE', async () => {
  const nodes = summarizeNodes([
    { nodeId: 'mac-mini', platform: 'darwin', arch: 'arm64', heavyBusy: false, agents: ['claude'], heartbeatAt: at(2) },
    { nodeId: 'win-laptop', platform: 'win32', arch: 'x64', heavyBusy: true, agents: ['codex', 'antigravity'], heartbeatAt: at(1) },
    { nodeId: 'old-vm', platform: 'linux', arch: 'x64', heavyBusy: false, agents: [], heartbeatAt: at(30) },
  ], { localNodeId: 'win-laptop', now });
  assert.deepEqual(nodes.map((n) => [n.nodeId, n.scope, n.online, n.heavyBusy]), [
    ['win-laptop', 'local', true, true],
    ['mac-mini', 'remote', true, false],
    ['old-vm', 'remote', false, false],
  ]);

  const md = markdown([], now, { nodes });
  assert.match(md, /## Connected nodes/);
  assert.match(md, /\| win-laptop \| local \| win32\/x64 \| busy \| 2 \| online/);
  assert.match(md, /\| mac-mini \| remote \| darwin\/arm64 \| free \| 1 \| online/);
  assert.match(md, /\| old-vm \| remote \| linux\/x64 \| free \| 0 \| stale/);

  const html = page([], now, { nodes, live: true });
  assert.match(html, /data-theme="dark"/);
  assert.match(html, /id="theme-toggle"/);
  assert.match(html, /badge-zero/);
  assert.match(html, /grid-2/);
  assert.match(html, /<details class="sec" data-section="nodes" open>/);
  assert.match(html, /id="count-nodes"/);
  assert.match(html, /Connected nodes \(local &amp; remote\)/);
  assert.match(html, /pill-active">local</);
  assert.match(html, /pill-arch">remote</);

  const dir = mkdtempSync(join(tmpdir(), 'coop-nodes-'));
  let live;
  const controller = new AbortController();
  try {
    mkdirSync(join(dir, 'nodes'));
    writeFileSync(join(dir, 'sync-state.json'), JSON.stringify({ nodeId: 'win-laptop' }));
    live = await startLiveServer({ dir, port: 0, host: '127.0.0.1', debounceMs: 40, fallbackMs: 60_000 });
    const sseRes = await fetch(`${live.url}events`, { signal: controller.signal });
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const readUntil = async (needle) => {
      const deadline = Date.now() + 4000;
      while (!buffer.includes(needle) && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
      }
      assert.ok(buffer.includes(needle), `Expected SSE to include "${needle}"`);
    };
    await readUntil('event: status');
    writeFileSync(join(dir, 'nodes', 'mac-mini.json'), JSON.stringify({
      nodeId: 'mac-mini', platform: 'darwin', arch: 'arm64', heavyBusy: false, agents: ['claude'], heartbeatAt: new Date().toISOString(),
    }));
    await readUntil('mac-mini');
    const snap = await (await fetch(`${live.url}api/status`)).json();
    assert.equal(snap.nodes.length, 1);
    assert.equal(snap.nodes[0].scope, 'remote');
  } finally {
    controller.abort();
    if (live) await live.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('startupNotice informs users and ensureAntigravityStatusThread is idempotent and safe outside Antigravity', async () => {
  const notice = startupNotice('http://127.0.0.1:4317/', '/repo/.git/agent-coop');
  assert.match(notice, /127\.0\.0\.1:4317/);
  assert.match(notice, /--pin-antigravity/);
  assert.match(notice, /Claude & Codex: pin manually/);

  assert.deepEqual(await ensureAntigravityStatusThread('http://127.0.0.1:4317/', { env: {} }), {
    status: 'skipped', reason: 'not-in-antigravity',
  });

  const calls = [];
  const existing = [{ id: 'c1', annotations: { title: 'agent-coop · Live Status', pinned: false }, metadata: { tags: ['agent-coop-status'] } }];
  const fakeFetch = async (url, init) => {
    const method = url.split('/').pop();
    calls.push([method, JSON.parse(init.body)]);
    const body = method === 'ListConversations' ? { conversations: existing }
      : method === 'CreateConversation' ? { conversation: { id: 'c2' } }
      : {};
    return { ok: true, json: async () => body };
  };
  const env = { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5000', ANTIGRAVITY_CSRF_TOKEN: 't' };
  const pinnedExisting = await ensureAntigravityStatusThread('http://127.0.0.1:4317/', { env, fetchImpl: fakeFetch });
  assert.deepEqual(pinnedExisting, { status: 'pinned', id: 'c1' });
  assert.equal(calls.filter(([m]) => m === 'CreateConversation').length, 0);

  existing[0].annotations.pinned = true;
  assert.deepEqual(await ensureAntigravityStatusThread('http://127.0.0.1:4317/', { env, fetchImpl: fakeFetch }), { status: 'exists', id: 'c1' });

  existing.length = 0;
  assert.deepEqual(await ensureAntigravityStatusThread('http://127.0.0.1:4317/', { env, fetchImpl: fakeFetch }), { status: 'created', id: 'c2' });
  assert.equal(calls.filter(([m]) => m === 'CreateConversation').length, 1);
});

test('wakeHealth surfaces unreachable reason and hides review-only as a normal state while keeping review details', async () => {
  const { wakeHealth } = await import('../skills/agent-coop/scripts/wake-state.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'coop-health-'));
  try {
    mkdirSync(join(dir, 'wake'), { recursive: true });
    writeFileSync(join(dir, 'wake', 'ag.service.json'), JSON.stringify({
      at: Date.now(),
      pid: process.pid,
      intervalSec: 30,
      action: 'unreachable',
      why: 'no ANTIGRAVITY_LS_ADDRESS (start inside Antigravity or use --review-only)',
      reviews: 'Reviews · Review daily cap reached (40/40) · e21a703a',
    }));
    const h = wakeHealth(dir, 'ag', Date.now());
    assert.match(h.delivery, /unreachable \(no ANTIGRAVITY_LS_ADDRESS/);
    assert.match(h.delivery, /Review daily cap reached \(40\/40\)/);

    writeFileSync(join(dir, 'wake', 'ag.service.json'), JSON.stringify({
      at: Date.now(),
      pid: process.pid,
      intervalSec: 30,
      action: 'review-only',
      reviews: 'Reviews · e21a703a running',
    }));
    const ro = wakeHealth(dir, 'ag', Date.now());
    assert.doesNotMatch(ro.delivery, /review-only/);
    assert.match(ro.delivery, /e21a703a running/);

    writeFileSync(join(dir, 'wake', 'ag.service.json'), JSON.stringify({
      at: Date.now(),
      pid: process.pid,
      intervalSec: 30,
      action: 'review-only',
      suppressedMail: 3,
      reviews: 'Reviews · e21a703a running',
    }));
    const roHeld = wakeHealth(dir, 'ag', Date.now());
    assert.match(roHeld.delivery, /review-only · 3 held/);
    assert.match(roHeld.delivery, /e21a703a running/);

    // Regression: when --review-only hits the daily cap (action: 'limit'), held mail must still appear.
    writeFileSync(join(dir, 'wake', 'ag.service.json'), JSON.stringify({
      at: Date.now(),
      pid: process.pid,
      intervalSec: 30,
      action: 'limit',
      suppressedMail: 2,
      reviews: 'Reviews · Review daily cap reached (1/1) · e21a703a',
    }));
    const roLimit = wakeHealth(dir, 'ag', Date.now());
    assert.match(roLimit.delivery, /review-only · 2 held/);
    assert.match(roLimit.delivery, /Review daily cap reached \(1\/1\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
