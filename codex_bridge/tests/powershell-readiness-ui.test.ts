import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { deploymentStatus } from "../src/powershell-approval/contract.js";
import { registerPowerShellApprovalTools } from "../src/powershell-approval/tools.js";

// Run from the component root; no live dist, private state, controller or external IO.
const html = readFileSync("web/codex-console.html", "utf8");
const script = html.match(/<script>([\s\S]*?)<\/script>/)![1]!;
const jobId = "11111111-1111-4111-8111-111111111111";
const otherJobId = "22222222-2222-4222-8222-222222222222";
const job = { id: jobId, projectId: "p", dataClassification: "personal", directActionHistoryEligible: true };
const preview = {
  availability: "AVAILABLE", jobId, executes: false, createsRequest: false, createsGrant: false, requiresPassword: false,
  executionPolicy: { NORMAL: "OFF", ADMIN: "OFF" },
  commandFailureDiagnostics: { evidenceStatus: "OBSERVED_NONZERO", scope: "bounded_saved_conversation", cause: "UNKNOWN",
    permissionAttribution: "UNVERIFIED", truncated: true,
    failures: [{ jobId, observedStatus: "completed", evidenceStatus: "OBSERVED_NONZERO", exitCode: 7 }] },
};
const names = ["openOperatorStatus", "loadOperatorStatus", "renderOperatorStatus", "loadPowerShellReceipt", "renderPowerShellReceipt", "operatorPart", "statusCard", "statusRows",
  "statusDetails", "usageRateLimits", "unixTime", "formatTime", "metric", "escapeHtml", "escapeAttr", "formatBytes"];
const source = names.map((name) => {
  const start = script.indexOf("        function " + name + "(");
  assert.ok(start >= 0, name);
  const next = script.slice(start + 1).search(/\n        (?:(?:async )?function |bridgeReady\.then)/);
  assert.ok(next >= 0, name);
  return script.slice(start, start + 1 + next);
}).join("\n");

function fixture(selectedJob: any = job, configured = true, respond?: (name: string, args: any) => any) {
  const nodes = new Map<string, any>();
  const element = (id: string) => {
    if (!nodes.has(id)) nodes.set(id, { open: false, innerHTML: "", textContent: "", disabled: false,
      showModal() { this.open = true; }, setAttribute() {}, querySelectorAll: () => [] });
    return nodes.get(id);
  };
  const calls: { name: string; args: any; options: any }[] = [];
  const state: any = { selectedProjectId: "p", selectedJob, displayMode: "fullscreen", operatorRead: null };
  const scope: any = { state, $: element, currentProject: () => ({ name: "測試專案" }), isOperableProjectId: () => configured,
    callTool: async (name: string, args: any, options: any) => {
      calls.push({ name, args, options });
      if (respond) return respond(name, args);
      return name === "codex_powershell_status" ? deploymentStatus() : name === "codex_powershell_job_preview" ? preview : {};
    } };
  new Script(source + "\nglobalThis.api = { openOperatorStatus, loadOperatorStatus, renderOperatorStatus, loadPowerShellReceipt, renderPowerShellReceipt };").runInNewContext(scope);
  const api = scope.api as { openOperatorStatus: () => Promise<void>; loadOperatorStatus: (force: boolean) => Promise<void>; renderOperatorStatus: () => void;
    loadPowerShellReceipt: () => Promise<void>; renderPowerShellReceipt: (receipt: unknown, requestId: string) => string };
  return { ...api, state, element, calls, rendered: () => element("#operator-content").innerHTML as string };
}

