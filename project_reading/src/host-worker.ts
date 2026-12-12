import { parentPort, workerData } from "node:worker_threads";
import os from "node:os";
import { displayModes, nvidiaMetrics, powerState } from "./host-devices.js";
import type { NativeQuery } from "./runtime-observations.js";
import { openWmi, systemLibrary, type Row } from "./host-wmi.js";
import { networkRates, physicalDrives, processRanks, quantity, type Detail, type NativeName } from "./host-metrics.js";

const { names, detail, deadline, runtime } = workerData as { runtime?: NativeQuery; names: (NativeName | 'runtime')[]; detail: Detail; deadline: number };
let wmi: ReturnType<typeof openWmi> | undefined;

function processTree(rows: Row[], pid: number, expected?: string) {
  const byPid = new Map(rows.map(r => [r.ProcessId,r]));
  const root = byPid.get(pid);
  if (!root?.CreationDate || (expected && expected !== root.CreationDate))
    return { state: root ? "IDENTITY_CHANGED_OR_UNKNOWN" : "NOT_OBSERVED", pid };
  const project = (r: Row) => ({
    pid:r.ProcessId, parentPid:r.ParentProcessId, startTime:r.CreationDate, image:r.Name,
    publicPath: /^([A-Z]:\\Windows\\(System32|SysWOW64)\\)[\w.-]+\.exe$/i.test(String(r.ExecutablePath)) ? r.ExecutablePath : null,
    rssBytes:quantity(r.WorkingSetSize), user100ns:quantity(r.UserModeTime), kernel100ns:quantity(r.KernelModeTime),
    readBytes:quantity(r.ReadTransferCount), writtenBytes:quantity(r.WriteTransferCount),
    threads:r.ThreadCount, handles:r.HandleCount,
  });
  const parent = byPid.get(root.ParentProcessId);
  const lineage = [root];
  const seen = new Set([root.ProcessId]);
  for (const node of lineage) for (const row of rows) {
    if (row.ParentProcessId === node.ProcessId && row.CreationDate && String(row.CreationDate) >= String(node.CreationDate)
        && !seen.has(row.ProcessId)) { seen.add(row.ProcessId); lineage.push(row); }
  }
  return { state:"OBSERVED", ownerAttested:false, atomic:false, timeFormat:"DMTF", cpuBasis:"lifetime",
    process:project(root), parent:parent?.CreationDate && String(parent.CreationDate) <= String(root.CreationDate) ? project(parent) : null,
    descendants:lineage.slice(1,65).map(project), omitted:Math.max(0,lineage.length-65), exit:"UNKNOWN" };
}

