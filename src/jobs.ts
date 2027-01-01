import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import type { RunnerName } from "./config.js";
import type { JobResources } from "./resource-trace.js";
import { idToDate, isJobId, newJobId } from "./ids.js";
import type { Trigger, WebhookEvent } from "./payload.js";
import { payloadJson } from "./prompt.js";
import type { RunOverrides } from "./run.js";
import type { JobAnswer, JobProgress, JobQuestion } from "./progress.js";
import type { FailureKind, JobFailure } from "./runners/failure.js";
import { jobOutcome, type JobOutcome, type JobResponse } from "./response.js";
import { ensureDir, nowIso, readJsonFileOr, truncate, writeJsonFile } from "./util.js";
import { syncWork } from "./sync-work.js";

export type JobStatus = "queued" | "running" | "succeeded" | "failed" | "timed_out" | "cancelled" | "interrupted";
export const TERMINAL_STATUSES: JobStatus[] = ["succeeded", "failed", "timed_out", "cancelled", "interrupted"];
export const JOB_STATUSES: JobStatus[] = ["queued", "running", ...TERMINAL_STATUSES];

export interface JobSource {
  ip: string;
  method: string;
  path: string;
  content_type: string | null;
  user_agent?: string;
}

export interface JobRecord {
  id: string;
  skill: string;
  /** What the job is about, in a few words, as the agent named it (`job_progress` / `job_set_outcome` `title`); a resume job inherits it. */
  title?: string;
  status: JobStatus;
  trigger: Trigger;
  runner: RunnerName;
  model?: string;
  effort?: string;
  created_at: string;
  started_at?: string;
  /** Last reported gate for a queued job. */
  waiting_for?: keyof NonNullable<JobRecord["admission"]>["wait_ms"];
  /** Machine-local durations, excluding provider preflight. */
  admission?: { at: string; wait_ms: Partial<Record<"capacity" | "skill" | "thread" | "workspace" | "disk" | "paused" | "unobserved", number>> };
  finished_at?: string;
  duration_ms?: number;
  cwd?: string;
  command?: string[];
  pid?: number;
  exit_code?: number | null;
  signal?: string | null;
  session_id?: string;
  /** Command a human can run to continue the agent session. */
  resume_command?: string;
  cost_usd?: number;
  usage?: unknown;
  resources?: JobResources;
  num_turns?: number;
  /** Final agent message (truncated in job.json; complete in result.md). */
  result?: string;
  error?: string;
  /** Whether the task was done, set when the job ends: `completed`, `partial`, `needs_human`, `nothing_to_do`, `failed` or `unknown` (see response.ts). */
  outcome?: JobOutcome;
  /** What the agent reported (structured output or `response.json`): outcome, summary, links, data. */
  response?: JobResponse;
  /** For `trigger: replay`: the delivery-log record and/or job this run repeats. */
  replay_of?: { delivery?: string; job?: string };
  /** The SKILL.md came with the request (`POST /skills/test`, `skillhook run --file`) and lives in `jobs/<id>/skill/<name>/`. */
  adhoc?: true;
  /** The `SKILL.md` (or `skillhook.yaml`) the job ran from. */
  skill_file?: string;
  /** Linked project directory identified at admission. */
  project_dir?: string;
  /** Starting revision checked immediately before invoking a runner. */
  project_commit?: string;
  /** Original webhook admission policy digest. */
  webhook_policy?: string;
  /** Explicit runner/model/cwd overrides, so a project refresh can resolve new defaults. */
  run_overrides?: RunOverrides;
  /** For a cloud-managed skill: the content hash of the definition the run used (src/definitions.ts). */
  definition_sha256?: string;
  /** For a cloud-managed skill: whether Skillhook Cloud confirmed that definition right before the run (false: it ran the copy on disk because the cloud could not be asked). */
  definition_fresh?: boolean;

