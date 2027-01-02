// The cloud link: one outbound sync loop from `skillhook serve` to Skillhook Cloud. Events from the bus are redacted
// and spooled to the outbox; each sync uploads what is pending, receives commands and hosted-ingress deliveries, runs
// them, and reports back next time. Nothing runs unless `cloud.enabled` is true, a token is in `.env` and
// `SKILLHOOK_NO_CLOUD` is not set; the loop re-reads those every iteration, so `skillhook cloud connect` and
// `disconnect` take effect within seconds. See docs/cloud.md and docs/cloud-protocol.md.
import { createHash, randomInt, randomUUID } from "node:crypto";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { safeEqual } from "../auth.js";
import { AccountStateStore, billingLapsed, listAccounts } from "../accounts.js";
import type { Config } from "../config.js";
import { readDeliveryBody, type DeliveryLog } from "../delivery-log.js";
import { upsertEnvVar, type Secrets } from "../env.js";
import type { EventMap, Events, EventType, SkillhookEvent } from "../events.js";
import { claudeLoginFallback, type HealthCache } from "../health.js";
import { isTerminal, isWaitingForHuman, type JobRecord, type JobStore } from "../jobs.js";
import type { Logger } from "../logger.js";
import type { Paths } from "../paths.js";
import type { ReadinessCache } from "../readiness.js";
import type { SkillRegistry } from "../registry.js";
import type { ScheduleStatus } from "../scheduler.js";
import { publicJob, type ServerState } from "../server.js";
import { errorMessage, nowIso } from "../util.js";
import { CommandError, createCommandDispatcher, type CommandDeps, type CommandDispatcher, type CommandHandler } from "./commands.js";
import { CLOUD_TOKEN_ENV, cloudDisabledByEnv, isSecureCloudUrl, resolveCloudUrl, type CloudPolicy } from "./config.js";
import { CloudHttpError, cloudRequest, transportFailure } from "./http.js";
import { IngressIO, IngressThread } from "./ingress-io.js";
import type { ManagedSkills } from "./managed.js";
import { CommandLedger, Outbox } from "./outbox.js";
import { machineInfo } from "./pair.js";
import { LIMITS, PROTOCOL_VERSION, SyncResponseSchema, type CloudEventType, type CommandType, type EventEnvelope, type Hints, type LinkReason, type LinkState, type LinkStatus, type SyncRequest, type SyncResponse } from "./protocol.js";
import { accountStateForUpload, capText, configForUpload, readinessForUpload, redactUpload, scrubSecrets, scrubValues } from "./redact.js";
import { INGRESS_HEADER, SOCKET_HEADER, WorkSocket } from "./socket.js";
import { threadedDriver } from "./socket-driver.js";
import { buildSnapshot } from "./snapshot.js";
import type { CapacitySnapshot } from "../capacity.js";
import { syncWork } from "../sync-work.js";

export interface CloudLinkDeps {
  paths: Paths;
  /** The live config (`ConfigRef.current`); `cloud.*` is read on every iteration. */
  config: Config;
  secrets: () => Secrets;
  fileSecrets: () => Secrets;
  events: Events;
  logger: Logger;
  registry: SkillRegistry;
  store: JobStore;
  deliveryLog?: DeliveryLog;
  schedules?: () => ScheduleStatus[];
  health?: HealthCache;
  readiness?: ReadinessCache;
  serverState: () => ServerState | undefined;
  /** The local server's base URL for hosted-ingress deliveries. */
  localBaseUrl: () => string | undefined;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  /** Control command handlers (skill.run, job.answer, config.patch, …), when this version provides them. */
  control?: Partial<Record<CommandType, CommandHandler>>;
  /** Cloud-managed skills: reconciled with the cloud's assignments on connect and at every snapshot, reported in the snapshot. */
  managed?: ManagedSkills;
  /** The queue's numbers for the status line. */
  reportWaiting?: () => void;
  queueReport?: () => ReturnType<import("../queue.js").JobQueue["queueReport"]>;
  queueStats?: () => { running: number; queued: number; capacity?: CapacitySnapshot };
  runningJobs?: () => string[];
  /** Compiled daemon has isolated network and admission workers. */
  threadedWebhooks?: boolean;
  /** For tests: shorter waits. */
  timing?: Partial<LinkTiming>;
}

export interface LinkTiming {
  disabledPollMs: number;
  syncTimeoutMs: number;
  backoffMinMs: number;
  backoffMaxMs: number;
  revokedRetryMs: number;
  upgradeRetryMs: number;
  stopSyncTimeoutMs: number;
  /** The shortest gap between two health reports sent early because a login changed (a burst of fallbacks sends one). */
  healthSoonMs: number;
}

/** A single event larger than this is replaced by a note (it would never fit a request). */
const MAX_EVENT_BYTES = 1024 * 1024;
const PROGRESS_COALESCE_MS = 5_000;
/** Watched output is read this often, at most this much per job and tick. */
const WATCH_TICK_MS = 2_000;
const WATCH_CHUNK_BYTES = 64 * 1024;
/** Transient `job.output` events waiting for the next sync; the oldest go first when a cloud is slow. */
const MAX_TRANSIENT = 100;
/** A deferred action (a restart) runs even if the cloud never confirms it has the result. */
const AFTER_ACK_FALLBACK_MS = 15_000;

/** How many bytes of `buf` end on a complete UTF-8 character. */
function utf8SafeLength(buf: Buffer): number {
  let end = buf.length;
  for (let back = 1; back <= Math.min(3, buf.length); back++) {
    const byte = buf[buf.length - back] as number;
    if ((byte & 0xc0) === 0x80) continue; // continuation byte: keep looking for the lead byte
    const needed = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    if (needed > back) end = buf.length - back;
    break;
  }
  return end;
}

const DEFAULT_TIMING: LinkTiming = { disabledPollMs: 5_000, syncTimeoutMs: 35_000, backoffMinMs: 1_000, backoffMaxMs: 60_000, revokedRetryMs: 300_000, upgradeRetryMs: 600_000, stopSyncTimeoutMs: 3_000, healthSoonMs: 60_000 };

