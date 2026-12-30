import { describe, expect, it } from "vitest";
import { LoopMonitor, responsivenessCheck, STALL_WINDOW_MS } from "./loop-monitor.js";

describe("LoopMonitor", () => {
  it("records a timer that ran 2 s or more late as a stall, and nothing for small delays", () => {
    let now = Date.parse("2026-12-02T20:48:00Z");
    const seen: number[] = [];
    const monitor = new LoopMonitor({ now: () => now, onStall: (s) => seen.push(s.ms) });
    monitor.start();
    monitor.stop();
    now += 600;
    monitor.tick();
    now += 500 + 15_000;
    monitor.tick();
    expect(seen).toEqual([15_000]);
    expect(monitor.summary()).toMatchObject({ count: 1, max_ms: 15_000, total_ms: 15_000, last: { at: "2026-12-02T20:48:01.100Z", ms: 15_000 } });
    now += STALL_WINDOW_MS + 1;
    expect(monitor.summary().count).toBe(0);
  });

  it("gives each stall the CPU time of its own interval, so waiting and computing can be told apart", () => {
    let now = Date.parse("2026-12-25T12:30:00Z");
    let cpu = 40_000;
    const seen: Array<[number, number]> = [];
    const monitor = new LoopMonitor({ now: () => now, cpuMs: () => cpu, onStall: (s) => seen.push([s.ms, s.cpu_ms]) });
    monitor.start();
    monitor.stop();
    now += 500 + 60_000;
    cpu += 120;
    monitor.tick();
    now += 500;
    cpu += 300;
    monitor.tick();
    now += 500 + 5_000;
    cpu += 5_200;
    monitor.tick();
    expect(seen).toEqual([[60_000, 120], [5_000, 5_200]]);
  });
});

describe("responsivenessCheck", () => {
  it("passes without stalls, warns on short ones and fails once a sender would have given up", () => {
    expect(responsivenessCheck({ window_ms: STALL_WINDOW_MS, count: 0, max_ms: 0, total_ms: 0 }).status).toBe("ok");
    expect(responsivenessCheck({ window_ms: STALL_WINDOW_MS, count: 2, max_ms: 3_000, total_ms: 5_000 }).status).toBe("warn");
    const fail = responsivenessCheck({ window_ms: STALL_WINDOW_MS, count: 3, max_ms: 261_016, total_ms: 300_000 });
    expect(fail.status).toBe("fail");
    expect(fail.detail).toContain("the longest 261 s");
    expect(fail.hint).toContain("memory check");
  });
});
