import { mkdirSync, symlinkSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { AGENT_DISK_MINIMUM, assertJobDisk, hasAgentDisk } from "./disk.js";
import { capacityTarget } from "./capacity.js";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "./config.js";
import { loadSecrets } from "./env.js";
import { JobStore } from "./jobs.js";
import { silentLogger } from "./logger.js";
import { createAdhocJob, createManualJob } from "./manual.js";
import { JobQueue } from "./queue.js";
import { ReadinessCache, type RunnerReadiness } from "./readiness.js";
import { SkillRegistry } from "./registry.js";
import { SkillError } from "./skills.js";
import { FAKE_CLAUDE, HUNG_CLAUDE, tempHome, writeConfigFile, writeSkill } from "./test-support/helpers.js";

const SHELL_SKILL = '---\nname: adhoc-shell\ndescription: Ad-hoc shell skill.\nskillhook:\n  runner: shell\n  shell:\n    command: ["sh", "-c", "echo adhoc-ran; cat"]\n---\nBody\n';

describe("capacity-aware dispatch", () => {
  it("leaves active jobs alone, wakes queued work on recovery and never overrides a restart drain", async () => {
    const paths = tempHome("skillhook-capacity-");
    writeConfigFile(paths, { concurrency: 4 });
    const config = loadConfig(paths);
    const store = new JobStore(paths.jobsDir, { maxJobs: 100, dedupeWindowSeconds: 60 });
    const release: (() => void)[] = [];
    const queue = new JobQueue({
      store, config, registry: new SkillRegistry(paths.skillsDir), secrets: () => ({}), logger: silentLogger,
      diskCheck: async () => new Promise<void>((resolve) => { release.push(resolve); }),
    });
    const limits: number[] = [];
    queue.events.on("server.capacity", ({ data }) => { limits.push(data.capacity.limit); });
    const jobs = ["first", "second", "third", "fourth"].map((name) => createAdhocJob({ config, store }, { skillMd: SHELL_SKILL.replace("adhoc-shell", name), payload: {} }).job);
    try {
      queue.updateCapacity(capacityTarget(config, { load_per_cpu: 2 }));
      for (const job of jobs) queue.enqueue(job);
      await vi.waitFor(() => expect(release).toHaveLength(2));
      queue.updateCapacity(capacityTarget(config, { recent_stall_ms: 10_000 }));
      queue.updateCapacity(capacityTarget(config, { recent_stall_ms: 11_000 }));
      expect(queue.stats()).toMatchObject({ running: 2, queued: 2, capacity: { limit: 1, ceiling: 4, reason: "stall" } });
      release[0]!();
      expect((await queue.waitFor(jobs[0]!.id, 5000))?.status).toBe("succeeded");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(queue.stats()).toMatchObject({ running: 1, queued: 2 });
      queue.updateCapacity(capacityTarget(config, { load_per_cpu: 2 }));
      await vi.waitFor(() => expect(release).toHaveLength(3));
      expect(await queue.drain(0)).toBe(2);
      queue.updateCapacity(capacityTarget(config, {}));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(queue.stats()).toMatchObject({ running: 2, queued: 1 });
      queue.resumeDispatch();
      await vi.waitFor(() => expect(release).toHaveLength(4));
      for (const finish of release) finish();
      const results = await Promise.all(jobs.map((j) => queue.waitFor(j.id, 5000)));
      expect(results.map((j) => j?.status)).toEqual(jobs.map(() => "succeeded"));
      expect(limits).toEqual([2, 1, 2, 4]);
    } finally {
      for (const finish of release) finish();
      await queue.shutdown();
    }
  });

  it("starts one shell job at a time past a reduced limit, and never another agent", async () => {
    const paths = tempHome("skillhook-shell-lane-");
    writeConfigFile(paths, { concurrency: 3 });
    const config = loadConfig(paths);
    const store = new JobStore(paths.jobsDir, { maxJobs: 100, dedupeWindowSeconds: 60 });
    const started: string[] = [];
    const release = new Map<string, () => void>();
    const queue = new JobQueue({
      store, config, registry: new SkillRegistry(paths.skillsDir), secrets: () => ({}), logger: silentLogger,
      diskRoom: () => true,
      diskCheck: async (_jobs, _cwd, runner) => new Promise<void>((resolve) => { const id = `${runner}-${started.length}`; started.push(id); release.set(id, resolve); }),
    });
    const add = (name: string, runner: "shell" | "claude") => {
      const skillMd = runner === "shell" ? SHELL_SKILL.replace("adhoc-shell", name) : `---\nname: ${name}\ndescription: Agent.\nskillhook:\n  runner: claude\n---\nBody\n`;
      const { job } = createAdhocJob({ config, store }, { skillMd, payload: {} });
      queue.enqueue(job);
      return job;
    };
    try {
      queue.updateCapacity(capacityTarget(config, { recent_stall_ms: 10_000 }));
      add("agent-one", "claude");
      await vi.waitFor(() => expect(started).toEqual(["claude-0"]));
      add("agent-two", "claude");
      const relay = add("relay-one", "shell");
      const guard = add("relay-two", "shell");
      await vi.waitFor(() => expect(started).toEqual(["claude-0", "shell-1"]));
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      expect(queue.stats()).toMatchObject({ running: 2, queued: 2, capacity: { limit: 1 } });
      release.get("shell-1")!();
      expect((await queue.waitFor(relay.id, 5000))?.status).toBe("succeeded");
      await vi.waitFor(() => expect(started).toEqual(["claude-0", "shell-1", "shell-2"]));
      release.get("shell-2")!();
      expect((await queue.waitFor(guard.id, 5000))?.status).toBe("succeeded");
      expect(queue.stats()).toMatchObject({ running: 1, queued: 1 });
    } finally {
      const stopped = queue.shutdown();
      for (const finish of release.values()) finish();
      await stopped;
    }
  });

  it("keeps one shell lane and one lane for a waiting caller open when agents fill every slot", async () => {
    const paths = tempHome("skillhook-short-lanes-");
    writeConfigFile(paths, { concurrency: 1, runners: { claude: { command: FAKE_CLAUDE } } });
    const config = loadConfig(paths);
    const store = new JobStore(paths.jobsDir, { maxJobs: 100, dedupeWindowSeconds: 60 });
    const started: string[] = [];
    const release = new Map<string, () => void>();
    const queue = new JobQueue({
      store, config, registry: new SkillRegistry(paths.skillsDir), secrets: () => ({}), logger: silentLogger,
      readiness: new ReadinessCache({ config: () => config, env: () => ({}), check: async (runner) => ({ runner, found: true, authenticated: true, ready: true, detail: "ready", checked_at: "2026-12-26T00:00:00Z" }) }),
      diskRoom: () => true,
      diskCheck: async (_jobs, _cwd, runner) => new Promise<void>((resolve) => { const id = `${runner}-${started.length}`; started.push(id); release.set(id, resolve); }),
    });
    const add = (name: string, runner: "shell" | "claude") => {
      const skillMd = runner === "shell" ? SHELL_SKILL.replace("adhoc-shell", name) : `---\nname: ${name}\ndescription: Agent.\nskillhook:\n  runner: claude\n---\nBody\n`;
      const { job } = createAdhocJob({ config, store }, { skillMd, payload: {} });
      queue.enqueue(job);
      return job;
    };
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 50));
    try {
      add("agent-one", "claude");
      await vi.waitFor(() => expect(started).toEqual(["claude-0"]));
      add("agent-two", "claude");
      add("relay-one", "shell");
      add("relay-two", "shell");
      await vi.waitFor(() => expect(started).toEqual(["claude-0", "shell-1"]));
      const asked = add("asked-one", "claude");
      const next = add("asked-two", "claude");
      await settle();
      expect(started).toHaveLength(2);
      // Nobody waits for agent-two, so it stays queued; of the two callers' jobs, one starts at a time.
      const answer = queue.answerFor(asked.id, 5000);
      const second = queue.answerFor(next.id, 100);
      await vi.waitFor(() => expect(started).toEqual(["claude-0", "shell-1", "claude-2"]));
      expect((await second)?.status).toBe("queued");
      release.get("claude-2")!();
      expect((await answer)?.status).toBe("succeeded");
      await settle();
      // The second caller gave up, so its job waits for a slot like any other.
      expect(started).toHaveLength(3);
      expect(queue.stats()).toMatchObject({ running: 2, queued: 3 });
    } finally {
      const stopped = queue.shutdown();
      for (const finish of release.values()) finish();
      await stopped;
    }
  });

  it("starts priority: high skills before older jobs, and one at a time when every slot is taken", async () => {
    const paths = tempHome("skillhook-priority-");
    writeConfigFile(paths, { concurrency: 1, runners: { claude: { command: FAKE_CLAUDE } } });
    for (const [name, extra] of [["lane-a", ""], ["lane-b", ""], ["mail-a", "  priority: high\n"], ["mail-b", "  priority: high\n"]] as const) {
      writeSkill(paths, name, `description: Agent.\nskillhook:\n  runner: claude\n${extra}`, "Body");
    }
    const config = loadConfig(paths);
    const store = new JobStore(paths.jobsDir, { maxJobs: 100, dedupeWindowSeconds: 60 });
    const registry = new SkillRegistry(paths.skillsDir);
    const started: string[] = [];
    const release = new Map<string, () => void>();
    const queue = new JobQueue({
      store, config, registry, secrets: () => ({}), logger: silentLogger,
      readiness: new ReadinessCache({ config: () => config, env: () => ({}), check: async (runner) => ({ runner, found: true, authenticated: true, ready: true, detail: "ready", checked_at: "2026-12-26T00:00:00Z" }) }),
      diskRoom: () => true,
      diskCheck: async (_jobs, cwd) => new Promise<void>((resolve) => { const name = path.basename(cwd); started.push(name); release.set(name, resolve); }),
    });
    const add = (name: string) => {
      const job = createManualJob({ config, store }, { skill: registry.get(name)!, trigger: "api", payload: {} });
      queue.enqueue(job);
      return job;
    };
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 50));
    try {
      add("lane-a");
      await vi.waitFor(() => expect(started).toEqual(["lane-a"]));
      add("lane-b");
      const mail = add("mail-a");
      add("mail-b");
      await vi.waitFor(() => expect(started).toEqual(["lane-a", "mail-a"]));
      await settle();
      // One in the lane: the second high job waits, and lane-b never borrows it.
      expect(queue.stats()).toMatchObject({ running: 2, queued: 2 });
      release.get("mail-a")!();
      expect((await queue.waitFor(mail.id, 5000))?.status).toBe("succeeded");
      await vi.waitFor(() => expect(started).toEqual(["lane-a", "mail-a", "mail-b"]));
      release.get("lane-a")!();
      await settle();
      // mail-b still fills the only slot, so the older normal job keeps waiting.
      expect(started).toHaveLength(3);
      release.get("mail-b")!();
      await vi.waitFor(() => expect(started).toEqual(["lane-a", "mail-a", "mail-b", "lane-b"]));
    } finally {
      const stopped = queue.shutdown();
      for (const finish of release.values()) finish();
      await stopped;
    }
  });

  it("holds a shell job admitted past the limit when its fallback is an agent, until that agent fits", async () => {
    const paths = tempHome("skillhook-shell-fallback-");
    writeConfigFile(paths, { concurrency: 4, runners: { claude: { command: FAKE_CLAUDE } } });
    const config = loadConfig(paths);
    const store = new JobStore(paths.jobsDir, { maxJobs: 100, dedupeWindowSeconds: 60 });
    const started: string[] = [];
    const release: (() => void)[] = [];
    const queue = new JobQueue({
      store, config, registry: new SkillRegistry(paths.skillsDir), secrets: () => ({}), logger: silentLogger,
      readiness: new ReadinessCache({ config: () => config, env: () => ({}), check: async (runner) => ({ runner, found: true, authenticated: true, ready: true, detail: "ready", checked_at: "2026-12-22T00:00:00Z" }) }),
      diskRoom: () => true,
      diskCheck: async (_jobs, _cwd, runner) => { started.push(runner); if (runner !== "shell") await new Promise<void>((resolve) => { release.push(resolve); }); },
    });
    const add = (skillMd: string) => {
      const { job } = createAdhocJob({ config, store }, { skillMd, payload: {} });
      queue.enqueue(job);
      return job;
    };
    const failing = (name: string) => `---\nname: ${name}\ndescription: Relay.\nskillhook:\n  runner: shell\n  shell:\n    command: ["sh", "-c", "exit 1"]\n  fallback:\n    runners: [claude]\n    on: [crash]\n---\nBody\n`;
    try {
      queue.updateCapacity(capacityTarget(config, { recent_stall_ms: 10_000 }));
      add("---\nname: agent-one\ndescription: Agent.\nskillhook:\n  runner: claude\n---\nBody\n");
      await vi.waitFor(() => expect(started).toEqual(["claude"]));
      const relay = add(failing("relay-one"));
      add(failing("relay-two"));
      await vi.waitFor(() => expect(store.get(relay.id)?.runner).toBe("claude"), { timeout: 10_000 });
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      expect(started).toEqual(["claude", "shell"]);
      expect(queue.stats()).toMatchObject({ running: 2, queued: 1 });
      release[0]!();
      await vi.waitFor(() => expect(started.slice(0, 3)).toEqual(["claude", "shell", "claude"]), { timeout: 5000 });
    } finally {
      const stopped = queue.shutdown();
      for (const finish of release) finish();
      await stopped;
    }
  });
});

