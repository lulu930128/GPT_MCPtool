import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const endpoint = new URL(process.env.WORKSPACE_MCP_SMOKE_URL || "http://127.0.0.1:18787/mcp");
const token = process.env.WORKSPACE_MCP_SMOKE_TOKEN;
const pkg = JSON.parse(await fs.readFile(new URL("../package.json", import.meta.url), "utf8"));
const client = new Client({ name: "diagnostics-live-smoke", version: pkg.version });
const transport = new StreamableHTTPClientTransport(endpoint, {
  requestInit: { headers: token ? { authorization: `Bearer ${token}` } : {} },
});
const call = async (name, args) => {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 12_000 });
  assert.notEqual(result.isError, true, `${name}: ${JSON.stringify(result.structuredContent)}`);
  assert.equal(result.structuredContent?.ok === false, false, name);
  return result.structuredContent;
};
try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  const expected = ["check_tcp_port", "list_listening_ports", "inspect_port_owner", "resolve_dns", "ping_host", "http_health_check", "inspect_host"];
  for (const name of expected) {
    const tool = tools.find((item) => item.name === name);
    assert.ok(tool, `${name} not loaded`);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
    assert.equal(tool.inputSchema.additionalProperties, false);
  }
  const info = await call("workspace_info", {});
  const build = JSON.parse(await fs.readFile(new URL("../dist/build-info.json", import.meta.url), "utf8"));
  assert.equal(info.applicationVersion, pkg.version);
  assert.equal(info.toolContractVersion, pkg.toolContractVersion);
  assert.equal(info.buildId, build.buildId, "Runtime did not adopt current build");
  assert.ok(Date.parse(info.runtimeStartedAt) >= Date.parse(build.buildTime));
  if (process.env.WORKSPACE_MCP_SMOKE_PREVIOUS_STARTED_AT) {
    assert.notEqual(info.runtimeStartedAt, process.env.WORKSPACE_MCP_SMOKE_PREVIOUS_STARTED_AT);
  }
  assert.equal(tools.length, info.writeCapabilities.enabled ? 63 : 57);
  for (const [name,fields] of Object.entries({
    analyze_code:["cursor","pageFiles"],investigate:["mapping","logs","host","databaseFile"],
    inspect_runtime:["database","windows","container"],inspect_git:["cursor"],http_health_check:["projection","contract"],
  })) {
    const schema = tools.find(t => t.name === name)?.inputSchema;
    for (const key of fields) assert.ok(schema?.properties[key],name + "." + key);
  }
  const compact = new Client({ name:"workspace-compact-smoke", version:pkg.version });
  try {
    await compact.connect(new StreamableHTTPClientTransport(new URL(endpoint.href+"/compact"),{
      requestInit: { headers: token ? { authorization: "Bearer "+token } : {} },
    }));
    const catalog=(await compact.listTools()).tools;
    assert.equal(catalog.length,12);
    for (const name of ["analyze_code","investigate","inspect_git"]) {
      assert.deepEqual(catalog.find(t=>t.name===name)?.inputSchema,tools.find(t=>t.name===name)?.inputSchema);
    }
    const probe=await compact.callTool({name:"workspace_info",arguments:{}});
    assert.equal(probe.structuredContent?.toolProfile,"compact");
    assert.equal(probe.structuredContent?.buildId,info.buildId);
    console.log(JSON.stringify({compactTools:catalog.length,matchedSchemas:3}));
  } finally { await compact.close(); }
  const snapshot = await call("inspect_host", {});
  if (process.platform === "win32" && process.arch === "x64") {
    const sections = ["hardware", "gpu", "storage", "display", "network", "peripherals", "power", "processes"];
    const extended = await call("inspect_host", { sections, detail: "summary" });
    for (const key of sections) assert.ok(["OK", "PARTIAL", "UNAVAILABLE"].includes(extended[key]?.status), key);
    assert.ok(extended.hardware.processors?.length > 0);
    assert.ok(extended.power.system.uptimeSeconds >= 0);
    assert.doesNotMatch(JSON.stringify(extended), /"(serialNumber|macAddress|ipAddress|commandLine|deviceId|pnpDeviceId|executablePath)":/i);
    console.log(JSON.stringify({ sections: Object.fromEntries(sections.map(key => [key, extended[key].status])) }));
  }
  assert.equal(snapshot.cpu.status, "OK");
  assert.ok(snapshot.memory.totalBytes > 0);
  for (const disk of [snapshot.disks.C, snapshot.disks.D]) {
    assert.ok(disk.status === "OK" ? disk.totalBytes > 0 : disk.reason);
  }
  // Probes observe the managed listener, never start a replacement server.
  const host = endpoint.hostname.replace(/^\[|\]$/g, "");
  const port = Number(endpoint.port || (endpoint.protocol === "https:" ? 443 : 80));
  const tcp = await call("check_tcp_port", { host, port });
  assert.equal(tcp.connected, true);
  const listeners = await call("list_listening_ports", { port, maxResults: 10 });
  assert.ok(listeners.listeners.length > 0);
  const owners = await call("inspect_port_owner", { port, maxResults: 10 });
  assert.ok(owners.listeners.some((item) => item.pid > 0));
  for (const item of owners.listeners) {
    if (item.identityStatus === "observed") assert.ok(item.processName);
    else {
      assert.equal(item.identityStatus, "unavailable");
      assert.equal(item.processName, null);
      assert.ok(item.identityCode);
      assert.equal(owners.partial, true);
    }
  }
  const dns = await call("resolve_dns", { hostname: "example.com", family: "ipv4", maxResults: 5 });
  assert.ok(dns.addresses.length > 0);
  const ping = await call("ping_host", { host: "127.0.0.1" });
  assert.equal(ping.exitCode, 0);
  assert.equal(ping.echoReplyObserved, true);
  const health = await call("http_health_check", { url: new URL("/health", endpoint).href, maxBodyBytes: 256 });
  assert.equal(health.statusCode, 200);
  assert.equal(health.healthy, true);
  const projection=await call("http_health_check",{url:new URL("/health",endpoint).href,projection:"health",contract:"ok"});
  assert.equal(projection.application.state,"HEALTHY");
  assert.equal(projection.bodyPreview,"");
  const missing = await call("http_health_check", { url: new URL("/diagnostics-smoke-not-found", endpoint).href });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.healthy, false);
  console.log(JSON.stringify({ ok: true, applicationVersion: info.applicationVersion,
    toolContractVersion: info.toolContractVersion, buildId: info.buildId, runtimeStartedAt: info.runtimeStartedAt,
    toolCount: tools.length, verifiedTools: expected, listenerPids: owners.listeners.map((item) => item.pid),
    ownerIdentityComplete: owners.identityComplete, ownerIdentityCode: owners.identityCode,
    dnsRecords: dns.addresses.length, pingEchoObserved: ping.echoReplyObserved, healthStatus: health.statusCode,
    non2xxStatus: missing.statusCode }, null, 2));
} finally { await client.close(); }
