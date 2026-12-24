// Prompting a linked project and following up on a task: what lets an operator (a person, or an always-on agent through
// Skillhook Cloud) treat the machine as a set of repositories it can talk to. A prompt is an ad-hoc job whose SKILL.md is
// the operator's instructions, run in the project's directory. A follow-up continues the task's latest job: the same
// session (`trigger: resume`), whatever state that job is in. Every job of a task shares `thread_id`. A leaf module like
// answer.ts: the cloud commands, the CLI and the MCP tools call it; the queue is only a type here.
import path from "node:path";
import type { Config, RunnerName } from "./config.js";
import type { PoolRoute } from "./cloud/protocol.js";
import { commandAllowed } from "./cloud/config.js";
import type { Events } from "./events.js";
import { isTerminal, isWaitingForHuman, type JobRecord, type JobStore } from "./jobs.js";
import { createAdhocJob } from "./manual.js";
import { AnswerError, answerJob, createResumeJob, skillFor, type AnswerOps } from "./answer.js";
import { NoQuestionError, type JobAnswer } from "./progress.js";
import type { JobQueue } from "./queue.js";
import type { SkillRegistry } from "./registry.js";
import type { Skill } from "./skills.js";
import { trimTrailing } from "./util.js";

/** The longest prompt or follow-up a person may send (the same ceiling as an answer). */
export const PROMPT_MAX = 20_000;
/** How far a follow-up walks `resolved_by` to find a task's latest job. */
const MAX_THREAD_HOPS = 200;

export class PromptError extends Error {
  constructor(
    public readonly code: "unknown_project" | "ambiguous_project" | "invalid",
    message: string,
    public readonly status: 400 | 404 | 409,
  ) {
    super(message);
    this.name = "PromptError";
  }
}

export interface ProjectMatch {
  /** The name a prompt uses: the directory's own name (`owner/repo` for a checkout under `<home>/repos`). */
  name: string;
  dir: string;
}

/** The name a project is prompted by: `owner/repo` for a checkout `skillhook link <remote>` made, else the directory's name. */
export function projectName(dir: string, home?: string): string {
  const repos = home ? path.join(home, "repos") + path.sep : undefined;
  if (repos && dir.startsWith(repos)) {
    const rest = dir.slice(repos.length).split(path.sep).filter(Boolean);
    if (rest.length === 2) return rest.join("/");
  }
  return path.basename(dir);
}

/** The linked projects, by name. A project whose skillhook.yaml does not load is still listed: a prompt does not need its hooks. */
export function listPromptableProjects(registry: SkillRegistry, home?: string): ProjectMatch[] {
  return registry.list().projects.map((p) => ({ name: projectName(p.dir, home), dir: p.dir }));
}

/**
 * The linked project a prompt names: its name (`skillhook-cloud`, `MeterApp/skillhook-cloud`), any trailing part of its
 * path, or the directory itself. Only linked projects qualify, so the cloud never chooses an arbitrary directory.
 */
export function resolveProject(registry: SkillRegistry, query: string, home?: string): ProjectMatch {
  const wanted = trimTrailing(query.trim(), "/");
  if (!wanted) throw new PromptError("invalid", "name the project to prompt", 400);
  const projects = listPromptableProjects(registry, home);
  const lower = wanted.toLowerCase();
  const exact = projects.filter((p) => p.dir === wanted || p.name.toLowerCase() === lower);
  const matches = exact.length ? exact : projects.filter((p) => p.dir.toLowerCase().endsWith(`/${lower}`));
  if (matches.length === 1) return matches[0]!;
  if (!matches.length) {
    const known = projects.map((p) => p.name).join(", ") || "none";
    throw new PromptError("unknown_project", `no linked project "${wanted}" on this machine (linked: ${known}); link one with \`skillhook link <dir|remote>\``, 404);
  }
  throw new PromptError("ambiguous_project", `"${wanted}" matches ${matches.length} linked projects (${matches.map((p) => p.dir).join(", ")}); name it by its directory`, 409);
}

export interface PromptProjectInput {
  project: string;
  prompt: string;
  pool?: PoolRoute;
  /** Who sent it, for the record and the agent. */
  by?: string;
  title?: string;
  runner?: RunnerName;
  model?: string;
  effort?: string;
  /** Default `api` (as `skill.run` from the cloud); the CLI says `cli`, the local MCP server `mcp`. */
  trigger?: "api" | "cli" | "mcp";
}