describe("waiting for free disk", () => {
  const AGENT = "---\nname: agent\ndescription: Agent.\nskillhook:\n  runner: claude\n---\nBody\n";
  const setup = (deps: { diskWaitMs?: number }) => {
    const paths = tempHome("skillhook-disk-wait-");
    writeConfigFile(paths, { concurrency: 1, runners: { claude: { command: FAKE_CLAUDE } } });
    const config = loadConfig(paths);
    const store = new JobStore(paths.jobsDir, { maxJobs: 100, dedupeWindowSeconds: 60 });
    const disk = { free: 0, checks: 0 };
    const queue = new JobQueue({
      store, config, registry: new SkillRegistry(paths.skillsDir), secrets: () => ({}), logger: silentLogger, diskPollMs: 10, ...deps,
      diskRoom: (dirs) => { disk.checks++; return hasAgentDisk(dirs, () => ({ bavail: disk.free, bsize: 1 })); },
      diskCheck: (jobs, cwd, runner) => assertJobDisk(jobs, cwd, runner, () => ({ bavail: runner === "shell" ? AGENT_DISK_MINIMUM : disk.free, bsize: 1 }), () => "jobs=4 GiB"),
    });
    const add = (skillMd: string) => {
      const { job } = createAdhocJob({ config, store }, { skillMd, payload: {} });
      queue.enqueue(job);
      return job;
    };
    return { store, queue, disk, add };
  };

  it("keeps an agent job queued without a slot, lets a shell job pass, and starts it once when space returns", async () => {
    const { store, queue, disk, add } = setup({});
    try {
      const agent = add(AGENT);
      await vi.waitFor(() => expect(disk.checks).toBeGreaterThan(2));
      expect(queue.stats()).toMatchObject({ running: 0, queued: 1 });
      const shell = add(SHELL_SKILL);
      expect((await queue.waitFor(shell.id, 5000))?.status).toBe("succeeded");
      expect(store.get(agent.id)?.status).toBe("queued");
      disk.free = AGENT_DISK_MINIMUM;
      const done = await queue.waitFor(agent.id, 10_000);
      expect(done).toMatchObject({ status: "succeeded" });
      expect(done?.attempts).toBeUndefined();
    } finally {
      await queue.shutdown();
    }
  });

  it("refuses the job with the disk details when the wait is used up", async () => {
    const { queue, disk, add } = setup({ diskWaitMs: 60 });
    try {
      const done = await queue.waitFor(add(AGENT).id, 5000);
      expect(disk.checks).toBeGreaterThan(1);
      expect(done).toMatchObject({ status: "failed", failure: { kind: "unknown", retryable: false }, error: expect.stringContaining("jobs=4 GiB") });
    } finally {
      await queue.shutdown();
    }
  });

  it("can cancel a waiting job, and stops asking about the disk", async () => {
    const { queue, disk, add } = setup({});
    try {
      const { id } = add(AGENT);
      await vi.waitFor(() => expect(disk.checks).toBeGreaterThan(0));
      expect(queue.cancel(id)).toBe(true);
      expect((await queue.waitFor(id, 5000))?.status).toBe("cancelled");
      const { checks } = disk;
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      expect(disk.checks).toBe(checks);
    } finally {
      await queue.shutdown();
    }
  });
});

