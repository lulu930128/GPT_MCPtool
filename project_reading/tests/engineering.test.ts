import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { importGraph, projectMap, scanCode } from "../src/code-intelligence.js";
import { loadConfig } from "../src/config.js";
import { startWorkspaceHttpServer } from "../src/http-server.js";
import { summarizeCode } from "../src/engineering-code.js";

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "workspace-engineering-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, "demo", "src");
  await fs.mkdir(source, { recursive: true });
  await fs.writeFile(path.join(root, "demo", "README.md"), "# Demo\n## Start\n");
  await fs.writeFile(path.join(root, "demo", "package.json"), JSON.stringify({ scripts: { test: "hidden-command" } }));
  await fs.writeFile(path.join(source, "service.ts"), 'import "./index.js";\nexport function lookup() {}');
  await fs.writeFile(path.join(source, "index.ts"), 'import {\n  lookup,\n} from "./service.js";\nlookup();');
  await fs.writeFile(path.join(source, "api.test.ts"), 'import "./index.js";\nimport "./absent.js";');
  const config = await loadConfig({ WORKSPACE_MCP_ROOTS: "fixture=" + root });
  return { config, source };
}

test("NodeNext imports, missing relative modules, file scopes and cyclic reverse impact", async t => {
  const { config } = await fixture(t);
  const graph = await importGraph(config, { path: "demo/src" }) as any;
  assert.equal(graph.edges.find((e: any) => e.from === "index.ts").resolvedPath, "service.ts");
  const missing = graph.edges.find((e: any) => e.module === "./absent.js");
  assert.equal(missing.external, false);
  assert.equal(missing.resolution, "unresolved");
  const single = await projectMap(config, { path: "demo/src/service.ts" }) as any;
  assert.equal(single.basePath, "demo/src");
  assert.deepEqual(single.files.map((f: any) => f.path), ["service.ts"]);
  await fs.mkdir(path.join(config.root, "demo", ".local"));
  await fs.writeFile(path.join(config.root, "demo", ".local", "old.ts"), "export function lookup() {}");
  const scan = await scanCode(config, { path: "demo" }, true);
  assert.equal(scan.excludedLocalDirectories, 1);
  assert.equal((await scanCode(config, { path: "demo/.local" }, true)).files.length, 1);
  const opts = { symbol: "lookup", includeTests: true, limit: 10, depth: 3 };
  const { data } = summarizeCode(scan, opts);
  assert.deepEqual(data.impact?.map(e => [e.path, e.hop, e.test]),
    [["demo/src/index.ts", 1, false], ["demo/src/api.test.ts", 2, true]]);
  assert.equal(data.counts.references, 2);
  const limited = summarizeCode(scan, { ...opts, limit: 1 });
  assert.ok(limited.reasons.includes("result_limit"));
  assert.equal(limited.data.affectedFiles, 2);
  assert.equal(limited.data.impact?.length, 1);
  assert.equal(summarizeCode(scan, { ...opts, includeTests: false }).data.counts.tests, 0);
  config.maxCodeTotalBytes = 1;
  const partial = summarizeCode(await scanCode(config, { path: "demo" }), opts);
  assert.ok(partial.reasons.includes("scan_source_bytes"));
});

