import os from "node:os";
import koffi from "koffi";
import { systemLibrary } from "./host-wmi.js";

// These are the fixed 64-bit Windows SDK layouts. No device IDs leave this module.
export function displayModes() {
  const user = systemLibrary("user32");
  const enumerate = user.func("int EnumDisplayDevicesW(const char16_t *, uint32, void *, uint32)");
  const settings = user.func("int EnumDisplaySettingsW(const char16_t *, uint32, void *)");
  const screens = [];
  for (let i = 0; i < 32; i++) {
    const device = Buffer.alloc(840); // DISPLAY_DEVICEW
    device.writeUInt32LE(device.length);
    if (!enumerate(null, i, device, 0)) break;
    const flags = device.readUInt32LE(324);
    if (!(flags & 1)) continue;
    const name = device.toString("utf16le", 4, 68).split("\0")[0];
    const mode = Buffer.alloc(220); // DEVMODEW
    mode.writeUInt16LE(mode.length, 68);
    const available = settings(name, 0xffffffff, mode);
    const hz = mode.readUInt32LE(184);
    screens.push({ primary: Boolean(flags & 4),
      width: available ? mode.readUInt32LE(172) : null, height: available ? mode.readUInt32LE(176) : null,
      refreshHz: available && hz > 1 ? hz : null });
  }
  return screens;
}

export function powerState() {
  const kernel = systemLibrary("kernel32");
  const power = systemLibrary("powrprof");
  const battery = Buffer.alloc(12);
  const known = kernel.func("int GetSystemPowerStatus(void *)")(battery);
  const supply = known && battery[0] <= 1 ? (battery[0] ? "AC" : "BATTERY") : null;
  const state = { uptimeSeconds: Math.floor(os.uptime()), supply,
    batteryPercent: known && !(battery[1] & 128) && battery[2] <= 100 ? battery[2] : null };
  const out = Buffer.alloc(8);
  if (power.func("uint32 PowerGetActiveScheme(void *, void *)")(null, out) !== 0) return state;
  const scheme = out.readBigUInt64LE();
  if (!scheme) return state;
  try {
    const plans: Record<string, string> = { "381b4222": "balanced", "a1841308": "power_saver", "8c5e7fda": "high_performance" };
    const plan = plans[koffi.decode.uint32(scheme).toString(16)] ?? "custom";
    const sleep = (type: "AC" | "DC") => {
      const value = Buffer.alloc(4);
      const read = power.func("uint32 PowerRead" + type + "ValueIndex(void *, void *, void *, void *, void *)");
      const group = Buffer.from("a89f8c23ad0aed4183f497be242c8f20", "hex");
      const standby = Buffer.from("dbc1f629da86c5489fdbf2b67b1f44da", "hex");
      return read(null, scheme, group, standby, value) === 0 ? value.readUInt32LE() : null;
    };
    return { ...state, plan, sleepAfterSecondsAC: sleep("AC"), sleepAfterSecondsDC: sleep("DC") };
  } finally { kernel.func("void *LocalFree(void *)")(scheme); }
}

// NVML is shipped by the driver. An absent driver or unsupported sensor is not a zero reading.
export function nvidiaMetrics() {
  const lib = systemLibrary("nvml");
  const shutdown = lib.func("int nvmlShutdown()");
  if (lib.func("int nvmlInit_v2()")() !== 0) throw new Error("NVML_UNAVAILABLE");
  try {
    const count = Buffer.alloc(4);
    if (lib.func("int nvmlDeviceGetCount_v2(void *)")(count) !== 0) throw new Error("NVML_UNAVAILABLE");
    const devices = [];
    const driver = Buffer.alloc(128);
    const version = lib.func("int nvmlSystemGetDriverVersion(void *, uint32)")(driver, driver.length) === 0
      ? driver.toString().split("\0")[0] : null;
    for (let i = 0; i < Math.min(count.readUInt32LE(), 16); i++) {
      const ptr = Buffer.alloc(8);
      if (lib.func("int nvmlDeviceGetHandleByIndex_v2(uint32, void *)")(i, ptr) !== 0) continue;
      const device = ptr.readBigUInt64LE();
      if (!device) continue;
      const name = Buffer.alloc(128);
      const model = lib.func("int nvmlDeviceGetName(void *, void *, uint32)")(device, name, name.length) === 0
        ? name.toString().split("\0")[0] : null;
      function reading(api: string, index?: number) {
        const value = Buffer.alloc(8);
        try {
          const result = index === undefined ? lib.func("int " + api + "(void *, void *)")(device, value)
            : lib.func("int " + api + "(void *, uint32, void *)")(device, index, value);
          return result === 0 ? value.readUInt32LE() : null;
        } catch { return null; }
      }
      const memory = Buffer.alloc(24);
      const valid = lib.func("int nvmlDeviceGetMemoryInfo(void *, void *)")(device, memory) === 0;
      const milliwatts = reading("nvmlDeviceGetPowerUsage");
      devices.push({ model, driverVersion: version, usagePercent: reading("nvmlDeviceGetUtilizationRates"),
        temperatureC: reading("nvmlDeviceGetTemperature", 0), fanPercent: reading("nvmlDeviceGetFanSpeed"),
        graphicsClockMHz: reading("nvmlDeviceGetClockInfo", 0), memoryClockMHz: reading("nvmlDeviceGetClockInfo", 2),
        powerWatts: milliwatts === null ? null : milliwatts / 1000,
        totalBytes: valid ? Number(memory.readBigUInt64LE(0)) : null,
        freeBytes: valid ? Number(memory.readBigUInt64LE(8)) : null,
        usedBytes: valid ? Number(memory.readBigUInt64LE(16)) : null });
    }
    return devices;
  } finally { shutdown(); }
}
