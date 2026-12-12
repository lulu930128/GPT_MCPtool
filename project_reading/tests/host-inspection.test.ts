import assert from "node:assert/strict";
import test from "node:test";
import { cpuUsage, capacity } from "../src/host-inspection.js";
import { networkRates, physicalDrives, processRanks, quantity, nativeNames } from "../src/host-metrics.js";
import { nativeSnapshot } from "../src/host-native.js";

test("physical interfaces only get unambiguous rates and preserve missing values", () => {
  const adapter = { InterfaceDescription: "Sample(R) 2", MediaConnectState: 1, ReceiveLinkSpeed: "1000000" };
  const rates = [{ Name: "Sample[R] 2", BytesSentPersec: "12", BytesReceivedPersec: "0" }];
  const [link] = networkRates([adapter], rates);
  assert.equal(link.receivedBytesPerSec, 0);
  assert.equal(link.sentBytesPerSec, 12);
  assert.equal(link.receiveLinkBitsPerSec, 1000000);
  assert.equal(networkRates([adapter, adapter], rates)[0].sentBytesPerSec, null);
  assert.equal(networkRates([adapter], [...rates, ...rates])[0].sentBytesPerSec, null);
  assert.equal(networkRates([{ ...adapter, MediaConnectState: 0 }], rates)[0].connected, null);
});

test("rankings use distinct counters, normalize CPU and do not expose extra fields", () => {
  const data = processRanks([{ Name: "_Total", PercentProcessorTime: 800 }, { Name: "Idle", PercentProcessorTime: 600 },
    { Name: "A", PercentProcessorTime: "150", WorkingSetPrivate: "10", CommandLine: "secret" },
    { Name: "B", PercentProcessorTime: "50", WorkingSetPrivate: "20" }], 8, 1);
  assert.equal(data.sampleCount, 2);
  assert.deepEqual(data.topCpu, [{ name: "A", cpuPercent: 18.8 }]);
  assert.deepEqual(data.topMemory, [{ name: "B", privateWorkingSetBytes: 20 }]);
  assert.equal(data.topWrite.length, 0);
  assert.ok(!JSON.stringify(data).includes("secret"));
});

test("drive inventory only projects model, capacity, media, bus and health", () => {
  const result = physicalDrives([{ FriendlyName: "SSD", MediaType: 4, BusType: 17, HealthStatus: 0,
    Size: "2000000000000", SerialNumber: "private" }]);
  assert.deepEqual(result, [{ model: "SSD", media: "SSD", bus: "NVMe", health: "Healthy", totalBytes: 2000000000000 }]);
  for (const value of [null, -1, false, "?", "999999999999999999999", ""]) assert.equal(quantity(value), null);
});

test("native probes stay bounded, isolate errors and never return private identifiers", { timeout: 12000 }, async () => {
  assert.deepEqual(await nativeSnapshot([], "standard"), {});
  const result = await nativeSnapshot([...nativeNames], "summary");
  for (const name of nativeNames) {
    const observation = result[name]!;
    assert.ok(["OK", "PARTIAL", "UNAVAILABLE"].includes(observation.status));
    if (observation.status !== "OK") assert.ok(observation.reasons.length);
  }
  if (process.platform === "win32" && process.arch === "x64") {
    assert.notEqual(result.power?.status, "UNAVAILABLE");
  }
  const json = JSON.stringify(result);
  assert.ok(Buffer.byteLength(json) < 256 * 1024);
  assert.doesNotMatch(json, /"(serialNumber|macAddress|ipAddress|commandLine|deviceId|pnpDeviceId|executablePath)":/i);
});

test("CPU uses interval counters across processors and rejects missing or reset samples", () => {
  const ticks = (user: number, idle: number) => ({ user, idle, sys: 10, nice: 0, irq: 0 });
  const start = ticks(200, 100);
  assert.deepEqual(cpuUsage([start, start], [ticks(250, 150), ticks(200, 200)]),
    { status: "OK", logicalProcessors: 2, usagePercent: 25 });
  for (const end of [[], [start], [ticks(201, 99)]]) {
    assert.equal(cpuUsage([start], end).status, "UNAVAILABLE");
  }
});

test("capacity distinguishes caller availability, full storage and invalid measurements", () => {
  assert.deepEqual(capacity(100, 40, 35), { status: "OK", totalBytes: 100, usedBytes: 60,
    freeBytes: 40, availableBytes: 35, usagePercent: 60 });
  assert.equal(capacity(100, 0).status, "OK");
  for (const x of [capacity(0, 0), capacity(10, 11), capacity(10, 9, -1), capacity(NaN, 0)]) {
    assert.equal(x.status, "UNAVAILABLE");
  }
});
