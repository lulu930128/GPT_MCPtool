import { RuntimeDiagnostics } from "../dist/src/runtime-diagnostics.js";
import { previewWorkPackage } from "../dist/src/work-package.js";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadBridgeConfig } from "../dist/src/config.js";
import { startBridgeHttpServer } from "../dist/src/http-server.js";
import { createBridgeRuntime } from "../dist/src/runtime.js";
import { SelfReloadClient, ReloadError } from "../dist/src/self-reload/client.js";

const root = await mkdtemp(join(tmpdir(), "codex-bridge-http-"));
const projectPath = join(root, "approved-project");
const projectsFile = join(root, "projects.json");
const dataDir = join(root, "runtime");
await mkdir(projectPath);
await writeFile(projectsFile, JSON.stringify({ projects: [{ id: "smoke", name: "Smoke project", path: projectPath }] }), "utf8");

const config = await loadBridgeConfig({
  ...process.env,
  CODEX_BRIDGE_PROJECT_ROOT: fileURLToPath(new URL("..", import.meta.url)),
  CODEX_BRIDGE_PROJECTS_FILE: projectsFile,
  CODEX_BRIDGE_DATA_DIR: dataDir,
  CODEX_BRIDGE_HTTP_PORT: "0",
  CODEX_BRIDGE_HTTP_TOKEN: "smoke-token",
});
assert.match(config.handoffDir, /[\\/]\.tmp[\\/]codex-inbox$/);
assert.ok(config.codexArgs.includes('default_permissions=":danger-full-access"'));
assert.ok(config.codexArgs.some((value) => value.includes("permissions.codex-bridge-read-only=")));
assert.ok(config.codexArgs.some((value) => value.includes("permissions.codex-bridge-workspace=")));
const handoffFilesystemRule = `${JSON.stringify(config.handoffDir)} = "read"`;
assert.equal(config.codexArgs.filter((value) => value.includes(handoffFilesystemRule)).length, 2);
for (const path of [join(config.projectRoot, ".local"), projectsFile, dataDir]) {
  assert.equal(config.codexArgs.filter((value) => value.includes(`${JSON.stringify(path)} = "deny"`)).length, 2);
}
if (process.platform === "win32") {
  const ccState = join(process.env.LOCALAPPDATA, "McpControlCenter");
  assert.equal(config.codexArgs.filter((value) => value.includes(`${JSON.stringify(ccState)} = "deny"`)).length, 2);
}
// Keep the real launch-policy checks above, but all smoke writes stay isolated.
config.handoffDir = join(root, "handoff");
config.codexHome = join(root,"fixture-home");
const diagnostics = new RuntimeDiagnostics(config);
const runtime = await createBridgeRuntime(config,diagnostics);
// Preset/catalog wiring is offline; never launch native discovery in this smoke.
runtime.controller.listModels = async () => [];
// Self-reload status otherwise spawns the real native pipe helper. Keep this
// isolated HTTP test independent of the machine's production owner and policy.
runtime.selfReload = new SelfReloadClient(runtime.store, async () => { throw new ReloadError("OWNER_UNAVAILABLE"); });
const handle = await startBridgeHttpServer(runtime, { host: "127.0.0.1", port: 0, bearerToken: "smoke-token" });
const client = new Client({ name: "codex-bridge-http-smoke", version: "1.1.0" });
const transport = new StreamableHTTPClientTransport(new URL(handle.url), {
  requestInit: { headers: { authorization: "Bearer smoke-token" } },
});

