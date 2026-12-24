import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";
import { createPromptJob, drainFollowUps, followUpJob, projectName, resolveProject, threadTip } from "./follow-up.js";
import { isWaitingForHuman, JobStore } from "./jobs.js";
import { prepareRun } from "./run.js";
import { SkillRegistry } from "./registry.js";
import { tempHome } from "./test-support/helpers.js";
import type { JobQueue } from "./queue.js";

function project(home: string, rel: string): string {
  const dir = path.join(home, rel);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "skillhook.yaml"), "hooks:\n  noop:\n    run: echo ok\n");
  return dir;
}

function setup() {
  const paths = tempHome();
  const web = project(paths.home, "dev/web");
  const cloud = project(paths.home, "repos/MeterApp/skillhook-cloud");
  const config = loadConfig(paths);
  const store = new JobStore(paths.jobsDir, { maxJobs: 100, dedupeWindowSeconds: 60 });
  const registry = new SkillRegistry(paths.skillsDir, { projects: () => [web, cloud] });
  const ops = { config, store, registry, home: paths.home };
  return { paths, ops, web, cloud };
}

/** A queue stand-in: which jobs it runs, what was enqueued and what a live answer returns. */
function fakeQueue(active: string[] = [], live?: (id: string) => unknown) {
  const enqueued: string[] = [];
  const queue = { isActive: (id: string) => active.includes(id), enqueue: (job: { id: string }) => enqueued.push(job.id), answer: (id: string) => live?.(id) } as unknown as JobQueue;
  return { queue, enqueued };
}

describe("projects a prompt can name", () => {
  it("names a checkout under <home>/repos owner/repo and any other directory by its name", () => {
    expect(projectName("/h/repos/MeterApp/skillhook", "/h")).toBe("MeterApp/skillhook");
    expect(projectName("/h/dev/web", "/h")).toBe("web");
    expect(projectName("/h/repos/MeterApp/skillhook/sub", "/h")).toBe("sub");
  });

  it("resolves by name, case-insensitively, by a trailing path or by the directory, and only linked projects", () => {
    const { ops, web, cloud } = setup();
    expect(resolveProject(ops.registry, "web", ops.home)).toEqual({ name: "web", dir: web });
    expect(resolveProject(ops.registry, "meterapp/skillhook-cloud", ops.home).dir).toBe(cloud);
    expect(resolveProject(ops.registry, "skillhook-cloud", ops.home).dir).toBe(cloud);
    expect(resolveProject(ops.registry, web, ops.home).dir).toBe(web);
    expect(resolveProject(ops.registry, ` ${web}// `, ops.home).dir).toBe(web);
    expect(() => resolveProject(ops.registry, "/etc", ops.home)).toThrow(expect.objectContaining({ code: "unknown_project", status: 404 }));
    expect(() => resolveProject(ops.registry, "other", ops.home)).toThrow("linked: web, MeterApp/skillhook-cloud");
  });

  it("refuses a name two projects share", () => {
    const paths = tempHome();
    const a = project(paths.home, "a/web");
    const b = project(paths.home, "b/web");
    const registry = new SkillRegistry(paths.skillsDir, { projects: () => [a, b] });
    expect(() => resolveProject(registry, "web", paths.home)).toThrow(expect.objectContaining({ code: "ambiguous_project", status: 409 }));
    expect(resolveProject(registry, "b/web", paths.home).dir).toBe(b);
  });
});

describe("prompting a project", () => {
  it("creates an ad-hoc job whose instructions are the prompt, run in the project's directory", () => {
    const { ops, cloud } = setup();
    const { job, skill, project: p } = createPromptJob(ops, { project: "skillhook-cloud", prompt: "Fix the flaky login test.\nOpen a PR.", by: "operator", model: "opus" });
    expect(p.name).toBe("MeterApp/skillhook-cloud");
    expect(job).toMatchObject({ skill: "prompt", trigger: "api", adhoc: true, cwd: cloud, model: "opus", project: "MeterApp/skillhook-cloud", title: "Fix the flaky login test.", source: { method: "PROMPT" } });
    expect(job.thread_id).toBeUndefined(); // the first job is its own thread
    expect(readFileSync(skill.file, "utf8")).toContain("Fix the flaky login test.\nOpen a PR.");
    expect(skill.description).toBe("A prompt sent to MeterApp/skillhook-cloud by operator");
    const run = prepareRun({ job, skill, config: ops.config, secrets: {}, store: ops.store, event: ops.store.readEvent(job.id), cwd: job.cwd, writePrompt: false, processEnv: {} });
    expect(run.ctx.cwd).toBe(cloud);
    expect(run.built.prompt).toContain("Fix the flaky login test.");
  });

  it("keeps the frontmatter intact whatever the sender's name holds", () => {
    const { ops } = setup();
    const { skill } = createPromptJob(ops, { project: "web", prompt: "Hi", by: 'x"\n---\nname: evil' });
    expect(skill.name).toBe("prompt");
  });

  it("refuses an empty prompt", () => {
    const { ops } = setup();
    expect(() => createPromptJob(ops, { project: "web", prompt: "   " })).toThrow(expect.objectContaining({ code: "invalid" }));
  });
});