describe("JobQueue with ad-hoc jobs", () => {
  it("fails visibly before spawning a shell when disk admission rejects the job", async () => {
    const paths = tempHome("skillhook-disk-queue-");
    const config = loadConfig(paths);
    const store = new JobStore(paths.jobsDir, { maxJobs: 100, dedupeWindowSeconds: 60 });
    const queue = new JobQueue({ store, config, registry: new SkillRegistry(paths.skillsDir), secrets: () => ({}), logger: silentLogger,
      diskCheck: (jobs, cwd, runner) => assertJobDisk(jobs, cwd, runner, () => ({ bavail: 0, bsize: 1 }), () => "workspaces=80 GiB"),
    });
    const { job } = createAdhocJob({ config, store }, { skillMd: SHELL_SKILL, payload: {} });
    queue.enqueue(job);
    const done = await queue.waitFor(job.id, 5000);
    expect(done).toMatchObject({ status: "failed", error: expect.stringContaining("Disk preflight") });
    expect(done?.failure).toMatchObject({ kind: "unknown", retryable: false, message: expect.stringContaining("Disk preflight") });
    expect(done?.error).toContain("workspaces=80 GiB");
    expect(done?.command).toBeUndefined();
    expect(done?.pid).toBeUndefined();
    expect(done?.result ?? "").not.toContain("adhoc-ran");
    await queue.shutdown();
  });
  it("runs a SKILL.md kept in the job directory, also after a restart, without touching the registry", async () => {
    const paths = tempHome("skillhook-queue-");
    writeConfigFile(paths, { concurrency: 1 });
    const config = loadConfig(paths);
    const store = new JobStore(paths.jobsDir, { maxJobs: 100, dedupeWindowSeconds: 60 });
    const registry = new SkillRegistry(paths.skillsDir);
    const secrets = () => loadSecrets(paths, {});
    const { job, skill } = createAdhocJob({ config, store }, { skillMd: SHELL_SKILL, payload: { a: 1 } });
    expect(job).toMatchObject({ adhoc: true, trigger: "test", skill: "adhoc-shell", status: "queued", source: { method: "TEST" } });
    expect(skill.source).toEqual({ type: "adhoc", job: job.id });
    expect(job.skill_file).toBe(skill.file);
    expect(existsSync(skill.file)).toBe(true);
    expect(readFileSync(skill.file, "utf8")).toBe(SHELL_SKILL);
    // A restart re-queues it; the queue loads the skill from the job directory.
    const recovered = store.recoverOnStartup();
    expect(recovered.queued.map((j) => j.id)).toEqual([job.id]);
    const queue = new JobQueue({ store, config, registry, secrets, fileSecrets: secrets, logger: silentLogger });
    queue.enqueue(job);
    const done = await queue.waitFor(job.id, 15_000);
    expect(done).toMatchObject({ status: "succeeded", outcome: "completed", cwd: skill.dir });
    expect(done?.result).toContain("adhoc-ran");
    expect(done?.result).toContain('"a": 1');
    expect(registry.get("adhoc-shell")).toBeUndefined();
    await queue.shutdown();
  });

  it("refuses an invalid ad-hoc document before creating anything", () => {
    const paths = tempHome("skillhook-queue-");
    const config = loadConfig(paths);
    const store = new JobStore(paths.jobsDir, { maxJobs: 100, dedupeWindowSeconds: 60 });
    expect(() => createAdhocJob({ config, store }, { skillMd: "---\nname: Bad Name\ndescription: x\n---\nb", payload: {} })).toThrow(SkillError);
    expect(() => createAdhocJob({ config, store }, { skillMd: "---\nname: ok\n---\nno description", payload: {} })).toThrow(/Invalid SKILL.md frontmatter/);
    expect(() => createAdhocJob({ config, store }, { skillMd: "---\nname: ok\ndescription: d\n", payload: {} })).toThrow(/Unterminated frontmatter/);
    expect(() => createAdhocJob({ config, store }, { skillMd: "no frontmatter at all", payload: {} })).toThrow(/valid `name`/);
    expect(store.ids()).toEqual([]);
  });
});

