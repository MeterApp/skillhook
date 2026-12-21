import { rmSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "./config.js";
import { JobStore } from "./jobs.js";
import { silentLogger } from "./logger.js";
import { createAdhocJob } from "./manual.js";
import { JobQueue } from "./queue.js";
import { SkillRegistry } from "./registry.js";
import { JobTrace, processRows, ResourceMonitor } from "./resource-trace.js";
import { tempHome, writeConfigFile } from "./test-support/helpers.js";

const row = (pid: number, parent: number, group: number, cpu = "0:00.50", start = "10:00:01") =>
  `${pid} ${parent} ${group} 2048 ${cpu} Mon Dec 21 ${start} 2026 S`;
const root = row(2, 1, 2);
const table = (...rows: string[]) => processRows(rows.join("\n"));

describe("job resources", () => {
  it("counts macOS and Linux CPU once, follows a detached grandchild, ignores unrelated processes, zombies and reused PIDs", () => {
    const trace = new JobTrace();
    trace.start(2);
    trace.observe(table(row(8, 1, 8), row(5, 4, 5), row(4, 2, 2, "1-01:00:09"), root, row(6, 2, 2).replace("2026 S", "2026 Z"), "bad"), 1);
    trace.observe(table(row(5, 1, 5, "0:01.00"), root), 2);
    expect(trace.data).toMatchObject({ observations: 2, peak_processes: 3, peak_rss_bytes: 6 * 1024 * 1024, cpu_ms: 90010500 });
    trace.observe(table(row(2, 1, 2, "9:00", "10:02:03"), row(5, 1, 5, "0:02.20")), 3, true);
    expect(trace.data.after_exit).toMatchObject({ processes: 1, pids: [5], cpu_ms: 1200, rss_bytes: 2097152 });
    expect(trace.data.cpu_ms).toBe(90010500);
    expect(JSON.stringify(trace.data)).not.toContain("10:00:01");
  });

  it("preserves the start and the exact peak on long jobs with retries", () => {
    const trace = new JobTrace();
    trace.start(2);
    for (let i = 0; i < 5000; i++) trace.observe(table(root, i === 49 ? row(3, 2, 2) : ""), i);
    trace.start(10);
    trace.observe(table(row(10, 1, 10)), 6000);
    expect(trace.data).toMatchObject({ peak_processes: 2, observations: 5001, cpu_ms: 1500 });
    expect(trace.data.samples.length).toBeLessThanOrEqual(48);
    expect(trace.data.samples[0]!.at).toBe(new Date(0).toISOString());
    trace.observe(table(row(2, 1, 2, "0:04.00", "10:02:03"), row(8, 2, 2)), 7000, true);
    expect(trace.data.after_exit?.processes).toBe(0);
  });

  it("shares a process read, tolerates failures, and checks for lingering work after a grace period", async () => {
    vi.useFakeTimers();
    const read = vi.fn(async () => table(root, row(3, 2, 2))).mockRejectedValueOnce(new Error("unavailable"));
    const monitor = new ResourceMonitor(read);
    const a = new JobTrace();
    const b = new JobTrace();
    const publish = vi.fn();
    try {
      monitor.watch(a, 2, publish);
      monitor.watch(b, 10, publish);
      await vi.advanceTimersByTimeAsync(1);
      expect(read).toHaveBeenCalledTimes(1);
      expect(a.data.missed).toBe(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(a.data.peak_processes).toBe(2);
      expect(b.data.observations).toBe(0);
      expect(publish).toHaveBeenCalledTimes(2);
      monitor.unwatch(a);
      monitor.unwatch(b);
      read.mockResolvedValueOnce(table(row(3, 1, 2)));
      monitor.checkLater(a, () => "processes", publish);
      monitor.checkLater(b, () => "off", publish);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(publish).toHaveBeenCalledTimes(3);
      expect(a.data.after_exit?.pids).toEqual([3]);
      expect(b.data.after_exit).toBeUndefined();
    } finally {
      monitor.stop();
      vi.useRealTimers();
    }
  });

  it.each(["off", "processes", "directory"])("records real shell activity and directory growth only as configured (%s)", async (mode) => {
    const paths = tempHome("skillhook-trace-");
    let queue: JobQueue | undefined;
    try {
      writeConfigFile(paths, { resource_tracing: mode });
      const config = loadConfig(paths);
      const store = new JobStore(paths.jobsDir, { maxJobs: 100, dedupeWindowSeconds: 60 });
      queue = new JobQueue({ store, config, registry: new SkillRegistry(paths.skillsDir), secrets: () => ({}), logger: silentLogger, diskCheck: async () => {} });
      const skillMd = '---\nname: trace\ndescription: trace test\nskillhook:\n  runner: shell\n  shell:\n    command: ["sh", "-c", "echo hello > trace-sample && sleep 1"]\n---\nBody\n';
      const { job } = createAdhocJob({ config, store }, { skillMd, payload: {} });
      queue.enqueue(job);
      const done = await queue.waitFor(job.id, 5000);
      expect(done?.status).toBe("succeeded");
      if (mode === "off") expect(done?.resources).toBeUndefined();
      else {
        expect(done?.resources?.peak_processes).toBeGreaterThan(0);
        expect(done?.resources?.peak_rss_bytes).toBeGreaterThan(0);
        if (mode === "directory") {
          expect(done?.resources?.directory?.after_bytes).toBeGreaterThan(done!.resources!.directory!.before_bytes!);
        } else expect(done?.resources?.directory).toBeUndefined();
      }
    } finally {
      await queue?.shutdown();
      rmSync(paths.home, { recursive: true, force: true });
    }
  });
});
