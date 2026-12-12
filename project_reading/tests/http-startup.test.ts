import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

test("HTTP health is available while transfer recovery is pending", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "workspace-http-boot-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storeUrl = new URL("../src/segmented-transfer.js", import.meta.url).href;
  const mainUrl = new URL("../src/http-main.js", import.meta.url).href;
  const script = `
    import assert from "node:assert/strict";
    const { segmentedTransfers } = await import(process.argv[1]);
    const store = segmentedTransfers();
    let release;
    let recovering = false;
    let recovered = false;
    store.initialize = () => {
      recovering = true;
      return new Promise(resolve => { release = resolve; }).then(() => { recovered = true; });
    };
    store.close = async () => { assert.equal(recovered, true); clearTimeout(watchdog); };
    let endpoint;
    console.error = message => {
      if (message.startsWith("GPT Project Workspace MCP HTTP listening at ")) {
        endpoint = new URL(message.split(" ").at(-1));
      }
    };
    const watchdog = setTimeout(() => { throw new Error("HTTP boot blocked on transfer recovery"); }, 5000);
    await import(process.argv[2]);
    assert.equal(recovering, true);
    const health = await fetch(new URL("/health", endpoint));
    assert.equal(health.status, 200);
    assert.equal((await health.json()).service, "gpt-project-workspace-mcp");
    process.emit("SIGTERM");
    setTimeout(release, 100);
  `;
  await promisify(execFile)(process.execPath, [
    "--input-type=module", "-e", script, storeUrl, mainUrl,
  ], {
    windowsHide: true, timeout: 15000,
    env: {
      SystemRoot: process.env.SystemRoot, PATH: process.env.PATH,
      TMP: root, TEMP: root, TMPDIR: root, WORKSPACE_MCP_ROOT: root,
      WORKSPACE_MCP_HTTP_HOST: "127.0.0.1", WORKSPACE_MCP_HTTP_PORT: "0",
    },
  });
});