const CLAUDE_SKILL = '---\nname: adhoc-claude\ndescription: Ad-hoc Claude skill.\nskillhook:\n  runner: claude\n---\nSay hello.\n';

describe("JobQueue when the readiness probe hangs", () => {
  it("still starts queued jobs: a probe that never answers counts as a failed check, not as a runner that is not ready", async () => {
    const paths = tempHome("skillhook-queue-hung-");
    writeConfigFile(paths, { concurrency: 2, runners: { claude: { command: FAKE_CLAUDE } } });
    const config = loadConfig(paths);
    const store = new JobStore(paths.jobsDir, { maxJobs: 100, dedupeWindowSeconds: 60 });
    const registry = new SkillRegistry(paths.skillsDir);
    const secrets = () => loadSecrets(paths, {});
    let probes = 0;
    const readiness = new ReadinessCache({
      config: () => config,
      env: () => ({ PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "/" }),
      deadlineMs: () => 500,
      check: () => {
        probes += 1;
        return new Promise<RunnerReadiness>(() => {}); // the CLI is stuck behind a dialog: no answer, ever
      },
    });
    const queue = new JobQueue({ store, config, registry, secrets, fileSecrets: secrets, logger: silentLogger, readiness, diskRoom: () => true, diskCheck: async () => {} });
    const first = createAdhocJob({ config, store }, { skillMd: CLAUDE_SKILL, payload: { n: 1 } }).job;
    const second = createAdhocJob({ config, store }, { skillMd: CLAUDE_SKILL, payload: { n: 2 } }).job;
    const started = Date.now();
    queue.enqueue(first);
    queue.enqueue(second);
    const [a, b] = await Promise.all([queue.waitFor(first.id, 15_000), queue.waitFor(second.id, 15_000)]);
    expect(Date.now() - started).toBeLessThan(12_000);
    expect(a).toMatchObject({ status: "succeeded", runner: "claude" });
    expect(b).toMatchObject({ status: "succeeded", runner: "claude" });
    expect(a?.runner_requested).toBeUndefined(); // no fallback was taken
    expect(probes).toBeGreaterThanOrEqual(1);
    await queue.shutdown();
  });

  it("with the real probe: a `claude` that ignores SIGTERM is killed and the job runs on its runner anyway", async () => {
    const paths = tempHome("skillhook-queue-hung-real-");
    // The probe runs the hung CLI; the job itself runs the fake one, so the run can succeed once the pre-flight gives up.
    writeConfigFile(paths, { concurrency: 1, runners: { claude: { command: HUNG_CLAUDE } }, health: { probe_timeout_seconds: 1 } });
    const probeConfig = loadConfig(paths);
    writeConfigFile(paths, { concurrency: 1, runners: { claude: { command: FAKE_CLAUDE } }, health: { probe_timeout_seconds: 1 } });
    const config = loadConfig(paths);
    const store = new JobStore(paths.jobsDir, { maxJobs: 100, dedupeWindowSeconds: 60 });
    const registry = new SkillRegistry(paths.skillsDir);
    const secrets = () => loadSecrets(paths, {});
    const readiness = new ReadinessCache({ config: () => probeConfig, env: () => ({ PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "/" }) });
    const queue = new JobQueue({ store, config, registry, secrets, fileSecrets: secrets, logger: silentLogger, readiness, diskRoom: () => true, diskCheck: async () => {} });
    const { job } = createAdhocJob({ config, store }, { skillMd: CLAUDE_SKILL, payload: {} });
    const started = Date.now();
    queue.enqueue(job);
    const done = await queue.waitFor(job.id, 20_000);
    expect(Date.now() - started).toBeLessThan(15_000);
    // The pre-flight could not tell, so the job was neither failed fast nor handed to a fallback: it started on claude.
    expect(done?.runner).toBe("claude");
    expect(done?.runner_requested).toBeUndefined();
    expect(done?.status).not.toBe("queued");
    await queue.shutdown();
  });
});

