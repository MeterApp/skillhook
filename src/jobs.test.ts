import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { isWaitingForHuman, JobStore } from "./jobs.js";
import type { WebhookEvent } from "./payload.js";
import { tempHome } from "./test-support/helpers.js";

function event(skill: string, payload: unknown): WebhookEvent {
  return { id: "", skill, trigger: "webhook", received_at: new Date().toISOString(), method: "POST", path: `/hooks/${skill}`, query: {}, headers: {}, source_ip: "1.1.1.1", content_type: "application/json", content_length: 2, body_kind: "json", payload };
}

function store(maxJobs = 100) {
  const paths = tempHome();
  return new JobStore(paths.jobsDir, { maxJobs, dedupeWindowSeconds: 60 });
}

describe("JobStore", () => {
  it("recovers the exact graceful dispatch order, retaining jobs accepted after the checkpoint", () => {
    const s = store();
    const make = (id: string) => s.create({ id, skill: "a", trigger: "webhook", runner: "claude", source: { ip: "", method: "POST", path: "/hooks/a", content_type: "application/json" }, event: event("a", { id }) });
    const first = make("20261016T140000Z-zzzzzz");
    const second = make("20261016T140000Z-aaaaaa");
    s.preserveQueueOrder([first.id, second.id, first.id, "nonexistent"]);
    const later = make("20261016T140001Z-aaaaaa");
    const recovered = s.recoverOnStartup();
    expect(recovered.interrupted).toEqual([]);
    expect(recovered.queued.map((job) => job.id)).toEqual([first.id, second.id, later.id]);
    expect(s.readEvent(first.id).payload).toEqual({ id: first.id });
    expect(s.readEvent(second.id).payload).toEqual({ id: second.id });
    expect(s.readEvent(later.id).payload).toEqual({ id: later.id });
  });

  it("creates job directories with payload and event files", () => {
    const s = store();
    const job = s.create({ skill: "a", trigger: "webhook", runner: "claude", source: { ip: "1.1.1.1", method: "POST", path: "/hooks/a", content_type: "application/json" }, event: event("a", { x: 1 }) });
    const paths = s.pathsFor(job.id);
    expect(JSON.parse(readFileSync(paths.payload, "utf8"))).toEqual({ x: 1 });
    expect(s.readEvent(job.id).skill).toBe("a");
    expect(s.get(job.id)?.status).toBe("queued");
    expect(s.get("nope")).toBeUndefined();
  });

  it("updates records, stores full results on disk and truncates inline", () => {
    const s = store();
    const job = s.create({ skill: "a", trigger: "cli", runner: "codex", source: { ip: "", method: "LOCAL", path: "", content_type: null }, event: event("a", {}) });
    const big = "x".repeat(30_000);
    const updated = s.update(job.id, { status: "succeeded", result: big, pid: 5 });
    expect(updated.result?.length).toBeLessThan(21_000);
    expect(readFileSync(s.pathsFor(job.id).result, "utf8").trim()).toBe(big);
    expect(s.update(job.id, { pid: undefined }).pid).toBeUndefined();
    expect(s.readArtifact(job.id, "result")?.trim()).toBe(big);
    expect(s.readArtifact(job.id, "stdout")).toBeUndefined();
  });

  it("lists newest first with filters", async () => {
    const s = store();
    const src = { ip: "", method: "POST", path: "", content_type: null };
    const a = s.create({ skill: "a", trigger: "webhook", runner: "claude", source: src, event: event("a", {}) });
    await new Promise((r) => setTimeout(r, 1100));
    const b = s.create({ skill: "b", trigger: "webhook", runner: "claude", source: src, event: event("b", {}) });
    s.update(b.id, { status: "failed" });
    expect(s.list().map((j) => j.id)).toEqual([b.id, a.id]);
    expect(s.list({ skill: "a" }).map((j) => j.id)).toEqual([a.id]);
    expect(s.list({ status: ["failed"] }).map((j) => j.id)).toEqual([b.id]);
    expect(s.list({ limit: 1 })).toHaveLength(1);
    expect(s.list({ trigger: "webhook" })).toHaveLength(2);
    expect(s.list({ trigger: ["cli", "api"] })).toEqual([]);
    expect(s.list({ outcome: "failed" }).map((j) => j.id)).toEqual([b.id]); // derived from status for records without one
    expect(s.list({ outcome: ["unknown", "completed"] })).toEqual([]); // a is still queued
    s.update(a.id, { status: "succeeded", outcome: "needs_human" });
    expect(s.list({ outcome: "needs_human" }).map((j) => j.id)).toEqual([a.id]);
    s.update(b.id, { failure: { kind: "rate_limit", retryable: true } });
    expect(s.list({ failure: "rate_limit" }).map((j) => j.id)).toEqual([b.id]);
    expect(s.list({ failure: ["auth", "crash"] })).toEqual([]);
    const page = s.listPage({ limit: 1 });
    expect(page.jobs.map((j) => j.id)).toEqual([b.id]);
    expect(page.next_after).toBe(b.id);
    const rest = s.listPage({ limit: 1, after: b.id });
    expect(rest.jobs.map((j) => j.id)).toEqual([a.id]);
    expect(rest.next_after).toBe(a.id);
    expect(s.listPage({ limit: 1, after: a.id })).toEqual({ jobs: [], next_after: null });
    expect(s.listPage({ since: b.created_at }).jobs.map((j) => j.id)).toEqual([b.id]);
    expect(s.listPage({ until: a.created_at }).jobs.map((j) => j.id)).toEqual([a.id]);
    expect(s.listPage({ since: "nonsense" }).jobs).toHaveLength(2);
  });

  it("knows which jobs wait for a person", () => {
    const s = store();
    const src = { ip: "", method: "POST", path: "", content_type: null };
    const asked = s.create({ skill: "a", trigger: "webhook", runner: "claude", source: src, event: event("a", {}) });
    const needy = s.create({ skill: "b", trigger: "webhook", runner: "claude", source: src, event: event("b", {}) });
    const done = s.create({ skill: "c", trigger: "webhook", runner: "claude", source: src, event: event("c", {}) });
    expect(s.list({ waiting: true })).toEqual([]);
    const question = { id: "q1", text: "A or B?", asked_at: "2026-09-28T12:00:00.000Z" };
    s.update(asked.id, { status: "running", question });
    s.update(needy.id, { status: "succeeded", outcome: "needs_human", response: { outcome: "needs_human", summary: "Need a decision" } });
    s.update(done.id, { status: "succeeded", outcome: "completed" });
    expect(s.list({ waiting: true }).map((j) => j.id).sort()).toEqual([asked.id, needy.id].sort());
    expect(isWaitingForHuman(s.get(done.id)!)).toBe(false);
    // An answer, or a resume job, ends the wait.
    s.update(asked.id, { question: { ...question, answered_at: "2026-09-28T12:01:00.000Z" }, answer: { question_id: "q1", text: "A", at: "2026-09-28T12:01:00.000Z" } });
    s.update(needy.id, { resolved_by: "20260928T120100Z-resume" });
    expect(s.list({ waiting: true })).toEqual([]);
    // A finished job whose question was never answered still waits.
    s.update(asked.id, { status: "succeeded", outcome: "needs_human", question, answer: undefined });
    expect(s.list({ waiting: true }).map((j) => j.id)).toEqual([asked.id]);
  });

  it("keeps unanswered questions and unresolved needs_human jobs across pruning and restarts", () => {
    const s = store();
    const make = (id: string) => s.create({ id, skill: "a", trigger: "webhook", runner: "codex", source: { ip: "", method: "POST", path: "", content_type: null }, event: event("a", {}) });
    const asked = make("20260928T120000Z-aaaaaa");
    const needy = make("20260928T120001Z-bbbbbb");
    const completed = make("20260928T120002Z-cccccc");
    s.update(asked.id, { status: "interrupted", question: { id: "q1", text: "Choose?", asked_at: asked.created_at } });
    s.update(needy.id, { status: "succeeded", response: { outcome: "needs_human", summary: "Choose" } });
    s.update(completed.id, { status: "succeeded", outcome: "completed" });
    const restarted = new JobStore(s.jobsDir, { maxJobs: 1, dedupeWindowSeconds: 60 });
    make("20260928T120003Z-dddddd");
    expect(restarted.prune()).toBe(1);
    expect(restarted.get(completed.id)).toBeUndefined();
    expect(restarted.get(asked.id)?.question?.id).toBe("q1");
    expect(restarted.get(needy.id)?.response?.outcome).toBe("needs_human");
    restarted.update(asked.id, { answer: { question_id: "q1", text: "A", at: asked.created_at } });
    restarted.update(needy.id, { resolved_by: "20260928T120003Z-dddddd" });
    expect(restarted.prune()).toBe(2);
    expect(restarted.ids()).toEqual(["20260928T120003Z-dddddd"]);
  });

  it("remembers deliveries within the window", () => {
    const s = store();
    expect(s.seenDelivery("a", "d1")).toBeUndefined();
    s.rememberDelivery("a", "d1", "job-1", 1_000_000);
    expect(s.seenDelivery("a", "d1", 1_000_000 + 30_000)).toBe("job-1");
    expect(s.seenDelivery("a", "d1", 1_000_000 + 61_000)).toBeUndefined();
    expect(s.seenDelivery("b", "d1", 1_000_000)).toBeUndefined();
  });

  it("retains hosted delivery IDs beyond provider retention, pruning and a process restart", () => {
    const s = store();
    const start = 1_000_000;
    s.rememberDelivery("a", "ingress:one", "job-1", start, 72 * 60 * 60);
    s.rememberDelivery("a", "ordinary", "job-2", start + 25 * 60 * 60 * 1000);
    s.configure({ maxJobs: 100, dedupeWindowSeconds: 1 });
    const restarted = new JobStore(s.jobsDir, { maxJobs: 100, dedupeWindowSeconds: 1 });
    expect(restarted.seenDelivery("a", "ingress:one", start + 71 * 60 * 60 * 1000)).toBe("job-1");
    expect(restarted.seenDelivery("a", "ingress:one", start + 73 * 60 * 60 * 1000)).toBeUndefined();
  });

  it("reads recent jobs asynchronously with the same order, bounds and time window as list", async () => {
    const s = store();
    for (let i = 0; i < 18; i++) s.create({ id: `20260928T1200${String(i).padStart(2, "0")}Z-aaaaaa`, skill: "a", trigger: "webhook", runner: "shell",
      source: { ip: "", method: "POST", path: "", content_type: null }, event: event("a", {}) });
    for (const query of [{ limit: 1 }, { limit: 12 }, { limit: 30, since: "2026-09-28T12:00:07.600Z" }]) {
      expect(await s.recent(query)).toEqual(s.list(query));
    }
  });

  it("pages like listPage without holding the event loop, and skips jobs of another skill once it knows them", async () => {
    const s = store(500);
    for (let i = 0; i < 60; i++) {
      const job = s.create({ id: `20260928T1200${String(i).padStart(2, "0")}Z-aaaaaa`, skill: i === 5 ? "rare" : "busy", trigger: i % 2 ? "webhook" : "schedule", runner: "shell",
        source: { ip: "", method: "POST", path: "", content_type: null }, event: event("a", {}) });
      if (i % 3 === 0) s.update(job.id, { status: "failed", failure: { kind: i % 2 ? "auth" : "crash", retryable: false } });
    }
    for (const filter of [{}, { limit: 7 }, { skill: "rare", limit: 20 }, { status: "failed" as const, limit: 4 }, { trigger: ["webhook" as const], failure: "auth" as const }, { after: "20260928T120030Z-aaaaaa", limit: 3 },
      { since: "2026-09-28T12:00:10.400Z", until: "2026-09-28T12:00:20Z" }, { waiting: true }]) {
      expect(await s.page(filter)).toEqual(s.listPage(filter));
    }
    let turns = 0;
    const timer = setInterval(() => turns++, 0);
    await new JobStore(s.jobsDir, { maxJobs: 500, dedupeWindowSeconds: 60 }).page({ skill: "nobody" });
    clearInterval(timer);
    expect(turns).toBeGreaterThan(0);
    // Unread now: a record that would match if it were opened again is not found.
    const other = s.pathsFor("20260928T120007Z-aaaaaa").job;
    writeFileSync(other, readFileSync(other, "utf8").replace('"busy"', '"rare"'));
    expect((await s.page({ skill: "rare" })).jobs.map((j) => j.id)).toEqual(["20260928T120005Z-aaaaaa"]);
  });

  it("persists both delivery ids with independent lifetimes", () => {
    const s = store();
    s.rememberDeliveries("a", [{ deliveryId: "provider" }, { deliveryId: "ingress:test", retentionSeconds: 259200 }], "job", 1000);
    const next = new JobStore(s.jobsDir, { maxJobs: 50, dedupeWindowSeconds: 60 });
    expect(next.seenDelivery("a", "provider", 2000)).toBe("job");
    expect(next.seenDelivery("a", "provider", 80000)).toBeUndefined();
    expect(next.seenDelivery("a", "ingress:test", 80000)).toBe("job");
  });

  it("coalesces daemon pruning and protects an unfinished resume without scanning retained job records", async () => {
    const s = store(100);
    const make = (n: number, resume_of?: string) => s.create({
      id: `20260928T1200${String(n).padStart(2, "0")}Z-aaaaaa`, skill: "a", trigger: resume_of ? "resume" : "webhook",
      runner: "shell", source: { ip: "", method: "POST", path: "", content_type: null }, resume_of, event: event("a", {}),
    });
    const parent = make(0);
    s.update(parent.id, { status: "succeeded" });
    const child = make(1, parent.id);
    for (let i = 2; i < 40; i++) make(i);
    const errors = vi.fn();
    s.deferPruning(errors);
    s.recoverOnStartup();
    s.configure({ maxJobs: 40, dedupeWindowSeconds: 60 });
    const prune = vi.spyOn(s, "prune");
    const get = vi.spyOn(s, "get");
    make(40);
    make(41);
    expect(prune).not.toHaveBeenCalled();
    await new Promise((resolve) => setImmediate(resolve));
    expect(prune).toHaveBeenCalledOnce();
    expect(get.mock.calls.length).toBeLessThan(4);
    expect(s.get(parent.id)).toBeDefined();
    s.update(child.id, { status: "succeeded" });
    make(42);
    await new Promise((resolve) => setImmediate(resolve));
    expect(s.get(parent.id)).toBeUndefined();
    expect(errors).not.toHaveBeenCalled();
  });

  it("recovers on startup and prunes finished jobs beyond the limit", async () => {
    const s = store(2);
    const src = { ip: "", method: "POST", path: "", content_type: null };
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const job = s.create({ skill: "a", trigger: "webhook", runner: "claude", source: src, event: event("a", {}) });
      ids.push(job.id);
      s.update(job.id, { status: i === 0 ? "running" : i === 1 ? "queued" : "succeeded" });
      await new Promise((r) => setTimeout(r, 1100));
    }
    const recovered = s.recoverOnStartup();
    expect(recovered.interrupted.map((j) => j.id)).toEqual([ids[0]]);
    expect(recovered.queued.map((j) => j.id)).toEqual([ids[1]]);
    expect(s.get(ids[0] as string)?.status).toBe("interrupted");
    const fourth = s.create({ skill: "a", trigger: "webhook", runner: "claude", source: src, event: event("a", {}) });
    expect(existsSync(s.pathsFor(fourth.id).dir)).toBe(true);
    expect(s.ids().length).toBeLessThanOrEqual(3);
  });
});
