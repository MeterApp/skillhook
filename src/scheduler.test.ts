import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "./config.js";
import { loadSecrets } from "./env.js";
import { Events, type SkillhookEvent } from "./events.js";
import { JobStore, type JobRecord } from "./jobs.js";
import { silentLogger } from "./logger.js";
import { JobQueue } from "./queue.js";
import { SkillRegistry } from "./registry.js";
import { buildSchedulePayload, CATCH_UP_MAX_SLOTS, dueSlots, listSchedules, readScheduleStates, ScheduleControlError, Scheduler, scheduleStateFile, setPauseOffline } from "./scheduler.js";
import { tempHome, writeConfigFile, writeSkill } from "./test-support/helpers.js";
import { readJsonFileOr, writeJsonFile } from "./util.js";

const at = (iso: string) => new Date(iso);
const SHELL = (command: string) => `skillhook:\n  runner: shell\n  shell:\n    command: ["sh", "-c", ${JSON.stringify(command)}]\n`;

function harness(skills: Record<string, string>, projects: string[] = []) {
  const paths = tempHome("skillhook-scheduler-");
  writeConfigFile(paths, { concurrency: 4 });
  for (const [name, frontmatter] of Object.entries(skills)) writeSkill(paths, name, frontmatter);
  const config = loadConfig(paths);
  const registry = new SkillRegistry(paths.skillsDir, { projects: () => projects });
  const store = new JobStore(paths.jobsDir, { maxJobs: 100, dedupeWindowSeconds: 86_400 });
  const secrets = () => loadSecrets(paths, {});
  const events = new Events();
  const queue = new JobQueue({ store, config, registry, secrets, fileSecrets: secrets, logger: silentLogger, events });
  let clock = at("2026-09-23T10:00:30Z");
  const scheduler = new Scheduler({ registry, store, queue, config, logger: silentLogger, now: () => clock, tickMs: 60 * 60 * 1000, events });
  const setClock = (iso: string) => {
    clock = at(iso);
  };
  const finished = async (job: JobRecord, timeoutMs = 15_000) => (await queue.waitFor(job.id, timeoutMs)) ?? store.require(job.id);
  return { paths, config, registry, store, queue, scheduler, events, setClock, finished, close: async () => (scheduler.stop(), queue.shutdown()) };
}

describe("dueSlots", () => {
  it("lists the slots after the last one, newest first, capped", () => {
    const h = harness({ s: `description: s\n${SHELL("echo hi")}  schedule: "*/30 * * * *"\n` });
    const schedule = h.registry.get("s")?.schedule;
    expect(schedule).toBeDefined();
    expect(dueSlots(schedule!, at("2026-09-23T10:00:30Z"), at("2026-09-23T12:10:00Z")).map((d) => d.toISOString())).toEqual(["2026-09-23T12:00:00.000Z", "2026-09-23T11:30:00.000Z", "2026-09-23T11:00:00.000Z", "2026-09-23T10:30:00.000Z"]);
    expect(dueSlots(schedule!, at("2026-09-23T10:00:30Z"), at("2026-09-23T10:29:00Z"))).toEqual([]);
    expect(dueSlots(schedule!, at("2026-09-20T00:00:00Z"), at("2026-09-23T00:00:00Z"), 5)).toHaveLength(5);
    return h.close();
  });
});

