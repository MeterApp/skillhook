import type { CapacitySnapshot } from "./capacity.js";
import { lowerJobPriority } from "./job-priority.js";
import { JobTrace, ResourceMonitor, type JobResources } from "./resource-trace.js";
import type { AccountWatch } from "./account-watch.js";
import { resumeAccount } from "./session-account.js";
import { budgetError, meterCodex, meterInstalled, MeterMissingError, withNestedCodex } from "./codex-meter.js";
import { spawn, type ChildProcess } from "node:child_process";
import { assertJobDisk, hasAgentDisk } from "./disk.js";
import { EventEmitter } from "node:events";
import { createWriteStream, existsSync, realpathSync, readFileSync } from "node:fs";
import path from "node:path";
import { deliveryFingerprint } from "./payload.js";
import type { Config, RunnerName } from "./config.js";
import type { Secrets } from "./env.js";
import { Events } from "./events.js";
import { isTerminal, type JobAttempt, type JobRecord, type JobStatus, type JobStore } from "./jobs.js";
import type { Logger } from "./logger.js";
import type { ManagedSkills } from "./cloud/managed.js";
import { assertProjectCommit, assertProjectDefinition, refreshProject, refreshProjectDir, webhookPolicy } from "./project-refresh.js";
import { answerQuestion, readTimeline, type JobAnswer, type JobQuestion, type ProgressEntry } from "./progress.js";
import { deriveOutcome, resolveJobResponse } from "./response.js";
import { AccountStateStore, BILLING_DETAIL, billingLapsed, getAccount, isLimited, nearLimitWindows, orderPool, poolFor, stateAfterRun, taskTargets, usageFromRun, usageMoved, type AccountState, type RunnerTarget } from "./accounts.js";
import type { ReadinessCache, RunnerReadiness } from "./readiness.js";
import { researchContext } from "./cloud/research.js";
import { poolAllowed, projectName, resolveProject } from "./follow-up.js";
import { prepareRun, resolveRunSettings } from "./run.js";
import { buildRunEnv, claudeConfigDir } from "./runners/env.js";
import { classifyFailure, outsideStopSignal, type FailureKind, type FallbackTrigger, type JobFailure } from "./runners/failure.js";
import type { RunnerOutcome, StreamState } from "./runners/index.js";
import { lastLines } from "./runners/types.js";
import type { SkillRegistry } from "./registry.js";
import { loadAdhocSkill, type Skill } from "./skills.js";
import { errorMessage, nowIso, tail, truncate, writeJsonFile } from "./util.js";
import { syncWork } from "./sync-work.js";

export interface QueueDeps {
  store: JobStore;
  config: Config;
  registry: SkillRegistry;
  secrets: () => Secrets;
  /** Secrets from the .env file only; defaults to `secrets`. */
  fileSecrets?: () => Secrets;
  logger: Logger;
  /** Where `job.*` events are published; the server's bus in `serve`, a private one otherwise. */
  events?: Events;
  /** The environment runs are built from (default `process.env`); tests pass their own. */
  processEnv?: NodeJS.ProcessEnv;
  /** How often the progress files of running jobs are read (default 1000 ms). */
  progressPollMs?: number;
  /** Is the runner installed and logged in? Checked before a job spawns; a `fallback:` runner takes over or the job fails fast. */
  readiness?: ReadinessCache;
  /** Injected measurements for disk admission regressions. */
  diskCheck?: typeof assertJobDisk;
  /** Is there room for an agent run now? Asked before an agent job leaves the queue. */
  diskRoom?: (dirs: string[]) => boolean;
  /** How long an agent job stays queued for free disk before it is refused (default 60 min). */
  diskWaitMs?: number;
  /** How often the free disk is read again while a job waits for it (default 15 s). */
  diskPollMs?: number;
  /** Is the Codex wrapper on disk? Injected by tests of an update in progress. */
  meterInstalled?: () => boolean;
  /** How long a job waits for an update to put the package back (default 10 min). */
  meterWaitMs?: number;
  /** What runs taught about each account (`jobs/.accounts.json`); default: next to the job store's directories. */
  accountStates?: AccountStateStore;
  /** Shared with the daemon's periodic billing checks. */
  accountWatch?: Pick<AccountWatch, "onDemand">;
  /** Cloud-managed skills: asked right before a job of one runs whether the cloud still holds the installed definition (`freshen`). */
  managed?: Pick<ManagedSkills, "freshen">;
}

/** A runner (and maybe an account of it) a job can run on. */
interface Target {
  runner: RunnerName;
  model?: string;
  effort?: string;
  account?: string;
}

/** Why no account of a pool can run now, for the job's error. */
interface PoolVerdict {
  account?: string;
  /** The chosen account's windows at or above `usage_avoid_percent` ("5h 92%"): every account with more left was skipped. */
  near?: string;
  /** One line per account that was skipped. */
  skipped: string[];
  allBilling?: boolean;
  /** Only an empty pool may need to wait, outside the serialized account picker. */
  recovery?: Promise<boolean>;
  /** Every account was unusable for an account reason (logged out, limited, missing). */
  readiness?: RunnerReadiness;
}

interface AttemptResult {
  status: JobStatus;
  patch: Partial<JobRecord>;
  failure?: JobFailure;
  error?: string;
  /** The agent said something before the run ended (a retry could repeat side effects). */
  producedOutput: boolean;
  startedAt: string;
  /** What the CLI said about the account's usage windows while it ran. */
  rateLimits?: StreamState["rateLimits"];
}

/**
 * The runners that may take over and when: the skill's `fallback:`, else the runners its `task:` prefers (in that
 * order, whenever the machine-wide fallback would step in and also when the runner before is near its usage limits:
 * an order of preference means the next one is welcome), else `defaults.fallback`. Default trigger: `not_ready`.
 */
export function fallbackPolicy(skill: Skill, config: Config): { runners: RunnerTarget[]; on: FallbackTrigger[]; task?: boolean } {
  const own = skill.config.fallback;
  const task = own ? [] : taskTargets(skill, config);
  if (task.length) {
    const on = (skill.config.task ? config.tasks[skill.config.task]?.on : undefined) ?? [...new Set<FallbackTrigger>([...(config.defaults.fallback?.on ?? ["not_ready"]), "near_limit"])];
    return { runners: task, on, task: true };
  }
  const spec = own ?? config.defaults.fallback;
  return { runners: (spec?.runners ?? []).map((entry) => (typeof entry === "string" ? { runner: entry } : { ...entry })), on: spec?.on ?? ["not_ready"] };
}

/**
 * The model a job takes to another runner: the target's own. Without one, a `fallback:` target keeps the job's model
 * (as it always did), and a task's runner gets the skill's `model:` or else its own default: the model of the runner
 * before it is not one it knows.
 */
function modelFor(target: RunnerTarget, policy: { task?: boolean }, skill: Skill): Partial<JobRecord> {
  if (target.model) return { model: target.model };
  return policy.task ? { model: skill.config.model } : {};
}

type WaitReason = keyof NonNullable<JobRecord["admission"]>["wait_ms"];
type QueueWait = { reported?: boolean; since: number; reason: WaitReason; durations: Partial<Record<WaitReason, number>> };

function accountWait(wait: QueueWait, now: number): void {
  wait.durations[wait.reason] = (wait.durations[wait.reason] ?? 0) + Math.max(0, now - wait.since);
  wait.since = now;
}

/** Short lanes for shell jobs, priority skills and waiting callers. */
type Lane = "shell" | "priority" | "awaited";

interface Running {
  job: JobRecord;
  trace?: JobTrace;
  pool?: string[];
  workspace?: { cwd: string; key: string; exclusive: boolean };
  project?: { dir: string; commit: string };
  child?: ChildProcess;
  cancelled: boolean;
  timedOut: boolean;
  /** Admitted past the limit. A shell job admitted this way waits for room before it may become an agent run. */
  pastLimit?: boolean;
  /** The short lane that admitted it past the limit. */
  lane?: Lane;
  /** The runner has stopped. Retry just the final write when the volume fills. */
  pendingFinish?: { patch: Partial<JobRecord>; retryAt: number };
  /** Bytes of `progress.jsonl` already turned into record updates and events. */
  progressOffset: number;
  /** The timeout clock, once the process runs: paused while the agent waits for a person. */
  clock?: { pause(waitUntil?: string): void; resume(): void };
}

/** An unchanged usage reading is said again on the bus once the last one is this old, so "read … ago" stays true. */
const USAGE_NEWS_MS = 60_000;
const STDOUT_KEEP = 32 * 1024 * 1024;
const KILL_GRACE_MS = 10_000;
const METER_WAIT_MS = 10 * 60_000;
function outOfSpace(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOSPC" || code === "EDQUOT";
}

const DISK_WAIT_MS = 60 * 60_000;
const DISK_POLL_MS = 15_000;
/** How often the progress files of running jobs are read. */
const PROGRESS_POLL_MS = 1000;
/** Slack after a question's `wait_until` before the timeout clock restarts by itself (the agent should have given up by then). */
const WAIT_GRACE_MS = 30_000;

/**
 * In-memory queue with `priority: high` skills first, FIFO within fresh/replay classes, bounded fairness, a global concurrency cap and one-at-a-time per skill by default. Jobs are
 * persisted before they are enqueued, so a crash loses nothing but the running processes.
 */