export interface LinkStatusView extends LinkStatus {
  enabled: boolean;
  url: string;
  machine_id: string | null;
  last_sync_at: string | null;
  last_error: string | null;
  queue?: ReturnType<import("../queue.js").JobQueue["queueReport"]>;
  retry_at?: string;
  failure_stage?: string;
  connected_since: string | null;
  syncs: number;
  transport?: "websocket" | "https";
  independent_ingress?: boolean;
  webhook_workers?: boolean;
  ingress_urls: Record<string, string>;
  events_seq: number;
}

/** Commands after which the snapshot differs (skills, whether their secrets are set, the configuration, a paused schedule): one goes at once. */
const RESNAPSHOT: ReadonlySet<string> = new Set(["runners.get", "accounts.get", "skill.put", "skill.delete", "skills.sync", "skill.adopt", "config.patch", "secret.generate", "secret.set", "schedule.pause", "schedule.resume"]);

/** Event types that travel; `server.*` stays local. */
const UPLOADED: Set<string> = new Set(["delivery.received", "job.queued", "job.started", "job.updated", "job.finished", "job.cancelled", "job.progress", "job.waiting_human", "job.answered", "schedule.registered", "schedule.fired", "schedule.skipped", "skill.changed", "skills.synced", "config.changed", "health.changed", "runners.changed", "account.changed", "account.updated"]);

/**
 * A job fell back from Claude Code because its login failed, or a runner or account became usable or unusable: the
 * cloud raises (or resolves) its alert from the health report, so that report should not wait for the next interval.
 */
function loginNews(event: SkillhookEvent): boolean {
  if (event.type === "job.updated") {
    const { job, fields } = event.data as EventMap["job.updated"];
    return fields.includes("runner_reason") && claudeLoginFallback(job);
  }
  if (event.type === "account.updated") {
    const { reason } = event.data as EventMap["account.updated"];
    return reason === "billing_lapsed" || reason === "recovered";
  }
  if (event.type === "runners.changed" || event.type === "account.changed") {
    const { readiness, previous } = event.data as EventMap["runners.changed" | "account.changed"];
    return previous !== undefined && previous.ready !== readiness.ready;
  }
  return false;
}

export class CloudLink {
  private state: LinkState = "disabled";
  private reason?: LinkReason;
  private running = false;
  private readonly outbox: Outbox;
  private readonly commandLedger: CommandLedger;
  private readonly ingress: IngressIO | IngressThread;
  private readonly dispatcher: CommandDispatcher;
  private readonly timing: LinkTiming;
  private unsubscribe?: () => void;
  private wakeUp?: () => void;
  private inflight?: AbortController;
  private failures = 0;
  private previousDropped = 0;
  private lastFailure?: string;
  private stableSince = 0;
  private retryAt = 0;
  private failureStage?: string;
  private maxBatch: number = LIMITS.max_events_per_sync;
  /** The events of the request in flight, to know which one to give up on when even one alone is too large. */
  private lastBatch: number[] = [];
  /** Commands received in the last response, acknowledged in the next request. */
  private receivedCommands: string[] = [];
  /** Per job, the last `job.progress` uploaded, to send at most one progress line per job every few seconds. */
  private readonly progressSent = new Map<string, { at: number; state: string }>();
  /** Actions waiting for the cloud to acknowledge a command's result. */
  private readonly afterAcks = new Map<string, { fn: () => void; timer: NodeJS.Timeout }>();
  /** Jobs whose output streams to the cloud (`job.watch`). */
  private readonly watches = new Map<string, { stream: "stdout" | "stderr"; offset: number; until: number }>();
  private watchTimer?: NodeJS.Timeout;
  private transient: EventEnvelope[] = [];
  private hints: Hints = {};
  private lastSnapshotAt = 0;
  private lastHealthAt = 0;
  /** A login stopped (or started) working: send a fresh health report at the next sync, not at the next interval. */
  private healthDue = false;
  private lastSyncAt: string | null = null;
  private lastError: string | null = null;
  private connectedSince: string | null = null;
  private syncs = 0;
  private readonly socket: WorkSocket;
  private ingressTail = Promise.resolve();
  private socketCurrent?: () => boolean;
  private heartbeatAt = 0;
  private refreshSocket = false;
  private needsStartEvent = true;
  /** Jobs `skillhook run` started in its own process, not finished when last read, and how far new ones were looked for. */
  private readonly cliJobs = new Set<string>();
  private cliJobsSeenTo = nowIso();
  private loopDone?: Promise<void>;

  constructor(private readonly deps: CloudLinkDeps) {
    this.socket = new WorkSocket(deps.threadedWebhooks ? threadedDriver : undefined);
    this.timing = { ...DEFAULT_TIMING, ...deps.timing };
    this.outbox = new Outbox(deps.paths.jobsDir, () => ({ maxEvents: deps.config.cloud.outbox_max_events }));
    this.commandLedger = new CommandLedger(deps.paths.jobsDir);
    const receiptFailed = () => { this.socket.fail(); this.wake(); };
    this.ingress = deps.threadedWebhooks ? new IngressThread(deps.paths.jobsDir, receiptFailed)
      : new IngressIO(deps.paths.jobsDir, deps.logger, receiptFailed, deps.fetchImpl);
    const commandDeps: CommandDeps = {
      paths: deps.paths,
      config: deps.config,
      secrets: deps.secrets,
      fileSecrets: deps.fileSecrets,
      registry: deps.registry,
      store: deps.store,
      deliveryLog: deps.deliveryLog,
      schedules: deps.schedules,
      health: deps.health,
      readiness: deps.readiness,
      events: deps.events,
      serverState: deps.serverState,
      logger: deps.logger,
      policy: () => this.policy(),
      ledger: this.commandLedger,
      snapshot: () => this.snapshot(),
      uploadPayloads: () => this.uploadPayloads(),
      uploadArtifacts: () => this.uploadArtifacts(),
      uploadDefinitions: () => this.deps.config.cloud.upload_definitions,
      control: deps.control,
      afterAck: (commandId, fn) => this.afterAck(commandId, fn),
      upload: (jobId, name, data) => this.upload(jobId, name, data),
      watch: { start: (jobId, stream, ttlSeconds) => this.watchStart(jobId, stream, ttlSeconds), stop: (jobId) => this.watchStop(jobId) },
    };
    this.dispatcher = createCommandDispatcher(commandDeps);
  }