describe("following up on a task", () => {
  it("continues a finished job's session in a new job of the same thread, framed as a follow-up", () => {
    const { ops } = setup();
    const { job } = createPromptJob(ops, { project: "web", prompt: "Fix it." });
    ops.store.update(job.id, { status: "succeeded", outcome: "completed", session_id: "sess-1" });
    const { queue, enqueued } = fakeQueue();
    const emitted: { type: string; data: { fields?: string[] } }[] = [];
    const events = { emit: (type: string, data: never) => emitted.push({ type, data }) } as never;
    const result = followUpJob(ops, { jobId: job.id, text: "Also add a test.", by: "ada" }, { queue, events });
    expect(result.delivered).toBe("resumed");
    expect(result.thread_id).toBe(job.id);
    const resume = ops.store.require(result.resumeJob!.id);
    expect(resume).toMatchObject({ trigger: "resume", resume_of: job.id, thread_id: job.id, resume: { session_id: "sess-1" }, project: "web", answer: { text: "Also add a test.", by: "ada", follow_up: true } });
    expect(enqueued).toEqual([resume.id]);
    expect(ops.store.require(job.id).resolved_by).toBe(resume.id);
    expect(emitted.map((e) => [e.type, e.data.fields])).toEqual([["job.updated", ["resolved_by", "follow_ups"]]]);
    const run = prepareRun({ job: resume, skill: result.skill!, config: ops.config, secrets: {}, store: ops.store, event: ops.store.readEvent(resume.id), cwd: resume.cwd, writePrompt: false, processEnv: {} });
    expect(run.built.prompt).toContain("<human_follow_up>\nAlso add a test.\n(from ada)\n</human_follow_up>");
    expect(run.built.prompt).not.toContain("<human_answer>");

    // A second follow-up on the first job reaches the latest one, and stays in the thread.
    ops.store.update(resume.id, { status: "failed" });
    const again = followUpJob(ops, { jobId: job.id, text: "Try again." }, { queue });
    expect(again.job.id).toBe(resume.id);
    expect(ops.store.require(again.resumeJob!.id)).toMatchObject({ resume_of: resume.id, thread_id: job.id });
    expect(threadTip(ops.store, job.id).id).toBe(again.resumeJob!.id);
  });

  it("answers a finished job that waits for a person, as answer_job would", () => {
    const { ops } = setup();
    const { job } = createPromptJob(ops, { project: "web", prompt: "Fix it." });
    ops.store.update(job.id, { status: "succeeded", outcome: "needs_human", response: { outcome: "needs_human", summary: "Merge?" } });
    const result = followUpJob(ops, { jobId: job.id, text: "Yes" }, { queue: fakeQueue().queue });
    expect(result.delivered).toBe("resumed");
    expect(ops.store.require(job.id).answer?.text).toBe("Yes");
    expect(isWaitingForHuman(ops.store.require(job.id))).toBe(false);
  });

  it("keeps follow-ups on a running job and continues its session with all of them once it ends", () => {
    const { ops } = setup();
    const { job } = createPromptJob(ops, { project: "web", prompt: "Fix it." });
    ops.store.update(job.id, { status: "running" });
    const running = fakeQueue([job.id]);
    expect(followUpJob(ops, { jobId: job.id, text: "Also the docs.", by: "ada" }, { queue: running.queue }).delivered).toBe("queued");
    expect(followUpJob(ops, { jobId: job.id, text: "And the changelog.", by: "ada" }, { queue: running.queue }).delivered).toBe("queued");
    expect(ops.store.require(job.id).follow_ups?.map((f) => f.text)).toEqual(["Also the docs.", "And the changelog."]);
    expect(running.enqueued).toEqual([]);

    const finished = ops.store.update(job.id, { status: "succeeded", outcome: "completed", session_id: "sess-2" });
    const idle = fakeQueue();
    const resume = drainFollowUps(ops, finished, { queue: idle.queue })!;
    expect(resume).toMatchObject({ resume_of: job.id, thread_id: job.id, answer: { text: "1. Also the docs. (ada)\n\n2. And the changelog. (ada)", by: "ada", follow_up: true } });
    expect(idle.enqueued).toEqual([resume.id]);
    expect(ops.store.require(job.id).follow_ups).toBeUndefined();
    expect(drainFollowUps(ops, ops.store.require(job.id), { queue: idle.queue })).toBeUndefined(); // once
  });

  it("delivers a follow-up live to a running job that is asking a question", () => {
    const { ops } = setup();
    const { job } = createPromptJob(ops, { project: "web", prompt: "Fix it." });
    ops.store.update(job.id, { status: "running" });
    const { queue } = fakeQueue([job.id], () => ({ text: "Use Postgres", at: new Date().toISOString() }));
    expect(followUpJob(ops, { jobId: job.id, text: "Use Postgres" }, { queue }).delivered).toBe("live");
    expect(ops.store.require(job.id).follow_ups).toBeUndefined();
  });

  it("does not resume a cancelled job's follow-ups", () => {
    const { ops } = setup();
    const { job } = createPromptJob(ops, { project: "web", prompt: "Fix it." });
    ops.store.update(job.id, { status: "running" });
    followUpJob(ops, { jobId: job.id, text: "More" }, { queue: fakeQueue([job.id]).queue });
    const cancelled = ops.store.update(job.id, { status: "cancelled" });
    expect(drainFollowUps(ops, cancelled, { queue: fakeQueue().queue })).toBeUndefined();
  });

  it("refuses unknown jobs, empty messages and jobs another process runs", () => {
    const { ops } = setup();
    const { job } = createPromptJob(ops, { project: "web", prompt: "Fix it." });
    expect(() => followUpJob(ops, { jobId: "nope", text: "x" })).toThrow(expect.objectContaining({ code: "unknown_job", status: 404 }));
    expect(() => followUpJob(ops, { jobId: job.id, text: " " })).toThrow(expect.objectContaining({ code: "invalid" }));
    ops.store.update(job.id, { status: "running" });
    expect(() => followUpJob(ops, { jobId: job.id, text: "x" }, { queue: fakeQueue().queue })).toThrow(expect.objectContaining({ code: "running", status: 409 }));
  });
});
