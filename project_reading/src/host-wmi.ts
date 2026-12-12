import koffi from "koffi";
import path from "node:path";

// Only called on a dedicated Windows x64 worker. Never resolve a DLL from the workspace.
export function systemLibrary(name: "ole32" | "oleaut32" | "user32" | "kernel32" | "powrprof" | "nvml" | "wslapi") {
  const root = process.env.SystemRoot;
  if (!root || !/^[A-Za-z]:\\[^\\/]+$/.test(root)) throw new Error("SYSTEM_ROOT_UNAVAILABLE");
  return koffi.load(path.join(root, "System32", name + ".dll"));
}

const ole = systemLibrary("ole32");
const automation = systemLibrary("oleaut32");
const initialize = ole.func("int CoInitializeEx(void *, uint32)");
const uninitialize = ole.func("void CoUninitialize()");
const create = ole.func("int CoCreateInstance(void *, void *, uint32, void *, void *)");
const blanket = ole.func("int CoSetProxyBlanket(void *, uint32, uint32, void *, uint32, uint32, void *, uint32)");
const allocate = automation.func("void *SysAllocString(const char16_t *)");
const free = automation.func("void SysFreeString(void *)");
const clear = automation.func("int VariantClear(void *)");
const element = automation.func("int SafeArrayGetElement(void *, void *, void *)");

// Windows SDK WbemCli.h COM vtables, including the three inherited IUnknown slots.
function method(slot: number, args: string[]) {
  const signature = koffi.proto("int32", ["void *", ...args]);
  return (self: bigint, ...values: unknown[]): number => {
    const table = koffi.decode(self, "void *");
    return koffi.call(koffi.decode(table, slot * 8, "void *"), signature, self, ...values);
  };
}
const release = method(2, []);
const connect = method(3, ["void *", "void *", "void *", "void *", "int32", "void *", "void *", "void *"]);
const query = method(20, ["void *", "void *", "int32", "void *", "void *"]);
const next = method(4, ["int32", "uint32", "void *", "void *"]);
const get = method(4, ["const char16_t *", "int32", "void *", "void *", "void *"]);

function check(hr: number) {
  if (hr < 0) throw new Error("WMI_UNAVAILABLE");
}
function pointer(output: Buffer): bigint {
  const value = output.readBigUInt64LE();
  if (!value) throw new Error("WMI_NO_RESULT");
  return value;
}

type Value = string | number | boolean | null;
export type Row = Record<string, Value>;
function property(instance: bigint, key: string): Value {
  const data = Buffer.alloc(24); // VARIANT on x64
  try {
    if (get(instance, key, 0, data, null, null) < 0) return null;
    switch (data.readUInt16LE()) {
      case 0x2003: // WMI can widen CIM_UINT16 to VT_I4.
      case 0x2012: { // VT_ARRAY | VT_UI2, only the monitor model (no serial number).
        if (key !== "UserFriendlyName") return null;
        const array = data.readBigUInt64LE(8);
        if (!array) return null;
        const index = Buffer.alloc(4), unit = Buffer.alloc(4);
        let model = "";
        for (let i = 0; i < 64; i++) {
          index.writeInt32LE(i);
          if (element(array, index, unit) !== 0 || unit.readUInt16LE() === 0) break;
          model += String.fromCharCode(unit.readUInt16LE());
        }
        return model.trim() || null;
      }
      case 2: return data.readInt16LE(8);
      case 3: return data.readInt32LE(8);
      case 8: {
        const value = koffi.decode(data, 8, "str16");
        return typeof value === "string" ? value.trim().slice(0, 128) : null;
      }
      case 11: return data.readInt16LE(8) !== 0;
      case 17: return data.readUInt8(8);
      case 18: return data.readUInt16LE(8);
      case 19: return data.readUInt32LE(8);
      default: return null;
    }
  } finally { clear(data); }
}

