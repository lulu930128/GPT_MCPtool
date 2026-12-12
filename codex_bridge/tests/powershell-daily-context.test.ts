import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createNativeHostTransport } from "../src/powershell-approval/host-transport.js";
import { hostDiagnosticsStatus } from "../src/powershell-approval/host-diagnostics.js";
import type { PowerShellHostPort } from "../src/powershell-approval/host-admission.js";
import { resolvePowerShellHostContext } from "../src/installed-runtime.js";

test("daily transport context preserves its own root without inventing installed binding", async () => {
  const root = await mkdtemp(join(tmpdir(), "bridge-normal-daily-"));
  const runtime = join(root, "codex_bridge", "Runtime"), release = join(runtime, "versions", "fixture-a");
  const codeRoot = join(release, "codex_bridge");
  await mkdir(codeRoot, { recursive: true });
  await writeFile(join(release, "daily-mode.json"), JSON.stringify({ contract: "mcpcc-daily-user-v1", trayOwner: "independent-cc" }));
  await writeFile(join(runtime, "current.json"), JSON.stringify({ contract: "mcpcc-daily-current-v1", version: "fixture-a" }));
  assert.deepEqual(await resolvePowerShellHostContext(undefined, codeRoot), { mode: "daily", codeRoot });
  assert.equal(await resolvePowerShellHostContext(undefined, root), undefined);
  const port = new Proxy({} as PowerShellHostPort, { get() { assert.fail("must not access host authority"); } });
  const transport = createNativeHostTransport(port, undefined, codeRoot);
  await transport.initializeDeployment();
  const cold = hostDiagnosticsStatus({ transport });
  assert.equal(cold.normalExecution.configured, process.platform === "win32");
  assert.equal(cold.installedRuntime.binding, "ABSENT");
  assert.equal(cold.nativeTransport.code, "NOT_CHECKED");
  assert.equal(cold.nativeTransport.active, false);
  await writeFile(join(runtime, "current.json"), JSON.stringify({ contract: "mcpcc-daily-current-v1", version: "fixture-b" }));
  await assert.rejects(resolvePowerShellHostContext(undefined, codeRoot), /NORMAL_DEPLOYMENT_SELECTION_CHANGED/);
  if (process.platform === "win32") {
    assert.equal((await transport.preflight()).code, "NORMAL_DEPLOYMENT_SELECTION_CHANGED");
    assert.equal(hostDiagnosticsStatus({ transport }).normalExecution.configured, false);
    const stale = createNativeHostTransport(port, undefined, codeRoot);
    await stale.initializeDeployment();
    const diagnostics = hostDiagnosticsStatus({ transport: stale });
    assert.equal(diagnostics.normalExecution.configured, false);
    assert.equal(diagnostics.nativeTransport.code, "NOT_CHECKED");
    assert.deepEqual(diagnostics.externalBlockers, ["NORMAL_DEPLOYMENT_SELECTION_CHANGED"]);
  }
  await writeFile(join(runtime, "current.json"), JSON.stringify({ contract: "mcpcc-daily-current-v1", version: "fixture-a" }));
  await writeFile(join(release, "daily-mode.json"), JSON.stringify({ contract: "mcpcc-daily-user-v1", trayOwner: "caller-forged-owner" }));
  await assert.rejects(resolvePowerShellHostContext(undefined, codeRoot), /NORMAL_DEPLOYMENT_SELECTION_CHANGED/);
  await writeFile(join(release, "daily-mode.json"), "invalid-json");
  await assert.rejects(resolvePowerShellHostContext(undefined, codeRoot), /NORMAL_DEPLOYMENT_INVALID/);
  await unlink(join(release, "daily-mode.json"));
  await assert.rejects(resolvePowerShellHostContext(undefined, codeRoot), /NORMAL_DEPLOYMENT_MISSING/);
});