  /** What the agent last reported while running (`skillhook job progress`, the `job_progress` tool). */
  progress?: JobProgress;
  /** The question the agent asked a person, pending until `answered_at` is set. */
  question?: JobQuestion;
  /** The answer a person gave. */
  answer?: JobAnswer;
  /** For `trigger: resume`: the answer this run was given and failed to carry out. The job then waits for a person again (`question`). */
  unused_answer?: JobAnswer;
  /** For `trigger: resume`: the job whose question was answered and whose session this run continues. */
  resume_of?: string;
  /** For `trigger: resume`: the session this run continues (absent when the original had none: the skill then ran afresh with the answer). */
  resume?: { session_id: string; runner: RunnerName };
  /** Set on the original job when its answer started a resume job. */
  resolved_by?: string;
  /** The first job of the conversation this one continues (`trigger: resume`): every answer and follow-up of a task shares it. Absent on the first job, whose own id is the thread. */
  thread_id?: string;
  /** For a prompt sent to a linked project (`job.prompt`): the project's name, as `projects` lists it. */
  project?: string;
  /** Follow-ups a person sent while the job was queued or running: once it finishes, one resume job continues its session with all of them (src/follow-up.ts). */
  follow_ups?: JobAnswer[];
  /** Set when a person closed the job without answering it (the question went stale, the finding cleared by itself): it no longer waits for anyone. */
  closed?: JobClosure;
  /** Why the runner or the way of running differs from what was asked (a resume without a session, a fallback). */
  runner_reason?: string;
  /** The runner the skill asked for, when `runner` is a fallback that took over. */
  runner_requested?: RunnerName;
  /** The account the run used (`skillhook accounts`), when it used a named one; set once the job starts. */
  account?: string;
  /** The account asked for explicitly (`skillhook run --account`, a replay with `--account`); otherwise the skill's pool decides. */
  account_requested?: string;
  /** A pooled prompt stays pinned to the local operator's named seat. */
  pool_seat?: string;
  /** Why a job that did not succeed failed, classified from the runner's output (see docs/runners.md#failure-kinds). Set for `failed` and `timed_out` jobs. */
  failure?: JobFailure;
  /** Earlier attempts of this job (a retry, or a fallback after a failed run); the record itself is the last one. */
  attempts?: JobAttempt[];
  delivery_id?: string;
  /** Hash of payload + query for in-flight de-duplication of deliveries and recovery (see `deliveryFingerprint`). */
  fingerprint?: string;
  source: JobSource;
}

export interface JobPaths {
  dir: string;
  job: string;
  payload: string;
  event: string;
  prompt: string;
  stdout: string;
  stderr: string;
  result: string;
  lastMessage: string;
  body: string;
  response: string;
  responseSchema: string;
  /** `skill/`: where an ad-hoc SKILL.md is kept (`skill/<name>/SKILL.md`). */
  skillDir: string;
  /** The agent's progress timeline and current state (see progress.ts). */
  progressLog: string;
  progress: string;
  question: string;
  answer: string;
}

export interface CreateJobInput {
  id?: string;
  skill: string;
  title?: string;
  trigger: Trigger;
  runner: RunnerName;
  model?: string;
  effort?: string;
  cwd?: string;
  source: JobSource;
  delivery_id?: string;
  fingerprint?: string;
  replay_of?: { delivery?: string; job?: string };
  adhoc?: true;
  skill_file?: string;
  project_dir?: string;
  webhook_policy?: string;
  run_overrides?: RunOverrides;
  resume_of?: string;
  resume?: { session_id: string; runner: RunnerName };
  thread_id?: string;
  project?: string;
  question?: JobQuestion;
  answer?: JobAnswer;
  runner_reason?: string;
  account_requested?: string;
  pool_seat?: string;
  event: WebhookEvent;
  rawBody?: Buffer;
}

/** The files of one job directory (also what `JobStore.pathsFor` returns; usable without a store). */
export function jobPathsFor(jobsDir: string, id: string): JobPaths {
  const dir = path.join(jobsDir, id);
  return {
    dir,
    job: path.join(dir, "job.json"),
    payload: path.join(dir, "payload.json"),
    event: path.join(dir, "event.json"),
    prompt: path.join(dir, "prompt.md"),
    stdout: path.join(dir, "stdout.log"),
    stderr: path.join(dir, "stderr.log"),
    result: path.join(dir, "result.md"),
    lastMessage: path.join(dir, "last-message.md"),
    body: path.join(dir, "body.bin"),
    response: path.join(dir, "response.json"),
    responseSchema: path.join(dir, "response.schema.json"),
    skillDir: path.join(dir, "skill"),
    progressLog: path.join(dir, "progress.jsonl"),
    progress: path.join(dir, "progress.json"),
    question: path.join(dir, "question.json"),
    answer: path.join(dir, "answer.json"),
  };
}