/** The machine opts in independently of Cloud. A suffix or a path is never a pool grant. */
export function poolAllowed(config: Config, project: string, runner: RunnerName | undefined, account: string, seat: string): boolean {
  const grants = config.cloud.pool_seats;
  const grant = grants && Object.hasOwn(grants, account) ? grants[account] : undefined;
  const local = Object.hasOwn(config.accounts, account) ? config.accounts[account] : undefined;
  return !!(config.cloud.enabled && commandAllowed("job.prompt", config.cloud).allowed && local && !local.disabled &&
    local.runner === runner && grant?.id === seat && grant.projects.includes(project));
}

const firstLine = (text: string, max: number) => {
  const line = text.trim().split("\n")[0]?.trim() ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/**
 * Creates (but does not enqueue) the job for a prompt to a linked project: an ad-hoc skill named `prompt` whose
 * instructions are the prompt, run with the machine's default runner (or the one asked for) in the project's directory.
 * The prompt is the operator's own instruction, like a `prompt:` hook in skillhook.yaml; placeholders such as
 * `{{job_dir}}` work the same way.
 */
export function createPromptJob(ops: { config: Config; store: JobStore; registry: SkillRegistry; home?: string }, input: PromptProjectInput): { job: JobRecord; skill: Skill; project: ProjectMatch } {
  const prompt = input.prompt.trim();
  if (!prompt) throw new PromptError("invalid", "the prompt is empty", 400);
  if (prompt.length > PROMPT_MAX) throw new PromptError("invalid", `the prompt is longer than ${PROMPT_MAX} characters`, 400);
  const project = resolveProject(ops.registry, input.project, ops.home);
  if (input.pool && (project.name !== input.project || !poolAllowed(ops.config, project.name, input.runner, input.pool.account, input.pool.seat))) {
    throw new PromptError("invalid", "This seat is not enabled for the requested account, runner and exact project.", 400);
  }
  const description = `A prompt sent to ${project.name}${input.by ? ` by ${input.by}` : ""}`;
  // JSON strings are valid YAML scalars: the description cannot break the frontmatter.
  const skillMd = `---\nname: prompt\ndescription: ${JSON.stringify(description)}\n---\n\n${prompt}\n`;
  const { job, skill } = createAdhocJob(ops, {
    skillMd,
    payload: { project: project.name, ...(input.by ? { by: input.by } : {}) },
    overrides: { cwd: project.dir, ...(input.pool ? { account: input.pool.account, pool_seat: input.pool.seat } : {}), ...(input.runner ? { runner: input.runner } : {}), ...(input.model ? { model: input.model } : {}), ...(input.effort ? { effort: input.effort } : {}) },
    trigger: input.trigger ?? "api",
    sourceMethod: "PROMPT",
    title: input.title?.trim() || firstLine(prompt, 120),
    project: project.name,
  });
  return { job, skill, project };
}

/** The task's latest job: `resolved_by` from `jobId` until a job that nothing continued. */
export function threadTip(store: JobStore, jobId: string): JobRecord {
  let job = store.get(jobId);
  if (!job) throw new AnswerError("unknown_job", `unknown job ${jobId}`, 404);
  for (let hops = 0; job.resolved_by && hops < MAX_THREAD_HOPS; hops++) {
    const next = store.get(job.resolved_by);
    if (!next) break; // pruned: the last job we still have is the tip
    job = next;
  }
  return job;
}

export interface FollowUpInput {
  /** Any job of the task: the follow-up goes to its latest job. */
  jobId: string;
  text: string;
  by?: string;
}

export interface FollowUpResult {
  /** The job the follow-up reached (the task's latest), as updated. */
  job: JobRecord;
  thread_id: string;
  /**
   * `live`: the running job was waiting on a question and got this as the answer; `queued`: the job is queued or running,
   * and its session continues with this once it ends; `resumed`: `resumeJob` continues the finished job's session now.
   */
  delivered: "live" | "queued" | "resumed";
  answer: JobAnswer;
  resumeJob?: JobRecord;
  skill?: Skill;
}

const clean = (text: string, max: number) => text.trim().slice(0, max);

/**
 * A person's follow-up on a task, whatever state its latest job is in. Running and waiting on a question: it is the
 * answer, delivered live. Queued or running otherwise: it is kept on the job (`follow_ups`) and `drainFollowUps`
 * continues the session when the job ends. Finished and waiting for a person: it answers, as `answerJob` does. Finished
 * otherwise (done, failed, timed out): a new job continues the session now. Throws `AnswerError` / `PromptError`.
 */
export function followUpJob(ops: AnswerOps, input: FollowUpInput, options: { queue?: JobQueue; events?: Events } = {}): FollowUpResult {
  const text = clean(input.text, PROMPT_MAX);
  if (!text) throw new PromptError("invalid", "the follow-up is empty", 400);
  const by = input.by ? clean(input.by, 200) : undefined;
  const tip = threadTip(ops.store, input.jobId);
  const thread = tip.thread_id ?? tip.id;

  if (options.queue?.isActive(tip.id)) {
    if (tip.status === "running") {
      try {
        const live = options.queue.answer(tip.id, { text, by });
        if (live) return { job: ops.store.require(tip.id), thread_id: thread, delivered: "live", answer: live };
      } catch (error) {
        if (!(error instanceof NoQuestionError)) throw error;
      }
    }
    const answer: JobAnswer = { text, ...(by ? { by } : {}), at: new Date().toISOString(), follow_up: true };
    const job = ops.store.update(tip.id, { follow_ups: [...(ops.store.require(tip.id).follow_ups ?? []), answer] });
    options.events?.emit("job.updated", { job, fields: ["follow_ups"] });
    return { job, thread_id: thread, delivered: "queued", answer };
  }
  if (!isTerminal(tip.status)) throw new AnswerError("running", `job ${tip.id} is ${tip.status} in another process; follow up once it has finished`, 409);

  if (isWaitingForHuman(tip)) {
    const answered = answerJob(ops, { jobId: tip.id, text, by }, options);
    return { job: answered.job, thread_id: thread, delivered: answered.delivered === "live" ? "live" : "resumed", answer: answered.answer, resumeJob: answered.resumeJob, skill: answered.skill };
  }
  const answer: JobAnswer = { text, ...(by ? { by } : {}), at: new Date().toISOString(), follow_up: true };
  const { job, resumeJob, skill } = continueWith(ops, tip, answer, options);
  return { job, thread_id: thread, delivered: "resumed", answer, resumeJob, skill };
}

/** Starts the job that continues `original`'s session with `answer`, and marks `original` as continued. */
function continueWith(ops: AnswerOps, original: JobRecord, answer: JobAnswer, options: { queue?: JobQueue; events?: Events }): { job: JobRecord; resumeJob: JobRecord; skill: Skill } {
  const skill = skillFor(ops, original);
  const resumeJob = createResumeJob(ops, { original: { ...original, question: undefined }, skill, answer });
  const job = ops.store.update(original.id, { resolved_by: resumeJob.id, follow_ups: undefined });
  options.queue?.enqueue(resumeJob);
  options.events?.emit("job.updated", { job, fields: ["resolved_by", "follow_ups"] });
  return { job, resumeJob, skill };
}

/**
 * Called when a job ends (`job.finished`): follow-ups that arrived while it was queued or running continue its session in
 * one new job, all of them in order. A cancelled job keeps them unsent (a person stopped it); a job that ended waiting
 * for a person is answered by them, as `answerJob` would. Returns the resume job, if one was started.
 */
export function drainFollowUps(ops: AnswerOps, finished: JobRecord, options: { queue?: JobQueue; events?: Events } = {}): JobRecord | undefined {
  const job = ops.store.get(finished.id);
  const pending = job?.follow_ups ?? [];
  if (!job || !pending.length || job.resolved_by || !isTerminal(job.status) || job.status === "cancelled") return undefined;
  const text = pending.length === 1 ? pending[0]!.text : pending.map((f, i) => `${i + 1}. ${f.text}${f.by ? ` (${f.by})` : ""}`).join("\n\n");
  const bys = [...new Set(pending.map((f) => f.by).filter((b): b is string => Boolean(b)))];
  const by = pending.length === 1 ? pending[0]!.by : bys.length === 1 ? bys[0] : undefined;
  try {
    if (isWaitingForHuman(job)) {
      const answered = answerJob(ops, { jobId: job.id, text, by }, options);
      ops.store.update(job.id, { follow_ups: undefined });
      return answered.resumeJob;
    }
    const answer: JobAnswer = { text, ...(by ? { by } : {}), at: new Date().toISOString(), follow_up: true };
    return continueWith(ops, job, answer, options).resumeJob;
  } catch (error) {
    if (error instanceof AnswerError && error.code === "not_waiting") return undefined;
    throw error;
  }
}