  // ---- what the rest of the server may ask

  status(): LinkStatusView {
    const cloud = this.deps.config.cloud;
    return {
      state: this.state,
      ...(this.reason ? { reason: this.reason } : {}),
      mode: cloud.mode,
      outbox_depth: this.outbox.depth(),
      dropped_total: this.outbox.droppedTotal(),
      watched_jobs: this.watches.size,
      enabled: cloud.enabled && !cloudDisabledByEnv(this.env()),
      url: resolveCloudUrl(this.env(), cloud),
      machine_id: cloud.machine_id ?? null,
      last_sync_at: this.lastSyncAt,
      last_error: this.lastError,
      queue: this.deps.queueReport?.(),
      ...(this.retryAt > Date.now() ? { retry_at: new Date(this.retryAt).toISOString() } : {}),
      ...(this.failureStage ? { failure_stage: this.failureStage } : {}),
      connected_since: this.connectedSince,
      syncs: this.syncs,
      independent_ingress: this.socket.independentIngress,
      webhook_workers: !!this.deps.threadedWebhooks,
      ...(this.state === "connected" || this.state === "degraded" ? { transport: this.socket.connected ? "websocket" as const : "https" as const } : {}),
      ingress_urls: this.hints.ingress_urls ?? {},
      events_seq: this.outbox.seq(),
    };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.unsubscribe = this.deps.events.onAny((event) => {
      // A config change may have enabled, disabled or re-pointed the link: look again now rather than at the next tick.
      if (event.type === "config.changed") {
        if (this.socket.active && !this.socketCurrent?.()) this.socket.close();
        this.retryAt = 0;
        this.wake();
      }
      if (loginNews(event)) {
        this.healthDue = true;
        this.wake();
      }
      this.spool(event);
    });
    this.loopDone = this.loop().catch((error: unknown) => this.deps.logger.error("cloud link loop ended", { error: errorMessage(error) }, error)).finally(() => this.socket.close());
  }