export interface JobAttempt {
  runner: RunnerName;
  account?: string;
  started_at: string;
  finished_at: string;
  status: JobStatus;
  error?: string;
  failure?: JobFailure;
}

export interface JobFilter {
  skill?: string;
  /** Only jobs that ran with this account (`skillhook accounts`). */
  account?: string;
  status?: JobStatus | JobStatus[];
  trigger?: Trigger | Trigger[];
  /** Failure kind of jobs that did not succeed. */
  failure?: FailureKind | FailureKind[];
  /** Task outcome (derived for records written before outcomes existed); queued and running jobs never match. */
  outcome?: JobOutcome | JobOutcome[];
  /** Only jobs waiting for a person: a pending question, or a finished job with outcome `needs_human` that no resume answered yet. */
  waiting?: boolean;
  /** Only jobs created at or after this instant (ISO-8601); the store stops reading once it is past it. */
  since?: string;
  /** Only jobs created at or before this instant. */
  until?: string;
  /** Only jobs older than the one with this id (the `next_after` of the previous page). */
  after?: string;
  limit?: number;
}

export interface JobPage {
  jobs: JobRecord[];
  /** Pass as `after` to get the next page; null when this page was not full. */
  next_after: string | null;
}

export type JobArtifact = "stdout" | "stderr" | "prompt" | "result" | "payload" | "event" | "response";
export const JOB_ARTIFACTS: JobArtifact[] = ["stdout", "stderr", "prompt", "result", "payload", "event", "response"];

const RESULT_INLINE_MAX = 20_000;
/** Records read at once by the asynchronous scans. */
const READ_BATCH = 8;

interface DeliveryIndex {
  [key: string]: { job: string; at: number; expires_at?: number };
}

/** Every job is a directory under `jobs/`; `job.json` is the record, siblings are the artifacts. */
export class JobStore {
  private readonly deliveriesFile: string;
  private deliveries: DeliveryIndex | null = null;
  // The daemon already reads every job once on startup. Maintain the live
  // resume links incrementally so retention never scans every record per hook.
  private activeResumes?: Map<string, string>;
  private pruneScheduled = false;
  /** The skill of each record `read` saw, by job id. */
  private readonly skillOf = new Map<string, string>();
  private pruneError?: (error: unknown) => void;

  /** Coalesce daemon retention work outside admission. One-shot callers still
   * prune immediately, including the explicit jobs prune command. */
  deferPruning(onError: (error: unknown) => void): void {
    this.pruneError = onError;
  }

  private rememberResume(job: JobRecord): void {
    if (!this.activeResumes) return;
    if (job.resume_of && !isTerminal(job.status)) this.activeResumes.set(job.id, job.resume_of);
    else this.activeResumes.delete(job.id);
  }

  constructor(
    public readonly jobsDir: string,
    private options: { maxJobs: number; dedupeWindowSeconds: number },
  ) {
    ensureDir(jobsDir);
    this.deliveriesFile = path.join(jobsDir, ".deliveries.json");
  }

  /** New retention and dedupe settings (a config reload). */
  configure(options: { maxJobs: number; dedupeWindowSeconds: number }): void {
    this.options = options;
  }

  pathsFor(id: string): JobPaths {
    return jobPathsFor(this.jobsDir, id);
  }