describe("JobQueue when something else kills a run", () => {
  it.each([
    ["claude", [process.execPath, "-e", "console.log('not logged in, half a line of out'); process.exit(143)", "--"], CLAUDE_SKILL],
    ["shell", undefined, SHELL_SKILL.replace("echo adhoc-ran; cat", () => "echo half >&2; kill -TERM $$")],
  ] as const)("says a %s run was stopped from outside instead of quoting its last output", async (runner, command, skillMd) => {
    const paths = tempHome("skillhook-queue-outside-");
    writeConfigFile(paths, { concurrency: 1, ...(command ? { runners: { claude: { command } } } : {}) });
    const config = loadConfig(paths);
    const store = new JobStore(paths.jobsDir, { maxJobs: 100, dedupeWindowSeconds: 60 });
    const queue = new JobQueue({ store, config, registry: new SkillRegistry(paths.skillsDir), secrets: () => ({}), logger: silentLogger, diskRoom: () => true, diskCheck: async () => {} });
    try {
      const { job } = createAdhocJob({ config, store }, { skillMd, payload: {} });
      queue.enqueue(job);
      const message = `${runner} was stopped by SIGTERM from outside skillhook`;
      expect(await queue.waitFor(job.id, 10_000)).toMatchObject({ status: "failed", error: message, failure: { kind: "crash", retryable: true, message } });
    } finally {
      await queue.shutdown();
    }
  });
});

