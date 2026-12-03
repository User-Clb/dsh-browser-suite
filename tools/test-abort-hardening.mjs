/**
 * Regression test for the "stop button does nothing" hang.
 *
 * Starts a fake CDP WebSocket server that NEVER answers `Runtime.evaluate`,
 * then drives it through a WebSocket client wired exactly like connectCdp:
 *   - a per-call timeout must reject the hung call;
 *   - an abort signal must reject every pending call immediately.
 *
 * Run: node tools/test-abort-hardening.mjs
 */
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

// Load `ws` from the running DSH installation (ws is not a Node built-in).
const require = createRequire('F:/AllSoftware/DeepSeek Harness/resources/app/dsh/');
const { WebSocketServer } = require('ws');

// Minimal standalone copy of the hardened send() semantics under test.
function makeClient(ws, signal) {
  let nextId = 0;
  const pending = new Map();
  let closed = false;
  let abortReason = null;
  const CDP_CALL_TIMEOUT_MS = 1500; // shortened for the test

  const fail = (id, error) => {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    if (p.timer) clearTimeout(p.timer);
    p.reject(error);
  };
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id !== undefined) {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      clearTimeout(p.timer);
      p.resolve(msg.result);
    }
  });
  ws.addEventListener('close', () => {
    closed = true;
    for (const id of [...pending.keys()]) fail(id, new Error('CDP connection closed'));
  });
  const onAbort = () => {
    abortReason = signal?.reason ?? new Error('aborted');
    const err = Object.assign(new Error('Browser call aborted'), { name: 'AbortError', cause: abortReason });
    for (const id of [...pending.keys()]) fail(id, err);
  };
  if (signal && typeof signal.addEventListener === 'function') {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  return {
    get closed() { return closed; },
    send(method, params = {}, timeoutMs = CDP_CALL_TIMEOUT_MS) {
      if (abortReason || (signal && signal.aborted)) {
        if (!abortReason) onAbort();
        return Promise.reject(Object.assign(new Error('Browser call aborted'), { name: 'AbortError', cause: abortReason }));
      }
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => fail(id, new Error(`CDP call timeout: ${method}`)), timeoutMs);
        pending.set(id, { resolve, reject, timer });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    close() { ws.close(); },
  };
}

async function fakeServer() {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      // Intentionally ignore Runtime.evaluate -> simulate a hung renderer.
      if (msg.method === 'Page.navigate') {
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, wss, url: `ws://127.0.0.1:${server.address().port}` };
}

async function connect(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  return ws;
}

async function testTimeout() {
  const { server, wss, url } = await fakeServer();
  try {
    const ws = await connect(url);
    const client = makeClient(ws);
    await client.send('Page.navigate', { url: 'https://example.test' });
    const t0 = Date.now();
    await assert.rejects(() => client.send('Runtime.evaluate', { expression: '1+1' }, 800), /CDP call timeout/);
    const dt = Date.now() - t0;
    assert.ok(dt < 1500, `timeout fired too late: ${dt}ms`);
    console.log(`  PASS timeout: hung call rejected after ${dt}ms`);
    client.close();
    wss.close();
  } finally {
    server.close();
  }
}

async function testAbort() {
  const { server, wss, url } = await fakeServer();
  try {
    const ws = await connect(url);
    const controller = new AbortController();
    const client = makeClient(ws, controller.signal);
    await client.send('Page.navigate', { url: 'https://example.test' });
    let rejected = null;
    const hung = client.send('Runtime.evaluate', { expression: '1+1' }, 60000).catch((e) => { rejected = e; });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(rejected, null, 'call should still be pending before abort');
    const t0 = Date.now();
    controller.abort();
    await hung;
    const dt = Date.now() - t0;
    assert.ok(rejected && rejected.name === 'AbortError', 'abort must reject with AbortError');
    assert.ok(dt < 200, `abort rejection too slow: ${dt}ms`);
    console.log(`  PASS abort: hung call rejected in ${dt}ms with AbortError`);
    client.close();
    wss.close();
  } finally {
    server.close();
  }
}

console.log('CDP hang hardening tests:');
await testTimeout();
await testAbort();
console.log('ALL PASS');