  create(input: CreateJobInput): JobRecord {
    using _work = syncWork("job create");
    const id = input.id ?? newJobId();
    const paths = this.pathsFor(id);
    mkdirSync(paths.dir, { recursive: true });
    const record: JobRecord = {
      id,
      skill: input.skill,
      title: input.title,
      status: "queued",
      trigger: input.trigger,
      runner: input.runner,
      model: input.model,
      effort: input.effort,
      created_at: nowIso(),
      cwd: input.cwd,
      delivery_id: input.delivery_id,
      fingerprint: input.fingerprint,
      replay_of: input.replay_of,
      adhoc: input.adhoc,
      skill_file: input.skill_file,
      project_dir: input.project_dir,
      webhook_policy: input.webhook_policy,
      run_overrides: input.run_overrides,
      resume_of: input.resume_of,
      resume: input.resume,
      thread_id: input.thread_id,
      project: input.project,
      question: input.question,
      answer: input.answer,
      runner_reason: input.runner_reason,
      account_requested: input.account_requested,
      pool_seat: input.pool_seat,
      source: input.source,
    };
    for (const key of Object.keys(record) as (keyof JobRecord)[]) if (record[key] === undefined) delete record[key];
    writeFileSync(paths.payload, `${payloadJson(input.event.payload)}\n`, { mode: 0o600 });
    writeJsonFile(paths.event, { ...input.event, id, skill: input.skill });
    if (input.rawBody && input.event.body_kind === "binary") writeFileSync(paths.body, input.rawBody, { mode: 0o600 });
    writeJsonFile(paths.job, record);
    this.rememberResume(record);
    if (!this.pruneError) this.prune();
    else if (!this.pruneScheduled) {
      this.pruneScheduled = true;
      setImmediate(() => {
        this.pruneScheduled = false;
        try { this.prune(); } catch (error) { this.pruneError?.(error); }
      }).unref();
    }
    return record;
  }

  get(id: string): JobRecord | undefined {
    if (!isJobId(id)) return undefined;
    const file = this.pathsFor(id).job;
    if (!existsSync(file)) return undefined;
    const record = readJsonFileOr<JobRecord | undefined>(file, undefined);
    // Older servers also stored the parent turn on a finished resume.
    if (record) separateResumeDecision(record);
    return record;
  }

  require(id: string): JobRecord {
    const job = this.get(id);
    if (!job) throw new Error(`Unknown job ${id}`);
    return job;
  }

  update(id: string, patch: Partial<JobRecord>): JobRecord {
    using _work = syncWork("job update");
    const current = this.require(id);
    const next: JobRecord = { ...current, ...patch };
    if (typeof patch.result === "string") {
      writeFileSync(this.pathsFor(id).result, `${patch.result}\n`, { mode: 0o600 });
      next.result = truncate(patch.result, RESULT_INLINE_MAX);
    }
    if (current.status !== next.status && isTerminal(next.status)) {
      separateResumeDecision(next, true);
      returnUnusedAnswer(next);
    }
    for (const key of Object.keys(next) as (keyof JobRecord)[]) if (next[key] === undefined) delete next[key];
    writeJsonFile(this.pathsFor(id).job, next);
    this.rememberResume(next);
    return next;
  }

  readEvent(id: string): WebhookEvent {
    return JSON.parse(readFileSync(this.pathsFor(id).event, "utf8")) as WebhookEvent;
  }

  readArtifact(id: string, artifact: JobArtifact, maxBytes = 512 * 1024): string | undefined {
    using _work = syncWork("job artifact read");
    const file = this.pathsFor(id)[artifact];
    if (!existsSync(file)) return undefined;
    const size = statSync(file).size;
    const text = readFileSync(file, "utf8");
    return size > maxBytes ? `… [${size - maxBytes} bytes omitted]\n${text.slice(text.length - maxBytes)}` : text;
  }

  ids(): string[] {
    if (!existsSync(this.jobsDir)) return [];
    return readdirSync(this.jobsDir)
      .filter((name) => isJobId(name))
      .sort()
      .reverse();
  }

  /** Periodic reports can read thousands of files. Keep those reads off
   * the HTTP loop, with a bounded number in flight and newest-first order. */
  async *scanRecent(since?: string): AsyncGenerator<JobRecord> {
    const cutoff = wholeSecond(since);
    const ids = (await readdir(this.jobsDir)).filter(isJobId).sort().reverse();
    for (let offset = 0; offset < ids.length; offset += READ_BATCH) {
      const batch = ids.slice(offset, offset + READ_BATCH);
      if (cutoff !== undefined && (idToDate(batch[0]!)?.getTime() ?? Infinity) < cutoff) break;
      const records = await Promise.all(batch.map(async (id) => {
        if (cutoff !== undefined && (idToDate(id)?.getTime() ?? Infinity) < cutoff) return;
        return this.read(id);
      }));
      for (const record of records) if (record) yield record;
    }
  }