export class JobQueue extends EventEmitter {
  private readonly resources = new ResourceMonitor();
  private queued: JobRecord[] = [];
  private readonly waits = new Map<string, QueueWait>();
  private running = new Map<string, Running>();
  /** The account each job was given (by job id), so concurrent picks spread out; cleared when the job finishes. */
  private accountOf = new Map<string, string>();
  /** Pool picks run one at a time: each sees the accounts the ones before it handed out. */
  private picking: Promise<unknown> = Promise.resolve();
  private stopping = false;
  private dispatchPaused = false;
  private capacity?: CapacitySnapshot;
  private dispatchScheduled = false;
  /** Queued or running jobs whose caller waits for the answer (`?wait=`), with how many callers do. */
  private callers = new Map<string, number>();
  /** Since when each queued agent job waits for free disk (by job id). */
  private diskWaits = new Map<string, number>();
  private diskTimer?: NodeJS.Timeout;
  private lastStartedWasReplay = true;
  private watcher?: NodeJS.Timeout;
  /** Typed `job.*` events (`job.queued`, `job.started`, `job.updated`, `job.cancelled`, `job.finished`). */
  readonly events: Events;

  constructor(private readonly deps: QueueDeps) {
    super();
    // Every `?wait=` request adds a `finished` listener; Node would warn past ten of them.
    this.setMaxListeners(0);
    this.events = deps.events ?? new Events(deps.logger);
  }

  enqueue(job: JobRecord): void {
    if (this.running.has(job.id) || this.waits.has(job.id) || job.status !== "queued") return;
    // A repeated notification can retain the original pre-start object.
    if (this.deps.store.get(job.id)?.status !== "queued") return;
    this.queued.push(job);
    const now = Date.now();
    this.waits.set(job.id, { reason: this.dispatchPaused ? "paused" : "unobserved", since: now, durations: { unobserved: Math.max(0, now - Date.parse(job.created_at)) } });
    this.deps.logger.info("job queued", { job: job.id, skill: job.skill, runner: job.runner, position: this.queued.length });
    this.events.emit("job.queued", { job });
    this.scheduleDispatch();
  }

  private get limit(): number {
    const { concurrency, concurrency_mode } = this.deps.config;
    return concurrency_mode === "adaptive" && this.capacity ? Math.min(concurrency, this.capacity.limit) : concurrency;
  }

  /** How a queued job may start now: in a free slot, in a short lane, or not at all (undefined). Long agent runs can
   * fill every slot for an hour, so past the limit three lanes stay open, one job each: a shell job (relays, host
   * guards), a job of a `priority: high` skill, and a job whose caller holds its request open, because that answer is
   * worth nothing an hour later. */
  private opening(): (job: JobRecord, high: boolean) => "slot" | Lane | undefined {
    if (this.running.size < this.limit) return () => "slot";
    const running = [...this.running.values()];
    const shell = !running.some(({ job, pastLimit, lane }) => job.runner === "shell" || (pastLimit && lane === "shell"));
    const priority = !running.some((r) => r.lane === "priority");
    const awaited = this.callers.size > 0 && !running.some((r) => r.lane === "awaited");
    return (job, high) => {
      if (job.runner === "shell") return shell ? "shell" : undefined;
      if (high && priority) return "priority";
      return awaited && this.callers.has(job.id) ? "awaited" : undefined;
    };
  }

  /** A reduction changes only future starts. Increasing capacity must wake queued work even without a new delivery. */
  updateCapacity(capacity: CapacitySnapshot): void {
    const previous = this.capacity;
    this.capacity = capacity;
    if (previous?.limit === capacity.limit && previous.mode === capacity.mode && previous.ceiling === capacity.ceiling) return;
    this.deps.logger.info("job capacity changed", { ...capacity, running: this.running.size, queued: this.queued.length });
    this.events.emit("server.capacity", { capacity, previous: previous?.limit });
    if (this.queued.length) this.scheduleDispatch();
  }

  stats(): { running: number; queued: number; running_ids: string[]; capacity?: CapacitySnapshot } {
    return { running: this.running.size, queued: this.queued.length, running_ids: [...this.running.keys()], ...(this.capacity ? { capacity: this.capacity } : {}) };
  }

  isActive(id: string): boolean {
    return this.running.has(id) || this.queued.some((j) => j.id === id);
  }

  /** The running (preferred) or queued job of this skill, if any: what `schedule.overlap: skip` looks at. */
  inFlight(skill: string): JobRecord | undefined {
    for (const running of this.running.values()) if (running.job.skill === skill) return running.job;
    return this.queued.find((job) => job.skill === skill);
  }

  /** The running (preferred) or queued job of this skill with the same delivery fingerprint, if any. */
  findInFlight(skill: string, fingerprint: string): JobRecord | undefined {
    const matches = (job: JobRecord) => {
      if (job.skill !== skill) return false;
      if (job.fingerprint) return job.fingerprint === fingerprint;
      // Jobs retained across an upgrade may predate manual-job fingerprints.
      const event = this.deps.store.readEvent(job.id);
      const bodyFile = this.deps.store.pathsFor(job.id).body;
      const rawBody = event.body_kind === "binary" && existsSync(bodyFile) ? readFileSync(bodyFile) : undefined;
      return deliveryFingerprint({ kind: event.body_kind, payload: event.payload, query: event.query, ...(rawBody ? { rawBody } : {}) }) === fingerprint;
    };
    for (const running of this.running.values()) if (matches(running.job)) return running.job;
    return this.queued.find(matches);
  }

  cancel(id: string): boolean {
    const queuedIndex = this.queued.findIndex((j) => j.id === id);
    if (queuedIndex >= 0) {
      const updated = this.deps.store.update(id, { status: "cancelled", finished_at: nowIso(), error: "cancelled before it started", outcome: "failed" });
      const [job] = this.queued.splice(queuedIndex, 1);
      this.diskWaits.delete(id);
      this.waits.delete(id);
      if (this.queued.length) this.scheduleDispatch();
      this.deps.logger.info("job cancelled", { job: id, skill: job?.skill });
      this.events.emit("job.cancelled", { job: updated, state: "queued" });
      this.emit("finished", updated);
      this.events.emit("job.finished", { job: updated });
      return true;
    }
    const running = this.running.get(id);
    if (!running || running.pendingFinish) return false;
    running.cancelled = true;
    killTree(running.child, "SIGTERM");
    setTimeout(() => killTree(running.child, "SIGKILL"), KILL_GRACE_MS).unref();
    this.events.emit("job.cancelled", { job: running.job, state: "running" });
    return true;
  }

  /** `waitFor` for a caller that holds its request open: until it gives up, the job may start past a full queue. */
  async answerFor(id: string, timeoutMs: number): Promise<JobRecord | undefined> {
    this.callers.set(id, (this.callers.get(id) ?? 0) + 1);
    if (this.queued.length) this.scheduleDispatch();
    try {
      return await this.waitFor(id, timeoutMs);
    } finally {
      const left = (this.callers.get(id) ?? 1) - 1;
      if (left > 0) this.callers.set(id, left);
      else this.callers.delete(id);
    }
  }