describe("Scheduler pause", () => {
  const MINUTELY = { minutely: `description: m\n${SHELL("echo p")}  schedule: "* * * * *"\n`, plain: `description: p\n${SHELL("echo x")}` };

  it("skips every slot while paused, quietly, and does not catch them up on resume", async () => {
    const h = harness(MINUTELY);
    const seen: SkillhookEvent[] = [];
    h.events.onAny((event) => seen.push(event));
    h.scheduler.start();
    const paused = h.scheduler.pause("minutely", { by: "test", reason: "noisy" });
    expect(paused).toMatchObject({ skill: "minutely", next_due: null, paused: { by: "test", reason: "noisy", at: "2026-09-23T10:00:30.000Z" } });
    expect(readScheduleStates(h.paths.jobsDir).minutely?.paused).toMatchObject({ reason: "noisy" });
    h.setClock("2026-09-23T10:05:05Z");
    expect(h.scheduler.tick()).toEqual({ fired: [], skipped: [] });
    expect(seen.filter((e) => e.type === "schedule.skipped" || e.type === "schedule.fired")).toEqual([]);
    expect(h.scheduler.status()[0]).toMatchObject({ skipped: 5, paused: { reason: "noisy" } });
    h.setClock("2026-09-23T10:07:10Z");
    const resumed = h.scheduler.resume("minutely", { by: "test" });
    expect(resumed).toMatchObject({ paused: null, next_due: "2026-09-23T10:08:00.000Z" });
    expect(h.scheduler.tick().fired).toEqual([]); // 10:06 and 10:07 passed while paused
    h.setClock("2026-09-23T10:08:02Z");
    const tick = h.scheduler.tick();
    expect(tick.fired).toHaveLength(1);
    await h.finished(tick.fired[0] as JobRecord);
    return h.close();
  });

  it("a pause survives a restart, and one with until ends by itself", async () => {
    const h = harness(MINUTELY);
    h.scheduler.start();
    expect(h.scheduler.pause("minutely", { until: "2026-09-23T10:03:00Z" }).next_due).toBe("2026-09-23T10:03:00.000Z");
    h.scheduler.stop();
    const again = new Scheduler({ registry: h.registry, store: h.store, queue: h.queue, config: h.config, logger: silentLogger, now: () => at("2026-09-23T10:02:10Z") });
    expect(again.tick().fired).toEqual([]);
    expect(again.status()[0]?.paused).toMatchObject({ until: "2026-09-23T10:03:00.000Z" });
    const ended = again.tick(at("2026-09-23T10:03:05Z"));
    expect(ended.fired).toEqual([]); // the pause is cleared on this tick…
    expect(again.status(at("2026-09-23T10:03:05Z"))[0]?.paused).toBeNull();
    const next = again.tick(at("2026-09-23T10:03:20Z")); // …and the 10:03 slot, the pause's end, fires
    expect(next.fired).toHaveLength(1);
    await h.finished(next.fired[0] as JobRecord);
    return h.close();
  });

  it("refuses unknown skills, skills without a schedule and an until in the past", async () => {
    const h = harness(MINUTELY);
    expect(() => h.scheduler.pause("nope")).toThrow(ScheduleControlError);
    expect(() => h.scheduler.pause("plain")).toThrow(/has no schedule/);
    expect(() => h.scheduler.pause("minutely", { until: "2026-09-23T09:00:00Z" })).toThrow(/future/);
    expect(() => h.scheduler.pause("minutely", { until: "soon" })).toThrow(/ISO-8601/);
    expect(() => h.scheduler.resume("plain")).toThrow(/has no schedule/);
    // A name is a skill name or nothing: no key reaches Object.prototype.
    for (const name of ["__proto__", "constructor", "prototype"]) {
      expect(() => h.scheduler.pause(name)).toThrow(ScheduleControlError);
      expect(() => setPauseOffline({ registry: h.registry, jobsDir: h.paths.jobsDir }, name, {})).toThrow(ScheduleControlError);
    }
    expect(({} as Record<string, unknown>).paused).toBeUndefined();
    return h.close();
  });

  it("setPauseOffline writes the state a server then honours", async () => {
    const h = harness(MINUTELY);
    expect(setPauseOffline({ registry: h.registry, jobsDir: h.paths.jobsDir }, "minutely", { reason: "offline" }, at("2026-09-23T10:00:00Z")).paused).toMatchObject({ reason: "offline" });
    expect(listSchedules({ registry: h.registry, jobsDir: h.paths.jobsDir }, at("2026-09-23T10:00:00Z"))[0]).toMatchObject({ paused: { reason: "offline" }, next_due: null });
    const server = new Scheduler({ registry: h.registry, store: h.store, queue: h.queue, config: h.config, logger: silentLogger, now: () => at("2026-09-23T10:00:30Z") });
    server.tick(); // registers the schedule
    expect(server.tick(at("2026-09-23T10:04:05Z")).fired).toEqual([]);
    expect(setPauseOffline({ registry: h.registry, jobsDir: h.paths.jobsDir }, "minutely", null).paused).toBeNull();
    return h.close();
  });
});