  async recent(filter: { since?: string; limit: number }): Promise<JobRecord[]> {
    const jobs: JobRecord[] = [];
    for await (const job of this.scanRecent(filter.since)) {
      jobs.push(job);
      if (jobs.length >= filter.limit) break;
    }
    return jobs;
  }

  list(filter: JobFilter = {}): JobRecord[] {
    return this.listPage(filter).jobs;
  }

  /** Newest first, with a cursor. Ids encode their creation time, so `since`/`until`/`after` are decided before a `job.json` is read. */
  listPage(filter: JobFilter = {}): JobPage {
    using _work = syncWork("job list");
    const limit = Math.max(1, filter.limit ?? 50);
    const matches = jobMatcher(filter);
    const out: JobRecord[] = [];
    for (const id of this.idsWithin(filter)) {
      const job = this.get(id);
      if (!job || !matches(job)) continue;
      out.push(job);
      if (out.length >= limit) break;
    }
    return jobPage(out, limit);
  }

  /** `listPage` for the server. A filter few jobs match reads every retained record, and thousands of synchronous reads
   * hold up webhooks for seconds. A job never changes its skill, so a repeated `skill` query skips the others unread. */
  async page(filter: JobFilter = {}): Promise<JobPage> {
    const limit = Math.max(1, filter.limit ?? 50);
    const matches = jobMatcher(filter);
    const names = await readdir(this.jobsDir);
    const ids = this.idsWithin(filter, names.filter(isJobId).sort().reverse())
      .filter((id) => !filter.skill || (this.skillOf.get(id) ?? filter.skill) === filter.skill);
    const out: JobRecord[] = [];
    for (let offset = 0; offset < ids.length && out.length < limit; offset += READ_BATCH) {
      for (const job of await Promise.all(ids.slice(offset, offset + READ_BATCH).map((id) => this.read(id)))) {
        if (job && out.length < limit && matches(job)) out.push(job);
      }
    }
    return jobPage(out, limit);
  }

  /** The ids (newest first) inside the filter's cursor and time bounds, compared at the whole seconds ids encode. */
  private idsWithin(filter: JobFilter, ids = this.ids()): string[] {
    using _work = syncWork("job list");
    const since = wholeSecond(filter.since);
    const until = wholeSecond(filter.until);
    return ids.filter((id) => {
      if (filter.after && id >= filter.after) return false;
      const created = idToDate(id)?.getTime();
      return created === undefined || ((until === undefined || created <= until) && (since === undefined || created >= since));
    });
  }

  /** One record off the event loop; undefined when it was pruned meanwhile or does not parse. */
  private async read(id: string): Promise<JobRecord | undefined> {
    try {
      const record = JSON.parse(await readFile(this.pathsFor(id).job, "utf8")) as JobRecord;
      separateResumeDecision(record);
      this.skillOf.set(id, record.skill);
      return record;
    } catch {
      return undefined;
    }
  }

  /** Checkpoint dispatch order at a graceful exit; records and payloads stay in their original directories. */
  preserveQueueOrder(ids: string[]): void {
    writeJsonFile(path.join(this.jobsDir, ".queue-order.json"), ids);
  }

  /** Called once at server start: running jobs from a previous process are lost; queued ones are re-run. */
  recoverOnStartup(): { interrupted: JobRecord[]; queued: JobRecord[] } {
    if (this.pruneError) this.activeResumes = new Map();
    const interrupted: JobRecord[] = [];
    const queued: JobRecord[] = [];
    for (const id of this.ids()) {
      const job = this.get(id);
      if (!job) continue;
      if (job.status === "running") interrupted.push(this.update(id, { status: "interrupted", finished_at: nowIso(), error: "server restarted while the job was running", outcome: "failed" }));
      else if (job.status === "queued") { this.rememberResume(job); queued.push(job); }
    }
    const file = path.join(this.jobsDir, ".queue-order.json");
    const saved = readJsonFileOr<unknown>(file, []);
    const pending = new Map(queued.reverse().map((job) => [job.id, job]));
    const ordered: JobRecord[] = [];
    if (Array.isArray(saved)) for (const id of saved) {
      const job = typeof id === "string" ? pending.get(id) : undefined;
      if (!job) continue;
      ordered.push(job);
      pending.delete(job.id);
    }
    // A crash during shutdown may leave later accepted jobs absent from the checkpoint: retain those too.
    ordered.push(...pending.values());
    rmSync(file, { force: true });
    return { interrupted, queued: ordered };
  }

