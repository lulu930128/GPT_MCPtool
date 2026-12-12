import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfig } from "../src/config.js";
import { startWorkspaceHttpServer } from "../src/http-server.js";

const idle = 30 * 60_000;
const init = { method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {},
  clientInfo: { name: "session-test", version: "1" } } };

async function until(done: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (done()) return;
    await delay(10);
  }
  assert.fail("Session did not reach the expected state");
}

async function fixture(t: TestContext) {
  let now = 0;
  const config = await loadConfig({ WORKSPACE_MCP_ROOTS: "fixture=" + process.cwd() });
  const server = await startWorkspaceHttpServer(config, { host: "127.0.0.1", port: 0, now: () => now });
  t.after(() => server.close());
  let seq = 0;
  function send(method: string, id?: string, body?: object, signal = AbortSignal.timeout(5000)) {
    return fetch(server.url, {
      method, signal, headers: { accept: "application/json, text/event-stream", "content-type": "application/json",
        ...(id ? { "mcp-session-id": id } : {}) },
      body: body && JSON.stringify({ jsonrpc: "2.0", id: ++seq, ...body }),
    });
  }
  async function initialize() {
    const response = await send("POST", undefined, init);
    assert.equal(response.status, 200);
    const id = response.headers.get("mcp-session-id");
    assert.ok(id);
    await response.text();
    await until(() => server.sessionStats().requests === 0);
    return id;
  }
  return { server, send, initialize, advance: (ms: number) => { now += ms; } };
}

test("HTTP sessions expire after full inactivity, reject stale IDs and allow fresh initialization", async t => {
  const { server, send, initialize, advance } = await fixture(t);
  const id = await initialize();
  advance(idle - 1);
  server.sweepIdleSessions();
  const ping = await send("POST", id, { method: "ping" });
  assert.equal(ping.status, 200);
  await ping.text();
  await until(() => server.sessionStats().requests === 0);
  advance(idle - 1);
  server.sweepIdleSessions();
  assert.equal(server.sessionStats().size, 1);
  advance(1);
  server.sweepIdleSessions();
  server.sweepIdleSessions();
  assert.equal(server.sessionStats().expired, 1);
  assert.equal(server.sessionStats().size, 0);
  for (const method of ["POST", "GET", "DELETE"]) {
    assert.equal((await send(method, id, method === "POST" ? init : undefined)).status, 404);
  }
  assert.equal((await send("GET")).status, 400);
  const next = await initialize();
  assert.notEqual(next, id);
  assert.equal((await send("DELETE", next)).status, 200);
  const health = await (await fetch(new URL("/health", server.url))).json();
  assert.equal(health.httpSessions.terminated, 1);
  assert.equal(health.httpSessions.size, 0);
  assert.equal(health.httpSessions.cleanupFailed, 0);
  assert.ok(health.memory.heapUsed > 0);
  assert.ok(!JSON.stringify(health).includes(id));
});

test("HTTP session with open SSE survives sweeps and gets a fresh idle window on disconnect", async t => {
  const { server, send, initialize, advance } = await fixture(t);
  const id = await initialize();
  const abort = new AbortController();
  const stream = await send("GET", id, undefined, abort.signal);
  assert.equal(stream.status, 200);
  advance(2 * idle);
  server.sweepIdleSessions();
  assert.equal(server.sessionStats().streams, 1);
  abort.abort();
  await until(() => server.sessionStats().streams === 0);
  server.sweepIdleSessions();
  assert.equal(server.sessionStats().size, 1);
  advance(idle);
  assert.equal((await send("POST", id, { method: "ping" })).status, 404);
  assert.equal(server.sessionStats().expired, 1);
});

test("a disconnected tool stays pinned until its handler finishes", async t => {
  const { server, send, initialize, advance } = await fixture(t);
  const id = await initialize();
  const slow = createServer();
  slow.listen(0, "127.0.0.1");
  await once(slow, "listening");
  t.after(() => { slow.closeAllConnections(); slow.close(); });
  const address = slow.address();
  assert.ok(address && typeof address === "object");
  const received = once(slow, "request", { signal: AbortSignal.timeout(5000) });
  const abort = new AbortController();
  const result = send("POST", id, { method: "tools/call", params: { name: "http_health_check",
    arguments: { url: "http://127.0.0.1:" + address.port + "/health", timeoutMs: 9000 } } }, abort.signal)
    .then(response => response.text()).catch(() => undefined);
  const [, response] = await received;
  abort.abort();
  await result;
  await until(() => server.sessionStats().requests === 0);
  advance(2 * idle);
  server.sweepIdleSessions();
  assert.equal(server.sessionStats().handlers, 1);
  (response as ServerResponse).end("ok");
  await until(() => server.sessionStats().handlers === 0);
  server.sweepIdleSessions();
  assert.equal(server.sessionStats().size, 1);
  advance(idle);
  server.sweepIdleSessions();
  assert.equal(server.sessionStats().expired, 1);
});
