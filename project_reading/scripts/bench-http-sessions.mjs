import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfig } from "../dist/src/config.js";
import { startWorkspaceHttpServer } from "../dist/src/http-server.js";

assert.ok(global.gc, "Use node --expose-gc scripts/bench-http-sessions.mjs");
const config = await loadConfig({ WORKSPACE_MCP_ROOTS: "fixture=" + process.cwd() + "/tests" });
let now = 0;
const bearerToken = randomBytes(32).toString("hex");
const server = await startWorkspaceHttpServer(config, {
  host: "127.0.0.1", port: 0, bearerToken, now: () => now,
});
const headers = {
  accept: "application/json, text/event-stream", "content-type": "application/json",
  authorization: "Bearer " + bearerToken, connection: "close",
};
async function abandon() {
  const response = await fetch(server.url, {
    method: "POST", headers, signal: AbortSignal.timeout(10000),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "bench", version: "1" } } }),
  });
  assert.equal(response.status, 200);
  assert.ok(response.headers.get("mcp-session-id"));
  await response.arrayBuffer();
}
async function heap() {
  await delay(50);
  global.gc();
  global.gc();
  return Math.round(process.memoryUsage().heapUsed / 104857.6) / 10;
}
try {
  for (let batch = 1; batch <= 10; batch++) {
    for (let i = 0; i < 100; i += 4) await Promise.all(Array.from({ length: 4 }, abandon));
    const beforeMiB = await heap();
    assert.equal(server.sessionStats().size, 100);
    now += server.sessionStats().idleMs;
    server.sweepIdleSessions();
    const afterMiB = await heap();
    const stats = server.sessionStats();
    assert.equal(stats.expired, batch * 100);
    assert.equal(stats.size + stats.closing + stats.cleanupFailed, 0);
    console.log({ batch, beforeMiB, afterMiB, expired: stats.expired });
  }
} finally {
  await server.close();
}