  private loadDeliveries(): DeliveryIndex {
    if (!this.deliveries) this.deliveries = readJsonFileOr<DeliveryIndex>(this.deliveriesFile, {});
    return this.deliveries;
  }

  private saveDeliveries(): void {
    using _work = syncWork("delivery index save");
    if (this.deliveries) writeJsonFile(this.deliveriesFile, this.deliveries);
  }

  /** Returns the job that already handled this delivery id (within the de-dupe window), if any. */
  seenDelivery(skill: string, deliveryId: string, now = Date.now()): string | undefined {
    const entry = this.loadDeliveries()[`${skill}::${deliveryId}`];
    if (!entry) return undefined;
    if (entry.expires_at !== undefined ? now > entry.expires_at : now - entry.at > this.options.dedupeWindowSeconds * 1000) return undefined;
    return entry.job;
  }

  rememberDelivery(skill: string, deliveryId: string, jobId: string, now = Date.now(), retentionSeconds?: number): void {
    this.rememberDeliveries(skill, [{ deliveryId, retentionSeconds }], jobId, now);
  }

  /** The provider and hosted ids belong to one admission. Persist both in one
   * atomic index replacement instead of rewriting the full index twice. */
  rememberDeliveries(skill: string, keys: { deliveryId: string; retentionSeconds?: number }[], jobId: string, now = Date.now()): void {
    if (!keys.length) return;
    const index = this.loadDeliveries();
    const cutoff = now - this.options.dedupeWindowSeconds * 1000;
    for (const [key, entry] of Object.entries(index)) if (entry.expires_at !== undefined ? entry.expires_at < now : entry.at < cutoff) delete index[key];
    for (const { deliveryId, retentionSeconds } of keys) {
      index[`${skill}::${deliveryId}`] = { job: jobId, at: now, ...(retentionSeconds === undefined ? {} : { expires_at: now + retentionSeconds * 1000 }) };
    }
    this.saveDeliveries();
  }

  /** Deletes the oldest finished jobs beyond `max_jobs`. Returns how many were removed. */
  prune(keep = this.options.maxJobs): number {
    using _work = syncWork("job prune");
    const ids = this.ids();
    if (ids.length <= keep) return 0;
    // Creating a resume can prune its now-answered parent before answerJob links
    // resolved_by or copies an ad-hoc skill. Keep that source until the resume ends.
    const resumeParents = new Set(this.activeResumes?.values() ?? ids.flatMap((id) => {
      const job = this.get(id);
      return job?.resume_of && !isTerminal(job.status) ? [job.resume_of] : [];
    }));
    let removed = 0;
    for (const id of ids.slice(keep).reverse()) {
      if (resumeParents.has(id)) continue;
      const job = this.get(id);
      if (job && (!TERMINAL_STATUSES.includes(job.status) || isWaitingForHuman(job))) continue;
      rmSync(this.pathsFor(id).dir, { recursive: true, force: true });
      this.skillOf.delete(id);
      removed++;
      if (ids.length - removed <= keep) break;
    }
    return removed;
  }

  remove(id: string): boolean {
    const paths = this.pathsFor(id);
    if (!existsSync(paths.dir)) return false;
    rmSync(paths.dir, { recursive: true, force: true });
    this.activeResumes?.delete(id);
    this.skillOf.delete(id);
    return true;
  }
}