try {
  const healthResponse = await fetch(new URL("/health", handle.url));
  const health = await healthResponse.json();
  assert.equal(healthResponse.status, 200);
  assert.equal(health.ok, true);
  assert.deepEqual(health.projectIds, ["smoke"]);
  assert.match(health.buildId, /^[0-9a-f]{16}$/);
  assert.equal(JSON.stringify(health).includes(projectPath), false, "Health must not expose project paths.");

  const unauthorized = await fetch(handle.url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
  });
  assert.equal(unauthorized.status, 401);

  await client.connect(transport);
  const tools = (await client.listTools()).tools;
  const names = tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    "codex_approval_decide",
    "codex_artifact_get",
    "codex_artifact_list",
    "codex_artifact_read_chunk",
    "codex_bridge_status",
    "codex_conversation_get",
    "codex_conversation_list",
    "codex_conversation_send",
    "codex_direct_conversation_send",
    "codex_direct_job_cancel",
    "codex_direct_job_dispatch",
    "codex_direct_job_steer",
    "codex_direct_thread_compact",
    "codex_direct_thread_fork",
    "codex_direct_thread_review",
    "codex_image_stage",
    "codex_inventory",
    "codex_job_cancel",
    "codex_job_dispatch",
    "codex_job_get",
    "codex_job_preview",
    "codex_job_steer",
    "codex_local_thread_list",
    "codex_local_thread_read",
    "codex_model_list",
    "codex_pending_message",
    "codex_powershell_host_preflight",
    "codex_powershell_job_preview",
    "codex_powershell_normal_execute",
    "codex_powershell_preview",
    "codex_powershell_receipt",
    "codex_powershell_review_decide",
    "codex_powershell_review_get",
    "codex_powershell_review_receipt",
    "codex_powershell_review_request",
    "codex_powershell_status",
    "codex_privileged_preview",
    "codex_privileged_status",
    "codex_runtime_status",
    "codex_self_reload_approve",
    "codex_self_reload_challenge",
    "codex_self_reload_preview",
    "codex_self_reload_receipt",
    "codex_self_reload_request",
    "codex_self_reload_status",
    "codex_text_bundle_append",
    "codex_text_bundle_begin",
    "codex_text_bundle_finalize",
    "codex_thread_inspect",
    "codex_thread_manage",
    "codex_unified_conversation_get",
    "codex_unified_conversation_list",
    "codex_usage_status",
    "codex_workspace_read",
    "render_codex_console",
  ]);
  for (const action of [
    "codex_self_reload_approve",
    "codex_self_reload_challenge",
    "codex_approval_decide",
    "codex_artifact_read_chunk",
    "codex_image_stage",
    "codex_conversation_send",
    "codex_job_cancel",
    "codex_job_dispatch",
    "codex_job_steer",
    "codex_local_thread_list",
    "codex_local_thread_read",
    "codex_thread_inspect",
    "codex_thread_manage",
    "codex_unified_conversation_get",
    "codex_unified_conversation_list",
    "codex_text_bundle_append",
    "codex_text_bundle_begin",
    "codex_text_bundle_finalize",
  ]) {
    assert.deepEqual(tools.find((tool) => tool.name === action)?._meta?.ui?.visibility, ["app"], `${action} must be app-only`);
  }
  // Real HTTP/MCP validation; this temporary runtime has no installed Host.
  const normalTool = tools.find((tool) => tool.name === "codex_powershell_normal_execute");
  assert.equal(normalTool.annotations.readOnlyHint, false);
  assert.notDeepEqual(normalTool._meta?.ui?.visibility, ["app"]);
  assert.deepEqual(Object.keys(normalTool.inputSchema.properties).sort(), ["digest", "request", "requestId", "userIntent"]);
  assert.equal(normalTool.inputSchema.additionalProperties, false);
  const directSchema = normalTool.inputSchema.properties.request;
  const directFields = ["args", "contentPolicy", "cwd", "dataClassification", "executionMode", "idempotencyKey",
    "origin", "projectId", "risk", "scriptSnapshot", "sideEffects", "target"];
  assert.deepEqual(Object.keys(directSchema.properties).sort(), directFields);
  assert.deepEqual([...directSchema.required].sort(), directFields);
  assert.equal(directSchema.additionalProperties, false);
  assert.deepEqual(directSchema.properties.contentPolicy.enum,
    ["PERSONAL_PUBLIC_NO_SECRETS", "PERSONAL_PUBLIC_NO_SECRETS_OR_REGULATED_ORDERS"]);
  const proposal = await client.callTool({ name: "codex_powershell_review_request", arguments: {
    origin: "DIRECT", projectId: "smoke", dataClassification: "personal", idempotencyKey: randomUUID(),
    userIntent: "EXPLICIT_USER_REQUEST", contentPolicy: "PERSONAL_PUBLIC_NO_SECRETS_OR_REGULATED_ORDERS",
    target: "isolated HTTP smoke", executionMode: "NORMAL", cwd: projectPath,
    scriptSnapshot: "[Console]::Out.WriteLine('NORMAL_E2E_OK')", args: [], risk: "stdout only", sideEffects: "none",
  } });
  assert.notEqual(proposal.isError, true);
  assert.match(proposal.structuredContent.requestId, /^[0-9a-f-]{36}$/);
  assert.match(proposal.structuredContent.digest, /^[0-9a-f]{64}$/);
  const binding = { requestId: proposal.structuredContent.requestId, digest: proposal.structuredContent.digest,
    userIntent: "EXPLICIT_USER_EXECUTION_REQUEST" };
  const forged = await client.callTool({ name: normalTool.name, arguments: { ...binding, approved: true } });
  assert.equal(forged.isError, true);
  const execution = await client.callTool({ name: normalTool.name, arguments: binding });
  assert.equal(execution.isError, true);
  assert.equal(execution.structuredContent.code, "NORMAL_DEPLOYMENT_MISSING", JSON.stringify(execution));
  assert.equal(execution.structuredContent.retryAllowed, false);
  assert.equal(execution.structuredContent.nextAction, "DEPLOY_COMPATIBLE_CONTROL_CENTER_HOST");
  assert.equal(execution.structuredContent.receipt.hostApproval.state, "NOT_ADMITTED");
  assert.equal(execution.structuredContent.receipt.osExecutionReceipt, null);
  assert.equal(await runtime.approvalStore.readReviewExecution(binding.requestId), undefined);
  const directRequest = { origin: "DIRECT", projectId: "smoke", dataClassification: "personal",
    idempotencyKey: randomUUID(), contentPolicy: "PERSONAL_PUBLIC_NO_SECRETS", target: "isolated inline HTTP smoke",
    executionMode: "NORMAL", cwd: projectPath, scriptSnapshot: "[Console]::Out.WriteLine('INLINE_NORMAL_OK')",
    args: ["", "exact argument"], risk: "stdout only", sideEffects: "none" };
  for (const patch of [{ approved: true }, { origin: "CODEX_DERIVED" }, { executionMode: "ADMIN" },
    { args: [null] }, { jobId: randomUUID() }]) {
    const malformed = await client.callTool({ name: normalTool.name, arguments: {
      request: { ...directRequest, ...patch }, userIntent: binding.userIntent,
    } });
    assert.equal(malformed.isError, true);
    assert.equal(await runtime.approvalStore.readReviewByIdempotencyKey(directRequest.idempotencyKey), undefined);
  }
  const ambiguous = await client.callTool({ name: normalTool.name, arguments: { ...binding, request: directRequest } });
  assert.equal(ambiguous.isError, true, "Inline and legacy bindings cannot be submitted together.");
  assert.equal(await runtime.approvalStore.readReviewByIdempotencyKey(directRequest.idempotencyKey), undefined);
  const inlineExecution = await client.callTool({ name: normalTool.name, arguments: {
    request: directRequest, userIntent: binding.userIntent,
  } });
  assert.equal(inlineExecution.isError, true);
  assert.equal(inlineExecution.structuredContent.code, "NORMAL_DEPLOYMENT_MISSING", JSON.stringify(inlineExecution));
  assert.equal(inlineExecution.structuredContent.retryAllowed, false);
  assert.equal(inlineExecution.structuredContent.receipt.hostApproval.state, "NOT_ADMITTED");
  assert.equal(inlineExecution.structuredContent.receipt.osExecutionReceipt, null);
  const savedInline = await runtime.approvalStore.readReviewByIdempotencyKey(directRequest.idempotencyKey);
  assert.ok(savedInline, "Inline input saves an exact non-executed request before Host dispatch.");
  for (const key of directFields) assert.deepEqual(savedInline.request[key], directRequest[key], key);
  assert.equal(await runtime.approvalStore.readReviewExecution(savedInline.request.requestId), undefined);
  const inlineReceipt = await client.callTool({ name: "codex_powershell_receipt", arguments: {
    idempotencyKey: directRequest.idempotencyKey,
  } });
  assert.notEqual(inlineReceipt.isError, true);
  assert.equal(inlineReceipt.structuredContent.requestId, savedInline.request.requestId);
  assert.equal(inlineReceipt.structuredContent.digest, savedInline.digest);
  assert.equal(runtime.controller.status, "idle", "NORMAL rejection must not start App Server.");
  const privilegedStatus = await client.callTool({ name: "codex_privileged_status", arguments: {} });
  assert.equal(privilegedStatus.structuredContent.deployment, "NOT DEPLOYED");
  assert.equal(privilegedStatus.structuredContent.writeProtection, "NOT ENFORCED");
  const privilegedPreview = await client.callTool({ name: "codex_privileged_preview", arguments: { operationId: "diagnostics.os_summary" } });
  assert.equal(privilegedPreview.structuredContent.mode, "dry_run");
  assert.equal(privilegedPreview.structuredContent.execution, "not_executed");
  assert.equal(runtime.store.list().length, 0, "Broker preview must not create a Codex job.");
  assert.equal(runtime.controller.status, "idle", "Broker tools must not start App Server.");
  const reloadStatus = await client.callTool({ name: "codex_self_reload_status", arguments: {} });
  assert.equal(reloadStatus.structuredContent.deployment, "NOT_DEPLOYED");
  assert.equal(runtime.store.selfReloadDrain, null, "Read-only reload status cannot acquire admission.");
  assert.equal(tools.find((tool) => tool.name === "codex_self_reload_request").annotations.readOnlyHint, false);
  assert.equal(tools.find((tool) => tool.name === "render_codex_console")?._meta?.ui?.resourceUri, "ui://codex-bridge/chat-workspace-v20.html");
  for (const name of names.filter((name) => name.startsWith("codex_direct_") || name === "codex_model_list")) {
    assert.notDeepEqual(tools.find((tool) => tool.name === name)?._meta?.ui?.visibility, ["app"]);
    const properties = tools.find((tool) => tool.name === name)?.inputSchema.properties;
    for (const forbidden of ["cwd", "approvalPolicy", "network", "sandbox", "companyAuthorizationConfirmed"]) assert.equal(properties?.[forbidden], undefined);
    if (["codex_direct_job_dispatch", "codex_direct_conversation_send", "codex_direct_job_steer"].includes(name)) {
      assert.deepEqual(properties?.approvalReviewer?.enum, ["user", "auto_review"]);
      assert.equal(properties?.approvalReviewer?.default, undefined, "Defaults are resolved by work-package/controller, not transport.");
    } else assert.equal(properties?.approvalReviewer, undefined);
  }
  const directInput = { projectId: "smoke", title: "Direct smoke", objective: "Inspect only", modelPreset: "gpt-6.2-sol/medium", dataClassification: "personal", idempotencyKey: "direct-http-smoke" };
  for (const [change, code] of [[{ projectId: "unknown" }, "DIRECT_PROJECT_NOT_ALLOWLISTED"], [{ dataClassification: "company_approved" }, "DIRECT_COMPANY_AUTHORIZATION_REQUIRES_APP"]]) {
    const rejected = await client.callTool({ name: "codex_direct_job_dispatch", arguments: { ...directInput, ...change } });
    assert.equal(rejected.structuredContent?.error?.code, code);
  }
  // Exercise wire normalization without starting a real model turn.
  const originalDispatch = runtime.controller.dispatch.bind(runtime.controller);
  try {
    for (const reviewer of [undefined, "auto_review", "user"]) {
      runtime.controller.dispatch = async (input) => {
        assert.equal(input.source, "model_direct");
        assert.equal(input.preview.workPackage.approvalReviewer, reviewer ?? "auto_review");
        assert.equal(input.preview.workPackage.executionMode, "plan");
        throw new Error("Offline dispatch wiring verified");
      };
      const wired = await client.callTool({ name: "codex_direct_job_dispatch", arguments: { ...directInput, ...(reviewer ? { approvalReviewer: reviewer } : {}) } });
      assert.match(wired.content[0].text, /Offline dispatch wiring verified/);
    }
  } finally { runtime.controller.dispatch = originalDispatch; }
  const originalMessage = runtime.controller.directMessage.bind(runtime.controller);
  try {
    for (const name of ["codex_direct_conversation_send", "codex_direct_job_steer"]) {
      for (const reviewer of [undefined, "auto_review", "user"]) {
        runtime.controller.directMessage = async (input, expectedTurnId, steerOnly) => {
          assert.equal(input.approvalReviewer, reviewer, "Omission must reach the controller for sticky inheritance.");
          assert.equal(expectedTurnId, "offline-turn");
          assert.equal(steerOnly, name === "codex_direct_job_steer");
          throw new Error("Offline continuation wiring verified");
        };
        const wired = await client.callTool({ name, arguments: {
          jobId: randomUUID(), clientMessageId: "reviewer-http-smoke", message: "Inspect", expectedTurnId: "offline-turn",
          dataClassification: "personal", ...(reviewer ? { approvalReviewer: reviewer } : {}),
        } });
        assert.match(wired.content[0].text, /Offline continuation wiring verified/);
      }
    }
  } finally { runtime.controller.directMessage = originalMessage; }
  const invalidReviewer = await client.callTool({ name: "codex_direct_job_dispatch", arguments: { ...directInput, approvalReviewer: "always_allow" } });
  assert.equal(invalidReviewer.isError, true);

  // Exercise all new handlers through real MCP/HTTP with isolated controller fixtures.
  for (const [name, method, args] of [
    ["codex_usage_status", "usageStatus", {}],
    ["codex_runtime_status", "runtimeStatus", { projectId: "smoke" }],
    ["codex_inventory", "inventory", { projectId: "smoke", kind: "hooks" }],
  ]) {
    const tool = tools.find((candidate) => candidate.name === name);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.notDeepEqual(tool._meta?.ui?.visibility, ["app"]);
    const original = runtime.controller[method];
    runtime.controller[method] = async (...received) => {
      if (method !== "usageStatus") assert.equal(received[0], "smoke");
      if (method === "inventory") assert.equal(received[1], "hooks");
      return { probe: "offline", component: { status: "unavailable", code: "UNSUPPORTED" } };
    };
    try {
      const response = await client.callTool({ name, arguments: args });
      assert.notEqual(response.isError, true);
      assert.equal(response.structuredContent.component.status, "unavailable");
    } finally { runtime.controller[method] = original; }
  }
  const originalThreadAction = runtime.controller.directThreadAction;
  try {
    for (const kind of ["compact", "review", "fork"]) {
      runtime.controller.directThreadAction = async (receivedKind, input) => {
        assert.equal(receivedKind, kind);
        assert.equal(input.expectedThreadId, "offline-thread");
        assert.equal(input.expectedTurnId, "offline-turn");
        assert.equal(input.cwd, undefined);
        return { accepted: false, delivery: "unknown" };
      };
      const response = await client.callTool({ name: `codex_direct_thread_${kind}`, arguments: {
        jobId: randomUUID(), requestId: "offline-action", expectedThreadId: "offline-thread", expectedTurnId: "offline-turn",
      } });
      assert.equal(response.structuredContent.delivery, "unknown");
    }
  } finally { runtime.controller.directThreadAction = originalThreadAction; }
  for (const name of ["codex_inventory", "codex_runtime_status"]) {
    const response = await client.callTool({ name, arguments: { projectId: "unknown" } });
    assert.equal(response.structuredContent.error.code, "DIRECT_PROJECT_NOT_ALLOWLISTED");
  }
  for (const name of ["codex_usage_status", "codex_runtime_status", "codex_inventory", "codex_direct_thread_compact", "codex_direct_thread_review", "codex_direct_thread_fork"]) {
    const properties = tools.find((tool) => tool.name === name).inputSchema.properties;
    for (const forbidden of ["method", "params", "cwd", "path", "command", "config", "sandbox", "permissions", "delivery", "forceReload", "threadId"]) assert.equal(properties[forbidden], undefined);
    if (name==="codex_direct_thread_review") {
      const targets = properties.target.anyOf ?? properties.target.oneOf;
      assert.deepEqual(targets.map(t=>t.properties.type.const),["uncommittedChanges","baseBranch","commit","custom"]);
      assert.ok(targets.every(t=>t.additionalProperties===false));
    } else assert.equal(properties.target,undefined);
  }

  const statusResult = await client.callTool({ name: "codex_bridge_status", arguments: {} });
  assert.equal(statusResult.structuredContent?.service, "codex-handoff-bridge");
  assert.ok(Array.isArray(statusResult.structuredContent?.models));
  const text = "Smoke engineering specification.";
  const sha256 = createHash("sha256").update(text).digest("hex");
  const beginResult = await client.callTool({
    name: "codex_text_bundle_begin",
    arguments: {
      clientTransferId: randomUUID(),
      projectId: "smoke",
      fileName: "engineering_spec.txt",
      mimeType: "text/plain",
      dataClassification: "public",
      totalChars: text.length,
      totalBytes: Buffer.byteLength(text),
      sha256,
      chunkCount: 1,
    },
  });
  const bundleId = beginResult.structuredContent?.bundleId;
  assert.match(bundleId, /^[0-9a-f-]{36}$/);
  await client.callTool({
    name: "codex_text_bundle_append",
    arguments: { bundleId, index: 0, content: text, sha256 },
  });
  const finalized = await client.callTool({
    name: "codex_text_bundle_finalize",
    arguments: { bundleId },
  });
  assert.equal(finalized.structuredContent?.status, "finalized");

  const previewResult = await client.callTool({
    name: "codex_job_preview",
    arguments: { projectId: "smoke", title: "Smoke preview", objective: "Verify the non-mutating contract.", modelPreset: "gpt-6.2-sol/medium", inputBundleIds: [bundleId] },
  });
  assert.match(previewResult.structuredContent?.previewDigest, /^[0-9a-f]{64}$/);
  assert.equal(runtime.store.list().length, 0, "Preview must not create a job.");
  assert.deepEqual(tools.find((tool) => tool.name === "codex_job_get")?.inputSchema?.properties?.recovery?.enum,
    ["snapshot", "native"], "The read tool must expose separate snapshot and native recovery modes.");

  const resources = await client.listResources();
  assert.ok(resources.resources.some((resource) => resource.uri === "ui://codex-bridge/chat-workspace-v20.html"));
  const widget = await client.readResource({ uri: "ui://codex-bridge/chat-workspace-v20.html" });
  assert.equal(runtime.controller.status, "idle", "Offline HTTP smoke must not start App Server.");
  assert.equal(widget.contents[0]?.mimeType, "text/html;profile=mcp-app");
  assert.match(widget.contents[0]?.text || "", /ui\/initialize/);
  assert.match(widget.contents[0]?.text || "", /ui\/request-display-mode/);
  assert.match(widget.contents[0]?.text || "", /id="reviewer"/);
  assert.match(widget.contents[0]?.text || "", /codex_unified_conversation_list/);
  assert.match(widget.contents[0]?.text || "", /本機歷史 · 可續作/);
  assert.match(widget.contents[0]?.text || "", /本機歷史 · 受保護/);

  const previewCreatedJobs = runtime.store.list().length;
  const fixture = previewWorkPackage({projectId:"smoke",title:"poll",objective:"fixture-only telemetry"});
  const {record} = await runtime.store.create({...fixture,project:config.projects.get("smoke"),idempotencyKey:randomUUID()});
  const connection = randomUUID(), first = randomUUID();
  const poll = async args => client.callTool({name:"codex_job_get",arguments:{jobId:record.id,...args}});
  const initial = await poll({poll:{connection,id:first}});
  assert.equal(initial._meta.bridgeInstance,diagnostics.instance);
  await runtime.store.applyConversationNotification(record.id,{method:"item/agentMessage/delta",params:{threadId:"thread",turnId:"turn",itemId:"item",delta:"sentinel-private"}});
  const ack = {id:first,connection,jobId:record.id,instance:diagnostics.instance,revision:initial.structuredContent.nextConversationRevision,
    outcome:"applied",at:Date.now(),elapsedMs:6,renderMs:2,hidden:false};
  const next = await poll({afterConversationRevision:ack.revision, poll:{connection,id:randomUUID(),previous:ack,
    knownState:{jobId:record.id,instance:diagnostics.instance,stateVersion:initial.structuredContent.stateVersion}}});
  assert.equal(next.structuredContent.sameJobState,true);
  assert.ok(!("messages" in next.structuredContent));
  const otherInstance = await poll({afterConversationRevision:ack.revision,poll:{connection,id:randomUUID(),
    knownState:{jobId:record.id,instance:randomUUID(),stateVersion:initial.structuredContent.stateVersion}}});
  assert.ok(Array.isArray(otherInstance.structuredContent.messages));
  assert.equal(next.structuredContent.conversationChanges[0].revision,1);
  diagnostics.record("heartbeat");
  const persisted = await readFile(diagnostics.path,"utf8");
  assert.ok(!persisted.includes("sentinel-private") && !persisted.includes("fixture-only telemetry"));
  const groups = JSON.parse(persisted.trim().split("\n").at(-1)).groups;
  const applied = groups.find(g=>g.stage==="widget_ack" && g.sample.poll===first);
  assert.ok(applied.sample.http >= 0 && applied.sample.service >= 0 && applied.sample.bytes > 0);
  assert.equal(applied.sample.revision,0);
  const saved = await client.callTool({name:"codex_runtime_status",arguments:{projectId:"smoke",pipeline:{jobId:record.id,pollId:first}}});
  assert.ok(saved.structuredContent?.pipeline?.records.some(row=>row.groups.some(g=>g.stage==="widget_ack" && g.sample.poll===first)));
  const foreign = await client.callTool({name:"codex_runtime_status",arguments:{projectId:"smoke",pipeline:{jobId:randomUUID()}}});
  assert.ok(foreign.isError);
  assert.equal(runtime.controller.status,"idle");
  assert.equal(health.httpSessions.size, 0);
  assert.equal((await client.callTool({name:"codex_bridge_status", arguments:{}})).structuredContent.httpSessions.size, 1);
  assert.equal(saved.structuredContent.pipeline.records[0].workload.httpSessions.size, 1);
  // No live model. Exercise the actual MCP schemas, ownership and duplicate receipts.
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const stage = dataClassification => client.callTool({name:"codex_image_stage",arguments:{projectId:"smoke",dataClassification,png}});
  assert.equal((await stage("company_approved")).isError,true);
  assert.match((await stage("public")).structuredContent.id,/^[a-f0-9]{64}$/);
  const hits = await client.callTool({name:"codex_workspace_read",arguments:{projectId:"smoke",query:"fixture-only"}});
  assert.equal(hits.structuredContent.matches[0].jobId,record.id);
  await runtime.store.setThread(record.id,"thread");
  await runtime.store.setTurn(record.id,"turn");
  const pending = {jobId:record.id,threadId:"thread",expectedTurnId:"turn",requestId:randomUUID(),
    operation:{kind:"save",text:"fixture later"}};
  const save = () => client.callTool({name:"codex_pending_message",arguments:pending});
  assert.equal((await save()).structuredContent.accepted,true);
  assert.equal((await save()).structuredContent.delivery,"duplicate");
  const evidence = await client.callTool({name:"codex_workspace_read",arguments:{jobId:record.id}});
  assert.equal(evidence.structuredContent.turnId,"turn");
  assert.equal(evidence.structuredContent.pending.length,1);
  assert.equal(runtime.controller.status,"idle");
  await transport.terminateSession();
  assert.equal(handle.sessionStats().size, 0);
  assert.equal(handle.sessionStats().terminated, 1);

  console.log(JSON.stringify({
    ok: true,
    health: { version: health.version, buildId: health.buildId, controller: health.controller },
    toolCount: tools.length,
    normalExecution: "HTTP_SCHEMA_AND_NOT_DEPLOYED_VERIFIED_NO_OS_EXECUTION",
    appOnlyActions: 18,
    finalizedTextBundle: bundleId,
    widgetMimeType: widget.contents[0]?.mimeType,
    previewCreatedJobs, pollCorrelationVerified:true, workspaceVerified:true,
    pollReceipt:{socketBytes:applied.sample.bytes, httpMs:applied.sample.http, bridgeMs:applied.sample.service,
      widgetReportedMs:applied.sample.elapsedMs,widgetReportedRenderMs:applied.sample.renderMs,revision:applied.sample.revision},
  }, null, 2));
} finally {
  await client.close().catch(() => undefined);
  await handle.close();
  diagnostics.dispose();
  await rm(root, { recursive: true, force: true });
}