  /** Stops the loop; when connected, one last sync carries `link.stopped` and whatever is pending (bounded by `stopSyncTimeoutMs`). */
  async stop(reason = "shutdown"): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.socket.close();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.watchTimer = undefined;
    this.watches.clear();
    this.wake();
    this.inflight?.abort();
    // A command still running (a deep health probe) must not hold up a shutdown for long.
    await Promise.race([this.loopDone, new Promise((resolve) => setTimeout(resolve, 5_000).unref())]);
    if (this.state === "connected" || this.state === "degraded") {
      const machineId = this.deps.config.cloud.machine_id;
      if (machineId) this.outbox.append(machineId, "link.stopped", { reason, at: nowIso() });
      try {
        await this.sync({ wait: false, timeoutMs: this.timing.stopSyncTimeoutMs });
      } catch {
        /* best effort */
      }
    }
    if (this.ingress instanceof IngressThread) this.ingress.close();
    this.setState("disconnected");
  }

  /** Ends the current sleep or idle long-poll: something new is pending. */
  wake(): void {
    // A queued event may shorten idle sleep, never server-directed retry or failure backoff.
    if (this.running && Date.now() < this.retryAt) return;
    this.wakeUp?.();
    if (this.inflight && this.inflightIdle) this.inflight.abort();
  }

  // ---- internals

  private inflightIdle = false;

  private afterAck(commandId: string, fn: () => void): void {
    const timer = setTimeout(() => this.runAfterAck(commandId), AFTER_ACK_FALLBACK_MS);
    timer.unref();
    this.afterAcks.set(commandId, { fn, timer });
  }

  private runAfterAck(commandId: string): void {
    const entry = this.afterAcks.get(commandId);
    if (!entry) return;
    this.afterAcks.delete(commandId);
    clearTimeout(entry.timer);
    try {
      entry.fn();
    } catch (error) {
      this.deps.logger.error("deferred cloud command action failed", { command: commandId, error: errorMessage(error) }, error);
    }
  }

  /** `PUT /api/agent/artifacts/<job>/<name>` in chunks with `Content-Range` and the whole file's sha256 on each. */
  private async upload(jobId: string, name: string, data: Buffer): Promise<{ bytes: number; sha256: string; chunks: number }> {
    const token = this.deps.secrets()[CLOUD_TOKEN_ENV];
    if (!token) throw new CommandError("unavailable", "not connected to the cloud");
    const url = resolveCloudUrl(this.env(), this.deps.config.cloud);
    const sha256 = createHash("sha256").update(data).digest("hex");
    let chunks = 0;
    try {
      for (let start = 0; start < data.length; start += LIMITS.artifact_chunk_bytes) {
        const end = Math.min(data.length, start + LIMITS.artifact_chunk_bytes);
        await cloudRequest(url, `/api/agent/artifacts/${encodeURIComponent(jobId)}/${encodeURIComponent(name)}`, { method: "PUT", token, raw: { body: data.subarray(start, end), contentType: "application/octet-stream", headers: { "content-range": `bytes ${start}-${end - 1}/${data.length}`, "x-skillhook-sha256": sha256 } }, fetchImpl: this.deps.fetchImpl, timeoutMs: 60_000 });
        chunks++;
      }
    } catch (error) {
      throw new CommandError("unavailable", `upload failed after ${chunks} chunk(s): ${errorMessage(error)}`);
    }
    return { bytes: data.length, sha256, chunks };
  }

  private watchStart(jobId: string, stream: "stdout" | "stderr", ttlSeconds: number): { watching: number } {
    if (!this.watches.has(jobId) && this.watches.size >= LIMITS.max_watched_jobs) throw new CommandError("conflict", `at most ${LIMITS.max_watched_jobs} jobs are watched at once`);
    const existing = this.watches.get(jobId);
    this.watches.set(jobId, { stream, offset: existing?.stream === stream ? existing.offset : 0, until: Date.now() + ttlSeconds * 1000 });
    if (!this.watchTimer) {
      this.watchTimer = setInterval(() => this.pumpWatches(), WATCH_TICK_MS);
      this.watchTimer.unref();
    }
    this.pumpWatches();
    return { watching: this.watches.size };
  }

  private watchStop(jobId: string): boolean {
    const had = this.watches.delete(jobId);
    if (!this.watches.size && this.watchTimer) {
      clearInterval(this.watchTimer);
      this.watchTimer = undefined;
    }
    return had;
  }

  /** Reads what the watched jobs wrote since last time and queues it as `job.output` (complete lines while the job runs). */
  private pumpWatches(): void {
    using _work = syncWork("cloud log watch");
    const machineId = this.deps.config.cloud.machine_id;
    if (!machineId) return;
    const values = scrubValues(this.deps.fileSecrets(), this.deps.config.cloud);
    for (const [jobId, watch] of [...this.watches]) {
      const job = this.deps.store.get(jobId);
      const finished = !job || isTerminal(job.status);
      const file = this.deps.store.pathsFor(jobId)[watch.stream];
      let size = 0;
      try {
        size = statSync(file).size;
      } catch {
        size = 0;
      }
      let chunk = Buffer.alloc(0);
      const start = watch.offset;
      if (size > watch.offset) {
        const length = Math.min(size - watch.offset, WATCH_CHUNK_BYTES);
        const buffer = Buffer.alloc(length);
        const fd = openSync(file, "r");
        try {
          readSync(fd, buffer, 0, length, watch.offset);
        } finally {
          closeSync(fd);
        }
        let take = length;
        const newline = buffer.lastIndexOf(0x0a);
        if (!finished && newline >= 0) take = newline + 1;
        else if (!finished && length < WATCH_CHUNK_BYTES) take = 0; // wait for the rest of the line
        else take = utf8SafeLength(buffer.subarray(0, take));
        chunk = buffer.subarray(0, take);
        watch.offset += take;
      }
      const eof = finished && watch.offset >= size;
      const expired = !eof && Date.now() > watch.until;
      if (chunk.length || eof || expired) {
        this.pushTransient(machineId, { job_id: jobId, stream: watch.stream, offset: start, chunk: scrubSecrets(chunk.toString("utf8"), values), ...(eof ? { eof: true, status: job?.status ?? null } : {}), ...(expired ? { expired: true } : {}) });
      }
      if (eof || expired) this.watches.delete(jobId);
    }
    if (!this.watches.size && this.watchTimer) {
      clearInterval(this.watchTimer);
      this.watchTimer = undefined;
    }
  }

  private pushTransient(machineId: string, data: unknown): void {
    this.transient.push({ id: `${machineId}:out:${randomUUID()}`, seq: null, ts: nowIso(), machine_id: machineId, type: "job.output", data });
    if (this.transient.length > MAX_TRANSIENT) this.transient.splice(0, this.transient.length - MAX_TRANSIENT);
    this.wake();
  }

  private env(): NodeJS.ProcessEnv {
    return this.deps.env ?? process.env;
  }

  private policy(): CloudPolicy {
    const cloud = this.deps.config.cloud;
    return { mode: cloud.mode, allow_commands: cloud.allow_commands, deny_commands: cloud.deny_commands };
  }

  private uploadPayloads(): boolean {
    return this.deps.config.cloud.upload_payloads && this.hints.upload_payloads !== false;
  }

  private uploadArtifacts(): boolean {
    return this.deps.config.cloud.upload_artifacts && this.hints.upload_artifacts !== false;
  }

  private setState(state: LinkState, reason?: LinkReason, error?: string): void {
    const changed = state !== this.state || reason !== this.reason;
    // Coming back after a stop, a disable or a revoked token is a new session for the cloud.
    if (state === "disabled" || state === "disconnected") this.needsStartEvent = true;
    this.state = state;
    this.reason = reason;
    if (error !== undefined) this.lastError = error;
    if (state === "connected" && !this.connectedSince) this.connectedSince = nowIso();
    if (state !== "connected" && state !== "degraded") this.connectedSince = null;
    if (changed) this.deps.logger[state === "connected" ? "info" : "warn"]("cloud link", { state, reason, error, url: this.status().url });
  }

  private snapshot() {
    this.deps.reportWaiting?.();
    const dropped = this.outbox.droppedTotal();
    const delta = Math.max(0, dropped - this.previousDropped);
    return buildSnapshot({ diagnostics: {
      queue: this.deps.queueReport?.(), transport: this.socket.connected ? "websocket" : "https",
      last_failure: this.lastFailure, dropped_total: dropped, dropped_since_snapshot: this.lastSnapshotAt ? delta : null, failures: this.failures,
    }, config: this.deps.config, secrets: this.deps.secrets, fileSecrets: this.deps.fileSecrets, registry: this.deps.registry, store: this.deps.store, deliveryLog: this.deps.deliveryLog, schedules: this.deps.schedules, health: this.deps.health, readiness: this.deps.readiness, serverState: this.deps.serverState, managed: this.deps.managed, home: this.deps.paths.home, capacity: this.deps.queueStats?.().capacity });
  }

  /** Progress lines of one job are coalesced: a change of state always travels, the same state at most every 5 s. */
  private coalesced(event: SkillhookEvent): boolean {
    if (event.type === "job.finished") {
      this.progressSent.delete((event as SkillhookEvent<"job.finished">).data.job.id);
      return false;
    }
    if (event.type !== "job.progress") return false;
    const { job, entry } = (event as SkillhookEvent<"job.progress">).data;
    if (entry.type !== "progress") return false; // notes and outcomes always travel
    const last = this.progressSent.get(job.id);
    const now = Date.now();
    if (last && last.state === entry.state && now - last.at < PROGRESS_COALESCE_MS) return true;
    this.progressSent.set(job.id, { at: now, state: entry.state });
    return false;
  }

  /** Redacts and spools one bus event, when the link is active. */
  private spool(event: SkillhookEvent): void {
    using _work = syncWork("cloud event");
    const cloud = this.deps.config.cloud;
    if (!cloud.enabled || !cloud.machine_id || cloudDisabledByEnv(this.env()) || !UPLOADED.has(event.type)) return;
    if (this.coalesced(event)) return;
    try {
      let data = this.prepare(event);
      const bytes = Buffer.byteLength(JSON.stringify(data) ?? "");
      if (bytes > MAX_EVENT_BYTES) data = { oversized: true, bytes, note: "this event was larger than the link sends; the full record stays on the machine" };
      this.outbox.append(cloud.machine_id, event.type as CloudEventType, data);
      this.wake();
    } catch (error) {
      this.deps.logger.warn("could not spool event for the cloud", { type: event.type, error: errorMessage(error) });
    }
  }

  private jobForUpload(job: JobRecord): Record<string, unknown> {
    const record = redactUpload(publicJob(job));
    if (typeof record.result === "string") {
      const capped = capText(record.result, LIMITS.max_result_inline_bytes);
      record.result = capped.text;
      if (capped.truncated) record.result_truncated = true;
    }
    return record;
  }

  private prepare(event: SkillhookEvent): unknown {
    const values = scrubValues(this.deps.fileSecrets(), this.deps.config.cloud);
    const as = <K extends EventType>(_type: K) => event as SkillhookEvent<K>;
    let data: unknown;
    switch (event.type) {
      case "delivery.received": {
        const delivery = as("delivery.received").data.delivery;
        let body: unknown;
        if (this.uploadPayloads() && this.deps.deliveryLog && delivery.bytes <= LIMITS.max_payload_upload_bytes) {
          try {
            body = readDeliveryBody(this.deps.deliveryLog, this.deps.store, delivery);
          } catch {
            body = undefined;
          }
        }
        data = { delivery: redactUpload(delivery), ...(body ? { body } : {}) };
        break;
      }
      case "job.queued":
      case "job.started":
      case "job.finished":
        data = { job: this.jobForUpload(as("job.finished").data.job) };
        break;
      case "job.updated": {
        const { job, fields } = as("job.updated").data;
        data = { job: this.jobForUpload(job), fields: fields.filter((f) => f !== "command") };
        break;
      }
      case "job.cancelled": {
        const { job, state } = as("job.cancelled").data;
        data = { job: this.jobForUpload(job), state };
        break;
      }
      case "job.progress": {
        const { job, entry } = as("job.progress").data;
        data = { job: this.jobForUpload(job), entry };
        break;
      }
      case "job.waiting_human": {
        const { job, question } = as("job.waiting_human").data;
        data = { job: this.jobForUpload(job), question };
        break;
      }
      case "job.answered": {
        const { job, answer, delivered, resume_job_id } = as("job.answered").data;
        data = { job: this.jobForUpload(job), answer, delivered, ...(resume_job_id ? { resume_job_id } : {}) };
        break;
      }
      case "schedule.fired": {
        const { skill, slot, caught_up, job } = as("schedule.fired").data;
        data = { skill, slot, caught_up, job: this.jobForUpload(job) };
        break;
      }
      case "config.changed": {
        const { changed, applied, restart_required, pending_restart, config } = as("config.changed").data;
        data = { changed, applied, restart_required, pending_restart, config: configForUpload(config) };
        break;
      }
      case "health.changed": {
        const { changed, report } = as("health.changed").data;
        data = { changed, summary: report.summary, ok: report.ok, deep: report.deep, generated_at: report.generated_at };
        break;
      }
      case "account.changed": {
        const { account, runner, readiness, previous } = as("account.changed").data;
        data = { account, runner, readiness: readinessForUpload(readiness), ...(previous ? { previous: readinessForUpload(previous) } : {}) };
        break;
      }
      case "account.updated": {
        const { account, reason, state } = as("account.updated").data;
        data = { account, reason, state: accountStateForUpload(state) };
        break;
      }
      default:
        data = redactUpload(event.data);
    }
    return scrubSecrets(data, values);
  }

  private async sleep(ms: number): Promise<void> {
    if (ms <= 0) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, ms);
      timer.unref();
      const self = this;
      function done() {
        clearTimeout(timer);
        if (self.wakeUp === done) self.wakeUp = undefined;
        resolve();
      }
      this.wakeUp = done;
    });
  }

  private backoffMs(): number {
    const base = Math.min(this.timing.backoffMaxMs, this.timing.backoffMinMs * 2 ** Math.min(6, this.failures));
    return base > 1 ? randomInt(Math.floor(base / 2), base + 1) : base;
  }

  private async loop(): Promise<void> {
    this.outbox.load();
    while (this.running) {
      if (this.socket.active && !this.socketCurrent?.()) this.socket.close();
      const cloud = this.deps.config.cloud;
      if (cloudDisabledByEnv(this.env())) {
        this.setState("disabled", "env_disabled");
        await this.sleep(this.timing.disabledPollMs);
        continue;
      }
      if (!cloud.enabled) {
        this.setState("disabled");
        await this.sleep(this.timing.disabledPollMs);
        continue;
      }
      const token = this.deps.secrets()[CLOUD_TOKEN_ENV];
      if (!token || !cloud.machine_id) {
        this.setState("disconnected", "token_missing", cloud.machine_id ? `${CLOUD_TOKEN_ENV} is not set` : "not paired (run: skillhook cloud connect)");
        await this.sleep(this.timing.disabledPollMs);
        continue;
      }
      const url = resolveCloudUrl(this.env(), cloud);
      if (!isSecureCloudUrl(url, this.env())) {
        this.setState("disconnected", "insecure_url", `${url} is not https`);
        await this.sleep(this.timing.disabledPollMs * 6);
        continue;
      }
      let delay: number;
      try {
        if (this.state !== "connected" && this.state !== "degraded") this.setState("connecting");
        delay = await this.sync({ wait: true, timeoutMs: this.timing.syncTimeoutMs });
        this.retryAt = 0;
        this.failureStage = undefined;
        this.stableSince ||= Date.now();
        if (Date.now() - this.stableSince >= 30_000) this.failures = 0;
      } catch (error) {
        this.socket.close();
        delay = this.handleFailure(error);
        if (delay > 0) {
          this.stableSince = 0;
          this.retryAt = Date.now() + delay;
          this.failureStage = error instanceof CloudHttpError
            ? error.status ? "http_" + error.status : transportFailure(error) ? error.code : "protocol"
            : "protocol";
          this.lastFailure = this.failureStage;
        }
      }
      if (this.running) await this.sleep(delay);
    }
  }

  private handleFailure(error: unknown): number {
    if (error instanceof CloudHttpError) {
      if (error.status === 401 && error.code !== "http_401") {
        this.setState("disconnected", "token_revoked", error.message);
        return this.timing.revokedRetryMs;
      }
      if (error.status === 403 && error.code === "machine_disabled") {
        this.setState("disconnected", "machine_disabled", error.message);
        return this.timing.revokedRetryMs;
      }
      if (error.status === 403 || error.status === 401 || error.status === 407) {
        // Not the cloud's own answer: a firewall or proxy in front of it refused the request. That passes by itself, so the
        // machine is not disabled and coming back is not a new session.
        this.failures++;
        this.setState(this.failures >= 3 ? "degraded" : this.state, "network", "blocked before it reached Skillhook Cloud (" + error.status + " from a firewall or proxy)");
        return this.backoffMs();
      }
      if (error.status === 426) {
        this.setState("disconnected", "upgrade_required", `the cloud needs protocol ${error.minProtocolVersion ?? "?"} (this skillhook speaks ${PROTOCOL_VERSION}); update skillhook`);
        return this.timing.upgradeRetryMs;
      }
      if (error.status === 413) {
        if (this.lastBatch.length <= 1) {
          const seq = this.lastBatch[0];
          if (seq !== undefined && this.outbox.drop(seq)) this.deps.logger.warn("the cloud refused an event even on its own; dropped it", { seq });
          return this.backoffMs();
        }
        this.maxBatch = Math.max(1, Math.floor(this.lastBatch.length / 2));
        this.deps.logger.warn("cloud refused the batch size; halving", { max_batch: this.maxBatch });
        return 0;
      }
      if (error.status === 429) {
        this.failures++;
        this.setState(this.failures >= 3 ? "degraded" : this.state === "connected" ? "connected" : "connecting", "server_error", error.message);
        return error.retryAfterMs ?? this.backoffMs();
      }
      if (error.code === "aborted") return 0; // woken up: something new is pending
      if (transportFailure(error)) {
        this.failures++;
        this.setState(this.failures >= 3 ? "degraded" : this.state, "network", error.message);
        return this.backoffMs();
      }
      this.failures++;
      this.setState(this.failures >= 3 ? "degraded" : this.state, error.status === 0 ? "network" : "server_error", error.message);
      return this.backoffMs();
    }
    if (error instanceof Error && error.name === "AbortError") return 0; // woken up
    this.failures++;
    this.setState(this.failures >= 3 ? "degraded" : this.state, "protocol_error", errorMessage(error));
    return this.backoffMs();
  }

  /**
   * `skillhook run` runs a job in its own process, whose events this server never hears, so its result and its question
   * would stay on this machine. Reads only the jobs created since the last look and the ones still running then.
   */
  private async reportCliJobs(machineId: string): Promise<void> {
    const since = this.cliJobsSeenTo;
    this.cliJobsSeenTo = nowIso();
    try {
      for await (const job of this.deps.store.scanRecent(since)) if (job.trigger === "cli") this.cliJobs.add(job.id);
    } catch (error) {
      this.cliJobsSeenTo = since;
      this.deps.logger.warn("could not look for jobs started in a terminal", { error: errorMessage(error) });
    }
    for (const id of this.cliJobs) {
      const job = this.deps.store.get(id);
      if (job && !isTerminal(job.status)) continue;
      this.cliJobs.delete(id);
      if (job) this.outbox.append(machineId, "job.finished", this.prepare({ type: "job.finished", seq: 0, at: nowIso(), data: { job } }));
    }
  }

  /** One request to the cloud; returns how long to wait before the next. */
  private async sync(options: { wait: boolean; timeoutMs: number }): Promise<number> {
    const cloud = this.deps.config.cloud;
    const machineId = cloud.machine_id as string;
    const token = this.deps.secrets()[CLOUD_TOKEN_ENV] as string;
    const url = resolveCloudUrl(this.env(), cloud);
    const now = Date.now();
    if (this.needsStartEvent) {
      this.outbox.append(machineId, "link.started", { at: nowIso(), version: PROTOCOL_VERSION, mode: cloud.mode });
      // Recovery may have happened before the link subscribed, or a previous process may have died between
      // updating job.json and spooling the event. Replay retained interruptions on each new link session.
      // The durable outbox retries until acknowledged; a duplicate terminal record is safe to project.
      // So does a question a `skillhook run` job asked while no server ran: nobody else would hear of it.
      this.cliJobsSeenTo = nowIso();
      for await (const job of this.deps.store.scanRecent()) {
        if (job?.trigger === "cli" && !isTerminal(job.status)) this.cliJobs.add(job.id);
        if (job?.status === "interrupted" || (job?.trigger === "cli" && isTerminal(job.status) && isWaitingForHuman(job))) this.outbox.append(machineId, "job.finished", this.prepare({ type: "job.finished", seq: 0, at: nowIso(), data: { job } }));
      }
      this.needsStartEvent = false;
      // Nothing else checks the runners until a job starts; their first readiness becomes runners.changed events, which
      // is how the dashboard learns whether claude and codex are installed and signed in.
      void this.deps.readiness?.all().catch((error: unknown) => this.deps.logger.warn("runner readiness check for the cloud failed", { error: errorMessage(error) }));
      // A hold or reset can happen while disconnected. Reconcile persisted state independently of login readiness.
      const states = new AccountStateStore(this.deps.paths.jobsDir).all();
      for (const account of Object.keys(this.deps.config.accounts)) {
        const state = states[account];
        if (!state?.last_used_at) continue;
        this.outbox.append(machineId, "account.updated", this.prepare({ type: "account.updated", seq: 0, at: nowIso(), data: { account, reason: billingLapsed(state) ? "billing_lapsed" : "usage", state } }));
      }
      // The same for the accounts of `skillhook accounts`: their first readiness becomes account.changed events.
      const readiness = this.deps.readiness;
      if (readiness) {
        for (const account of listAccounts(this.deps.config, this.deps.paths.home)) {
          void readiness.get(account.runner, { account }).catch((error: unknown) => this.deps.logger.warn("account readiness check for the cloud failed", { account: account.name, error: errorMessage(error) }));
        }
      }
      // The cloud-managed skills: what the cloud assigns this machine now (nothing happens unless cloud.managed_skills and the policy allow).
      this.pull("connect");
    }
    const snapshotDue = now - this.lastSnapshotAt >= (this.hints.snapshot_interval_s ?? cloud.snapshot_interval_seconds) * 1000;
    if (snapshotDue && this.lastSnapshotAt > 0) this.pull("interval");
    const healthSoon = this.healthDue && now - this.lastHealthAt >= this.timing.healthSoonMs;
    if (this.deps.health && (healthSoon || now - this.lastHealthAt >= (this.hints.health_interval_s ?? cloud.health_interval_seconds) * 1000)) {
      this.lastHealthAt = now;
      this.healthDue = false;
      void this.deps.health
        .get({ deep: true, network: false, refresh: healthSoon })
        .then(({ report }) => {
          this.outbox.append(machineId, "health.report", scrubSecrets(report, scrubValues(this.deps.fileSecrets(), this.deps.config.cloud)));
          this.wake();
        })
        .catch((error: unknown) => this.deps.logger.warn("health report for the cloud failed", { error: errorMessage(error) }));
    }
    // Gather snapshot stats before sampling the outbox. Local events and
    // socket work continue while the filesystem reads are in progress.
    if (snapshotDue) await this.reportCliJobs(machineId);
    const snapshot = snapshotDue ? await this.snapshot() : undefined;
    // Read receipts before sampling the live outbox. A wake during this
    // asynchronous read must be part of the request about to go out.
    const independent = this.socket.independentIngress;
    const ingressAcks = independent ? [] : await this.ingress.run({ type: "pending" });
    if (options.wait && (!this.running || !this.deps.config.cloud.enabled || cloudDisabledByEnv(this.env()) || this.deps.config.cloud.machine_id !== machineId ||
        resolveCloudUrl(this.env(), this.deps.config.cloud) !== url || !safeEqual(this.deps.secrets()[CLOUD_TOKEN_ENV] ?? "", token))) return 0;
    const events = this.outbox.pending(Math.min(this.maxBatch, this.hints.max_batch_events ?? LIMITS.max_events_per_sync), LIMITS.max_sync_bytes - 512 * 1024);
    const commandResults = this.commandLedger.pendingResults(LIMITS.max_command_results);
    const commandsReceived = this.receivedCommands;
    // Watched output rides along; it is not kept if this request fails.
    const transient = this.transient.splice(0, Math.max(0, Math.min(this.maxBatch, LIMITS.max_events_per_sync) - events.length));
    const idle = options.wait && !events.length && !transient.length && !commandResults.length && !ingressAcks.length && !commandsReceived.length && !snapshotDue && this.hints.mode !== "idle";
    const waitOnSocket = idle && this.socket.active && now < this.heartbeatAt;
    const state = this.deps.serverState();
    const request: SyncRequest = {
      protocol_version: PROTOCOL_VERSION,
      sent_at: nowIso(),
      wait: idle && !this.socket.active && !this.refreshSocket,
      machine: { id: machineId, ...machineInfo(state, cloud.enabled ? this.deps.config.public_url : undefined) },
      status: { queue: this.queueStats(), running_jobs: this.runningJobs(), link: { state: this.state === "connecting" || this.state === "disabled" || this.state === "disconnected" ? "connecting" : this.state, ...(this.reason ? { reason: this.reason } : {}), mode: cloud.mode, outbox_depth: this.outbox.depth(), dropped_total: this.outbox.droppedTotal(), watched_jobs: this.watches.size } },
      ...(snapshot ? { snapshot } : {}),
      events: [...events, ...transient],
      command_results: commandResults,
      ingress_acks: ingressAcks,
      ack: { commands_received: commandsReceived },
    };
    this.lastBatch = events.map((event) => event.seq ?? 0);
    this.inflight = new AbortController();
    this.inflightIdle = request.wait || waitOnSocket;
    let response: SyncResponse;
    try {
      const signal = this.inflight.signal;
      if (waitOnSocket) {
        const nextSnapshot = this.lastSnapshotAt + (this.hints.snapshot_interval_s ?? cloud.snapshot_interval_seconds) * 1000;
        const work = await this.socket.pull(signal, Math.min(this.heartbeatAt, nextSnapshot) - now);
        // A normal server retirement gets a fresh ticket immediately. Failed
        // upgrades instead return to long polling during the reconnect backoff.
        this.refreshSocket = !this.socket.active && this.socket.wanted;
        if (!work || !this.socketCurrent?.()) return 0; // rebuild from the live outbox, credentials and config
        response = work;
      } else {
        const fetchImpl = this.deps.fetchImpl ?? fetch;
        this.refreshSocket = false;
        const offer = this.running && this.socket.wanted;
        const answer = await cloudRequest(url, "/api/agent/sync", {
          token, body: request, timeoutMs: options.timeoutMs, maxResponseBytes: LIMITS.max_sync_bytes,
          headers: offer ? { [SOCKET_HEADER]: "v1", [INGRESS_HEADER]: "v1" } : independent ? { [INGRESS_HEADER]: "socket" } : undefined,
          fetchImpl: (input, init) => fetchImpl(input, { ...init, signal: signal.aborted ? signal : anySignal([signal, init?.signal ?? undefined]) }),
        });
        const parsed = SyncResponseSchema.safeParse(answer.body);
        if (!parsed.success) throw new CloudHttpError(answer.status, "protocol_error", "the cloud answered with something this version does not understand");
        response = parsed.data;
        this.heartbeatAt = now + 60_000;
        const ticket = offer && answer.headers.get(SOCKET_HEADER);
        if (ticket && !response.rotate) {
          const current = () => {
            const live = this.deps.config.cloud;
            return this.running && live.enabled && !cloudDisabledByEnv(this.env()) && live.machine_id === machineId &&
              resolveCloudUrl(this.env(), live) === url && safeEqual(this.deps.secrets()[CLOUD_TOKEN_ENV] ?? "", token);
          };
          if (current()) {
            this.socketCurrent = current;
            this.socket.offer(url, ticket, current, (items) => this.receiveIngress(items, current));
          }
        }
      }
    } finally {
      this.inflight = undefined;
      this.inflightIdle = false;
    }
    this.syncs++;
    this.lastSyncAt = nowIso();
    this.lastError = null;
    if (snapshotDue) {
      this.lastSnapshotAt = now;
      this.previousDropped = this.outbox.droppedTotal();
    }
    this.setState("connected");
    this.receivedCommands = response.commands.map((command) => command.id);
    if (this.maxBatch < LIMITS.max_events_per_sync && events.length >= this.maxBatch) this.maxBatch = Math.min(LIMITS.max_events_per_sync, this.maxBatch * 2);
    if (response.ack.events_through > 0) this.outbox.ack(response.ack.events_through);
    this.commandLedger.ackResults(response.ack.command_results);
    for (const id of response.ack.command_results) this.runAfterAck(id);
    if (ingressAcks.length) await this.ingress.run({ type: "sent", ids: ingressAcks.map((a) => a.id) });
    if (response.hints) this.hints = { ...this.hints, ...response.hints };
    if (response.notice) this.deps.logger.warn("notice from the cloud", { notice: response.notice });
    if (response.rotate) {
      upsertEnvVar(this.deps.paths.envFile, CLOUD_TOKEN_ENV, response.rotate.token);
      this.deps.logger.info("cloud token rotated", { old_valid_until: response.rotate.old_valid_until });
    }
    for (const command of response.commands) {
      if (!this.running) break;
      await this.dispatcher.run(command);
      // The skills, their secrets and the configuration the dashboard shows change now: the next sync carries a snapshot.
      if (RESNAPSHOT.has(command.type)) this.lastSnapshotAt = 0;
    }
    if (response.ingress.length) await this.receiveIngress(response.ingress, () => this.running);
    // Sync again at once when there is something new to say, but never spin on what the cloud did not take.
    const sentThrough = events.length ? (events[events.length - 1]?.seq ?? 0) : 0;
    const sentResults = new Set(commandResults.map((r) => r.command_id));
    const sentAcks = new Set(ingressAcks.map((a) => a.id));
    const moreEvents = this.outbox.depth() > 0 && (!events.length || response.ack.events_through >= sentThrough);
    const newResults = this.commandLedger.pendingResults(LIMITS.max_command_results).some((r) => !sentResults.has(r.command_id));
    const newAcks = !this.socket.independentIngress && (await this.ingress.run({ type: "pending" })).some((a) => !sentAcks.has(a.id));
    return moreEvents || newResults || newAcks || this.transient.length > 0 || response.commands.length > 0 || response.ingress.length > 0 ? 0 : response.next_poll_ms;
  }

  /** Serialize batches across socket reconnects and HTTP fallback so two
   * handoffs of one id cannot both pass the ledger check. */
  private receiveIngress(items: SyncResponse["ingress"], current: () => boolean): Promise<void> {
    const batch = this.ingressTail.then(async () => {
      for (const item of items) {
        if (!current()) break;
        const token = this.socket.independentIngress && this.socketCurrent?.() && this.deps.secrets()[CLOUD_TOKEN_ENV];
        const cloud = this.deps.config.cloud;
        const epoch = this.socket.epoch;
        await this.ingress.run({ type: "deliver", item, base: this.deps.localBaseUrl(), enabled: cloud.ingress,
          receipt: token ? { url: resolveCloudUrl(this.env(), cloud), token, epoch, generation: Atomics.load(epoch, 0) } : undefined });
      }
    });
    this.ingressTail = batch.catch(() => {});
    return batch;
  }

  /** Reconciles the cloud-managed skills in the background; when something changed, the next sync carries a snapshot so the dashboard sees it now. */
  private pull(reason: "connect" | "interval"): void {
    const managed = this.deps.managed;
    if (!managed) return;
    void managed
      .reconcile(reason)
      .then((report) => {
        if (report && (report.installed.length || report.updated.length || report.removed.length)) {
          this.lastSnapshotAt = 0;
          this.wake();
        }
      })
      .catch((error: unknown) => this.deps.logger.warn("cloud-managed skills: pull failed", { reason, error: errorMessage(error) }));
  }

  private queueStats(): { running: number; queued: number } {
    const stats = this.deps.queueStats?.();
    return stats ? { running: stats.running, queued: stats.queued } : { running: 0, queued: 0 };
  }

  private runningJobs(): string[] {
    return this.deps.runningJobs?.() ?? [];
  }
}

/** A signal that aborts when any of the given ones does (undefined entries ignored). */
function anySignal(signals: (AbortSignal | undefined)[]): AbortSignal {
  const present = signals.filter((s): s is AbortSignal => Boolean(s));
  if (present.length === 1) return present[0]!;
  const controller = new AbortController();
  for (const signal of present) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}