test("engineering HTTP profiles isolate sessions and return bounded root-relative evidence", async t => {
  const { config, source } = await fixture(t);
  const server = await startWorkspaceHttpServer(config, { host: "127.0.0.1", port: 0 });
  t.after(() => server.close());
  const full = new Client({ name: "full", version: "1" });
  const compact = new Client({ name: "compact", version: "1" });
  const url = server.url + "/compact";
  const transport = new StreamableHTTPClientTransport(new URL(url));
  const legacy = new StreamableHTTPClientTransport(new URL(server.url));
  try {
    const discovery = await fetch(server.url, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "server/discover", id: 1 }) });
    assert.equal(discovery.status, 400);
    assert.equal(server.sessionStats().discoveryProbes, 1);
    assert.equal(server.sessionStats().created, 0);
    await full.connect(legacy);
    await compact.connect(transport);
    const { tools } = await compact.listTools();
    assert.deepEqual(tools.map(t => t.name).sort(), [
      "workspace_info", "list_projects", "list_dir", "find_files", "search_text", "read_file", "read_files",
      "inspect_git", "inspect_project", "analyze_code", "investigate", "inspect_host",
    ].sort());
    assert.ok(tools.every(tool => tool.annotations?.readOnlyHint));
    const catalog = (await full.listTools()).tools;
    assert.equal(catalog.length, 57);
    assert.ok(catalog.some(t => t.name === "inspect_host"));
    assert.equal(server.sessionStats().toolListHttp200, 2);
    for (const name of ["analyze_code", "investigate"]) {
      const schema = catalog.find(tool => tool.name === name)!.inputSchema;
      assert.doesNotMatch(JSON.stringify(schema), /\\p\{/);
    }
    const symbol = (value: string) => compact.callTool({ name: "analyze_code", arguments: { path: "demo", symbol: value } });
    assert.equal((await symbol("x.y")).isError, true);
    assert.notEqual((await symbol("變數_1")).isError, true);
    const host = tools.find(t => t.name === "inspect_host")!;
    assert.equal(host.inputSchema.additionalProperties, false);
    assert.equal(host.annotations?.openWorldHint, false);
    assert.equal(host.annotations?.destructiveHint, false);
    for (const args of [{ path: "." }, { sampleMs: 1 }, { sampleMs: 2001 }, { sections: [] }, { sections: ["files"] },
      { sections: ["sensors"] }, { sections: ["smart"] }, { sections: ["hardware"], query: "SELECT *" }, { detail: "raw" }]) {
      assert.equal((await compact.callTool({ name: "inspect_host", arguments: args })).isError, true);
    }
    for (const [endpoint, session] of [[server.url, transport.sessionId!], [url, legacy.sessionId!]]) {
      const wrong = await fetch(endpoint, { method: "DELETE", headers: { "mcp-session-id": session } });
      assert.equal(wrong.status, 404);
    }
    const call = async (name: string, args: Record<string, unknown>) =>
      (await compact.callTool({ name, arguments: args })).structuredContent as any;
    assert.equal((await call("workspace_info", {})).toolProfile, "compact");
    const hostReport = await call("inspect_host", { sampleMs: 250 });
    assert.equal(hostReport.cpu.status, "OK");
    assert.ok(!hostReport.processes && !hostReport.hardware && !hostReport.gpu);
    const health = await call("inspect_host", { sections: ["health"], detail: "detailed", sampleMs: 250 });
    assert.deepEqual(health.health.map((item: any) => item.metric), ["cpu", "memory", "C", "D"]);
    assert.equal(health.cpu.status, "OK", JSON.stringify(health.cpu));
    assert.equal(health.cpu.logicalUsagePercent.length, Math.min(256, health.cpu.logicalProcessors));
    assert.ok(!health.processes);
    assert.ok(hostReport.memory.totalBytes > 0);
    for (const disk of Object.values<any>(hostReport.disks)) {
      if (disk.status === "OK") assert.ok(disk.totalBytes > 0);
      else assert.ok(disk.reason && !("freeBytes" in disk));
    }
    const memoryOnly = await call("inspect_host", { sections: ["memory"] });
    assert.ok(memoryOnly.memory && !memoryOnly.cpu && !memoryOnly.disks);
    const overview = await call("inspect_project", { project: "demo" });
    assert.equal(overview.status, "PARTIAL");
    assert.equal(overview.sections.find((s: any) => s.name === "git").status, "UNSUPPORTED");
    assert.ok(!JSON.stringify(overview).includes("hidden-command"));
    const report = await call("investigate", { project: "demo", focus: ["lookup"], symbol: "lookup",
      includeGit: false, target: "project_reading" });
    assert.deepEqual(report.sections.map((s: any) => s.name), ["code", "context", "runtime"]);
    assert.equal(report.sections[0].data.definitions[0].path, "demo/src/service.ts");
    assert.equal(report.sections[0].data.counts.hits, 3);
    assert.deepEqual(report.summary.relatedFiles[0].roles, ["dependent", "keyword", "reference"]);
    assert.equal(report.sections[2].data.identity.value.applicationVersion, config.runtimeIdentity.applicationVersion);
    assert.equal(report.sections[1].data.files[0].headings[0].title, "# Demo");
    await fs.writeFile(path.join(source, "service.ts"), "export function changed() {}");
    const refreshed = await call("analyze_code", { path: "demo/src/service.ts", symbol: "changed" });
    assert.equal(refreshed.sections[0].data.counts.definitions, 1);
    for (const [name, args] of [
      ["read_file", { path: "demo/README.md", delivery: "resource" }],
      ["read_files", { files: [{ path: "demo/README.md", delivery: "resource" }] }],
      ["investigate", { project: "demo", action: "restart" }],
      ["inspect_project", { project: "../" }],
      ["analyze_code", { path: "demo/.env" }],
      ["analyze_code", { path: "demo", symbol: ".*" }],
      ["mcp_component_restart", {}],
    ] as const) {
      const result = await compact.callTool({ name, arguments: args });
      assert.equal(result.isError, true, name);
    }
    assert.equal((await full.callTool({ name: "analyze_code", arguments: { path: "demo" } })).isError, undefined);
  } finally {
    await Promise.all([full.close(), compact.close()]);
  }
});
