import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { reserve } from "../codex-meter/budget.mjs";
import { loadConfig } from "./config.js";
import { JobStore } from "./jobs.js";
import { silentLogger } from "./logger.js";
import { createAdhocJob } from "./manual.js";
import { JobQueue, type QueueDeps } from "./queue.js";
import { SkillRegistry } from "./registry.js";
import { computeStats, formatStats } from "./stats.js";
import { tempHome } from "./test-support/helpers.js";
import { withNestedCodex } from "./codex-meter.js";

const homes: string[] = [];
afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(budget?: number) {
  const paths = tempHome("skillhook-meter-");
  homes.push(paths.home);
  const config = loadConfig(paths);
  config.runners.codex.daily_budget = budget;
  const marker = path.join(paths.home, "ran");
  // Only the fixture executable is on the test PATH ahead of Node and system tools.
  const fake = path.join(paths.home, "codex");
  writeFileSync(fake, `#!/bin/sh
echo run >> "${marker}"
case " $* " in *" --json "*) ;; *) exit 23 ;; esac
echo '{"type":"item.completed","item":{"type":"agent_message","text":"answer"}}'
echo '{"type":"turn.completed","usage":{"input_tokens":10,"cached_input_tokens":7,"output_tokens":3}}'
case " $* " in *" fail "*) exit 8 ;; esac
`, { mode: 0o700 });
  config.runners.codex.command = fake;
  const store = new JobStore(paths.jobsDir, { maxJobs: 100, dedupeWindowSeconds: 60 });
  const registry = new SkillRegistry(paths.skillsDir);
  const processEnv = { PATH: [paths.home, path.dirname(process.execPath), "/bin", "/usr/bin"].join(":"), HOME: paths.home };
  const run = async (command?: string, deps: Partial<QueueDeps> = {}, during?: (queue: JobQueue, id: string) => void) => {
    const spec = command ? "  runner: shell\n  shell:\n    command: " + JSON.stringify(["sh", "-c", command]) : "  runner: codex";
    const skillMd = `---\nname: measure\ndescription: test\nskillhook:\n${spec}\n---\nBody\n`;
    const { job } = createAdhocJob({ config, store }, { skillMd, payload: {} });
    const queue = new JobQueue({ store, config, registry, processEnv, secrets: () => ({}), logger: silentLogger, ...deps });
    try {
      queue.enqueue(job);
      during?.(queue, job.id);
      return (await queue.waitFor(job.id, 10000))!;
    } finally {
      await queue.shutdown();
    }
  };
  return { paths, marker, run, store };
}

describe("Codex accounting", () => {
  it("captures nested plain and JSON calls, preserving output and reporting counters per skill", async () => {
    const { run, store } = fixture();
    const job = await run("codex --search exec --ephemeral private-prompt && codex exec --json -");
    expect(job.status).toBe("succeeded");
    expect(job.result).toMatch(/^answer\n\{"type":"item.completed"/);
    expect(job.usage).toMatchObject({ input_tokens: 20, cached_input_tokens: 14, output_tokens: 6, nested_codex: { calls: 2, measured: 2, turns: 2 } });
    const dir = store.pathsFor(job.id).dir;
    expect(readFileSync(path.join(dir, "codex-usage.jsonl"), "utf8")).not.toMatch(/private-prompt|answer/);
    const stats = computeStats({ jobs: [job], deliveries: [] });
    expect(stats.jobs.tokens).toEqual({ input: 20, cached_input: 14, output: 6 });
    expect(stats.skills.measure?.nested_codex?.calls).toBe(2);
    expect(formatStats(stats)).toContain("nested Codex: 2 calls");
    expect(withNestedCodex(dir, { input_tokens: 4, output_tokens: 1, cache_read_input_tokens: 5 })).toMatchObject({ input_tokens: 24, output_tokens: 7, cache_read_input_tokens: 5 });
  });
  it("blocks both the native and shell runner with zero budget, including daemon restarts", async () => {
    const { run, marker } = fixture(0);
    expect(await run()).toMatchObject({ status: "failed", failure: { kind: "budget" } });
    expect(await run("codex exec example")).toMatchObject({ status: "failed", usage: { nested_codex: { blocked: 1, calls: 0 } } });
    expect(existsSync(marker)).toBe(false);
    expect((await run("echo ok")).result).toBe("ok");
  });
  it("shares slots across concurrent commands and direct attempts, and preserves failed usage", async () => {
    const { run, marker } = fixture(2);
    expect(await run("codex exec fail")).toMatchObject({ status: "failed", exit_code: 8, usage: { output_tokens: 3 } });
    expect(await run("codex exec a & codex exec b & wait")).toMatchObject({ usage: { nested_codex: { blocked: 1, calls: 1 } } });
    expect(await run()).toMatchObject({ status: "failed", failure: { kind: "budget" } });
    expect(readFileSync(marker, "utf8").trim().split("\n")).toHaveLength(2);
  });
  it("waits while an update replaces the package, then runs the job once", async () => {
    const { run, marker } = fixture();
    let checks = 0;
    expect(await run("codex exec example", { meterInstalled: () => ++checks > 2 })).toMatchObject({ status: "succeeded", usage: { nested_codex: { calls: 1 } } });
    expect(checks).toBeGreaterThan(2);
    expect(readFileSync(marker, "utf8").trim().split("\n")).toHaveLength(1);
  });
  it("still blocks a zero budget after the wait, and never starts the job when the package stays missing", async () => {
    const { run, marker, paths } = fixture(0);
    let checks = 0;
    expect(await run("codex exec example", { meterInstalled: () => ++checks > 2 })).toMatchObject({ status: "failed", usage: { nested_codex: { blocked: 1, calls: 0 } } });
    const ran = path.join(paths.home, "command-ran");
    expect(await run(`echo x > "${ran}"`, { meterInstalled: () => false, meterWaitMs: 20 })).toMatchObject({ status: "failed", failure: { kind: "budget", message: "Skillhook Codex meter is missing or not executable" } });
    expect(existsSync(ran)).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });
  it("lets a waiting job be cancelled", async () => {
    const { run, marker } = fixture();
    const job = await run("codex exec example", { meterInstalled: () => false }, (queue, id) => setTimeout(() => queue.cancel(id), 300));
    expect(job.status).toBe("cancelled");
    expect(existsSync(marker)).toBe(false);
  });
  it("rolls over at UTC midnight and refuses symlinked usage", () => {
    const { paths } = fixture();
    expect(reserve(paths.jobsDir, 1, new Date("2026-01-31T23:59:59Z"))).toBe(true);
    expect(reserve(paths.jobsDir, 1, new Date("2026-02-01T00:00:00Z"))).toBe(true);
    symlinkSync("/dev/null", path.join(paths.home, "codex-usage.jsonl"));
    expect(withNestedCodex(paths.home, undefined)).toEqual({ codex_meter_error: true });
  });
});