describe("Scheduler", () => {
  it("publishes schedule.registered, schedule.fired and schedule.skipped on the event bus", async () => {
    const h = harness({ minutely: `description: m\n${SHELL("echo ev")}  schedule: "* * * * *"\n` });
    const seen: SkillhookEvent[] = [];
    h.events.onAny((event) => seen.push(event));
    h.scheduler.start();
    expect(seen.map((event) => event.type)).toEqual(["schedule.registered"]);
    expect(seen[0]?.data).toEqual({ skill: "minutely", cron: "* * * * *", timezone: "UTC", next_due: "2026-09-23T10:01:00.000Z" });
    h.setClock("2026-09-23T10:03:05Z"); // three slots are due: the latest fires, the two older ones are skipped (catch_up: latest)
    const tick = h.scheduler.tick();
    expect(tick.fired).toHaveLength(1);
    const job = tick.fired[0] as JobRecord;
    expect(seen.filter((event) => event.type === "schedule.skipped").map((event) => event.data)).toEqual([
      { skill: "minutely", slot: "2026-09-23T10:02:00.000Z", reason: "caught_up" },
      { skill: "minutely", slot: "2026-09-23T10:01:00.000Z", reason: "caught_up" },
    ]);
    const fired = seen.find((event) => event.type === "schedule.fired");
    expect(fired?.data).toMatchObject({ skill: "minutely", slot: "2026-09-23T10:03:00.000Z", caught_up: false, job: { id: job.id } });
    expect(seen.map((event) => event.type)).toContain("job.queued");
    await h.finished(job);
    expect(seen.map((event) => event.type)).toContain("job.finished");
    return h.close();
  });

  it("waits for the next slot when it first sees a schedule, then fires each slot exactly once", async () => {
    const h = harness({ minutely: `description: every minute\n${SHELL("echo scheduled")}  schedule: "* * * * *"\n` });
    h.scheduler.start(); // ticks at 10:00:30: the schedule is registered, nothing is due yet
    expect(readScheduleStates(h.paths.jobsDir).minutely?.last_slot).toBe("2026-09-23T10:00:30.000Z");
    h.setClock("2026-09-23T10:00:50Z");
    expect(h.scheduler.tick().fired).toEqual([]);
    h.setClock("2026-09-23T10:01:05Z");
    const first = h.scheduler.tick();
    expect(first.fired).toHaveLength(1);
    expect(first.skipped).toEqual([]);
    const job = first.fired[0] as JobRecord;
    expect(job).toMatchObject({ skill: "minutely", trigger: "schedule", runner: "shell", delivery_id: "schedule:2026-09-23T10:01", source: { method: "SCHEDULE", path: "/hooks/minutely" } });
    const event = h.store.readEvent(job.id);
    expect(event.trigger).toBe("schedule");
    expect(event.headers["x-skillhook-schedule"]).toBe("* * * * *");
    expect(event.payload).toMatchObject({ scheduled_for: "2026-09-23T10:01:00.000Z", schedule: { cron: "* * * * *", timezone: "UTC", slot: "2026-09-23T10:01", fired_at: "2026-09-23T10:01:05.000Z", caught_up: false, manual: false } });
    // The same minute again, and a moment later in the same minute: nothing new.
    expect(h.scheduler.tick().fired).toEqual([]);
    h.setClock("2026-09-23T10:01:40Z");
    expect(h.scheduler.tick().fired).toEqual([]);
    const done = await h.finished(job);
    expect(done.status).toBe("succeeded");
    expect(done.result).toBe("scheduled");
    const state = readScheduleStates(h.paths.jobsDir).minutely;
    expect(state).toMatchObject({ last_slot: "2026-09-23T10:01:00.000Z", last_job: job.id, last_status: "succeeded", last_fired_at: "2026-09-23T10:01:05.000Z" });
    const status = h.scheduler.status(at("2026-09-23T10:01:40Z")).find((s) => s.skill === "minutely");
    expect(status).toMatchObject({ cron: "* * * * *", timezone: "UTC", catch_up: "latest", overlap: "skip", enabled: true, webhook: true, next_due: "2026-09-23T10:02:00.000Z", last_job: job.id, last_status: "succeeded", skipped: 0 });
    await h.close();
  });

  it("catches up the latest missed slot by default and reports the others as skipped", async () => {
    const h = harness({ half: `description: half-hourly\n${SHELL("echo half")}  schedule: "*/30 * * * *"\n` });
    h.scheduler.tick(); // registered at 10:00:30
    h.setClock("2026-09-23T12:10:00Z");
    const result = h.scheduler.tick();
    expect(result.fired.map((j) => j.delivery_id)).toEqual(["schedule:2026-09-23T12:00"]);
    expect(result.skipped.map((s) => [s.slot, s.reason])).toEqual([
      ["2026-09-23T11:30:00.000Z", "caught_up"],
      ["2026-09-23T11:00:00.000Z", "caught_up"],
      ["2026-09-23T10:30:00.000Z", "caught_up"],
    ]);
    const payload = readJsonFileOr<{ schedule: { caught_up: boolean } }>(h.store.pathsFor((result.fired[0] as JobRecord).id).payload, { schedule: { caught_up: false } });
    expect(payload.schedule.caught_up).toBe(true); // ten minutes late is past the grace period
    expect(readScheduleStates(h.paths.jobsDir).half).toMatchObject({ last_slot: "2026-09-23T12:00:00.000Z", skipped: 3 });
    await h.finished(result.fired[0] as JobRecord);
    await h.close();
  });

  it("catch_up: all fires every missed slot, oldest first, up to the cap", async () => {
    const h = harness({ all: `description: all\n${SHELL("echo all")}  schedule:\n    cron: "*/30 * * * *"\n    catch_up: all\n` });
    h.scheduler.tick();
    h.setClock("2026-09-23T12:10:00Z");
    const result = h.scheduler.tick();
    expect(result.fired.map((j) => j.delivery_id)).toEqual(["schedule:2026-09-23T10:30", "schedule:2026-09-23T11:00", "schedule:2026-09-23T11:30", "schedule:2026-09-23T12:00"]);
    for (const job of result.fired) await h.finished(job);
    // A day away: only the newest CATCH_UP_MAX_SLOTS run.
    h.setClock("2026-09-24T12:10:00Z");
    const later = h.scheduler.tick();
    expect(later.fired).toHaveLength(CATCH_UP_MAX_SLOTS);
    expect(later.fired[0]?.delivery_id).toBe("schedule:2026-09-24T00:30");
    expect(later.fired[later.fired.length - 1]?.delivery_id).toBe("schedule:2026-09-24T12:00");
    expect(later.skipped).toHaveLength(48 - CATCH_UP_MAX_SLOTS);
    expect(later.skipped.every((s) => s.reason === "caught_up")).toBe(true);
    for (const job of later.fired) await h.finished(job, 30_000);
    await h.close();
  });

  it("catch_up: none skips slots older than the grace period and fires fresh ones", async () => {
    const h = harness({ none: `description: none\n${SHELL("echo none")}  schedule:\n    cron: "*/30 * * * *"\n    catch_up: none\n` });
    h.scheduler.tick();
    h.setClock("2026-09-23T12:10:00Z");
    const stale = h.scheduler.tick();
    expect(stale.fired).toEqual([]);
    expect(stale.skipped.map((s) => s.reason)).toEqual(["too_old", "caught_up", "caught_up", "caught_up"]);
    h.setClock("2026-09-23T12:31:00Z");
    const fresh = h.scheduler.tick();
    expect(fresh.fired.map((j) => j.delivery_id)).toEqual(["schedule:2026-09-23T12:30"]);
    await h.finished(fresh.fired[0] as JobRecord);
    await h.close();
  });

  it("skips a slot while the previous run is still in flight, unless overlap is queue", async () => {
    const h = harness({
      slow: `description: slow\n${SHELL("sleep 2; echo slow")}  schedule: "* * * * *"\n`,
      queued: `description: queued\n${SHELL("sleep 2; echo queued")}  schedule:\n    cron: "* * * * *"\n    overlap: queue\n`,
    });
    h.scheduler.tick();
    h.setClock("2026-09-23T10:01:05Z");
    const first = h.scheduler.tick();
    expect(first.fired.map((j) => j.skill).sort()).toEqual(["queued", "slow"]);
    h.setClock("2026-09-23T10:02:05Z");
    const second = h.scheduler.tick();
    expect(second.skipped).toEqual([{ skill: "slow", slot: "2026-09-23T10:02:00.000Z", reason: "in_flight" }]);
    expect(second.fired.map((j) => j.skill)).toEqual(["queued"]);
    expect(h.queue.inFlight("queued")?.status).toBeDefined();
    expect(readScheduleStates(h.paths.jobsDir).slow).toMatchObject({ last_slot: "2026-09-23T10:02:00.000Z", skipped: 1 });
    for (const job of [...first.fired, ...second.fired]) await h.finished(job, 20_000);
    h.setClock("2026-09-23T10:03:05Z");
    expect(h.scheduler.tick().fired.map((j) => j.skill).sort()).toEqual(["queued", "slow"]);
    for (const job of h.store.list({ status: ["queued", "running"] })) await h.finished(job, 20_000);
    await h.close();
  });

  it("queues a slot's job when the de-dupe index cannot be saved, and does not fire the slot again (RA-021)", async () => {
    const h = harness({ minutely: `description: every minute\n${SHELL("echo scheduled")}  schedule: "* * * * *"\n` });
    h.scheduler.start();
    const enospc = Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    const save = vi.spyOn(h.store as unknown as { saveDeliveries(): void }, "saveDeliveries").mockImplementationOnce(() => { throw enospc; });
    try {
      h.setClock("2026-09-23T10:01:05Z");
      const first = h.scheduler.tick();
      expect(save).toHaveBeenCalledTimes(1);
      expect(first.fired).toHaveLength(1);
      const job = first.fired[0] as JobRecord;
      expect((await h.finished(job)).status).toBe("succeeded");
      h.setClock("2026-09-23T10:01:40Z");
      const again = h.scheduler.tick();
      expect(again.fired).toEqual([]);
      expect(h.store.seenDelivery("minutely", "schedule:2026-09-23T10:01", at("2026-09-23T10:01:40Z").getTime())).toBe(job.id);
    } finally {
      save.mockRestore();
      await h.close();
    }
  });

  it("never fires a slot twice, even when the state file is lost or an hour repeats", async () => {
    const h = harness({
      fall: `description: fall back\n${SHELL("echo fall")}  schedule:\n    cron: "30 1 * * *"\n    timezone: America/New_York\n`,
    });
    h.setClock("2026-11-01T05:00:00Z"); // 01:00 EDT on the fall-back day
    h.scheduler.tick();
    h.setClock("2026-11-01T05:31:00Z"); // 01:31 EDT: the first 01:30
    const first = h.scheduler.tick();
    expect(first.fired.map((j) => j.delivery_id)).toEqual(["schedule:2026-11-01T01:30"]);
    await h.finished(first.fired[0] as JobRecord);
    h.setClock("2026-11-01T06:31:00Z"); // 01:31 EST: the second 01:30 of the day
    const second = h.scheduler.tick();
    expect(second.fired).toEqual([]);
    expect(second.skipped).toEqual([{ skill: "fall", slot: "2026-11-01T06:30:00.000Z", reason: "duplicate" }]);
    // A second scheduler over the same store with an older state file still trusts the delivery index.
    writeJsonFile(scheduleStateFile(h.paths.jobsDir), { fall: { last_slot: "2026-11-01T05:00:00.000Z" } });
    const again = new Scheduler({ registry: h.registry, store: h.store, queue: h.queue, config: h.config, logger: silentLogger, now: () => at("2026-11-01T05:40:00Z") });
    const replay = again.tick();
    expect(replay.fired).toEqual([]);
    expect(replay.skipped.map((s) => s.reason)).toEqual(["duplicate"]);
    await h.close();
  });

  it("ignores disabled skills, runs schedule-only skills, and merges the static payload", async () => {
    const h = harness({
      off: `description: off\n${SHELL("echo off")}  enabled: false\n  schedule: "* * * * *"\n`,
      only: `description: only\n${SHELL("echo only")}  webhook: false\n  schedule:\n    cron: "* * * * *"\n    payload: { reason: digest, scheduled_for: overwritten }\n`,
    });
    h.scheduler.tick();
    h.setClock("2026-09-23T10:01:05Z");
    const result = h.scheduler.tick();
    expect(result.fired.map((j) => j.skill)).toEqual(["only"]);
    const payload = h.store.readEvent((result.fired[0] as JobRecord).id).payload as Record<string, unknown>;
    expect(payload.reason).toBe("digest");
    expect(payload.scheduled_for).toBe("2026-09-23T10:01:00.000Z"); // skillhook's fields win over the static payload
    expect(buildSchedulePayload(h.registry.get("only")!, at("2026-09-23T10:05:00Z"), { manual: true })).toMatchObject({ reason: "digest", scheduled_for: "2026-09-23T10:05:00.000Z", schedule: { manual: true } });
    expect(() => buildSchedulePayload(h.registry.get("off")!, at("2026-09-23T10:05:00Z"))).not.toThrow();
    const statuses = h.scheduler.status(at("2026-09-23T10:01:05Z"));
    expect(statuses.find((s) => s.skill === "off")).toMatchObject({ enabled: false, next_due: null });
    expect(statuses.find((s) => s.skill === "only")).toMatchObject({ enabled: true, webhook: false, next_due: "2026-09-23T10:02:00.000Z" });
    expect(listSchedules({ registry: h.registry, jobsDir: h.paths.jobsDir }, at("2026-09-23T10:01:05Z")).map((s) => s.skill).sort()).toEqual(["off", "only"]);
    await h.finished(result.fired[0] as JobRecord);
    await h.close();
  });

  it("picks up a schedule added to a linked skillhook.yaml without a restart", async () => {
    const paths = tempHome("skillhook-scheduler-project-");
    const repo = path.join(paths.home, "repo");
    mkdirSync(repo, { recursive: true });
    const yaml = path.join(repo, "skillhook.yaml");
    writeFileSync(yaml, "hooks:\n  sweep:\n    run: echo swept\n    webhook: false\n    schedule: \"0 0 1 1 *\"\n");
    const h = harness({}, [repo]);
    h.scheduler.tick();
    h.setClock("2026-09-23T10:01:05Z");
    expect(h.scheduler.tick().fired).toEqual([]);
    writeFileSync(yaml, "hooks:\n  sweep:\n    run: echo swept\n    webhook: false\n    schedule: \"* * * * *\"\n");
    const future = new Date(Date.now() + 5000);
    utimesSync(yaml, future, future);
    h.setClock("2026-09-23T10:02:05Z");
    const result = h.scheduler.tick();
    expect(result.fired.map((j) => [j.skill, j.runner, j.delivery_id])).toEqual([["sweep", "shell", "schedule:2026-09-23T10:02"]]);
    const done = await h.finished(result.fired[0] as JobRecord);
    expect(done).toMatchObject({ status: "succeeded", result: "swept", cwd: repo });
    await h.close();
  });
});