  /** Resolves with the final record, or the current one when the timeout elapses first. */
  waitFor(id: string, timeoutMs: number): Promise<JobRecord | undefined> {
    const current = this.deps.store.get(id);
    if (!current) return Promise.resolve(undefined);
    if (isTerminal(current.status)) return Promise.resolve(current);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.off("finished", onFinished);
        resolve(this.deps.store.get(id));
      }, timeoutMs);
      const onFinished = (job: JobRecord) => {
        if (job.id !== id) return;
        clearTimeout(timer);
        this.off("finished", onFinished);
        resolve(job);
      };
      this.on("finished", onFinished);
    });
  }

  /**
   * A person answers the question a running job is waiting on: the files are written (the agent's `ask` call picks them
   * up), the record and the timeout clock are updated and `job.answered` is emitted. Undefined when this queue does not
   * run the job; `NoQuestionError` when it is not waiting for anyone.
   */
  answer(id: string, input: { text: string; option?: string; by?: string }): JobAnswer | undefined {
    const running = this.running.get(id);
    if (!running || running.pendingFinish) return undefined;
    this.readProgress(running); // catch up first, so a question the watcher has not seen yet is answered, not overwritten
    const answer = answerQuestion(this.deps.store.pathsFor(id).dir, { ...input, requireQuestion: true });
    this.recordAnswer(running, answer);
    this.events.emit("job.answered", { job: running.job, answer, delivered: "live" });
    return answer;
  }

  /** Stops starting new jobs and waits up to `timeoutMs` for the running ones to finish on their own; returns how many are still running. */
  async drain(timeoutMs: number): Promise<number> {
    this.dispatchPaused = true;
    for (const job of this.queued) this.blocked(job, "paused");
    const deadline = Date.now() + timeoutMs;
    while (this.running.size > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    return this.running.size;
  }

  /** Called synchronously just before a graceful process exit, once intake and cloud sync have closed. */
  preservePendingOrder(): void {
    this.deps.store.preserveQueueOrder(this.queued.map((job) => job.id));
  }

  /** Resume dispatch after an abandoned drain; running attempts, retries and questions were never stopped. */
  resumeDispatch(): void {
    if (this.stopping) return;
    this.dispatchPaused = false;
    this.tick();
  }

  /** Stops starting new jobs and terminates running ones (they are marked interrupted). */
  async shutdown(): Promise<void> {
    this.stopping = true;
    this.resources.stop();
    clearTimeout(this.diskTimer);
    if (this.watcher) clearInterval(this.watcher);
    this.watcher = undefined;
    for (const running of this.running.values()) {
      running.cancelled = true;
      killTree(running.child, "SIGTERM");
    }
    const deadline = Date.now() + KILL_GRACE_MS;
    while (this.running.size > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    for (const running of this.running.values()) killTree(running.child, "SIGKILL");
  }

  /** A burst only needs one dispatch pass. Yield to pending HTTP and worker
   * messages before starting more runner preparation. */
  private scheduleDispatch(): void {
    if (this.dispatchScheduled || this.stopping || this.dispatchPaused) return;
    this.dispatchScheduled = true;
    setImmediate(() => {
      this.dispatchScheduled = false;
      this.tick();
    });
  }

  private workspaceFor(job: JobRecord, loaded?: Skill): Running["workspace"] {
    try {
      const skill = loaded ?? (job.adhoc ? loadAdhocSkill(this.deps.store.pathsFor(job.id).skillDir, job.id, job.skill) : this.deps.registry.get(job.skill));
      if (!skill) return undefined; // execute records the missing/invalid skill failure
      const cwd = path.resolve(resolveRunSettings(skill, this.deps.config, { cwd: job.cwd }).cwd);
      const canonical = existsSync(cwd) ? realpathSync(cwd) : cwd;
      // Worktree roots, not shared git object stores: sibling worktrees can run
      // independently, but a job in backend/ must not race cleanup at the root.
      let root = canonical;
      while (!existsSync(path.join(root, ".git")) && path.dirname(root) !== root) root = path.dirname(root);
      const gitRoot = existsSync(path.join(root, ".git")) ? root : undefined;
      return { cwd: canonical, key: gitRoot ?? canonical, exclusive: skill.config.serialize_cwd ?? Boolean(gitRoot) };
    } catch { return undefined; }
  }

  private blocked(job: JobRecord, reason: WaitReason): void {
    const wait = this.waits.get(job.id);
    if (wait && wait.reason !== reason) {
      accountWait(wait, Date.now());
      wait.reason = reason;
      wait.reported = false;
    }
  }

  // Report transitions on the snapshot cadence, never once per scheduling pass. Each event stays
  // attached to the job so the cloud can apply its ordinary visibility policy. Bound backlog work.
  reportWaiting(): void {
    let budget = 20;
    for (const queued of this.queued) {
      const wait = this.waits.get(queued.id);
      if (!wait || wait.reported) continue;
      if (!budget--) break;
      const job = this.deps.store.get(queued.id);
      if (!job || job.status !== "queued") continue;
      this.events.emit("job.updated", { job: { ...job, waiting_for: wait.reason }, fields: ["waiting_for"] });
      wait.reported = true;
    }
  }

  queueReport() {
    const blocked: Partial<Record<WaitReason, number>> = {};
    let oldest_ms = 0;
    for (const job of this.queued) {
      const reason = this.waits.get(job.id)?.reason ?? "unobserved";
      blocked[reason] = (blocked[reason] ?? 0) + 1;
      oldest_ms = Math.max(oldest_ms, Date.now() - Date.parse(job.created_at));
    }
    return { blocked, oldest_ms, limit: this.limit, queued: this.queued.length, running: this.running.size };
  }

  private tick(): void {
    using _work = syncWork("queue dispatch");
    if (this.stopping || this.dispatchPaused || !this.queued.length) return;
    const opening = this.opening();
    // Resolve each skill at most once per turn. A saturated skill needs no
    // workspace filesystem checks, even if many of its webhooks are queued.
    const skills = new Map<string, Skill | undefined>();
    const workspaces = new Map<string, Running["workspace"]>();
    const running = [...this.running.values()];
    const counts = new Map<string, number>();
    for (const { job } of running) counts.set(job.skill, (counts.get(job.skill) ?? 0) + 1);
    const skillOf = (job: JobRecord): Skill | undefined => {
      if (!skills.has(job.skill)) {
        try { skills.set(job.skill, this.deps.registry.get(job.skill)); }
        catch { skills.set(job.skill, undefined); }
      }
      return skills.get(job.skill);
    };
    // An ad-hoc run never borrows the priority of an installed skill with the same name.
    const isHigh = (job: JobRecord): boolean => !job.adhoc && skillOf(job)?.config.priority === "high";
    // `priority: high` first; within each priority, fresh work and replays alternate.
    const turns = [true, false].flatMap((high) => [!this.lastStartedWasReplay, this.lastStartedWasReplay].map((replay) => ({ high, replay })));
    // Only the built-in, project-bound prompt can borrow a second normal slot.
    // Require two known independent Git checkouts. Keep named/pool seats and
    // installed skill policies serialized just as before.
    const prompts = running.filter((r) => r.job.skill === "prompt");
    const independent = (j: JobRecord) => j.adhoc && j.project && j.skill === "prompt" && !j.pool_seat && !j.account_requested;
    const preceding = new Set<string>();
    const followers = new Set<string>();
    for (const queued of this.queued) {
      const thread = queued.thread_id ?? queued.id;
      if (preceding.has(thread)) followers.add(queued.id);
      preceding.add(thread);
    }
    for (const { high, replay } of turns) {
      for (const [index, job] of this.queued.entries()) {
        if ((job.trigger === "replay") !== replay || isHigh(job) !== high) continue;
        const lane = opening(job, high);
        if (!lane) { this.blocked(job, "capacity"); continue; }
        if (followers.has(job.id) || running.some((r) => (r.job.thread_id ?? r.job.id) === (job.thread_id ?? job.id))) {
          this.blocked(job, "thread");
          continue;
        }
        const skill = skillOf(job);
        const parallel = !skill && lane === "slot" && independent(job) && prompts.length === 1 &&
          prompts.every((r) => independent(r.job) && r.workspace?.exclusive && existsSync(path.join(r.workspace.key, ".git")));
        const limit = skill?.config.concurrency ?? (parallel ? 2 : 1);
        if ((counts.get(job.skill) ?? 0) >= limit) { this.blocked(job, "skill"); continue; }
        const key = job.adhoc ? job.id : JSON.stringify([job.skill, job.cwd]);
        if (!workspaces.has(key)) workspaces.set(key, this.workspaceFor(job, job.adhoc ? undefined : skill));
        const workspace = workspaces.get(key);
        if ((parallel && (!workspace?.exclusive || !existsSync(path.join(workspace.key, ".git")) ||
              prompts.some((r) => r.workspace && (r.workspace.key.startsWith(workspace.key + path.sep) || workspace.key.startsWith(r.workspace.key + path.sep))))) ||
            (workspace && running.some((r) => r.workspace?.key === workspace.key && (workspace.exclusive || r.workspace.exclusive)))) {
          this.blocked(job, "workspace");
          continue;
        }
        if (job.runner !== "shell" && this.waitsForDisk(job, workspace?.cwd ?? job.cwd)) { this.blocked(job, "disk"); continue; }
        this.queued.splice(index, 1);
        this.lastStartedWasReplay = replay;
        void this.execute(job, workspace, lane === "slot" ? undefined : lane).catch((error: unknown) => {
          // The running-state write precedes spawn. If it fails, do not start the job.
          const active = this.running.get(job.id);
          if (!active || active.child || !outOfSpace(error)) throw error;
          const message = errorMessage(error);
          this.finish(active.job, { status: "failed", error: message, failure: { kind: "crash", retryable: false, message } });
        });
        if (this.queued.length) this.scheduleDispatch();
        return;
      }
    }
  }

  /**
   * On a nearly full disk an agent job stays queued, without a slot, and other jobs pass it: space often returns within
   * the hour. Once the wait is used up the job starts, and the check before its spawn refuses it with the details.
   * Shell jobs never wait: they may be what frees the space.
   */
  private waitsForDisk(job: JobRecord, cwd = process.cwd()): boolean {
    const since = this.diskWaits.get(job.id);
    const room = (this.deps.diskRoom ?? hasAgentDisk)([this.deps.store.jobsDir, cwd]);
    if (room || (since !== undefined && Date.now() - since >= (this.deps.diskWaitMs ?? DISK_WAIT_MS))) {
      this.diskWaits.delete(job.id);
      if (since !== undefined) this.deps.logger.info(room ? "disk space is back; starting the job" : "disk space did not return in time", { job: job.id, skill: job.skill, waited_ms: Date.now() - since });
      return false;
    }
    if (since === undefined) {
      this.diskWaits.set(job.id, Date.now());
      this.deps.logger.warn("job waits in the queue for free disk space", { job: job.id, skill: job.skill, runner: job.runner });
    }
    if (!this.diskTimer) {
      this.diskTimer = setTimeout(() => {
        this.diskTimer = undefined;
        this.scheduleDispatch();
      }, this.deps.diskPollMs ?? DISK_POLL_MS);
      this.diskTimer.unref();
    }
    return true;
  }

  private ensureWatcher(): void {
    if (this.watcher) return;
    this.watcher = setInterval(() => {
      for (const running of this.running.values()) {
        const pending = running.pendingFinish;
        if (!pending) this.readProgress(running);
        else if (Date.now() >= pending.retryAt) this.persistFinish(running.job, pending.patch);
      }
      if (this.running.size === 0 && this.watcher) {
        clearInterval(this.watcher);
        this.watcher = undefined;
      }
    }, this.deps.progressPollMs ?? PROGRESS_POLL_MS);
    this.watcher.unref();
  }

  /** Turns the new lines of a running job's `progress.jsonl` into record updates and `job.*` events. */
  private readProgress(running: Running): void {
    using _work = syncWork("job progress");
    if (running.job.status !== "running") return;
    const dir = this.deps.store.pathsFor(running.job.id).dir;
    let read: ReturnType<typeof readTimeline>;
    try {
      read = readTimeline(dir, running.progressOffset);
    } catch {
      return;
    }
    running.progressOffset = read.offset;
    for (const entry of read.entries) {
      try {
        this.applyProgress(running, entry);
      } catch (error) {
        this.deps.logger.warn("could not record progress", { job: running.job.id, type: entry.type, error: errorMessage(error) });
      }
    }
  }

  private applyProgress(running: Running, entry: ProgressEntry): void {
    const { store, logger } = this.deps;
    const id = running.job.id;
    switch (entry.type) {
      case "progress":
        running.job = store.update(id, { ...(entry.title ? { title: entry.title } : {}), progress: { state: entry.state, message: entry.message, ...(entry.percent !== undefined ? { percent: entry.percent } : {}), ...(entry.step ? { step: entry.step } : {}), updated_at: entry.at } });
        this.events.emit("job.progress", { job: running.job, entry });
        break;
      case "note":
        this.events.emit("job.progress", { job: running.job, entry });
        break;
      case "outcome":
        running.job = store.update(id, { ...(entry.title ? { title: entry.title } : {}), progress: { state: "done", message: entry.headline ?? entry.summary, updated_at: entry.at } });
        this.events.emit("job.progress", { job: running.job, entry });
        break;
      case "question": {
        const question: JobQuestion = { id: entry.id, text: entry.text, ...(entry.options ? { options: entry.options } : {}), ...(entry.recommended ? { recommended: entry.recommended } : {}), ...(entry.multiple ? { multiple: true } : {}), ...(entry.context ? { context: entry.context } : {}), asked_at: entry.at, ...(entry.wait_until ? { wait_until: entry.wait_until } : {}) };
        running.job = store.update(id, { question, answer: undefined, progress: { state: "waiting_human", message: entry.text, updated_at: entry.at } });
        running.clock?.pause(entry.wait_until);
        logger.info("job waiting for a person", { job: id, skill: running.job.skill, question: truncate(entry.text, 200) });
        this.events.emit("job.waiting_human", { job: running.job, question });
        break;
      }
      case "answer": {
        const known = running.job.answer;
        if (known && known.at === entry.at && known.question_id === entry.question_id) break; // recorded by answer() already
        const answer: JobAnswer = { ...(entry.question_id ? { question_id: entry.question_id } : {}), text: entry.text, ...(entry.option ? { option: entry.option } : {}), ...(entry.options?.length ? { options: entry.options } : {}), ...(entry.by ? { by: entry.by } : {}), at: entry.at };
        this.recordAnswer(running, answer);
        this.events.emit("job.answered", { job: running.job, answer, delivered: "live" });
        break;
      }
      default:
        break;
    }
  }

  private recordAnswer(running: Running, answer: JobAnswer): void {
    const question = running.job.question && running.job.question.id === answer.question_id ? { ...running.job.question, answered_at: answer.at } : running.job.question;
    running.job = this.deps.store.update(running.job.id, { answer, question, progress: { state: "working", message: `answered: ${truncate(answer.text, 200)}`, updated_at: answer.at } });
    running.clock?.resume();
  }

  private finish(job: JobRecord, patch: Partial<JobRecord>): void {
    using _work = syncWork("job finish");
    const trace = this.running.get(job.id)?.trace;
    if (trace) {
      this.resources.unwatch(trace);
      patch.resources = structuredClone(trace.data);
    }
    const finished_at = nowIso();
    const started = job.started_at ? Date.parse(job.started_at) : Date.parse(job.created_at);
    const outcome = patch.outcome ?? deriveOutcome(patch.status ?? job.status, job.runner, patch.response ?? job.response);
    this.persistFinish(job, { finished_at, duration_ms: Date.now() - started, pid: undefined, outcome, ...patch });
  }

  private persistFinish(job: JobRecord, patch: Partial<JobRecord>): void {
    const running = this.running.get(job.id);
    let updated: JobRecord;
    try {
      updated = this.deps.store.update(job.id, patch);
    } catch (error) {
      if (!running || !outOfSpace(error)) throw error;
      // Keep the slot and workspace until the record is durable. A separate
      // backlog of results could grow without bound while the disk stays full.
      if (!running.pendingFinish) this.deps.logger.warn("disk full; retrying final job write", { job: job.id, error: errorMessage(error) });
      running.pendingFinish = { patch, retryAt: Date.now() + (this.deps.diskPollMs ?? DISK_POLL_MS) };
      return;
    }
    if (running?.trace && !this.stopping) this.scheduleResourceCheck(job.id, running.trace);
    this.running.delete(job.id);
    this.accountOf.delete(job.id);
    this.deps.logger.info("job finished", { job: job.id, skill: job.skill, status: updated.status, duration_ms: updated.duration_ms, cost_usd: updated.cost_usd, error: updated.error });
    this.emit("finished", updated);
    this.events.emit("job.finished", { job: updated });
    this.scheduleDispatch();
  }

  private scheduleResourceCheck(id: string, trace: JobTrace): void {
    this.resources.checkLater(trace, () => this.deps.config.resource_tracing, (resources: JobResources) => {
      try {
        // Patch only the counters. A reply or resume in the meantime must survive.
        const { store, config } = this.deps;
        if (config.resource_tracing === "off" || !store.get(id)?.finished_at) return;
        const job = store.update(id, { resources });
        this.events.emit("job.updated", { job, fields: ["resources"] });
      } catch {
        // The job may already have expired, or the disk filled up.
      }
    });
  }

  /** Distinct pools that can serve current work. Called by the minute tick only when a billing hold exists. */
  accountDemand(): string[][] {
    const pools = new Map<string, string[]>();
    const add = (names: string[]) => {
      if (names.length) pools.set(names.join(","), names);
    };
    for (const running of this.running.values()) {
      if (running.job.runner === "claude" && running.pool) add(running.pool);
    }
    const seen = new Set<string>();
    for (const job of this.queued) {
      if (job.runner !== "claude") continue;
      if (job.account_requested) {
        add([job.account_requested]);
        continue;
      }
      // A resume or ad-hoc job gets its exact profile at dispatch. Never guess its pool here.
      if (job.resume || job.adhoc || seen.has(job.skill)) continue;
      seen.add(job.skill);
      try {
        const skill = this.deps.registry.get(job.skill);
        if (skill) add(poolFor(skill, this.deps.config, job.runner));
      } catch {
        // Dispatch handles missing or invalid definitions.
      }
    }
    return [...pools.values()];
  }

  private get accountStates(): AccountStateStore {
    return this.deps.accountStates ?? (this.deps.accountStates = new AccountStateStore(this.deps.store.jobsDir));
  }

  /**
   * The account of `pool` job `jobId` should use: in the pool's order (`account_policy.strategy`, `usage_avoid_percent`,
   * the jobs each account runs now), skipping accounts that are not defined, disabled, limited (until their reset) or
   * `exclude`d, and those whose readiness check fails. The account it returns is reserved for the job at once
   * (`last_picked_at`, and counted as running), so the next pick, even of a job starting at the same moment, rotates on.
   */
  private pickAccount(jobId: string, pool: string[], exclude: Set<string>, need?: "usage_left"): Promise<PoolVerdict> {
    const pick = this.picking.then(() => this.pickAccountNow(jobId, pool, exclude, need));
    this.picking = pick.catch(() => undefined);
    return pick;
  }

  private async pickAccountNow(jobId: string, pool: string[], exclude: Set<string>, need?: "usage_left"): Promise<PoolVerdict> {
    const verdict = await this.choosePoolAccount(jobId, pool, exclude, need);
    const running = this.running.get(jobId);
    if (running && verdict.account) running.pool = pool;
    if (verdict.account) {
      this.accountOf.set(jobId, verdict.account);
      try {
        this.accountStates.update(verdict.account, { last_picked_at: nowIso() });
      } catch (error) {
        this.deps.logger.warn("could not record the account's state", { job: jobId, account: verdict.account, error: errorMessage(error) });
      }
    }
    return verdict;
  }

  /** With `need: "usage_left"`, an account with a window at or above `usage_avoid_percent` is skipped too. */
  private async choosePoolAccount(jobId: string, pool: string[], exclude: Set<string>, need?: "usage_left"): Promise<PoolVerdict> {
    const { config } = this.deps;
    const home = path.dirname(this.deps.store.jobsDir);
    const states = this.accountStates.all();
    const demand = (selected?: string) => {
      if (need || !this.deps.accountWatch || !pool.some((name) => !exclude.has(name) && billingLapsed(states[name]))) return;
      return this.deps.accountWatch.onDemand(pool.filter((name) => !exclude.has(name)), selected, states);
    };
    const inFlight: Record<string, number> = {};
    for (const [id, name] of this.accountOf) if (id !== jobId && name !== "__proto__") inFlight[name] = (inFlight[name] ?? 0) + 1;
    const skipped: string[] = [];
    let lapsed = 0;
    let readiness: RunnerReadiness | undefined;
    for (const name of orderPool(pool, states, config.account_policy.strategy, { inFlight, avoidPercent: config.account_policy.usage_avoid_percent })) {
      if (exclude.has(name)) continue;
      const account = getAccount(config, home, name);
      if (!account) {
        skipped.push(`${name}: not defined`);
        continue;
      }
      if (account.disabled) {
        skipped.push(`${name}: disabled`);
        continue;
      }
      if (billingLapsed(states[name])) {
        skipped.push(`${name}: ${BILLING_DETAIL}`);
        lapsed++;
        continue;
      }
      if (isLimited(states[name])) {
        skipped.push(`${name}: usage limit until ${states[name]?.limited_until}`);
        continue;
      }
      const near = nearLimitWindows(states[name], config.account_policy.usage_avoid_percent);
      if (near && need === "usage_left") {
        skipped.push(`${name}: near its usage limit (${near})`);
        continue;
      }
      const chosen = (): PoolVerdict => {
        // A healthy choice never waits for a held backup to recover.
        demand(name);
        return { account: name, skipped, ...(near ? { near } : {}) };
      };
      if (!this.deps.readiness) return chosen();
      try {
        readiness = await this.deps.readiness.get(account.runner, { account });
      } catch {
        skipped.push(`${name}: readiness check failed`);
        continue;
      }
      if (readiness.ready) return chosen();
      skipped.push(`${name}: ${readiness.detail}${readiness.hint ? ` (${readiness.hint})` : ""}`);
    }
    return { skipped, recovery: demand(), allBilling: lapsed > 0 && lapsed === skipped.length, ...(readiness ? { readiness } : {}) };
  }

  /**
   * The first usable runner of `candidates` other than `exclude` (`shell` only for a skill that has a command), with an
   * account of its pool when it has one. With `need: "usage_left"`, a runner whose accounts are all near a limit is
   * passed over (one without accounts has no known usage, so it counts as having some left).
   */
  private async firstReady(jobId: string, candidates: RunnerTarget[], exclude: Set<RunnerName>, skill: Skill, need?: "usage_left"): Promise<Target | undefined> {
    const pending: { target: Target; pool: string[]; recovery: Promise<boolean> }[] = [];
    for (const entry of candidates) {
      const target: Target = { ...entry };
      const candidate = target.runner;
      if (exclude.has(candidate)) continue;
      if (candidate === "codex" && this.deps.config.runners.codex.daily_budget === 0) continue;
      if (candidate === "shell" && !skill.config.shell?.command) continue;
      const pool = poolFor(skill, this.deps.config, candidate, target.account);
      if (pool.length) {
        const verdict = await this.pickAccount(jobId, pool, new Set(), need);
        if (verdict.account) return { ...target, account: verdict.account };
        if (verdict.recovery) pending.push({ target, pool, recovery: verdict.recovery });
        continue;
      }
      try {
        const readiness = await this.deps.readiness?.get(candidate, { claudeConfigDir: claudeConfigDir(skill) });
        if (readiness?.ready) return target;
      } catch {
        /* a probe that fails is not a ready runner */
      }
    }
    for (const { target, pool, recovery } of pending) {
      if (!(await recovery)) continue;
      const { account } = await this.pickAccount(jobId, pool, new Set(), need);
      if (account) return { ...target, account };
    }
    return undefined;
  }

  /**
   * A usage notice from a run that is still going: the account's windows are kept at once, so the picks made while a
   * long run fills its 5-hour window see it fill, not the reading of the last run that ended.
   */
  private noteUsage(job: JobRecord, rateLimits: NonNullable<StreamState["rateLimits"]>): void {
    if (!job.account) return;
    try {
      const before = this.accountStates.get(job.account);
      if (billingLapsed(before)) return;
      const patch = usageFromRun(before, rateLimits);
      if (!usageMoved(before.usage, patch.usage as AccountState["usage"])) return;
      const state = this.accountStates.update(job.account, patch);
      this.events.emit("account.updated", { account: job.account, reason: "usage", state });
    } catch (error) {
      this.deps.logger.warn("could not record the account's usage", { job: job.id, account: job.account, error: errorMessage(error) });
    }
  }

  /** Writes what the attempt taught about its account to `jobs/.accounts.json` and says so on the bus when it matters. */
  private recordAccount(job: JobRecord, attempt: AttemptResult): void {
    if (!job.account) return;
    try {
      const before: AccountState = this.accountStates.get(job.account);
      // A concurrent attempt may finish after the first refusal. Only a successful subscription check or an explicit reset releases the hold.
      if (billingLapsed(before)) return;
      const ok = attempt.status === "succeeded";
      const failure = attempt.failure && (attempt.status === "failed" || attempt.status === "timed_out") ? attempt.failure : undefined;
      const usage = usageFromRun(before, attempt.rateLimits);
      const state = this.accountStates.update(job.account, { ...stateAfterRun({ jobId: job.id, ok, failure, cooldownMinutes: this.deps.config.account_policy.limited_cooldown_minutes, rateLimits: attempt.rateLimits }), ...usage });
      // A run's windows are news too: for a `claude setup-token` account they are the only reading there is. Not twice,
      // though: the notice the run printed a moment ago already said the same figures (noteUsage).
      const reason = failure?.kind === "billing" ? "billing_lapsed" : failure?.kind === "usage_limit" ? "limited" : failure?.kind === "auth" ? "auth_failed" : ok && (before.limited_until || before.last_failure) ? "recovered" : usage.usage && (usageMoved(before.usage, usage.usage as AccountState["usage"]) || !(Date.now() - Date.parse(before.usage?.fetched_at ?? "") < USAGE_NEWS_MS)) ? "usage" : undefined;
      if (ok && before.last_failure) this.accountStates.update(job.account, { last_failure: undefined });
      if (reason) {
        if (reason !== "usage") this.deps.logger.warn(`account ${reason.replace("_", " ")}`, { job: job.id, account: job.account, ...(state.limited_until ? { until: state.limited_until } : {}) });
        this.events.emit("account.updated", { account: job.account, reason, state: this.accountStates.get(job.account) });
      }
    } catch (error) {
      this.deps.logger.warn("could not record the account's state", { job: job.id, account: job.account, error: errorMessage(error) });
    }
  }

  /** Waits `ms` between attempts, or less when the job is cancelled or the queue stops meanwhile. */
  private async backoff(running: Running, ms: number): Promise<void> {
    const until = Date.now() + ms;
    while (Date.now() < until && !running.cancelled && !this.stopping) await new Promise((r) => setTimeout(r, Math.min(100, until - Date.now())));
  }

  /** A shell job admitted past the limit that now runs an agent (a fallback, a new definition) first waits until it fits. */
  private async roomForAgent(running: Running): Promise<void> {
    if (!running.pastLimit || running.lane !== "shell" || running.job.runner === "shell") return;
    while (this.running.size > this.limit && !running.cancelled && !this.stopping) await this.backoff(running, 1000);
    running.pastLimit = false;
    if (this.queued.length) this.scheduleDispatch();
  }

  private async execute(job: JobRecord, workspace?: Running["workspace"], lane?: Lane): Promise<void> {
    const { store, config, registry, logger } = this.deps;
    const running: Running = { job: workspace ? { ...job, cwd: workspace.cwd } : job, workspace, cancelled: false, timedOut: false, progressOffset: 0, pastLimit: lane !== undefined, lane };
    this.running.set(job.id, running);
    this.ensureWatcher();
    const wait = this.waits.get(job.id);
    this.waits.delete(job.id);
    if (wait) {
      const now = Date.now();
      accountWait(wait, now);
      const admission = { at: new Date(now).toISOString(), wait_ms: wait.durations };
      running.job = { ...running.job, admission };
      store.update(job.id, { admission });
    }

    let skill: Skill | undefined;
    try {
      // Admission and scheduling use the local inventory. Refresh before resolving the definition that runs.
      const source = job.project_dir ?? (!job.adhoc && config.project_refresh.length ? registry.get(job.skill)?.source : undefined);
      const dir = typeof source === "string" ? source : source && source.type === "project" ? source.dir : undefined;
      const project = dir ? refreshProjectDir(config.project_refresh, dir, path.dirname(store.jobsDir)) : undefined;
      const commit = project ? await refreshProject(project) : undefined;
      if (running.cancelled || this.stopping) {
        this.finish(job, { status: this.stopping ? "interrupted" : "cancelled", error: "stopped before the runner started" });
        return;
      }
      skill = job.adhoc ? loadAdhocSkill(store.pathsFor(job.id).skillDir, job.id, job.skill) : registry.get(job.skill, { reloadProject: commit ? dir : undefined });
      if (!skill || (project && !skill.enabled)) throw new Error(`skill "${job.skill}" no longer exists or is disabled`);
      if (project && commit) {
        if (skill.source.type !== "project" || refreshProjectDir([project], skill.source.dir, path.dirname(store.jobsDir)) !== project) {
          throw new Error("project refresh: the hook no longer belongs to the project that queued it");
        }
        assertProjectDefinition(project, commit, skill.source.file, skill.file);
        if (job.trigger === "webhook" && job.webhook_policy !== webhookPolicy(skill)) {
          throw new Error("project refresh: webhook policy changed since admission; send a new delivery for verification");
        }
        const settings = resolveRunSettings(skill, config, {
          ...(job.run_overrides ?? { runner: job.runner, model: job.model, effort: job.effort, cwd: job.cwd }),
          ...(job.resume ? { runner: job.resume.runner, model: job.model, effort: job.effort } : {}),
        });
        // Recovery can retain the previous preflight cwd. Honor the fresh default or an explicit override.
        const freshWorkspace = this.workspaceFor({ ...job, cwd: settings.cwd }, skill);
        if (freshWorkspace && [...this.running.values()].some((other) => other !== running && other.workspace?.key === freshWorkspace.key && (freshWorkspace.exclusive || other.workspace.exclusive))) {
          throw new Error("project refresh: working directory changed and is occupied; run the hook again");
        }
        running.workspace = freshWorkspace;
        running.project = { dir: project, commit };
        running.job = store.update(job.id, {
          runner: settings.runner, model: settings.model, effort: settings.effort,
          cwd: freshWorkspace?.cwd ?? settings.cwd, skill_file: skill.file,
        });
        this.events.emit("job.updated", { job: running.job, fields: ["runner", "model", "effort", "cwd", "skill_file"] });
      }
      // A cloud-managed skill runs what Skillhook Cloud holds now: one conditional request, the new definition installed
      // when it changed, the copy on disk when the cloud cannot be asked (or a failure, with cloud.require_fresh_definitions).
      if (!job.adhoc && skill.source.type === "cloud" && this.deps.managed) {
        const fresh = await this.deps.managed.freshen(skill.name);
        if (running.cancelled || this.stopping) {
          this.finish(job, { status: this.stopping ? "interrupted" : "cancelled", error: "stopped before the runner started" });
          return;
        }
        if (fresh.unassigned) throw new Error(`skill "${job.skill}" is no longer assigned to this machine by Skillhook Cloud`);
        if (!fresh.fresh && config.cloud.require_fresh_definitions) throw new Error(`cloud definition: Skillhook Cloud could not confirm the definition of "${job.skill}" before the run (${fresh.error ?? "no answer"}); cloud.require_fresh_definitions is on`);
        if (fresh.changed) {
          const reloaded = registry.get(job.skill);
          if (!reloaded || reloaded.source.type !== "cloud" || !reloaded.enabled) throw new Error(`skill "${job.skill}" no longer exists or is disabled`);
          if (job.trigger === "webhook" && job.webhook_policy !== webhookPolicy(reloaded)) {
            throw new Error("cloud definition: the webhook policy changed since admission; send a new delivery for verification");
          }
          skill = reloaded;
          const settings = resolveRunSettings(skill, config, {
            ...(job.run_overrides ?? { runner: job.runner, model: job.model, effort: job.effort, cwd: job.cwd }),
            ...(job.resume ? { runner: job.resume.runner, model: job.model, effort: job.effort } : {}),
          });
          const freshWorkspace = this.workspaceFor({ ...job, cwd: settings.cwd }, skill);
          if (freshWorkspace && [...this.running.values()].some((other) => other !== running && other.workspace?.key === freshWorkspace.key && (freshWorkspace.exclusive || other.workspace.exclusive))) {
            throw new Error("cloud definition: working directory changed and is occupied; run the skill again");
          }
          running.workspace = freshWorkspace;
          running.job = store.update(job.id, { runner: settings.runner, model: settings.model, effort: settings.effort, cwd: freshWorkspace?.cwd ?? settings.cwd, skill_file: skill.file });
          this.events.emit("job.updated", { job: running.job, fields: ["runner", "model", "effort", "cwd", "skill_file"] });
        }
        running.job = store.update(job.id, { ...(fresh.sha256 ?? skill.definition?.sha256 ? { definition_sha256: fresh.sha256 ?? skill.definition?.sha256 } : {}), definition_fresh: fresh.fresh });
        this.events.emit("job.updated", { job: running.job, fields: ["definition_sha256", "definition_fresh"] });
      }
    } catch (error) {
      const message = errorMessage(error);
      this.finish(job, { status: "failed", started_at: nowIso(), error: message, failure: { kind: "unknown", retryable: false, message } });
      return;
    }

    // Pre-flight: a runner that is not installed or not logged in never spawns; a fallback takes over or the job fails fast.
    // With accounts, the pool's first usable account is the one that runs (and an empty pool is the same as not ready).
    const policy = fallbackPolicy(skill, config);
    // Fleet routing reserves exactly one locally authorised seat. An ordinary fallback could run as someone else.
    if (job.pool_seat) policy.runners = [];
    const tried = new Set<RunnerName>([running.job.runner]);
    const triedAccounts = new Set<string>();
    const sessionResume = Boolean(job.resume);
    let pool: string[];
    try {
      pool = poolFor(skill, config, running.job.runner, job.account_requested);
      if (sessionResume) {
        const env = buildRunEnv({ skill, config, secrets: this.deps.secrets(), fileSecrets: this.deps.fileSecrets?.(), processEnv: this.deps.processEnv, jobVars: {} });
        const affinity = resumeAccount(job, store.get(job.resume_of ?? ""), skill, config, path.dirname(store.jobsDir), env);
        pool = affinity ? [affinity] : [];
      }
    } catch (error) {
      const message = errorMessage(error);
      this.finish(running.job, { status: "failed", started_at: nowIso(), error: message, failure: { kind: "auth", retryable: false, message } });
      return;
    }
    if (pool.length) {
      let verdict = await this.pickAccount(job.id, pool, triedAccounts, job.pool_seat ? "usage_left" : undefined);
      const alternative = !verdict.account && !sessionResume && policy.on.includes("not_ready") ? await this.firstReady(job.id, policy.runners, tried, skill) : undefined;
      // Try a ready fallback first. Only otherwise stranded work waits for a due check, then
      // goes through normal authorization, readiness and reservation again exactly once.
      if (!alternative && verdict.recovery && await verdict.recovery) verdict = await this.pickAccount(job.id, pool, triedAccounts);
      // The best account left is close to a limit (5-hour or weekly): a runner that still has usage left takes the job
      // instead, when the skill's task or fallback says so. An account a person named for this run stays.
      const roomier = verdict.account && verdict.near && !sessionResume && !job.account_requested && policy.on.includes("near_limit") ? await this.firstReady(job.id, policy.runners, tried, skill, "usage_left") : undefined;
      if (roomier) {
        const why = `${running.job.runner} is near its usage limits (${verdict.account}: ${verdict.near})`;
        logger.info("accounts near their usage limits; using the next runner", { job: job.id, skill: job.skill, runner: running.job.runner, fallback: roomier.runner, account: roomier.account, detail: why });
        tried.add(roomier.runner);
        if (roomier.account) {
          triedAccounts.add(roomier.account);
          this.accountOf.set(job.id, roomier.account);
        } else this.accountOf.delete(job.id);
        running.job = store.update(job.id, { runner: roomier.runner, ...modelFor(roomier, policy, skill), ...(roomier.effort ? { effort: roomier.effort } : {}), account: roomier.account, runner_requested: running.job.runner, runner_reason: `fallback: ${why}` });
        this.events.emit("job.updated", { job: running.job, fields: ["runner", "model", "effort", "account", "runner_requested", "runner_reason"] });
      } else if (verdict.account) {
        triedAccounts.add(verdict.account);
        if (verdict.skipped.length) logger.info("account pool: skipped accounts", { job: job.id, account: verdict.account, skipped: verdict.skipped });
        running.job = store.update(job.id, { account: verdict.account, ...(verdict.skipped.length ? { runner_reason: `account ${verdict.account}; skipped ${verdict.skipped.join("; ")}` } : {}) });
        this.events.emit("job.updated", { job: running.job, fields: ["account", ...(verdict.skipped.length ? (["runner_reason"] as const) : [])] });
      } else {
        const why = `no usable ${running.job.runner} account (${verdict.skipped.join("; ") || "empty pool"})`;
        if (!alternative) {
          const limited = verdict.skipped.length > 0 && verdict.skipped.every((line) => line.includes("usage limit until"));
          this.finish(running.job, { status: "failed", started_at: nowIso(), error: why, failure: verdict.allBilling ? { kind: "billing", code: "billing_lapsed", retryable: false, message: why } : { kind: limited ? "usage_limit" : verdict.readiness && !verdict.readiness.found ? "not_found" : "auth", retryable: false, message: why } });
          return;
        }
        logger.warn("no usable account; using the fallback", { job: job.id, skill: job.skill, runner: running.job.runner, fallback: alternative.runner, account: alternative.account, detail: why });
        tried.add(alternative.runner);
        if (alternative.account) triedAccounts.add(alternative.account);
        running.job = store.update(job.id, { runner: alternative.runner, ...modelFor(alternative, policy, skill), ...(alternative.effort ? { effort: alternative.effort } : {}), ...(alternative.account ? { account: alternative.account } : {}), runner_requested: running.job.runner, runner_reason: `fallback: ${why}` });
        this.events.emit("job.updated", { job: running.job, fields: ["runner", "model", "effort", "account", "runner_requested", "runner_reason"] });
      }
    } else if (this.deps.readiness && running.job.runner !== "shell") {
      let readiness: RunnerReadiness | undefined;
      try {
        readiness = await this.deps.readiness.get(running.job.runner, { claudeConfigDir: claudeConfigDir(skill) });
      } catch (error) {
        logger.warn("readiness check failed; running anyway", { job: job.id, runner: running.job.runner, error: errorMessage(error) });
      }
      if (readiness && !readiness.ready) {
        const alternative = !sessionResume && policy.on.includes("not_ready") ? await this.firstReady(job.id, policy.runners, tried, skill) : undefined;
        if (!alternative) {
          this.finish(running.job, { status: "failed", started_at: nowIso(), error: `${running.job.runner} is not ready: ${readiness.detail}${readiness.hint ? ` (${readiness.hint})` : ""}`, failure: { kind: readiness.found ? "auth" : "not_found", retryable: false, message: readiness.detail } });
          return;
        }
        logger.warn("runner not ready; using the fallback", { job: job.id, skill: job.skill, runner: running.job.runner, fallback: alternative.runner, detail: readiness.detail });
        tried.add(alternative.runner);
        if (alternative.account) triedAccounts.add(alternative.account);
        running.job = store.update(job.id, { runner: alternative.runner, ...modelFor(alternative, policy, skill), ...(alternative.effort ? { effort: alternative.effort } : {}), ...(alternative.account ? { account: alternative.account } : {}), runner_requested: running.job.runner, runner_reason: `fallback: ${running.job.runner} ${readiness.detail}` });
        this.events.emit("job.updated", { job: running.job, fields: ["runner", "model", "effort", "account", "runner_requested", "runner_reason"] });
      }
    }

    const retry = skill.config.retry;
    const retryOn: FailureKind[] = retry?.on ?? ["rate_limit", "crash"];
    let retriesLeft = retry?.attempts ?? 0;
    const attempts: JobAttempt[] = [];
    while (true) {
      await this.roomForAgent(running);
      if (running.cancelled || this.stopping) {
        this.finish(running.job, { status: this.stopping ? "interrupted" : "cancelled", error: "stopped before the runner started", ...(attempts.length ? { attempts: [...attempts] } : {}) });
        return;
      }
      const attempt = await this.attempt(running, skill, attempts.length);
      this.recordAccount(running.job, attempt);
      const kind = attempt.failure?.kind;
      if (kind && (attempt.status === "failed" || attempt.status === "timed_out") && !attempt.producedOutput && !running.cancelled && !this.stopping) {
        const account = running.job.account ? getAccount(config, path.dirname(store.jobsDir), running.job.account) : undefined;
        if (kind === "auth") this.deps.readiness?.invalidate(running.job.runner, account ? { account } : { claudeConfigDir: claudeConfigDir(skill) });
        // An account problem is the account's, not the skill's: the pool's next account tries first (same runner, same prompt).
        const accountPool = !sessionResume && running.job.account && config.account_policy.failover && (kind === "auth" || kind === "billing" || kind === "usage_limit") ? poolFor(skill, config, running.job.runner, job.account_requested) : [];
        const backup = accountPool.length > 1 ? await this.pickAccount(job.id, accountPool, triedAccounts) : undefined;
        let nextAccount = backup?.account;
        const sameRunner = !nextAccount && kind !== "billing" && retriesLeft > 0 && retryOn.includes(kind);
        const alternative = !sessionResume && !nextAccount && !sameRunner && (policy.on as string[]).includes(kind === "billing" ? "usage_limit" : kind) ? await this.firstReady(job.id, policy.runners, tried, skill) : undefined;
        if (!alternative && !sameRunner && backup?.recovery && await backup.recovery) nextAccount = (await this.pickAccount(job.id, accountPool, triedAccounts)).account;
        if (nextAccount || sameRunner || alternative) {
          attempts.push({ runner: running.job.runner, ...(running.job.account ? { account: running.job.account } : {}), started_at: attempt.startedAt, finished_at: nowIso(), status: attempt.status, ...(attempt.error ? { error: attempt.error } : {}), failure: attempt.failure });
          const fields: (keyof JobRecord)[] = ["attempts"];
          const patch: Partial<JobRecord> = { attempts: [...attempts] };
          if (nextAccount) {
            triedAccounts.add(nextAccount);
            patch.account = nextAccount;
            patch.runner_reason = `account ${running.job.account} failed (${kind}); now ${nextAccount}`;
            fields.push("account", "runner_reason");
          }
          if (alternative) {
            tried.add(alternative.runner);
            patch.runner = alternative.runner;
            Object.assign(patch, modelFor(alternative, policy, skill));
            if (alternative.effort) patch.effort = alternative.effort;
            patch.account = alternative.account;
            if (alternative.account) triedAccounts.add(alternative.account);
            patch.runner_requested = running.job.runner_requested ?? running.job.runner;
            patch.runner_reason = `fallback: ${running.job.runner} failed (${kind})`;
            fields.push("runner", "model", "effort", "account", "runner_requested", "runner_reason");
          }
          running.job = store.update(job.id, patch);
          this.events.emit("job.updated", { job: running.job, fields });
          logger.warn(nextAccount ? "run failed; trying the pool's next account" : alternative ? "run failed; trying the fallback runner" : "run failed; retrying", { job: job.id, skill: job.skill, kind, runner: running.job.runner, account: running.job.account, attempt: attempts.length + 1 });
          if (sameRunner) {
            retriesLeft--;
            const backoffMs = (retry?.backoff_seconds ?? 30) * 1000;
            if (backoffMs > 0) await this.backoff(running, backoffMs);
            if (running.cancelled || this.stopping) {
              this.finish(running.job, { status: this.stopping ? "interrupted" : "cancelled", error: this.stopping ? "server shut down while the job was waiting to retry" : "cancelled", attempts: [...attempts] });
              return;
            }
          }
          continue;
        }
      }
      this.finish(running.job, { ...attempt.patch, ...(attempts.length ? { attempts: [...attempts] } : {}) });
      return;
    }
  }

  /** True once the Codex wrapper is back, or the job was cancelled or the queue stopped (the next attempt reports which). */
  private async meterReturns(running: Running): Promise<boolean> {
    const installed = this.deps.meterInstalled ?? meterInstalled;
    const until = Date.now() + (this.deps.meterWaitMs ?? METER_WAIT_MS);
    while (Date.now() < until) {
      if (running.cancelled || this.stopping || installed()) return true;
      await new Promise((r) => setTimeout(r, Math.min(250, Math.max(1, until - Date.now()))));
    }
    return false;
  }

  /** One run of the job's runner: spawn, stream, wait, parse. Does not finish the job. */
  private async attempt(running: Running, skill: Skill, index: number, waited = false): Promise<AttemptResult> {
    const { store, config, logger } = this.deps;
    const job = running.project ? { ...running.job, project_commit: running.project.commit } : running.job;
    const startedAt = nowIso();
    running.timedOut = false;
    const fail = (error: string, failure?: JobFailure): AttemptResult => ({ status: "failed", patch: { status: "failed", started_at: job.started_at ?? startedAt, error, ...(failure ? { failure } : {}) }, failure, error, producedOutput: false, startedAt });

    let prepared: ReturnType<typeof prepareRun>;
    try {
      await (this.deps.diskCheck ?? assertJobDisk)(store.jobsDir, running.workspace?.cwd ?? job.cwd ?? process.cwd(), job.runner);
      if (config.resource_tracing === "directory" && running.workspace) {
        running.trace ??= new JobTrace();
        await running.trace.beginDirectory(running.workspace.cwd, config.resource_worktrees);
      }
      const project = job.project ?? (skill.source.type === "project" ? projectName(skill.source.dir, path.dirname(store.jobsDir)) : undefined);
      const fileSecrets = this.deps.fileSecrets?.();
      const research = await researchContext(config.cloud, job.runner, fileSecrets, this.deps.processEnv ?? process.env, project);
      if (running.cancelled || this.stopping) {
        const status = this.stopping ? "interrupted" : "cancelled";
        return { status, patch: { status, error: "Stopped before the runner started" }, producedOutput: false, startedAt };
      }
      // Recheck after async preparation and retry backoff. Another job may have quarantined this account.
      if (job.account && billingLapsed(this.accountStates.get(job.account))) {
        const message = `${job.account}: ${BILLING_DETAIL}`;
        return fail(message, { kind: "billing", code: "billing_lapsed", retryable: false, message });
      }
      if (running.project) assertProjectCommit(running.project.dir, running.project.commit);
      if (job.pool_seat) {
        const project = job.project && resolveProject(this.deps.registry, job.project, path.dirname(store.jobsDir));
        if (!project || project.name !== job.project || !job.account || job.account !== job.account_requested ||
            !poolAllowed(config, project.name, job.runner, job.account, job.pool_seat) ||
            realpathSync(project.dir) !== running.workspace?.cwd) {
          return fail("The pooled account or project is no longer authorised on this machine.");
        }
        const state = this.accountStates.get(job.account);
        if (isLimited(state) || nearLimitWindows(state, config.account_policy.usage_avoid_percent)) {
          return fail("The reserved account reached its usage threshold.", { kind: "usage_limit", retryable: false });
        }
      }
      prepared = prepareRun({ skill, config, research, secrets: this.deps.secrets(), fileSecrets, store, job, event: store.readEvent(job.id), cwd: running.workspace?.cwd ?? job.cwd, processEnv: this.deps.processEnv });
    } catch (error) {
      // A refusal before spawn (disk preflight, project commit, run preparation) still names a failure kind, so the
      // cloud's jobs.failure is never null for a failed job. "unknown" is not in any default retry or fallback list.
      const message = errorMessage(error);
      return fail(message, { kind: "unknown", retryable: false, message });
    }

    const { runner, ctx, invocation } = prepared;
    try {
      if (!meterCodex(runner.name, store.pathsFor(job.id).dir, invocation.env, config.runners.codex.daily_budget, this.deps.meterInstalled)) {
        return fail(budgetError, { kind: "budget", retryable: false, message: budgetError });
      }
    } catch (error) {
      // npm removes the package while it installs an update, for minutes on a busy host. Nothing has run yet: wait for
      // it, then prepare again, so the checks above (account, project, disk, cancellation) are fresh.
      if (error instanceof MeterMissingError && !waited) {
        logger.warn("waiting for the skillhook package; an update may be installing", { job: job.id, skill: job.skill });
        if (await this.meterReturns(running)) return this.attempt(running, skill, index, true);
      }
      const message = errorMessage(error);
      return fail(message, { kind: "budget", retryable: false, message });
    }
    const paths = store.pathsFor(job.id);
    running.job = store.update(job.id, {
      status: "running",
      project_commit: job.project_commit,
      started_at: job.started_at ?? startedAt,
      cwd: invocation.cwd,
      command: [invocation.command, ...invocation.args],
      model: ctx.model,
      effort: ctx.effort,
    });
    logger.info(index ? "job attempt started" : "job started", { job: job.id, skill: job.skill, runner: runner.name, model: ctx.model, cwd: invocation.cwd, timeout_s: ctx.timeoutSeconds, project_commit: job.project_commit, attempt: index + 1 });
    if (!index) this.events.emit("job.started", { job: running.job });

    let child: ChildProcess;
    try {
      child = spawn(invocation.command, invocation.args, { cwd: invocation.cwd, env: invocation.env, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
    } catch (error) {
      return fail(`failed to start ${invocation.command}: ${errorMessage(error)}`, { kind: "not_found", retryable: false, message: errorMessage(error) });
    }
    running.child = child;
    lowerJobPriority(child.pid, (error) => logger.warn("could not lower the job's priority", { job: job.id, error }));

    const state: StreamState = {};
    let stdout = "";
    let stderr = "";
    let lineBuffer = "";
    const outFile = createWriteStream(paths.stdout, { mode: 0o600, flags: index ? "a" : "w" });
    const errFile = createWriteStream(paths.stderr, { mode: 0o600, flags: index ? "a" : "w" });
    // These handlers run outside any try: a disk error (ENOSPC) thrown or emitted here used to reach the daemon's
    // uncaught-exception handler and restart the server, interrupting every running job. Log it and keep the job going.
    for (const [name, file] of [["stdout", outFile], ["stderr", errFile]] as const) {
      file.on("error", (error) => logger.warn("could not write job output", { job: job.id, file: name, error: errorMessage(error) }));
    }
    const recordInHandler = (patch: Partial<JobRecord>, fields: (keyof JobRecord)[]) => {
      try {
        running.job = store.update(job.id, patch);
      } catch (error) {
        running.job = { ...running.job, ...patch };
        logger.warn("could not record job state", { job: job.id, fields, error: errorMessage(error) });
      }
      this.events.emit("job.updated", { job: running.job, fields });
    };
    if (job.project_commit) errFile.write(`Skillhook project commit: ${job.project_commit}\n`);
    if (index) {
      outFile.write(`\n--- attempt ${index + 1} (${runner.name}) ---\n`);
      errFile.write(`\n--- attempt ${index + 1} (${runner.name}) ---\n`);
    }

    let seenRateLimits: StreamState["rateLimits"];
    const feedLine = (line: string) => {
      if (!runner.onLine) return;
      try {
        runner.onLine(line, state);
      } catch {
        /* ignore parser errors */
      }
      if (state.rateLimits && state.rateLimits !== seenRateLimits) {
        seenRateLimits = state.rateLimits;
        this.noteUsage(running.job, state.rateLimits);
      }
      if (state.sessionId && running.job.session_id !== state.sessionId) {
        recordInHandler({ session_id: state.sessionId, resume_command: runner.resumeCommand?.(state.sessionId, invocation.cwd, invocation.env) }, ["session_id", "resume_command"]);
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      outFile.write(chunk);
      stdout = tail(stdout + text, STDOUT_KEEP);
      lineBuffer += text;
      let newline = lineBuffer.indexOf("\n");
      while (newline >= 0) {
        feedLine(lineBuffer.slice(0, newline));
        lineBuffer = lineBuffer.slice(newline + 1);
        newline = lineBuffer.indexOf("\n");
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      errFile.write(chunk);
      stderr = tail(stderr + chunk.toString("utf8"), 1024 * 1024);
    });

    // The timeout clock: it stops while the agent waits for a person (a question in progress.jsonl) and restarts with
    // the remaining time on the answer, or by itself once the question's wait_until (plus a little slack) has passed.
    let remainingMs = ctx.timeoutSeconds * 1000;
    let armedAt = 0;
    let timer: NodeJS.Timeout | undefined;
    let waitGuard: NodeJS.Timeout | undefined;
    const fire = () => {
      timer = undefined;
      running.timedOut = true;
      logger.warn("job timed out; terminating", { job: job.id, timeout_s: ctx.timeoutSeconds });
      killTree(child, "SIGTERM");
      setTimeout(() => killTree(child, "SIGKILL"), KILL_GRACE_MS).unref();
    };
    const arm = () => {
      if (timer || running.timedOut) return;
      if (remainingMs <= 0) return fire();
      armedAt = Date.now();
      timer = setTimeout(fire, remainingMs);
    };
    const disarm = () => {
      if (!timer) return;
      clearTimeout(timer);
      timer = undefined;
      remainingMs = Math.max(0, remainingMs - (Date.now() - armedAt));
    };
    running.clock = {
      pause(waitUntil) {
        disarm();
        if (waitGuard) clearTimeout(waitGuard);
        const until = waitUntil ? Date.parse(waitUntil) : Number.NaN;
        waitGuard = setTimeout(arm, (Number.isFinite(until) ? Math.max(0, until - Date.now()) : 0) + WAIT_GRACE_MS);
        waitGuard.unref();
      },
      resume() {
        if (waitGuard) clearTimeout(waitGuard);
        waitGuard = undefined;
        arm();
      },
    };
    arm();

    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>((resolve) => {
      child.once("error", (error) => resolve({ code: null, signal: null, error }));
      child.once("spawn", () => {
        recordInHandler({ pid: child.pid }, ["pid"]);
        if (child.pid && config.resource_tracing !== "off" && (process.platform === "darwin" || process.platform === "linux") && !this.stopping) {
          running.trace ??= new JobTrace();
          this.resources.watch(running.trace, child.pid, (resources) => recordInHandler({ resources }, ["resources"]));
        }
        if (child.stdin) {
          child.stdin.on("error", () => {
            /* the process may exit before reading stdin */
          });
          child.stdin.end(invocation.stdin ?? "");
        }
      });
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    disarm();
    if (waitGuard) clearTimeout(waitGuard);
    running.clock = undefined;
    running.child = undefined;
    if (running.trace) {
      this.resources.unwatch(running.trace);
      await running.trace.endDirectory();
    }
    if (lineBuffer) feedLine(lineBuffer);
    await Promise.all([outFile, errFile].map((file) => new Promise((r) => (file.destroyed ? r(undefined) : file.end(r)))));
    this.readProgress(running); // the last progress lines, before the record is final

    if (exit.error) return fail(`failed to start ${invocation.command}: ${exit.error.message}`, { kind: "not_found", retryable: false, message: exit.error.message });

    let outcome: RunnerOutcome;
    try {
      outcome = runner.parse({ stdout, stderr, exitCode: exit.code, signal: exit.signal, state }, ctx);
    } catch (error) {
      outcome = { ok: false, error: `failed to parse runner output: ${errorMessage(error)}` };
    }
    const status: JobStatus = running.timedOut ? "timed_out" : running.cancelled ? (this.stopping ? "interrupted" : "cancelled") : outcome.ok ? "succeeded" : "failed";
    const reported = Boolean(state.resultEvent) || Boolean(state.failed);
    // The last output of a run that was killed is whatever it happened to be writing: it explains nothing.
    const stoppedBy = status === "failed" ? outsideStopSignal({ runner: runner.name, exitCode: exit.code, signal: exit.signal, reported }) : undefined;
    const error =
      stoppedBy ? `${runner.name} was stopped by ${stoppedBy} from outside skillhook` : status === "timed_out" ? `timed out after ${ctx.timeoutSeconds}s` : status === "cancelled" ? "cancelled" : status === "interrupted" ? "server shut down while the job was running" : outcome.error;
    const failure = status === "failed" || status === "timed_out" ? classifyFailure({ status, error, exitCode: exit.code, signal: exit.signal, resultEvent: state.resultEvent, stderr: stoppedBy ? undefined : lastLines(stderr, 5), reported }) : undefined;
    const sessionId = outcome.sessionId ?? state.sessionId ?? running.job.session_id;
    // A structured answer becomes response.json too, so the artifact exists whichever way the agent reported.
    if (outcome.structuredOutput !== undefined && !existsSync(paths.response)) {
      try {
        writeJsonFile(paths.response, outcome.structuredOutput);
      } catch (error) {
        logger.warn("could not write response.json", { job: job.id, error: errorMessage(error) });
      }
    }
    const response = resolveJobResponse({ jobDir: paths.dir, structured: outcome.structuredOutput, ok: outcome.ok, result: outcome.result });
    // A run that ends with its question unanswered and nothing reported is waiting for that answer: a person can give it later.
    const questionPending = running.job.question !== undefined && !running.job.question.answered_at && !running.job.answer;
    const outcomeOverride = status === "succeeded" && !response && questionPending ? ("needs_human" as const) : undefined;
    return {
      status,
      failure,
      error,
      producedOutput: Boolean(state.producedOutput || state.lastMessage),
      startedAt,
      ...(state.rateLimits ? { rateLimits: state.rateLimits } : {}),
      patch: {
        ...(outcomeOverride ? { outcome: outcomeOverride } : {}),
        status,
        exit_code: exit.code,
        signal: exit.signal,
        session_id: sessionId,
        resume_command: sessionId ? runner.resumeCommand?.(sessionId, invocation.cwd, invocation.env) : undefined,
        cost_usd: outcome.costUsd,
        usage: withNestedCodex(paths.dir, outcome.usage),
        num_turns: outcome.numTurns,
        result: outcome.result,
        error,
        response,
        // A title in the response (structured output, response.json) names the job like one reported with progress.
        ...(response?.title ? { title: response.title } : {}),
        ...(failure ? { failure } : {}),
      },
    };
  }
}

export function killTree(child: ChildProcess | undefined, signal: NodeJS.Signals): void {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform !== "win32") process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      /* already gone */
    }
  }
}
