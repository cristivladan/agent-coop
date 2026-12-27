import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';

import { canDeliver, deliver, describeAdapters, isLoopbackUrl } from '../skills/agent-coop/scripts/wake-adapters.mjs';

test('isLoopbackUrl accepts only loopback HTTP(S) origins', () => {
  assert.equal(isLoopbackUrl('http://127.0.0.1:4321/event'), true);
  assert.equal(isLoopbackUrl('http://localhost:4321/event'), true);
  assert.equal(isLoopbackUrl('http://[::1]:4321/event'), true);
  assert.equal(isLoopbackUrl('https://evil.example/event'), false);
  assert.equal(isLoopbackUrl('http://127.0.0.1.evil.example/event'), false);
  assert.equal(isLoopbackUrl('file:///etc/passwd'), false);
  assert.equal(isLoopbackUrl(''), false);
});

test('canDeliver enforces per-agent local safety constraints', () => {
  assert.equal(canDeliver({ via: 'codex', thread: 't1' }, {}), true);
  assert.equal(canDeliver({ via: 'codex' }, {}), false);

  assert.equal(canDeliver({ via: 'antigravity', conversation: 'c1' }, {}), false);
  assert.equal(canDeliver({ via: 'antigravity', conversation: 'c1' }, { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1234' }), true);

  assert.equal(canDeliver({ via: 'claude', port: 4321 }, {}), true);
  assert.equal(canDeliver({ via: 'claude', url: 'https://example.com/hook' }, {}), false);
  assert.equal(canDeliver({ via: 'claude', port: 99999 }, {}), false);

  assert.equal(canDeliver({ via: 'grok', url: 'http://127.0.0.1:5000/rpc' }, {}), true);
  assert.equal(canDeliver({ via: 'grok', url: 'https://example.com/rpc' }, {}), false);
  assert.equal(canDeliver({ via: 'grok', command: ['grok', 'notify'], shell: true }, {}), false);
  assert.equal(canDeliver({ via: 'command', command: ['node', '-v'], shell: true }, {}), false);
  assert.equal(canDeliver({ via: 'command', command: ['node', '-v'] }, {}), true);
});

test('claude and grok adapters deliver JSON strictly over loopback HTTP with optional Bearer token', async () => {
  const received = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    received.push({
      method: req.method,
      url: req.url,
      auth: req.headers.authorization ?? null,
      body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await deliver(
      { via: 'claude', name: 'cl', agents: ['claude'], port, tokenEnv: 'TEST_CL_TOKEN' },
      'Wake up claude',
      {},
      { env: { TEST_CL_TOKEN: 'ephemeral-123' } },
    );
    await deliver(
      { via: 'grok', name: 'gk', agents: ['grok'], url: `http://127.0.0.1:${port}/rpc` },
      'Wake up grok',
      {},
      { env: {} },
    );
    await assert.rejects(
      deliver({ via: 'claude', url: 'https://evil.example/event' }, 'blocked', {}),
      /unreachable/,
    );
    assert.equal(received.length, 2);
    assert.equal(received[0].url, '/event');
    assert.equal(received[0].auth, 'Bearer ephemeral-123');
    assert.equal(received[0].body.source, 'agent-coop');
    assert.equal(received[0].body.message, 'Wake up claude');
    assert.equal(received[1].url, '/rpc');
    assert.equal(received[1].body.jsonrpc, '2.0');
    assert.equal(received[1].body.method, 'agent_coop/wake');
    assert.equal(received[1].body.params.message, 'Wake up grok');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('describeAdapters documents all four agent families', () => {
  const list = describeAdapters();
  assert.deepEqual(list.map((a) => a.via).sort(), ['antigravity', 'claude', 'codex', 'grok']);
});

test('antigravity adapter prefers target.agentapi, then ANTIGRAVITY_AGENTAPI_EXE, and returns queued status', async () => {
  const calls = [];
  const runImpl = async (bin, args) => {
    calls.push({ bin, args });
    return { stdout: '', stderr: '' };
  };
  const fromEnv = await deliver(
    { via: 'antigravity', name: 'ag-audit', conversation: 'conv-123', agents: ['antigravity-audit'] },
    'wake message',
    {},
    { env: { ANTIGRAVITY_LS_ADDRESS: 'localhost:49694', ANTIGRAVITY_AGENTAPI_EXE: '/env/language_server.exe' }, runImpl },
  );
  assert.deepEqual(fromEnv, { queued: true });
  assert.equal(calls[0].bin, '/env/language_server.exe');
  assert.deepEqual(calls[0].args, ['agentapi', 'send-message', '--title=agent-coop wake-up', 'conv-123', 'wake message']);

  await deliver(
    { via: 'antigravity', name: 'ag-audit', conversation: 'conv-123', agentapi: '/explicit/ls.exe', agents: ['antigravity-audit'] },
    'wake 2',
    {},
    { env: { ANTIGRAVITY_LS_ADDRESS: 'localhost:49694', ANTIGRAVITY_AGENTAPI_EXE: '/env/language_server.exe' }, runImpl },
  );
  assert.equal(calls[1].bin, '/explicit/ls.exe');
});