// Fixed projections. Structured equality/time constraints only. Never accept WQL.
const sources = {
  tree: ["Win32_Process", "Name,ProcessId,ParentProcessId,CreationDate,WorkingSetSize,UserModeTime,KernelModeTime,ReadTransferCount,WriteTransferCount,ThreadCount,HandleCount,ExecutablePath", 4096],
  service: ["Win32_Service", "Name,State,ProcessId,StartMode,ExitCode,ServiceSpecificExitCode", 50],
  task: ["MSFT_ScheduledTask", "TaskName,State", 50],
  events: ["Win32_NTLogEvent", "TimeGenerated,SourceName,EventCode,EventType,RecordNumber,Logfile", 100],
  monitors: ["WmiMonitorID", "UserFriendlyName", 32],
  cpu: ["Win32_Processor", "Name,NumberOfCores,NumberOfLogicalProcessors,MaxClockSpeed,CurrentClockSpeed", 8],
  board: ["Win32_BaseBoard", "Manufacturer,Product", 4],
  bios: ["Win32_BIOS", "SMBIOSBIOSVersion,ReleaseDate", 1],
  ram: ["Win32_PhysicalMemory", "Manufacturer,Capacity,ConfiguredClockSpeed,SMBIOSMemoryType", 32],
  os: ["Win32_OperatingSystem", "Caption,Version,TotalVirtualMemorySize,FreeVirtualMemory", 1],
  video: ["Win32_VideoController", "Name,DriverVersion", 16],
  drives: ["MSFT_PhysicalDisk", "FriendlyName,MediaType,BusType,Size,HealthStatus", 32],
  diskRates: ["Win32_PerfFormattedData_PerfDisk_LogicalDisk", "Name,DiskReadBytesPersec,DiskWriteBytesPersec", 2],
  network: ["MSFT_NetAdapter", "InterfaceDescription,ReceiveLinkSpeed,TransmitLinkSpeed,MediaConnectState", 32],
  rates: ["Win32_PerfFormattedData_Tcpip_NetworkInterface", "Name,BytesReceivedPersec,BytesSentPersec", 64],
  usb: ["Win32_PnPEntity", "Description,PNPClass,Status", 64],
  processes: ["Win32_PerfFormattedData_PerfProc_Process", "Name,PercentProcessorTime,WorkingSetPrivate,IOReadBytesPersec,IOWriteBytesPersec", 1024],
} as const;
type Source = keyof typeof sources;
const filters: Partial<Record<Source, string>> = {
  monitors: " WHERE Active=TRUE",
  diskRates: " WHERE Name='C:' OR Name='D:'",
  network: " WHERE HardwareInterface=TRUE",
  usb: " WHERE PNPDeviceID LIKE 'USB\\\\%' AND Present=TRUE",
};
export function openWmi(deadline: number) {
  check(initialize(null, 0));
  const services = new Map<string, bigint>();
  let locator: bigint | undefined;
  function service(namespace: string) {
    const existing = services.get(namespace);
    if (existing) return existing;
    const out = Buffer.alloc(8);
    if (!locator) {
      // CLSID_WbemLocator and IID_IWbemLocator in little-endian GUID layout.
      check(create(Buffer.from("11f890453a1dd011891f00aa004b2e24", "hex"), null, 1,
        Buffer.from("87a612dc7f73cf11884d00aa004b2e24", "hex"), out));
      locator = pointer(out);
    }
    const name = allocate(namespace);
    if (!name) throw new Error("WMI_UNAVAILABLE");
    try { check(connect(locator, name, null, null, null, 0x80, null, null, out.fill(0))); }
    finally { free(name); }
    const proxy = pointer(out);
    try { check(blanket(proxy, 10, 0, null, 3, 3, null, 0)); }
    catch (error) { release(proxy); throw error; }
    services.set(namespace, proxy);
    return proxy;
  }
  function rows(source: Source, conditions: { name?: string; log?: string; provider?: string; id?: number; since?: number; until?: number } = {}) {
    function literal(name?: string) {
      if (!name || !/^[a-zA-Z0-9_. ()$-]{1,120}$/.test(name)) throw new Error("INVALID_FILTER");
      return "'" + name + "'";
    }
    function stamp(time: number) { return "'" + new Date(time).toISOString().replace(/[-:T]/g,"").slice(0,14) + ".000000+000'"; }
    let filter = filters[source] ?? "";
    if (source === "task") filter = " WHERE TaskName=" + literal(conditions.name);
    if (source === "service") filter = " WHERE Name=" + literal(conditions.name);
    if (source === "events") {
      filter = " WHERE Logfile=" + literal(conditions.log) + " AND TimeGenerated >= " + stamp(conditions.since!) +
        " AND TimeGenerated <= " + stamp(conditions.until!);
      if (conditions.provider) filter += " AND SourceName=" + literal(conditions.provider);
      if (Number.isInteger(conditions.id)) filter += " AND EventCode=" + conditions.id;
    }
    if (performance.now() >= deadline) throw new Error("TIMEOUT");
    const [table, fields, limit] = sources[source];
    const proxy = service(source === "drives" ? "ROOT\\Microsoft\\Windows\\Storage"
      : source === "task" ? "ROOT\\Microsoft\\Windows\\TaskScheduler"
      : source === "monitors" ? "ROOT\\WMI" : source === "network" ? "ROOT\\StandardCimv2" : "ROOT\\CIMV2");
    const out = Buffer.alloc(8);
    const language = allocate("WQL");
    const statement = allocate("SELECT " + fields + " FROM " + table + filter);
    try {
      if (!statement || !language) throw new Error("WMI_UNAVAILABLE");
      check(query(proxy, language, statement, 0x30, null, out)); // FORWARD_ONLY | RETURN_IMMEDIATELY
    } finally { free(statement); free(language); }
    const iterator = pointer(out);
    const result: Row[] = [];
    const count = Buffer.alloc(4);
    const keys = fields.split(",");
    try {
      while (true) {
        const remaining = Math.floor(deadline - performance.now());
        if (remaining <= 0) throw new Error("TIMEOUT");
        const hr = next(iterator, Math.min(remaining, 3500), 1, out.fill(0), count.fill(0));
        check(hr);
        if (!count.readUInt32LE()) {
          if (hr !== 1) throw new Error("WMI_TIMEOUT");
          break;
        }
        const item = pointer(out);
        try {
          if (result.length >= limit && source === "events") break;
          if (result.length >= limit) throw new Error("ROW_LIMIT");
          result.push(Object.fromEntries(keys.map(key => [key, property(item, key)])));
        } finally { release(item); }
      }
      return result;
    } finally { release(iterator); }
  }
  return { rows, close() {
    for (const proxy of services.values()) release(proxy);
    if (locator) release(locator);
    uninitialize();
  } };
}
