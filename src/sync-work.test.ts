import { describe, expect, it } from "vitest";
import { LoopMonitor, type Stall } from "./loop-monitor.js";
import { SyncWork } from "./sync-work.js";

describe("SyncWork", () => {
  it("adds up each name, counts nested work once and starts over after a read", () => {
    let now = 0;
    const work = new SyncWork(() => now);
    const list = () => {
      using _work = work.start("job list");
      now += 700;
    };
    const dispatch = () => {
      using _work = work.start("queue dispatch");
      now += 200;
      list();
      now += 50;
    };
    dispatch();
    list();
    expect(work.take()).toEqual([{ name: "job list", ms: 1_400 }, { name: "queue dispatch", ms: 250 }]);
    expect(work.take()).toEqual([]);
  });

  it("stops counting when the work throws", () => {
    let now = 0;
    const work = new SyncWork(() => now);
    expect(() => {
      using _work = work.start("skill list");
      now += 300;
      throw new Error("unreadable");
    }).toThrow("unreadable");
    now += 5_000;
    expect(work.take()).toEqual([{ name: "skill list", ms: 300 }]);
  });

  it("leaves out short parts and keeps the three longest", () => {
    let now = 0;
    const work = new SyncWork(() => now);
    for (const [name, ms] of [["a", 99], ["b", 400], ["c", 300], ["d", 200], ["e", 500]] as const) {
      using _work = work.start(name);
      now += ms;
    }
    expect(work.take().map((part) => part.name)).toEqual(["e", "b", "c"]);
  });
});

describe("a stall's `during`", () => {
  it("names only work of its own interval, and is absent when nothing named ran", () => {
    let now = 0;
    const work = new SyncWork(() => now);
    const seen: Stall[] = [];
    const monitor = new LoopMonitor({ now: () => now, cpuMs: () => 0, work, onStall: (stall) => seen.push(stall) });
    const run = (name: string, ms: number) => {
      using _work = work.start(name);
      now += ms;
    };
    monitor.start();
    monitor.stop();
    run("job list", 400);
    now += 100;
    monitor.tick(); // on time: its work must not show up in the next stall
    run("cloud event", 2_600);
    now += 400;
    monitor.tick();
    now += 4_000;
    monitor.tick();
    expect(seen.map((stall) => stall.during)).toEqual([[{ name: "cloud event", ms: 2_600 }], undefined]);
  });
});
