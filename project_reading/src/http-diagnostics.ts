import { appendFileSync } from "node:fs";
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getHeapStatistics } from "node:v8";
import type { WorkspaceHttpServerHandle } from "./http-server.js";

// Only numeric counters and the boot identity. Never serialize requests, errors or environment.
export function startHttpDiagnostics(buildId: string | null, stats: WorkspaceHttpServerHandle["sessionStats"]) {
  const dir = fileURLToPath(new URL("../../.tmp/", import.meta.url));
  const file = path.join(dir, "http-runtime.jsonl");
  let busy = false;
  let failures = 0;
  function line(event: string, exitCode?: number) {
    return JSON.stringify({
      at: new Date().toISOString(), event, pid: process.pid, buildId, exitCode,
      uptimeSeconds: Math.floor(process.uptime()), memory: process.memoryUsage(),
      heapLimit: getHeapStatistics().heap_size_limit, httpSessions: stats(), failures,
    }) + "\n";
  }
  async function record(event: string) {
    if (busy) return;
    busy = true;
    try {
      await mkdir(dir, { recursive: true });
      const size = await stat(file).then(info => info.size, error => {
        if (error.code === "ENOENT") return 0;
        throw error;
      });
      if (size >= 1024 * 1024) await rename(file, file + ".1");
      await appendFile(file, line(event));
    } catch {
      failures++;
      console.error("Workspace HTTP diagnostics write failed.");
    } finally {
      busy = false;
    }
  }
  void record("ready");
  setInterval(() => void record("heartbeat"), 60_000).unref();
  // Exit hooks cannot await IO. Forced termination and native OOM may skip both hooks.
  function finalRecord(event: string, code?: number) {
    try { appendFileSync(file, line(event, code)); }
    catch { console.error("Workspace HTTP exit diagnostics unavailable."); }
  }
  process.once("uncaughtExceptionMonitor", () => finalRecord("uncaught_exception"));
  process.once("exit", code => finalRecord("exit", code));
}
