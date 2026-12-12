import type { Row } from "./host-wmi.js";

export const nativeNames = ["hardware", "gpu", "storage", "network", "display", "peripherals", "power", "processes"] as const;
export type NativeName = typeof nativeNames[number];
export type Detail = "summary" | "standard" | "detailed";
export type Observation = { status: "OK" | "PARTIAL" | "UNAVAILABLE"; reasons: string[]; [key: string]: unknown };
export type Observations = Partial<Record<NativeName | "runtime", Observation>>;

export function quantity(value: Row[string]) {
  if (typeof value !== "number" && !(typeof value === "string" && /^\d+$/.test(value))) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export function processRanks(rows: Row[], processors: number, limit: number) {
  const samples = rows.filter(row => row.Name && !/^(idle|_total)$/i.test(String(row.Name))).map(row => {
    const cpu = quantity(row.PercentProcessorTime);
    return { name: row.Name, cpuPercent: cpu === null || !processors ? null : Math.round(cpu * 10 / processors) / 10,
      privateWorkingSetBytes: quantity(row.WorkingSetPrivate),
      ioReadBytesPerSec: quantity(row.IOReadBytesPersec), ioWriteBytesPerSec: quantity(row.IOWriteBytesPersec) };
  });
  const top = (key: Exclude<keyof typeof samples[number], "name">) =>
    samples.filter(s => s[key] !== null).sort((a, b) => b[key]! - a[key]!).slice(0, limit)
      .map(s => ({ name: s.name, [key]: s[key] }));
  return { sampleCount: samples.length, topCpu: top("cpuPercent"), topMemory: top("privateWorkingSetBytes"),
    topRead: top("ioReadBytesPerSec"), topWrite: top("ioWriteBytesPerSec"),
    scope: "System performance counters. Process IO includes non-disk activity and cannot identify a volume." };
}

export function networkRates(adapters: Row[], rates: Row[]) {
  // PerfLib replaces punctuation in interface descriptions. Only join unambiguous matches.
  const key = (v: Row[string]) => String(v ?? "").toLowerCase().replace(/[\[\]()#\\/_]/g, "");
  return adapters.map(adapter => {
    const name = key(adapter.InterfaceDescription);
    const matches = rates.filter(row => name && key(row.Name) === name);
    const rate = matches.length === 1 && adapters.filter(row => key(row.InterfaceDescription) === name).length === 1 ? matches[0] : null;
    const connected = adapter.MediaConnectState === 1 ? true : adapter.MediaConnectState === 2 ? false : null;
    return { model: adapter.InterfaceDescription, connected,
      receiveLinkBitsPerSec: connected ? quantity(adapter.ReceiveLinkSpeed) : null,
      transmitLinkBitsPerSec: connected ? quantity(adapter.TransmitLinkSpeed) : null,
      receivedBytesPerSec: connected && rate ? quantity(rate.BytesReceivedPersec) : null,
      sentBytesPerSec: connected && rate ? quantity(rate.BytesSentPersec) : null };
  });
}

export function physicalDrives(rows: Row[]) {
  const bus: Record<string, string> = { 7: "USB", 11: "SATA", 17: "NVMe", 10: "SAS", 8: "RAID", 1: "SCSI" };
  return rows.map(row => ({ model: row.FriendlyName, totalBytes: quantity(row.Size),
    media: ({ 3: "HDD", 4: "SSD", 5: "SCM" } as Record<string, string>)[String(row.MediaType)] ?? "Unspecified",
    bus: bus[String(row.BusType)] ?? "Other",
    health: ({ 0: "Healthy", 1: "Warning", 2: "Unhealthy" } as Record<string, string>)[String(row.HealthStatus)] ?? "Unknown" }));
}