test("configured NORMAL shows local confirmation while malformed ON claims stay unavailable", async () => {
  const status = { enabled: true, deployment: "LOCAL_CONFIRMATION_REQUIRED", protectedHost: "UNVERIFIED",
    NORMAL: "LOCAL_HOST_CONFIRMATION_REQUIRED", ADMIN: "BLOCKED_AWAITING_LOCAL_UAC",
    executionPolicy: { NORMAL: "PER_REQUEST_LOCAL_CONFIRMATION", ADMIN: "OFF" },
    normalExecution: { configured: true, currentHostVerified: false, consent: "WINDOWS_LOCAL_HOST_EACH_REQUEST" } };
  const f = fixture(job, true, name => name === "codex_powershell_status" ? status : preview);
  await f.openOperatorStatus(); assert.match(f.rendered(), /NORMAL 每筆本機確認 · ADMIN OFF/);
  assert.match(f.rendered(), /目前 Host 身分仍須每次 Native IPC 驗證/);
  for (const invalid of [{ ...status, ADMIN: "ON" }, { ...status, normalExecution: { ...status.normalExecution, currentHostVerified: true } }]) {
    const bad = fixture(job, true, name => name === "codex_powershell_status" ? invalid : preview);
    await bad.openOperatorStatus(); assert.doesNotMatch(bad.rendered(), /NORMAL 每筆本機確認 · ADMIN OFF/);
  }
});

test("daily DIRECT configuration is independent of cached Host checks and never starts a probe", async () => {
  const status = { ...deploymentStatus(), enabled: true, deployment: "AUTHENTICATED_DIRECT_REQUEST_REQUIRED",
    NORMAL: "AUTHENTICATED_DIRECT_REQUEST_REQUIRED", hostDeployment: { mode: "daily" },
    executionPolicy: { NORMAL: "AUTHENTICATED_DIRECT_REQUEST", ADMIN: "OFF" },
    normalExecution: { configured: true, currentHostVerified: false, consent: "AUTHENTICATED_DIRECT_REQUEST" } };
  for (const [code, checkState, expected] of [["NOT_CHECKED", "NOT_CHECKED", "尚未檢查"],
    ["HOST_READY", "SUCCEEDED", "通過 · "], ["NORMAL_HOST_OWNER_REJECTED", "FAILED", "未通過"]]) {
    const nativeTransport = { available: true, closed: false, observation: "CACHED_PREFLIGHT_ONLY",
      provesCurrentReadiness: false, code, checkState, observedAt: code === "NOT_CHECKED" ? null : "2026-12-12T03:00:00Z" };
    const f = fixture(job, true, name => name === "codex_powershell_status" ? { ...status, nativeTransport } : preview);
    await f.openOperatorStatus();
    assert.match(f.rendered(), /DIRECT NORMAL 已配置 · ADMIN OFF/);
    assert.ok(f.rendered().includes(expected!));
    assert.doesNotMatch(f.rendered(), /NOT_DEPLOYED|每筆本機確認/);
    assert.ok(!f.calls.some(call => call.name === "codex_powershell_host_preflight"));
    const bad = fixture(job, true, () => ({ ...status, nativeTransport, ADMIN: "ON" }));
    await bad.openOperatorStatus();
    assert.doesNotMatch(bad.rendered(), /DIRECT NORMAL 已配置/);
  }
});