/** Whether a record passes the filters that need its content (the rest are decided from its id). */
function jobMatcher(filter: JobFilter): (job: JobRecord) => boolean {
  const list = <T>(value: T | T[] | undefined): T[] | undefined => (value === undefined || value === "" ? undefined : Array.isArray(value) ? value : [value]);
  const statuses = list(filter.status);
  const triggers = list(filter.trigger);
  const outcomes = list(filter.outcome);
  const kinds = list(filter.failure);
  return (job) => {
    if (filter.skill && job.skill !== filter.skill) return false;
    if (filter.account && job.account !== filter.account) return false;
    if (statuses && !statuses.includes(job.status)) return false;
    if (triggers && !triggers.includes(job.trigger)) return false;
    if (outcomes) {
      const outcome = jobOutcome(job);
      if (!outcome || !outcomes.includes(outcome)) return false;
    }
    if (filter.waiting && !isWaitingForHuman(job)) return false;
    return !kinds || (job.failure !== undefined && kinds.includes(job.failure.kind));
  };
}

function jobPage(jobs: JobRecord[], limit: number): JobPage {
  return { jobs, next_after: jobs.length >= limit ? (jobs[jobs.length - 1] as JobRecord).id : null };
}

export function isTerminal(status: JobStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}

/** A waiting job a person closed without an answer: when, who and why. */
export interface JobClosure {
  at: string;
  by?: string;
  reason?: string;
}

// The parent's answer is input to the runner. When the runner returns a new
// needs_human outcome, presenting the old options or accepting that answer
// again would resolve a different decision. Leave the original job intact.
function separateResumeDecision(job: JobRecord, finishing = false): void {
  if (!job.resume_of || !job.answer || job.closed || job.resolved_by || !isTerminal(job.status) || jobOutcome(job) !== "needs_human") return;
  const at = Date.parse(job.answer.at);
  if (!(at <= Date.parse(job.created_at))) return;
  // For records read from disk, never discard a disposition at or after finish.
  if (!finishing && !(job.finished_at && at < Date.parse(job.finished_at))) return;
  delete job.answer;
  if (job.question && Date.parse(job.question.asked_at) <= at) delete job.question;
}

/**
 * A resume that ends without finishing leaves its answer unused, while the job that asked already counts as answered.
 * Ask the person again on the failed resume and keep what they said. Nothing runs by itself: the run may have acted
 * before it failed. A cancelled run was stopped by a person, and pending follow-ups already continue the session.
 */
function returnUnusedAnswer(job: JobRecord): void {
  if (!job.resume_of || !job.answer || job.answer.follow_up || job.closed || job.resolved_by || job.follow_ups?.length) return;
  if (job.status !== "failed" && job.status !== "timed_out" && job.status !== "interrupted") return;
  const at = Date.parse(job.answer.at);
  // An answer given while this run was working reached the agent; only the inherited one is unused.
  if (!(at <= Date.parse(job.created_at))) return;
  if (job.question && !(Date.parse(job.question.asked_at) <= at)) return;
  const { wait_until: _wait, answered_at: _answered, context, ...asked } = job.question ?? { id: "", text: "The run that carried your answer failed. What should happen now?", asked_at: "" };
  const why = job.failure?.kind ?? job.status;
  const given = job.answer.option && job.answer.option !== job.answer.text ? `${job.answer.option}: ${job.answer.text}` : job.answer.text;
  const note = `Your earlier answer was not confirmed as carried out: the run that received it ended (${why}). It may have done part of the work, so check before you answer again. Earlier answer: ${truncate(given, 2000)}`;
  job.unused_answer = job.answer;
  job.question = { ...asked, id: `unused-${job.id}`, context: context && !context.startsWith("Your earlier answer was not confirmed") ? `${note}\n\n${context}` : note, asked_at: job.finished_at ?? nowIso() };
  delete job.answer;
}

/** A person's turn: the agent asked something nobody answered yet, or it finished saying a person must act and nobody answered or resumed it since. */
export function isWaitingForHuman(job: Pick<JobRecord, "status" | "runner" | "outcome" | "response" | "question" | "answer" | "resolved_by" | "closed">): boolean {
  if (job.answer || job.closed) return false;
  if (job.question && !job.question.answered_at) return true;
  return isTerminal(job.status) && jobOutcome(job) === "needs_human" && !job.resolved_by;
}

function wholeSecond(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const time = Date.parse(iso);
  return Number.isNaN(time) ? undefined : Math.floor(time / 1000) * 1000;
}
