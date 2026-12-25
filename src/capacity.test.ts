import { describe, expect, it, vi } from "vitest";
import { CapacityController, CapacityMonitor, type CapacitySnapshot, capacityTarget, cpuSignals, cpuTimes, mapProbes } from "./capacity.js";
import { ConfigSchema } from "./config.js";

const policy = { concurrency: 8, concurrency_mode: "adaptive" } as const;

describe("host capacity", () => {
  it("normalizes one-minute load by CPU count and measures recent busy time from deltas", () => {
    const core = (user: number, idle: number) => ({ times: { user, nice: 0, sys: 0, irq: 0, idle } });
    const before = cpuTimes([core(10, 90), core(10, 90)]);
    const current = cpuTimes([core(110, 90), core(100, 100)]);
    expect(cpuSignals(3, current, before)).toEqual({ load_per_cpu: 1.5, cpu_busy_percent: 95 });
    expect(cpuSignals(3, current, current)).toEqual({ load_per_cpu: 1.5 });
    expect(cpuSignals(3, before, current)).toEqual({ load_per_cpu: 1.5 });
    expect(cpuSignals(3, cpuTimes([]), current)).toEqual({});
    expect(cpuSignals(NaN, current)).toEqual({});
  });

  it("uses the strongest current constraint and keeps one slot even during severe pressure", () => {
    expect(capacityTarget(policy, {}).limit).toBe(8);
    expect(capacityTarget(policy, { load_per_cpu: 1.49, cpu_busy_percent: 94, memory_available_percent: 15 }).limit).toBe(8);
    expect(capacityTarget(policy, { cpu_busy_percent: 95 })).toMatchObject({ limit: 4, reason: "cpu" });
    expect(capacityTarget(policy, { load_per_cpu: 1.5 })).toMatchObject({ limit: 4, reason: "load" });
    expect(capacityTarget(policy, { memory_available_percent: 14 }).limit).toBe(4);
    expect(capacityTarget(policy, { cpu_busy_percent: 100, memory_available_percent: 9 })).toMatchObject({ limit: 2, reason: "memory" });
    expect(capacityTarget(policy, { memory_available_percent: 4 }).limit).toBe(1);
    expect(capacityTarget(policy, { recent_stall_ms: 2_000 }).limit).toBe(2);
    expect(capacityTarget(policy, { recent_stall_ms: 456_344 })).toMatchObject({ limit: 1, reason: "stall" });
    expect(capacityTarget({ ...policy, concurrency: 1 }, { load_per_cpu: 60 }).limit).toBe(1);
    expect(capacityTarget(policy, { memory_available_percent: -1, load_per_cpu: NaN }).limit).toBe(8);
  });

  it("never takes more than half the slots for load alone, however high", () => {
    for (const load_per_cpu of [1.5, 2.5, 4, 860 / 14]) {
      expect(capacityTarget(policy, { load_per_cpu, cpu_busy_percent: 100, memory_available_percent: 88 })).toMatchObject({ limit: 4, reason: "load" });
    }
    expect(capacityTarget({ ...policy, concurrency: 2 }, { load_per_cpu: 60 }).limit).toBe(1);
    expect(capacityTarget(policy, { load_per_cpu: 60, recent_stall_ms: 2_000 })).toMatchObject({ limit: 2, reason: "stall" });
    expect(capacityTarget(policy, { load_per_cpu: 60, recent_stall_ms: 10_000 })).toMatchObject({ limit: 1, reason: "stall" });
    expect(capacityTarget(policy, { load_per_cpu: 60, memory_available_percent: 4 })).toMatchObject({ limit: 1, reason: "memory" });
  });

  it("cuts immediately and ramps back gradually even when timer callbacks were delayed", () => {
    const controller = new CapacityController();
    expect(controller.update(policy, {}, 0).limit).toBe(8);
    expect(controller.update(policy, { recent_stall_ms: 15_000 }, 1_000).limit).toBe(1);
    expect(controller.update(policy, {}, 15_999)).toMatchObject({ limit: 1, reason: "recovering" });
    expect(controller.update(policy, {}, 16_000).limit).toBe(2);
    expect(controller.update(policy, {}, 200_000).limit).toBe(3);
    expect(controller.update(policy, { recent_stall_ms: 3_000 }, 200_001).limit).toBe(2);
    expect(controller.update(policy, { recent_stall_ms: 3_000 }, 240_000).limit).toBe(2);
    expect(controller.update(policy, {}, 250_000).limit).toBe(2);
    expect(controller.update(policy, {}, 255_000).limit).toBe(3);
    expect(controller.update({ ...policy, concurrency: 2 }, {}, 255_001).limit).toBe(2);
    expect(controller.update({ ...policy, concurrency_mode: "fixed" }, { recent_stall_ms: 60_000 }, 255_002)).toEqual({ mode: "fixed", limit: 8, ceiling: 8, reason: "configured" });
    expect(controller.update(policy, { load_per_cpu: 80 }, 255_003).limit).toBe(4);
  });

  it("bounds concurrent background probes under pressure and preserves result order", async () => {
    let running = 0;
    let peak = 0;
    const rows = await mapProbes([1, 2, 3, 4], capacityTarget(policy, { recent_stall_ms: 3_000 }), async (value) => {
      running++;
      peak = Math.max(peak, running);
      if (value % 2) await new Promise<void>((resolve) => setImmediate(resolve));
      running--;
      return value;
    });
    expect(rows).toEqual([1, 2, 3, 4]);
    expect(peak).toBe(2);
  });

  it("samples independently of job arrivals, applies stalls immediately and expires them while idle", async () => {
    vi.useFakeTimers();
    const samples: CapacitySnapshot[] = [];
    const sensors = { cpus: () => [], loadavg: () => [0, 0, 0], memoryAvailable: vi.fn(async () => 70) };
    const monitor = new CapacityMonitor(policy, (s) => samples.push(s), sensors);
    try {
      monitor.start();
      await vi.advanceTimersByTimeAsync(5000);
      expect(samples.at(-1)).toMatchObject({ limit: 8, memory_available_percent: 70 });
      monitor.stall(11_000);
      expect(samples.at(-1)?.limit).toBe(1);
      await vi.advanceTimersByTimeAsync(25_000);
      monitor.stall(2_500);
      expect(samples.at(-1)?.recent_stall_ms).toBe(11_000);
      await vi.advanceTimersByTimeAsync(5000);
      expect(samples.at(-1)?.recent_stall_ms).toBe(2_500);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(samples.at(-1)?.recent_stall_ms).toBeUndefined();
      expect(samples.at(-1)?.limit).toBeGreaterThan(1);
      expect(sensors.memoryAvailable).toHaveBeenCalledTimes(5);
      monitor.stop();
      const count = samples.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(samples).toHaveLength(count);
    } finally {
      monitor.stop();
      vi.useRealTimers();
    }
  });

  it("accepts a fixed ceiling as an explicit opt-out", () => {
    expect(ConfigSchema.parse({}).concurrency_mode).toBe("adaptive");
    expect(ConfigSchema.parse({ concurrency_mode: "fixed" }).concurrency_mode).toBe("fixed");
    expect(ConfigSchema.safeParse({ concurrency_mode: "unlimited" }).success).toBe(false);
  });
});
