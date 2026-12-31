import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { answerJob, closeJob } from "./answer.js";
import { loadConfig } from "./config.js";
import { isWaitingForHuman, JobStore } from "./jobs.js";
import { createManualJob } from "./manual.js";
import { SkillRegistry } from "./registry.js";
import { tempHome, writeSkill } from "./test-support/helpers.js";

describe("answers at the retention limit", () => {
  it("links a resume without pruning its answered parent, including after restart", () => {
    const paths = tempHome();
    writeSkill(paths, "approval", "description: Wait for approval.\nskillhook:\n  auth: {type: none}");
    const config = loadConfig(paths);
    const store = new JobStore(paths.jobsDir, { maxJobs: 1, dedupeWindowSeconds: 60 });
    const registry = new SkillRegistry(paths.skillsDir);
    const skill = registry.get("approval")!;
    const first = createManualJob({ config, store }, { skill, payload: { original: true }, trigger: "cli", jobId: "20260101T000000Z-aaaaaa" });
    store.update(first.id, { status: "succeeded", outcome: "needs_human", response: { outcome: "needs_human", summary: "Approve repair" } });
    const result = answerJob({ config, store, registry }, { jobId: first.id, text: "Proceed" });
    expect(result.delivered).toBe("resumed");
    expect(store.require(first.id)).toMatchObject({ resolved_by: result.resumeJob!.id, answer: { text: "Proceed" } });
    expect(store.require(result.resumeJob!.id)).toMatchObject({ status: "queued", resume_of: first.id });
    expect(() => answerJob({ config, store, registry }, { jobId: first.id, text: "Proceed" })).toThrow("not waiting for a person");
    expect(store.list().filter((job) => job.resume_of === first.id)).toHaveLength(1);
    const restarted = new JobStore(paths.jobsDir, { maxJobs: 1, dedupeWindowSeconds: 60 });
    expect(restarted.prune()).toBe(0);
    restarted.update(result.resumeJob!.id, { status: "running" });
    expect(restarted.prune()).toBe(0);
    restarted.update(result.resumeJob!.id, { status: "succeeded" });
    expect(restarted.prune()).toBe(1);
    expect(restarted.ids()).toHaveLength(1);
  });
});