function collect(name: NativeName | "runtime") {
  const reasons: string[] = [];
  const data: Record<string, unknown> = {};
  function read(key: string, task: () => unknown, allowEmpty = false) {
    try {
      const value = task();
      if (value === null || value === undefined || (!allowEmpty && Array.isArray(value) && !value.length)) {
        reasons.push(key + "_missing");
      } else {
        data[key] = value;
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : "";
      reasons.push(key + (reason.includes("TIMEOUT") ? "_timeout" : reason === "ROW_LIMIT" ? "_limit" : "_unavailable"));
    }
  }
  const rows = (key: Parameters<ReturnType<typeof openWmi>["rows"]>[0]) => (wmi ??= openWmi(deadline)).rows(key);
  switch (name) {
    case "runtime": {
      if (!runtime) throw new Error("MISSING_INPUT");
      const query = () => wmi ??= openWmi(deadline);
      if (runtime.pid) read("tree", () => processTree(rows("tree"),runtime.pid!,runtime.startTime));
      if (runtime.service) read("services", () => query().rows("service",{name:runtime.service}), true);
      if (runtime.task) read("tasks", () => query().rows("task",{name:runtime.task}), true);
      if (runtime.event) read("events", () => {
        const values = query().rows("events",runtime.event);
        if (values.length === 100) reasons.push("events_limit");
        return values;
      }, true);
      if (runtime.distribution) read("wsl", () => {
        const registered = systemLibrary("wslapi").func("int WslIsDistributionRegistered(const char16_t *)");
        return { registered:!!registered(runtime.distribution!), running:"UNVERIFIED", source:"WslIsDistributionRegistered" };
      });
      break;
    }
    case "hardware":
      read("processors", () => rows("cpu").map(row => ({ model: row.Name, cores: row.NumberOfCores,
        logicalProcessors: row.NumberOfLogicalProcessors, reportedMHz: row.CurrentClockSpeed, maxReportedMHz: row.MaxClockSpeed })));
      read("motherboards", () => rows("board").map(row => ({ manufacturer: row.Manufacturer, model: row.Product })));
      read("bios", () => rows("bios").map(row => ({ version: row.SMBIOSBIOSVersion,
        releaseDate: String(row.ReleaseDate).match(/^(\d{4})(\d{2})(\d{2})/)?.slice(1).join("-") ?? null })));
      read("memoryModules", () => rows("ram").map(row => ({
        manufacturer: row.Manufacturer, capacityBytes: quantity(row.Capacity),
        type: ({ 24: "DDR3", 26: "DDR4", 30: "LPDDR4", 34: "DDR5", 35: "LPDDR5" } as Record<string, string>)[String(row.SMBIOSMemoryType)] ?? "Unknown",
        configuredSpeed: row.ConfiguredClockSpeed })));
      read("system", () => {
        const row = rows("os")[0];
        if (!row) return null;
        const total = quantity(row.TotalVirtualMemorySize), free = quantity(row.FreeVirtualMemory);
        return { os: row.Caption, version: row.Version, arch: os.arch(),
          virtualMemoryTotalBytes: total === null ? null : total * 1024,
          virtualMemoryFreeBytes: free === null ? null : free * 1024 };
      });
      break;
    case "gpu":
      read("adapters", () => rows("video").map(row => ({ model: row.Name, driverVersion: row.DriverVersion })));
      read("nvidia", () => {
        const cards = nvidiaMetrics();
        if (cards.some(card => Object.values(card).includes(null))) reasons.push("metrics_incomplete");
        return cards;
      });
      break;
    case "power":
      read("system", () => {
        const power = powerState();
        if (!("plan" in power)) reasons.push("plan_unavailable");
        return power;
      });
      break;
    case "display":
      read("activeModes", displayModes);
      read("monitorModels", () => {
        const monitors = rows("monitors");
        if (monitors.some(m => !m.UserFriendlyName)) reasons.push("model_missing");
        return monitors.map(m => m.UserFriendlyName);
      });
      break;
    case "peripherals":
      read("usb", () => rows("usb").map(row => ({ description: row.Description, category: row.PNPClass, status: row.Status })), true);
      break;
    case "network":
      read("interfaces", () => {
        const adapters = rows("network");
        let rates: ReturnType<typeof rows> = [];
        try { rates = rows("rates"); } catch { reasons.push("rates_unavailable"); }
        const interfaces = networkRates(adapters, rates);
        if (interfaces.some(n => n.connected && (n.receivedBytesPerSec === null || n.sentBytesPerSec === null))) {
          reasons.push("rates_incomplete");
        }
        return interfaces;
      });
      break;
    case "storage":
      read("devices", () => physicalDrives(rows("drives")));
      read("volumeRates", () => {
        const values = rows("diskRates").map(row => ({ volume: row.Name, readBytesPerSec: quantity(row.DiskReadBytesPersec),
          writeBytesPerSec: quantity(row.DiskWriteBytesPersec) }));
        if (values.length !== 2 || values.some(r => r.readBytesPerSec === null || r.writeBytesPerSec === null)) {
          reasons.push("volume_rates_incomplete");
        }
        return values;
      });
      break;
    case "processes":
      read("rankings", () => {
        const result = processRanks(rows("processes"), os.cpus().length, detail === "detailed" ? 10 : detail === "summary" ? 3 : 5);
        if (!result.sampleCount) return null;
        if (![result.topCpu, result.topMemory, result.topRead, result.topWrite].every(r => r.length)) reasons.push("counters_incomplete");
        return result;
      });
      break;
  }
  return { ...data, reasons, status: !Object.keys(data).length ? "UNAVAILABLE" : reasons.length ? "PARTIAL" : "OK" };
}

try {
  for (const name of names) {
    if (performance.now() >= deadline) break;
    parentPort!.postMessage({ name, observation: collect(name) });
  }
} finally { wmi?.close(); }
