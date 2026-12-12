import type { NativeQuery } from "./runtime-observations.js";
import { Worker } from "node:worker_threads";
import { nativeNames, type NativeName, type Detail, type Observation, type Observations } from "./host-metrics.js";

// Worker-local COM and native calls must never block the MCP event loop. If a driver
// hangs, retain its slot until exit, even after the client has received a timeout.
let workers = 0;
export async function nativeSnapshot(names: (NativeName | 'runtime')[], detail: Detail, runtime?: NativeQuery, budgetMs = 8500): Promise<Observations> {
  const results: Observations = {};
  function finish(reason: string) {
    for (const name of names) results[name] ??= { status: "UNAVAILABLE", reasons: [reason] };
    return results;
  }
  if (!names.length) return results;
  if (process.platform !== "win32" || process.arch !== "x64") return finish("WINDOWS_X64_REQUIRED");
  if (workers >= 2) return finish("NATIVE_BUSY");
  const deadline = performance.now() + Math.min(8200,budgetMs-300);
  let worker: Worker;
  try {
    worker = new Worker(new URL("./host-worker.js", import.meta.url), {
      workerData: { names, detail, deadline, runtime },
      env: { SystemRoot: process.env.SystemRoot }, execArgv: [],
    });
  } catch { return finish("NATIVE_START_FAILED"); }
  workers++;
  return new Promise(resolve => {
    let done = false;
    const timer = setTimeout(() => {
      complete("NATIVE_TIMEOUT");
      worker.unref();
      void worker.terminate().catch(() => undefined);
    }, Math.max(0, deadline + 300 - performance.now()));
    function complete(reason: string) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(finish(reason));
    }
    worker.on("message", ({ name, observation }: { name: NativeName | 'runtime'; observation: Observation }) => {
      if (!done && (name === 'runtime' || nativeNames.includes(name)) && names.includes(name)) results[name] = observation;
    });
    worker.once("error", () => complete("NATIVE_FAILED"));
    worker.once("exit", code => {
      workers--;
      complete(code === 0 ? "NATIVE_TIMEOUT" : "NATIVE_FAILED");
    });
  });
}