describe("closing a waiting job", () => {
  function setup() {
    const paths = tempHome();
    writeSkill(paths, "triage", "description: Triage a finding.\nskillhook:\n  auth: {type: none}");
    const config = loadConfig(paths);
    const store = new JobStore(paths.jobsDir, { maxJobs: 50, dedupeWindowSeconds: 60 });
    const registry = new SkillRegistry(paths.skillsDir);
    const skill = registry.get("triage")!;
    const job = createManualJob({ config, store }, { skill, payload: {}, trigger: "cli" });
    return { config, store, registry, job };
  }

  it("asks for a second decision on a resumed run and never reuses the parent's choices", () => {
    const ops = setup();
    const first = ops.store.update(ops.job.id, { status: "succeeded", outcome: "needs_human", response: { outcome: "needs_human", summary: "First step?", options: ["Start", "Wait"] } });
    const child = answerJob(ops, { jobId: first.id, text: "Start" }).resumeJob!;
    expect(child.answer?.text).toBe("Start");
    expect(isWaitingForHuman(child)).toBe(false);
    const next = ops.store.update(child.id, { status: "succeeded", outcome: "needs_human", finished_at: new Date().toISOString(), response: { outcome: "needs_human", summary: "Which region?", options: ["West", "East"] } });
    expect(next.question).toBeUndefined();
    expect(next.answer).toBeUndefined();
    expect(ops.store.listPage({ waiting: true }).jobs.map(j => j.id)).toEqual([child.id]);
    const follow = answerJob(ops, { jobId: child.id, text: "West" }).resumeJob!;
    expect(follow.question?.text).toBe("Which region?");
    expect(follow.answer?.text).toBe("West");
    expect(ops.store.require(first.id).answer?.text).toBe("Start");
    expect(isWaitingForHuman(ops.store.require(child.id))).toBe(false);
    expect(() => answerJob(ops, { jobId: child.id, text: "East" })).toThrow("not waiting");
  });

  it.each(["failed", "timed_out", "interrupted"] as const)("asks again when the resumed run ends %s, keeps the answer and starts nothing", (status) => {
    const ops = setup();
    const { store } = ops;
    const first = store.update(ops.job.id, { status: "succeeded", outcome: "needs_human", account: "a", session_id: "s1", response: { outcome: "needs_human", summary: "Merge it?", options: ["Merge", "Wait"] } });
    const child = answerJob(ops, { jobId: first.id, text: "Merge", option: "Merge", by: "ada" }).resumeJob!;
    store.update(child.id, { status: "running" });
    const failed = store.update(child.id, { status, outcome: "failed", finished_at: new Date().toISOString(), ...(status === "failed" ? { failure: { kind: "usage_limit" as const, retryable: false } } : {}) });
    expect(failed.answer).toBeUndefined();
    expect(failed.unused_answer).toMatchObject({ text: "Merge", by: "ada" });
    expect(failed.question).toMatchObject({ text: "Merge it?", options: ["Merge", "Wait"], context: expect.stringContaining("Earlier answer: Merge") });
    expect(failed.question?.answered_at).toBeUndefined();
    // Waiting exactly once, also when another process reads the records; nothing ran by itself.
    const restarted = new JobStore(path.dirname(store.pathsFor(child.id).dir), { maxJobs: 50, dedupeWindowSeconds: 60 });
    expect(restarted.listPage({ waiting: true }).jobs.map((j) => j.id)).toEqual([child.id]);
    expect(store.list()).toHaveLength(2);
    // A later patch of the finished record changes nothing.
    expect(store.update(child.id, { cost_usd: 1 }).question).toEqual(failed.question);
    // Answering again continues the same session on the same account.
    const again = answerJob(ops, { jobId: child.id, text: "Merge", option: "Merge" }).resumeJob!;
    expect(again).toMatchObject({ resume: { session_id: "s1" }, account_requested: "a", question: { text: "Merge it?" }, answer: { text: "Merge" } });
    expect(store.listPage({ waiting: true }).jobs).toEqual([]);
    expect(() => answerJob(ops, { jobId: child.id, text: "Merge" })).toThrow("not waiting");
    // It fails once more: asked again, with one note rather than a growing one.
    const twice = store.update(again.id, { status: "failed", outcome: "failed", finished_at: new Date().toISOString() });
    expect(isWaitingForHuman(twice)).toBe(true);
    expect(twice.question?.context?.split("Earlier answer:")).toHaveLength(2);
  });

  it("does not ask again after a cancel, a success, a live answer, a follow-up or with follow-ups pending", () => {
    const at = "2020-01-01T00:00:00Z";
    const question = { id: "q", text: "Go?", asked_at: at, answered_at: at };
    const answer = { text: "Yes", at };
    const later = "2099-01-01T00:00:00Z";
    for (const patch of [
      { status: "cancelled" as const, outcome: "failed" as const, question, answer },
      { status: "succeeded" as const, outcome: "completed" as const, question, answer },
      { status: "failed" as const, outcome: "failed" as const, question: { ...question, asked_at: later, answered_at: later }, answer: { ...answer, at: later } },
      { status: "failed" as const, outcome: "failed" as const, answer: { ...answer, follow_up: true as const } },
      { status: "failed" as const, outcome: "failed" as const, question, answer, follow_ups: [{ text: "Also this", at: later, follow_up: true as const }] },
    ]) {
      const { store, job } = setup();
      const done = store.update(job.id, { resume_of: "parent", ...patch });
      expect(done.answer).toEqual(patch.answer);
      expect(done.unused_answer).toBeUndefined();
      expect(isWaitingForHuman(done)).toBe(false);
    }
  });

  it("recovers an older hidden request after restart, then respects a recorded answer", () => {
    const ops = setup();
    const { job, store } = ops;
    writeFileSync(store.pathsFor(job.id).job, JSON.stringify({
      ...job, resume_of: "parent", trigger: "resume", status: "succeeded", outcome: "needs_human",
      created_at: "2026-01-01T00:00:01Z", finished_at: "2026-01-01T00:00:05Z",
      answer: { text: "First", at: "2026-01-01T00:00:01Z" },
      response: { outcome: "needs_human", summary: "Second step?" },
    }));
    expect(isWaitingForHuman(store.require(job.id))).toBe(true);
    answerJob(ops, { jobId: job.id, text: "Hold", resume: "never" });
    expect(store.require(job.id).answer?.text).toBe("Hold");
    expect(isWaitingForHuman(store.require(job.id))).toBe(false);
  });

  it("keeps answers to questions raised during the resumed run", () => {
    const ops = setup();
    const time = "2099-01-01T12:00:00Z";
    const current = ops.store.update(ops.job.id, { resume_of: "prior", status: "succeeded", outcome: "needs_human", question: { id: "q", text: "Region?", asked_at: time, answered_at: time }, answer: { text: "East", at: time } });
    expect(current.answer?.text).toBe("East");
    expect(isWaitingForHuman(current)).toBe(false);
  });

  it("stops a needs_human job from waiting without answering or resuming it, and says so in job.updated", () => {
    const { config, store, registry, job } = setup();
    store.update(job.id, { status: "succeeded", outcome: "needs_human", response: { outcome: "needs_human", summary: "Should I revert?" } });
    const emitted: unknown[] = [];
    const events = { emit: (type: string, data: unknown) => emitted.push({ type, data }) } as never;
    const result = closeJob({ store }, { jobId: job.id, by: "ada", reason: "  The Sentry issue resolved itself.  " }, { events });
    expect(result.closed).toMatchObject({ by: "ada", reason: "The Sentry issue resolved itself." });
    const closed = store.require(job.id);
    expect(closed.closed?.at).toBeDefined();
    expect(closed.answer).toBeUndefined();
    expect(closed.resolved_by).toBeUndefined();
    expect(isWaitingForHuman(closed)).toBe(false);
    expect(store.list().filter((j) => j.resume_of === job.id)).toHaveLength(0);
    expect(store.listPage({ waiting: true }).jobs.map((j) => j.id)).not.toContain(job.id);
    expect(emitted).toEqual([{ type: "job.updated", data: { job: closed, fields: ["closed"] } }]);
    // Closed is final: neither a second close nor a late answer reopens it.
    expect(() => closeJob({ store }, { jobId: job.id })).toThrow("not waiting for a person");
    expect(() => answerJob({ config, store, registry }, { jobId: job.id, text: "revert" })).toThrow("not waiting for a person");
  });

  it("closes a finished job's unanswered question", () => {
    const { store, job } = setup();
    store.update(job.id, { status: "failed", question: { id: "q1", text: "Which database?", asked_at: new Date().toISOString() } });
    expect(closeJob({ store }, { jobId: job.id }).job.closed).toBeDefined();
    expect(isWaitingForHuman(store.require(job.id))).toBe(false);
  });

  it("refuses unknown, running and not-waiting jobs", () => {
    const { store, job } = setup();
    expect(() => closeJob({ store }, { jobId: "nope" })).toThrow(expect.objectContaining({ code: "unknown_job", status: 404 }));
    store.update(job.id, { status: "running", question: { id: "q1", text: "Go?", asked_at: new Date().toISOString() } });
    expect(() => closeJob({ store }, { jobId: job.id })).toThrow(expect.objectContaining({ code: "running", status: 409 }));
    store.update(job.id, { status: "succeeded", question: undefined, outcome: "completed" });
    expect(() => closeJob({ store }, { jobId: job.id })).toThrow(expect.objectContaining({ code: "not_waiting", status: 409 }));
  });
});