test("existing MCP status and job preview schemas are strict and read-only, with source-only gates", async (t) => {
  const server = new McpServer({ name: "readiness-test", version: "1" });
  registerPowerShellApprovalTools(server); // No snapshot reader or execution capability injected.
  const client = new Client({ name: "readiness-test-client", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const listed = (await client.listTools()).tools;
  assert.deepEqual(listed.map((tool) => tool.name).sort(), ["codex_powershell_host_preflight", "codex_powershell_job_preview", "codex_powershell_preview", "codex_powershell_status"]);
  assert.deepEqual(listed.find((tool) => tool.name === "codex_powershell_host_preflight")!.annotations,
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  for (const name of ["codex_powershell_status", "codex_powershell_job_preview"]) {
    const tool = listed.find((entry) => entry.name === name)!;
    assert.deepEqual(tool.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.deepEqual(Object.keys(tool.inputSchema.properties || {}), name.endsWith("status") ? [] : ["jobId"]);
  }
  const response = await client.callTool({ name: "codex_powershell_status", arguments: {} });
  assert.deepEqual(response.structuredContent, {
    ...deploymentStatus(), deployment: "EXECUTION_DISABLED", sourceDeclaration: deploymentStatus(),
    host: { enabled: false, authority: "BLOCKED_CANONICAL_HOST_AUTHORITY_REQUIRED",
      humanApproval: "AUTHENTICATED_DIRECT_REQUEST", reviewOpinionIsAuthorization: false,
      authenticatedReceiver: "SOURCE_IMPLEMENTED_NOT_DEPLOYED", protectedInstallation: "NOT_VERIFIED",
      normalRunner: "AUTHENTICATED_REQUEST_AND_DURABLE_CLAIM", admin: "BLOCKED_AWAITING_LOCAL_UAC",
      journal: "EXISTING_APPROVAL_STORE_ONLY", automaticRetry: false, evidence: "SOURCE_DECLARATION" },
    hostDeployment: { mode: "unverified", evidence: "TRANSPORT_CONTEXT_ONLY",
      independentOwner: false, currentSelection: "NOT_PROBED" },
    installedRuntime: { evidence: "LOADED_RUNTIME_BINDING", binding: "ABSENT",
      activationAtStartup: "NOT_VERIFIED", currentInstallation: "NOT_PROBED" },
    authenticatedOwner: "UNVERIFIED",
    nativeTransport: { available: false, active: null, closed: null, observation: "CACHED_PREFLIGHT_ONLY",
      code: "HOST_TRANSPORT_UNAVAILABLE", checkState: "FAILED", observedAt: null, provesCurrentReadiness: false },
    externalBlockers: ["HOST_TRANSPORT_UNAVAILABLE"],
    separateModes: { CODEX_DERIVED: "FAILURE_ATTRIBUTION_UNVERIFIED", ADMIN: "BLOCKED_AWAITING_LOCAL_UAC" },
    normalExecution: { entry: "codex_powershell_normal_execute", consent: "AUTHENTICATED_DIRECT_REQUEST",
      configured: false, localConfirmation: "NOT_REQUIRED", currentHostVerified: false,
      outputLimitBytes: null, outputRetentionMs: 600000, automaticRetry: false },
    bounds: { timeoutMs: 60_000, frameBytes: 131028, concurrency: 1, automaticRetry: false },
    reviewStore: { availability: "UNAVAILABLE" },
  });
  assert.equal(response.structuredContent?.enabled, false);
  assert.equal(response.structuredContent?.protectedHost, "UNVERIFIED");
  assert.deepEqual(response.structuredContent?.executionPolicy, { NORMAL: "OFF", ADMIN: "OFF" });
  const ui = fixture(job, true, (name) => name === "codex_powershell_status" ? response.structuredContent
    : name === "codex_powershell_job_preview" ? preview : {});
  await ui.openOperatorStatus();
  assert.match(ui.rendered(), /EXECUTION_DISABLED · NORMAL\/ADMIN OFF/);
  assert.match(ui.rendered(), /OS／Host 驗證 UNVERIFIED/);
  assert.doesNotMatch(ui.rendered(), /工具不可用或回傳不符預期|NORMAL\/ADMIN ON/);
  assert.deepEqual(deploymentStatus().readiness, { evidence: "SOURCE_DECLARATION", appOnlyReview: "NATIVE_CODEX_ONLY",
    passwordChannel: "UNVERIFIED", windowsHost: "NOT_DEPLOYED", osAttestation: "UNVERIFIED" });
  assert.equal(deploymentStatus().enabled, false);
  assert.deepEqual(deploymentStatus().executionPolicy, { NORMAL: "OFF", ADMIN: "OFF" });
  const unavailable = await client.callTool({ name: "codex_powershell_job_preview", arguments: { jobId } });
  assert.equal((unavailable.structuredContent as Record<string, unknown>).availability, "UNAVAILABLE");
  assert.doesNotMatch(JSON.stringify(response.structuredContent), /scriptSnapshot|token|credential|[A-Z]:\\/i);
});

test("drawer source compiles and permits only readonly status, preview and request receipt calls", () => {
  new Script(script);
  const drawer = source.slice(source.indexOf("        function openOperatorStatus"), source.indexOf("        function operatorPart"));
  assert.deepEqual(Array.from(drawer.matchAll(/"(codex_[a-z_]+)"/g), (match) => match[1]),
    ["codex_usage_status", "codex_runtime_status", "codex_inventory", "codex_powershell_status", "codex_powershell_job_preview", "codex_powershell_receipt"]);
  assert.doesNotMatch(source, /setInterval|setTimeout|localStorage|sessionStorage|fetch\(|navigator\.|<input|<button|codex_approval_decide|codex_powershell_(?:request|approve|execute|preview)\b/i);
  assert.equal((script.match(/loadOperatorStatus\(/g) || []).length, 3); // Definition, open, manual refresh only.
  assert.match(script, /\$\("#refresh-operator"\)\.addEventListener\("click", \(\) => loadOperatorStatus\(true\)\)/);
});

test("reads only on open or manual refresh, coalesces requests and keeps bounded evidence non-executable", async () => {
  const ui = fixture();
  await ui.loadOperatorStatus(false);
  assert.equal(ui.calls.length, 0);
  const first = ui.openOperatorStatus();
  assert.equal(ui.loadOperatorStatus(true), first);
  await first;
  assert.equal(ui.calls.length, 5);
  assert.ok(ui.calls.every((call) => call.options.update === false));
  assert.deepEqual(Object.keys(ui.calls[4]!.args), ["jobId"]);
  assert.match(ui.rendered(), /NOT_DEPLOYED · NORMAL\/ADMIN OFF/);
  assert.match(ui.rendered(), /Source 固定宣告；非 Live OS／Host attestation/);
  assert.match(ui.rendered(), /僅既有 Codex 核准介面有 App-only 隔離/);
  assert.match(ui.rendered(), /密碼端到端安全/);
  assert.match(ui.rendered(), /OBSERVED_NONZERO · 1 筆；Exit 7/);
  assert.match(ui.rendered(), /UNKNOWN／UNVERIFIED；非零 Exit 不等於已證實權限拒絕/);
  assert.match(ui.rendered(), /已縮限，非完整清單/);
  ui.renderOperatorStatus();
  await ui.loadOperatorStatus(true);
  assert.equal(ui.calls.length, 5);
  ui.state.operatorRead.startedAt -= 6000;
  await ui.loadOperatorStatus(true);
  assert.equal(ui.calls.length, 10);
});

for (const deployment of ["NOT_DEPLOYED", "EXECUTION_DISABLED"]) {
  test(`disabled readiness accepts exact ${deployment} with fixed informational labels`, async () => {
    for (const executionPolicy of [undefined, { NORMAL: "OFF", ADMIN: "OFF" }]) {
      const ui = fixture(job, true, (name) => name === "codex_powershell_status"
        ? { ...deploymentStatus(), deployment, executionPolicy, shell: "<img src=x onerror=unsafe>", path: "C:\\PRIVATE_PATH" }
        : name === "codex_powershell_job_preview" ? preview : {});
      await ui.openOperatorStatus();
      assert.ok(ui.rendered().includes(`<h3>${deployment} · NORMAL/ADMIN OFF</h3>`));
      assert.match(ui.rendered(), /狀態來源 · codex_powershell_status<\/dt><dd>Source 固定宣告；非 Live OS／Host attestation/);
      assert.match(ui.rendered(), /不可執行；不收集密碼、不建立請求或授權/);
      assert.match(ui.rendered(), /OS／Host 驗證 UNVERIFIED/);
      assert.ok(ui.rendered().includes(deployment === "NOT_DEPLOYED" ? "未部署功能的唯讀準備度預覽" : "停用執行功能的唯讀準備度預覽"));
      assert.doesNotMatch(ui.rendered(), /工具不可用或回傳不符契約|<img|unsafe|PRIVATE_PATH/);
    }
  });

  test(`disabled readiness rejects malformed and ON claims for ${deployment}`, async () => {
    for (const patch of [
      { deployment: deployment.toLowerCase() }, { deployment: deployment + " " },
      { deployment: "<img src=x onerror=unsafe>" }, { deployment: [deployment] },
      { enabled: true }, { enabled: "false" }, { protectedHost: "VERIFIED" },
      { NORMAL: "ON" }, { ADMIN: "ON" },
      { executionPolicy: null }, { executionPolicy: {} },
      { executionPolicy: { NORMAL: "ON", ADMIN: "OFF" } },
      { executionPolicy: { NORMAL: "OFF", ADMIN: "ON" } },
    ]) {
      const ui = fixture(job, true, (name) => name === "codex_powershell_status"
        ? { ...deploymentStatus(), deployment, ...patch }
        : name === "codex_powershell_job_preview" ? preview : {});
      await ui.openOperatorStatus();
      assert.match(ui.rendered(), /狀態來源 · codex_powershell_status<\/dt><dd>工具不可用或回傳不符契約 · UNVERIFIED/);
      assert.match(ui.rendered(), /Windows Host<\/dt><dd>UNVERIFIED/);
      assert.doesNotMatch(ui.rendered(), /Source 固定宣告|<img|unsafe|NORMAL\/ADMIN ON/);
    }
  });
}

test("ineligible selections never call job preview; global status survives unconfigured projects", async () => {
  for (const selected of [null, { ...job, dataClassification: "company_approved" }, { ...job, dataClassification: undefined },
    { ...job, directActionHistoryEligible: false }, { ...job, directActionHistoryEligible: undefined },
    { ...job, source: "local" }, { ...job, readOnly: true }, { ...job, projectId: "other" }, { ...job, id: "invalid" }]) {
    const ui = fixture(selected);
    await ui.openOperatorStatus();
    assert.equal(ui.calls.some((call) => call.name === "codex_powershell_job_preview"), false);
    assert.match(ui.rendered(), /未讀取：需選取 allowlist/);
  }
  const ui = fixture(job, false);
  await ui.openOperatorStatus();
  assert.deepEqual(ui.calls.map((call) => call.name), ["codex_usage_status", "codex_powershell_status"]);
});

test("tool failures and malformed responses stay independently unavailable without raw error disclosure", async () => {
  for (const failedTool of ["codex_powershell_status", "codex_powershell_job_preview"]) {
    for (const mode of ["throw", "missing", "malformed", "conflictingPolicy"]) {
      const ui = fixture(job, true, (name) => {
        if (name === failedTool) {
          if (mode === "throw") throw new Error("DO_NOT_RENDER_BACKEND_DETAILS");
          if (mode === "conflictingPolicy") return { ...(name.endsWith("status") ? deploymentStatus() : preview), executionPolicy: { NORMAL: "ON", ADMIN: "OFF" } };
          return mode === "missing" ? undefined : { enabled: true, deployment: "DEPLOYED" };
        }
        return name === "codex_powershell_status" ? deploymentStatus() : name === "codex_powershell_job_preview" ? preview : {};
      });
      await ui.openOperatorStatus();
      assert.match(ui.rendered(), /工具不可用或回傳不符契約 · UNVERIFIED/);
      if (failedTool.endsWith("status")) {
        assert.match(ui.rendered(), /PowerShell 狀態未確認/);
        assert.doesNotMatch(ui.rendered(), /NORMAL\/ADMIN OFF|DIRECT NORMAL 已配置/);
      } else assert.match(ui.rendered(), /NOT_DEPLOYED · NORMAL\/ADMIN OFF/);
      assert.doesNotMatch(ui.rendered(), /DO_NOT_RENDER_BACKEND_DETAILS|\bDEPLOYED\b/);
      if (failedTool.endsWith("status")) assert.match(ui.rendered(), /OBSERVED_NONZERO/);
      else assert.match(ui.rendered(), /Source 固定宣告/);
    }
  }
});

test("old status schemas and absent/nonzero-invalid evidence never imply readiness or permission proof", async () => {
  const { readiness: _, executionPolicy: __, ...oldStatus } = deploymentStatus();
  for (const evidence of [undefined, { ...preview.commandFailureDiagnostics, evidenceStatus: "UNVERIFIED", failures: [] },
    ...[0, NaN, 1.5].map((exitCode) => ({ ...preview.commandFailureDiagnostics, failures: [{ ...preview.commandFailureDiagnostics.failures[0], exitCode }] }))]) {
    const ui = fixture(job, true, (name) => name === "codex_powershell_status" ? oldStatus : name === "codex_powershell_job_preview"
      ? { ...preview, commandFailureDiagnostics: evidence, unrecognized: "DO_NOT_RENDER_EXTRA_FIELDS" } : {});
    await ui.openOperatorStatus();
    assert.match(ui.rendered(), /App-only 審核準備<\/dt><dd>UNVERIFIED/);
    assert.match(ui.rendered(), /Windows Host<\/dt><dd>UNVERIFIED/);
    assert.doesNotMatch(ui.rendered(), /OBSERVED_NONZERO|DO_NOT_RENDER_EXTRA_FIELDS/);
  }
});

test("manual selection changes bypass old job cache and stale responses cannot replace the new read", async () => {
  let finishOld!: (value: unknown) => void;
  const ui = fixture(job, true, (name, args) => {
    if (name === "codex_powershell_status") return deploymentStatus();
    if (name === "codex_powershell_job_preview") return args.jobId === jobId
      ? new Promise((resolve) => { finishOld = resolve; }) : { ...preview, jobId: otherJobId, commandFailureDiagnostics: { ...preview.commandFailureDiagnostics,
        failures: [{ ...preview.commandFailureDiagnostics.failures[0], jobId: otherJobId }] } };
    return {};
  });
  const old = ui.openOperatorStatus();
  ui.state.selectedJob = { ...job, id: otherJobId };
  await ui.loadOperatorStatus(true);
  finishOld(preview);
  await old;
  assert.equal(ui.state.operatorRead.jobId, otherJobId);
  assert.match(ui.rendered(), new RegExp(otherJobId));
  assert.doesNotMatch(ui.rendered(), new RegExp(jobId));
});

test("mismatched job preview remains unavailable even when the response claims success", async () => {
  const ui = fixture(job, true, (name) => name === "codex_powershell_status" ? deploymentStatus()
    : name === "codex_powershell_job_preview" ? { ...preview, jobId: otherJobId } : {});
  await ui.openOperatorStatus();
  assert.match(ui.rendered(), /工具不可用或回傳不符契約 · UNVERIFIED/);
  assert.doesNotMatch(ui.rendered(), /OBSERVED_NONZERO/);
});

test("request lookup works without a job, is single-flight and rejects malformed or mismatched results", async () => {
  let finish!: (value: unknown) => void;
  const ui = fixture(null, false, () => new Promise(resolve => { finish = resolve; }));
  ui.element("#powershell-request-id").value = "not-a-uuid";
  await ui.loadPowerShellReceipt(); assert.equal(ui.calls.length, 0);
  ui.element("#powershell-request-id").value = jobId;
  const pending = ui.loadPowerShellReceipt(), duplicate = ui.loadPowerShellReceipt();
  assert.equal(pending, duplicate); assert.equal(ui.calls.length, 1);
  assert.equal(ui.calls[0]!.name, "codex_powershell_receipt");
  assert.deepEqual(JSON.parse(JSON.stringify(ui.calls[0]!.args)), { requestId: jobId });
  const receipt = { availability: "AVAILABLE", requestId: jobId, receiptId: otherJobId, origin: "DIRECT",
    evidence: "SAVED_JOURNAL_ONLY", hostAcceptance: "UNVERIFIED", productionEnabled: false, automaticResume: false, retryAllowed: false,
    kind: "REVIEW_ONLY_NONEXECUTABLE", reviewOpinion: { evidence: "REVIEW_ONLY_NONEXECUTABLE", effectiveState: "ACCEPTED" },
    osExecutionReceipt: null, correlation: { request: "MATCHED_CANONICAL_REQUEST", completion: "UNVERIFIED" } };
  finish(receipt); await pending;
  const rendered = ui.element("#powershell-receipt-result").innerHTML;
  assert.match(rendered, /ACCEPTED · NONEXECUTABLE/); assert.match(rendered, /未有 OS 執行收據 · UNVERIFIED/);
  assert.equal(ui.element("#read-powershell-receipt").disabled, false);
  for (const patch of [{ requestId: otherJobId }, { productionEnabled: true }, { retryAllowed: true },
    { hostAcceptance: "VERIFIED" }, { reviewOpinion: { effectiveState: "<script>unsafe</script>" } }]) {
    const text = ui.renderPowerShellReceipt({ ...receipt, ...patch }, jobId);
    assert.match(text, /收據無法確認 · UNVERIFIED/); assert.doesNotMatch(text, /<script>|ACCEPTED/);
  }
  const execution = { ...receipt, kind: "PRODUCTION", state: "UNKNOWN", reviewOpinion: null,
    osExecutionReceipt: { requestId: jobId, receiptId: otherJobId, outcome: "UNKNOWN", exitCode: null, verification: "UNVERIFIED" } };
  assert.match(ui.renderPowerShellReceipt(execution, jobId), /UNKNOWN · Exit null · UNVERIFIED/);
  assert.match(ui.renderPowerShellReceipt({ ...execution, osExecutionReceipt: { ...execution.osExecutionReceipt, requestId: otherJobId } }, jobId), /收據無法確認/);
});

test("receipt lookup does not replace another entered request with a late response or retry a failure", async () => {
  let finish!: (value: unknown) => void;
  const ui = fixture(null, false, () => new Promise(resolve => { finish = resolve; }));
  ui.element("#powershell-request-id").value = jobId;
  const pending = ui.loadPowerShellReceipt();
  ui.element("#powershell-request-id").value = otherJobId;
  finish({ requestId: jobId }); await pending;
  assert.equal(ui.element("#powershell-receipt-result").innerHTML, "");
  const failed = fixture(null, false, () => { throw new Error("private failure"); });
  failed.element("#powershell-request-id").value = jobId;
  await failed.loadPowerShellReceipt();
  assert.equal(failed.calls.length, 1);
  assert.match(failed.element("#powershell-receipt-result").textContent, /UNVERIFIED/);
  assert.doesNotMatch(failed.element("#powershell-receipt-result").textContent, /private failure/);
});

// Captured public MCP readback, 2026-10-28 15:05Z. No Host, Store or execution
// capability is injected. Additional linkage fields are the new read projection;
// the original review/production IDs, PENDING/SUCCEEDED and output stay verbatim.
const liveLinkedReceipt = JSON.parse(readFileSync("tests/fixtures/powershell-direct-linked-receipt.json", "utf8"));
function linkedReceipt() {
  const receipt = structuredClone(liveLinkedReceipt);
  const host = receipt.hostApproval;
  const declaration = Object.fromEntries(Object.entries(host).filter(([key]) =>
    !["state", "recordedInterface", "requestId", "reviewRequestId", "grant", "consumption", "verification"].includes(key)));
  receipt.hostApproval = { state: host.state, recordedInterface: host.recordedInterface, requestId: host.requestId,
    reviewRequestId: host.reviewRequestId, grant: host.grant, consumption: host.consumption, verification: host.verification,
    receiptId: receipt.osExecutionReceipt.receiptId, sourceReviewDigest: receipt.digest,
    sourceDeclaration: { ...declaration, evidence: "SOURCE_DECLARATION" }, evidence: "SAVED_JOURNAL_ONLY",
    readiness: { state: "NOT_PROBED", evidence: "NO_LIVE_PROBE" } };
  receipt.correlation.execution = "MATCHED_SOURCE_REVIEW";
  receipt.productionEnabledScope = "THIS_READ_ONLY_PROJECTION";
  return receipt;
}

test("captured DIRECT review plus linked execution shows saved success, exit and output without claiming live readiness", () => {
  const ui = fixture(null), receipt = linkedReceipt();
  const text = ui.renderPowerShellReceipt(receipt, receipt.requestId);
  assert.match(text, /PENDING · NONEXECUTABLE/);
  assert.match(text, /SUCCEEDED · SAVED_JOURNAL_ONLY/);
  assert.match(text, /SUCCEEDED · Exit 0 · UNVERIFIED/);
  assert.match(text, /WORKSPACE_REFRESH_POWERSHELL_SMOKE_20261028/);
  assert.match(text, /sum(?:&quot;|&#34;):5/);
  assert.match(text, /MATCHED_SOURCE_REVIEW/);
  assert.match(text, /NOT_PROBED/);
  assert.doesNotMatch(text, /NOT_DEPLOYED|BLOCKED_CANONICAL_HOST_AUTHORITY_REQUIRED/);
  // The older response lacks a production receipt/digest linkage attestation.
  assert.match(ui.renderPowerShellReceipt(liveLinkedReceipt, liveLinkedReceipt.requestId), /收據無法確認/);
});

test("linked receipt rejects crossed request, review, receipt, digest, correlation and execution state", () => {
  const ui = fixture(null);
  const patches = [
    (r: any) => { r.hostApproval.reviewRequestId = otherJobId; },
    (r: any) => { r.hostApproval.requestId = otherJobId; },
    (r: any) => { r.hostApproval.receiptId = otherJobId; },
    (r: any) => { r.hostApproval.sourceReviewDigest = "0".repeat(64); },
    (r: any) => { r.correlation.execution = "UNVERIFIED"; },
    (r: any) => { r.hostApproval.state = "FAILED"; },
    (r: any) => { r.hostApproval.verification = "VERIFIED"; },
    (r: any) => { r.osExecutionReceipt.exitCode = 1; },
    (r: any) => { r.hostApproval.requestId = r.osExecutionReceipt.requestId = r.requestId; },
    (r: any) => { r.hostApproval.receiptId = r.osExecutionReceipt.receiptId = r.receiptId; },
    (r: any) => { r.hostApproval.state = "NOT_ADMITTED"; r.osExecutionReceipt = null; r.hostApproval.reviewRequestId = otherJobId; },
  ];
  for (const patch of patches) {
    const receipt = linkedReceipt(); patch(receipt);
    assert.match(ui.renderPowerShellReceipt(receipt, receipt.requestId), /收據無法確認/);
  }
});

test("linked pending, failed, unknown and paged or expired output retain evidence boundaries", () => {
  const ui = fixture(null);
  for (const state of ["PROPOSED", "APPROVED", "CONSUMED", "DENIED", "EXPIRED", "UNKNOWN"]) {
    const receipt = linkedReceipt(); receipt.hostApproval.state = state; receipt.osExecutionReceipt = null;
    assert.match(ui.renderPowerShellReceipt(receipt, receipt.requestId), new RegExp(state + " · SAVED_JOURNAL_ONLY"));
  }
  for (const [state, exitCode] of [["FAILED", 2], ["UNKNOWN", null]] as const) {
    const receipt = linkedReceipt(); receipt.hostApproval.state = state;
    Object.assign(receipt.osExecutionReceipt, { outcome: state, exitCode });
    receipt.osExecutionReceipt.output.stdout = "<script>unsafe</script>";
    receipt.osExecutionReceipt.output.stderr = "<b>error</b>";
    receipt.osExecutionReceipt.output.nextOffset = 119;
    receipt.osExecutionReceipt.output.totalChars = 200;
    const text = ui.renderPowerShellReceipt(receipt, receipt.requestId);
    assert.match(text, new RegExp(state + " · Exit " + exitCode));
    assert.match(text, /&lt;script&gt;unsafe/); assert.match(text, /&lt;b&gt;error/);
    assert.doesNotMatch(text, /<script>|<b>error/); assert.match(text, /119/);
    receipt.osExecutionReceipt.output = { availability: "EXPIRED" };
    assert.match(ui.renderPowerShellReceipt(receipt, receipt.requestId), /EXPIRED/);
  }
});