describe("Scheduler end", () => {
  const RESPOND = (response: object) => SHELL(`printf '%s' '${JSON.stringify(response)}' > "$SKILLHOOK_RESPONSE_PATH"`);
  const DONE = RESPOND({ outcome: "completed", summary: "final", schedule_done: true });
  const schedule = (extra: string) => `  schedule: { cron: "* * * * *", ${extra} }\n`;
  const ended = (h: ReturnType<typeof harness>) => {
    const seen: unknown[] = [];
    h.events.onAny((event) => event.type === "schedule.ended" && seen.push(event.data));
    return seen;
  };
  const fireAt = async (h: ReturnType<typeof harness>, iso: string) => {
    h.setClock(iso);
    const { fired } = h.scheduler.tick();
    for (const job of fired) await h.finished(job);
    return fired.length;
  };

  it("ends when a run says it is done, once, and resumes from the next slot", async () => {
    const h = harness({ study: `description: s\n${DONE}${schedule("stop_when_done: true")}` });
    const events = ended(h);
    h.scheduler.start();
    expect(await fireAt(h, "2026-09-23T10:01:02Z")).toBe(1);
    const job = h.scheduler.status()[0]?.last_job;
    expect(h.scheduler.status()[0]).toMatchObject({ next_due: null, last_status: "succeeded", ended: { reason: "done", job } });
    expect(await fireAt(h, "2026-09-23T10:04:02Z")).toBe(0);
    expect(events).toEqual([{ skill: "study", reason: "done", job }]);
    expect(readScheduleStates(h.paths.jobsDir).study?.ended).toMatchObject({ reason: "done" });
    expect(h.scheduler.resume("study")).toMatchObject({ ended: null, next_due: "2026-09-23T10:05:00.000Z" });
    expect(await fireAt(h, "2026-09-23T10:04:30Z")).toBe(0);
    expect(await fireAt(h, "2026-09-23T10:05:02Z")).toBe(1);
    return h.close();
  });

  it("ignores the report without stop_when_done, and from a run that failed", async () => {
    const h = harness({
      monitor: `description: m\n${DONE}  schedule: "* * * * *"\n`,
      broken: `description: b\n${RESPOND({ outcome: "failed", summary: "no", schedule_done: true })}${schedule("stop_when_done: true")}`,
    });
    h.scheduler.start();
    expect(await fireAt(h, "2026-09-23T10:01:02Z")).toBe(2);
    expect(h.scheduler.status().map((s) => s.ended)).toEqual([null, null]);
    expect(await fireAt(h, "2026-09-23T10:02:02Z")).toBe(2);
    return h.close();
  });

  it("fires max_runs times, also when catching up, and again after a resume", async () => {
    const h = harness({ trial: `description: t\n${SHELL("echo x")}${schedule("max_runs: 3, catch_up: all, overlap: queue")}` });
    const events = ended(h);
    h.scheduler.start();
    expect(await fireAt(h, "2026-09-23T10:01:02Z")).toBe(1);
    expect(await fireAt(h, "2026-09-23T10:09:02Z")).toBe(2);
    expect(h.scheduler.status()[0]).toMatchObject({ runs: 3, max_runs: 3, next_due: null, ended: { reason: "max_runs" } });
    expect(await fireAt(h, "2026-09-23T10:12:02Z")).toBe(0);
    expect(events).toEqual([{ skill: "trial", reason: "max_runs", job: null }]);
    expect(h.scheduler.resume("trial")).toMatchObject({ runs: 0, ended: null });
    expect(await fireAt(h, "2026-09-23T10:13:02Z")).toBe(1);
    return h.close();
  });

  it("starts again without a burst when max_runs is raised", async () => {
    const h = harness({ trial: `description: t\n${SHELL("echo x")}${schedule("max_runs: 1, catch_up: all")}` });
    h.scheduler.start();
    expect(await fireAt(h, "2026-09-23T10:01:02Z")).toBe(1);
    expect(await fireAt(h, "2026-09-23T10:20:02Z")).toBe(0);
    writeSkill(h.paths, "trial", `description: t\n${SHELL("echo x")}${schedule("max_runs: 20, catch_up: all")}`);
    expect(await fireAt(h, "2026-09-23T10:21:02Z")).toBe(1);
    expect(h.scheduler.status()[0]).toMatchObject({ runs: 2, ended: null });
    return h.close();
  });

  it("fires nothing after until, still catches up a slot from before it, and a resume cannot lift it", async () => {
    const h = harness({ campaign: `description: c\n${SHELL("echo x")}${schedule('until: "2026-09-23T10:03:00Z"')}` });
    const events = ended(h);
    h.scheduler.start();
    expect(h.scheduler.status()[0]).toMatchObject({ next_due: "2026-09-23T10:01:00.000Z", until: "2026-09-23T10:03:00.000Z" });
    // The machine slept from 10:00 to 10:07.
    expect(await fireAt(h, "2026-09-23T10:07:02Z")).toBe(1);
    expect(await fireAt(h, "2026-09-23T10:08:02Z")).toBe(0);
    expect(await fireAt(h, "2026-09-23T10:09:02Z")).toBe(0);
    expect(h.scheduler.status()[0]).toMatchObject({ next_due: null, ended: { reason: "until" } });
    expect(events).toEqual([{ skill: "campaign", reason: "until", job: null }]);
    expect(() => h.scheduler.resume("campaign")).toThrow(ScheduleControlError);
    return h.close();
  });
});
