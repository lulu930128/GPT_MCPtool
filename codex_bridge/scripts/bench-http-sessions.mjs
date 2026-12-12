// Isolated loopback replay. Run from the component root with Node --expose-gc.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { queryObjects } from "node:v8";
import { PerformanceObserver } from "node:perf_hooks";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

assert.ok(global.gc, "Use node --expose-gc");
const build = process.argv[2] ?? "dist";
const load = name => import(pathToFileURL(resolve(build, "src", name + ".js")).href);
const { loadBridgeConfig } = await load("config");
const { createBridgeRuntime } = await load("runtime");
const { startBridgeHttpServer } = await load("http-server");
const { previewWorkPackage } = await load("work-package");
const root = await mkdtemp(join(tmpdir(), "bridge-http-bench-"));
const projectsFile = join(root, "projects.json");
const observer = new PerformanceObserver(list => {
  for (const entry of list.getEntries()) {
    gcCount++;
    gcMs += entry.duration;
  }
});
let gcCount = 0, gcMs = 0, now = 0, polls = 0;
const latencies = [];
const started = performance.now();
let runtime, http;
try {
  await writeFile(projectsFile, JSON.stringify({ projects: [{ id: "fixture", name: "Fixture", path: root }] }));
  const config = await loadBridgeConfig({
    CODEX_BRIDGE_PROJECT_ROOT: process.cwd(), CODEX_BRIDGE_PROJECTS_FILE: projectsFile,
    CODEX_HOME: join(root, "home"), CODEX_BRIDGE_DATA_DIR: join(root, "runtime"),
    CODEX_BRIDGE_CODEX_COMMAND: process.execPath, CODEX_BRIDGE_CODEX_ARGS: '["app-server"]',
  });
  config.handoffDir = join(root, "handoff");
  runtime = await createBridgeRuntime(config);
  await runtime.memoryMaintenance.close(); // Keep the old baseline alive above the maintenance threshold.
  runtime.controller.listModels = async () => [];
  const jobs = [];
  for (let n = 0; n < 3; n++) {
    const preview = previewWorkPackage({ projectId: "fixture", title: "Fixture", objective: "Read", dataClassification: "personal" });
    const { record } = await runtime.store.create({ project: config.projects.get("fixture"), ...preview, idempotencyKey: randomUUID() });
    if (n === 2) await runtime.store.transition(record.id, "completed", "Fixture");
    jobs.push(record.id);
  }
  http = await startBridgeHttpServer(runtime, { host: "127.0.0.1", port: 0, sessionClock: () => now });
  const endpoint = new URL(http.url);
  observer.observe({entryTypes: ["gc"]});
  async function sample(count, enumerate = false) {
    await setImmediate();
    global.gc();
    await setImmediate();
    global.gc();
    const memory = process.memoryUsage();
    const row = { build, count, polls, simulatedMinutes: Math.round(now / 60000),
      heapMiB: Math.round(memory.heapUsed / 1048576), rssMiB: Math.round(memory.rss / 1048576),
      heapTotal: memory.heapTotal, external: memory.external, gcCount, gcMs, cpu: process.cpuUsage(),
      transports: enumerate ? queryObjects(StreamableHTTPServerTransport) : undefined,
      servers: enumerate ? queryObjects(McpServer) : undefined,
      sessions: http.sessionStats?.(), elapsedMs: Math.round(performance.now() - started),
      p95Ms: latencies.toSorted((a,b) => a-b)[Math.floor(latencies.length * 0.95)] };
    console.log(JSON.stringify(row));
    return row;
  }
  // Replay 253 minutes of arrivals, accelerated independently of the SDK clock.
  for (let n = 1; n <= 2736; n++) {
    now = Math.floor(n * 253 * 60000 / 2736);
    const start = performance.now();
    const client = new Client({name: "fixture", version: "1"});
    const transport = new StreamableHTTPClientTransport(endpoint);
    try {
      await client.connect(transport);
      if (n === 1) assert.equal((await client.listTools()).tools.length, 52);
      if (Math.floor(n * 2498 / 2736) > polls) {
        const jobId = jobs[polls % jobs.length];
        const result = await client.callTool({name: "codex_job_get", arguments: {jobId, recovery: "snapshot"}});
        assert.equal(result.structuredContent?.id, jobId);
        polls++;
      }
      if (n <= 3) await transport.terminateSession();
    } finally {
      await client.close();
    }
    latencies.push(performance.now() - start);
    if (n % 456 === 0) await sample(n);
  }
  assert.equal(polls, 2498);
  // Let the last client abort reach the server before advancing its idle clock.
  for (let attempt = 0; http.sessionStats?.().streams && attempt < 100; attempt++) await delay(20);
  now += 3600000;
  const stale = await fetch(endpoint, {headers: {"mcp-session-id": randomUUID(), accept: "text/event-stream"}});
  await stale.text();
  // Enumerating the whole heap can outlast a socket keep-alive. Do it last.
  const final = await sample(2736, true);
  if (final.sessions) {
    assert.equal(final.sessions.size, 0);
    assert.equal(final.sessions.expired, 2733);
    assert.equal(final.transports, 0);
    assert.equal(final.servers, 0);
  }
  assert.equal(runtime.store.jobCounts().total, 3);
} finally {
  observer.disconnect();
  if (http) await http.close();
  else await runtime?.close();
  await rm(root, {recursive: true, force: true});
}