describe("JobQueue when the disk is full", () => {
  it.each(["running", "succeeded"])("contains ENOSPC while writing %s, then records one finish without rerunning the job", async (phase) => {
    const paths = tempHome("skillhook-queue-write-");
    writeConfigFile(paths, { concurrency: 1 });
    const config = loadConfig(paths);
    const store = new JobStore(paths.jobsDir, { maxJobs: 100, dedupeWindowSeconds: 60 });
    const queue = new JobQueue({ store, config, registry: new SkillRegistry(paths.skillsDir), secrets: () => ({}), logger: silentLogger, progressPollMs: 20, diskPollMs: 20 });
    const create = () => createAdhocJob({ config, store }, { skillMd: SHELL_SKILL, payload: {} }).job;
    const job = create();
    const next = create();
    const finished: string[] = [];
    const started: string[] = [];
    queue.events.on("job.finished", ({ data }) => { finished.push(data.job.id); });
    queue.events.on("job.started", ({ data }) => { started.push(data.job.id); });
    const update = store.update.bind(store);
    let full = true;
    let writes = 0;
    store.update = (id, patch) => {
      if (id === job.id && full && (patch.status === phase || writes)) {
        writes++;
        throw Object.assign(new Error("ENOSPC: volume full"), { code: "ENOSPC" });
      }
      return update(id, patch);
    };
    try {
      queue.enqueue(job);
      queue.enqueue(next);
      await vi.waitFor(() => expect(writes).toBeGreaterThanOrEqual(2), { timeout: 3000 });
      expect(finished).toEqual([]);
      expect(queue.cancel(job.id)).toBe(false);
      expect(queue.stats()).toMatchObject({ running: 1, queued: 1 });
      full = false;
      const done = await queue.waitFor(job.id, 3000);
      if (phase === "running") expect(done).toMatchObject({ status: "failed", failure: { kind: "crash", message: expect.stringContaining("ENOSPC") } });
      else expect(done).toMatchObject({ status: "succeeded", result: expect.stringContaining("adhoc-ran") });
      expect((await queue.waitFor(next.id, 3000))?.status).toBe("succeeded");
      expect(started).toEqual(phase === "running" ? [next.id] : [job.id, next.id]);
      expect(finished).toEqual([job.id, next.id]);
    } finally {
      full = false;
      await queue.shutdown();
    }
  });

  it("keeps the job and the server alive when recording the pid from the spawn handler fails with ENOSPC", async () => {
    const paths = tempHome("skillhook-queue-enospc-");
    writeConfigFile(paths, { concurrency: 1 });
    const config = loadConfig(paths);
    const store = new JobStore(paths.jobsDir, { maxJobs: 100, dedupeWindowSeconds: 60 });
    const registry = new SkillRegistry(paths.skillsDir);
    const secrets = () => loadSecrets(paths, {});
    const warnings: { msg: string; fields?: Record<string, unknown> }[] = [];
    const logger = { ...silentLogger, warn: (msg: string, fields?: Record<string, unknown>) => void warnings.push({ msg, fields }) };
    const update = store.update.bind(store);
    let failed = 0;
    store.update = (id, patch) => {
      if ("pid" in patch && patch.pid !== undefined) {
        failed += 1;
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
      }
      return update(id, patch);
    };
    const queue = new JobQueue({ store, config, registry, secrets, fileSecrets: secrets, logger });
    const { job } = createAdhocJob({ config, store }, { skillMd: SHELL_SKILL, payload: { a: 1 } });
    queue.enqueue(job);
    const done = await queue.waitFor(job.id, 15_000);
    expect(failed).toBe(1);
    expect(done).toMatchObject({ status: "succeeded", outcome: "completed" });
    expect(done?.result).toContain("adhoc-ran");
    expect(warnings).toContainEqual(expect.objectContaining({ msg: "could not record job state", fields: expect.objectContaining({ job: job.id, fields: ["pid"] }) }));
    await queue.shutdown();
  });
});

it("admits independent prompt roots in pairs, preserving checkout and thread exclusion", async () => {
  const paths = tempHome("skillhook-prompts-");
  writeConfigFile(paths, { concurrency: 4 });
  const config = loadConfig(paths);
  const store = new JobStore(paths.jobsDir, { maxJobs: 100, dedupeWindowSeconds: 60 });
  const release: (() => void)[] = [];
  const queue = new JobQueue({ store, config, registry: new SkillRegistry(paths.skillsDir), secrets: () => ({}), logger: silentLogger,
    diskCheck: async () => new Promise<void>((resolve) => { release.push(resolve); }) });
  for (const dir of ["alpha", "beta", "gamma"]) mkdirSync(path.join(paths.home, dir, ".git"), { recursive: true });
  mkdirSync(path.join(paths.home, "alpha", "sub"));
  symlinkSync(path.join(paths.home, "alpha", "sub"), path.join(paths.home, "alias"), "junction");
  const prompt = (dir: string) => createAdhocJob({ config, store }, {
    skillMd: SHELL_SKILL.replace("adhoc-shell", "prompt"), project: dir, overrides: { cwd: path.join(paths.home, dir) }, payload: {},
  }).job;
  const a = prompt("alpha"), same = prompt("alias"), sameThread = prompt("gamma"), b = prompt("beta"), extra = prompt("gamma");
  try {
    for (const job of [a, a, same, { ...sameThread, thread_id: a.id }, b, extra]) queue.enqueue(job);
    await vi.waitFor(() => expect(release).toHaveLength(2));
    expect(queue.stats()).toMatchObject({ running_ids: [a.id, b.id], queued: 3 });
    expect(queue.queueReport().blocked).toMatchObject({ thread: 1, skill: 2 });
    const reported: string[] = [];
    queue.events.on("job.updated", ({ data }) => { if (data.job.waiting_for) reported.push(data.job.waiting_for); });
    queue.reportWaiting();
    queue.reportWaiting();
    expect(reported).toEqual(["skill", "thread", "skill"]);
    queue.cancel(sameThread.id);
    queue.cancel(extra.id);
    release[0]!();
    await vi.waitFor(() => expect(release).toHaveLength(3));
    expect(store.get(same.id)?.admission?.wait_ms).toHaveProperty("skill");
    release[1]!();
    release[2]!();
    await vi.waitFor(() => expect(queue.stats().running).toBe(0));
    queue.enqueue(a);
    expect(queue.stats().queued).toBe(0);
  } finally {
    for (const open of release) open();
    await queue.shutdown();
  }
});
