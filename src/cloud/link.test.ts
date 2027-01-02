import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingHttpHeaders, type Server } from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountStateStore } from "../accounts.js";
import { ConfigRef, loadConfig, type Config } from "../config.js";
import { DeliveryLog } from "../delivery-log.js";
import { loadSecrets, readEnvFile, upsertEnvVar } from "../env.js";
import { Events } from "../events.js";
import type { HealthCache } from "../health.js";
import { JobStore, type JobRecord } from "../jobs.js";
import { silentLogger } from "../logger.js";
import type { WebhookEvent } from "../payload.js";
import { JobQueue } from "../queue.js";
import type { ReadinessCache } from "../readiness.js";
import { SkillRegistry } from "../registry.js";
import { readScheduleStates, Scheduler } from "../scheduler.js";
import { createServer } from "../server.js";
import { FakeCloud } from "../test-support/fake-cloud.js";
import { FAKE_CLAUDE, tempHome, writeConfigFile, writeEnv, writeSkill } from "../test-support/helpers.js";
import { buildDefinition, collectDefinition } from "../definitions.js";
import { createControlHandlers } from "./control.js";
import { CloudLink, type LinkTiming } from "./link.js";
import { ManagedSkills } from "./managed.js";
import type { Command, CommandResult, EventEnvelope, IngressItem } from "./protocol.js";
import { machineKeyPair, openSealed, sealForRecipient } from "./seal.js";
import { createCliHandlers } from "./cli-commands.js";
import { CliManager } from "../cli-manager.js";
import { FAKE_CLI_SPECS, installFakeCli } from "../test-support/fake-cli.js";

// Placeholder values: nothing here is a real credential.
const SECRET = "placeholder-hello-value";
const TIMING: Partial<LinkTiming> = { disabledPollMs: 20, backoffMinMs: 5, backoffMaxMs: 30, revokedRetryMs: 40, upgradeRetryMs: 40, syncTimeoutMs: 3_000, stopSyncTimeoutMs: 1_000, healthSoonMs: 0 };

const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not reached in time");
    await sleep(10);
  }
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  return `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
}

interface SetupOptions {
  cloud?: Partial<Config["cloud"]>;
  env?: NodeJS.ProcessEnv;
  localBaseUrl?: () => string | undefined;
  fetchImpl?: typeof fetch;
  /** Run jobs and accept control commands (a queue with the fake runner, the control handlers, a fake supervisor). */
  control?: boolean;
  extraEnv?: Record<string, string>;
  /** A readiness cache stand-in, built with the link's event bus. */
  readiness?: (events: Events) => ReadinessCache;
  /** `accounts` of skillhook.json. */
  accounts?: Record<string, unknown>;
  /** A health cache stand-in. */
  health?: HealthCache;
  /** The catalogue's CLIs (`clis.get`, `cli.*`), as `serve` adds them to the handlers. */
  clis?: CliManager;
  /** Linked project directories, relative to the home (each gets a minimal skillhook.yaml). */
  projects?: string[];
}

async function setup(options: SetupOptions = {}) {
  const fake = await FakeCloud.start();
  cleanups.push(() => fake.close());
  const paths = tempHome("skillhook-link-");
  writeConfigFile(paths, { runners: { claude: { command: FAKE_CLAUDE } }, cloud: { enabled: true, url: fake.url, machine_id: fake.machineId, ...options.cloud }, ...(options.accounts ? { accounts: options.accounts } : {}) });
  writeEnv(paths, { SKILLHOOK_CLOUD_TOKEN: fake.token, SKILLHOOK_SECRET_HELLO: SECRET, ...options.extraEnv });
  writeSkill(paths, "hello", "description: hello");
  const config = loadConfig(paths);
  const events = new Events(silentLogger);
  const store = new JobStore(paths.jobsDir, { maxJobs: 100, dedupeWindowSeconds: 60 });
  const deliveryLog = new DeliveryLog(paths.jobsDir, () => config.deliveries);
  const projects = (options.projects ?? []).map((rel) => {
    const dir = path.join(paths.home, rel);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "skillhook.yaml"), "hooks:\n  noop:\n    run: echo ok\n");
    return dir;
  });
  const registry = new SkillRegistry(paths.skillsDir, { cloudSkillsDir: paths.cloudSkillsDir, managedEnabled: () => config.cloud.managed_skills, projects: () => projects });
  registry.onChange((change) => events.emit("skill.changed", change));
  const secrets = () => loadSecrets(paths, {});
  const fileSecrets = () => readEnvFile(paths.envFile);
  const restarts: { force: boolean; waitSeconds: number }[] = [];
  let queue: JobQueue | undefined;
  let control: ReturnType<typeof createControlHandlers> | undefined;
  let scheduler: Scheduler | undefined;
  let managed: ManagedSkills | undefined;
  if (options.control) {
    managed = new ManagedSkills({ paths, config, secrets, logger: silentLogger, events, registry, env: options.env ?? {}, timing: { freshenMs: 1_000, syncMs: 2_000 } });
    queue = new JobQueue({ store, config, registry, secrets, fileSecrets: secrets, logger: silentLogger, events, managed });
    scheduler = new Scheduler({ registry, store, queue, config, logger: silentLogger });
    const configRef = new ConfigRef(paths, config, { events });
    control = createControlHandlers({ paths, config, configRef, secrets, fileSecrets, registry, store, deliveryLog, queue, events, logger: silentLogger, scheduler, managed, serverControl: { supervised: async () => true, restart: (o) => void restarts.push(o) }, applyUpdate: async ({ install }) => ({ ok: true, current: "0.4.0", latest: "0.4.1", available: true, checked_at: null, registry: "http://registry.invalid", cached: false, install: { method: "npm", command: "npm install -g @meterapp/skillhook@0.4.1" }, release_notes: null, installed: install, service_restarted: false, service_note: null }) });
    const q = queue;
    cleanups.push(() => q.shutdown());
  }
  const readiness = options.readiness?.(events);
  const handlers = options.clis ? { ...control, ...createCliHandlers(options.clis, fileSecrets) } : control;
  const link = new CloudLink({ paths, config, secrets, fileSecrets, events, logger: silentLogger, registry, store, deliveryLog, serverState: () => undefined, localBaseUrl: options.localBaseUrl ?? (() => undefined), env: options.env ?? {}, fetchImpl: options.fetchImpl, timing: TIMING, control: handlers, managed, schedules: scheduler ? () => (scheduler as Scheduler).status() : undefined, queueStats: queue ? () => (queue as JobQueue).stats() : undefined, readiness, health: options.health });
  cleanups.push(() => link.stop("test"));
  return { fake, paths, config, events, store, deliveryLog, registry, link, secrets, queue, restarts, scheduler, managed };
}

async function runCommands(fake: FakeCloud, commands: Command[]): Promise<Record<string, CommandResult>> {
  for (const command of commands) fake.queueCommand(command);
  await fake.waitFor(() => commands.every((c) => fake.results.some((r) => r.command_id === c.id)), 15_000);
  return Object.fromEntries(fake.results.map((r) => [r.command_id, r]));
}

function cmd(id: string, type: Command["type"], args?: unknown): Command {
  return { id, type, ...(args === undefined ? {} : { args }), issued_at: new Date().toISOString(), requested_by: { kind: "user", name: "ada" } };
}

function event(skill: string): WebhookEvent {
  return { id: "", skill, trigger: "webhook", received_at: new Date().toISOString(), method: "POST", path: `/hooks/${skill}`, query: {}, headers: {}, source_ip: "203.0.113.1", content_type: "application/json", content_length: 2, body_kind: "json", payload: {} };
}

function newJob(store: JobStore): JobRecord {
  return store.create({ skill: "hello", trigger: "webhook", runner: "claude", source: { ip: "203.0.113.1", method: "POST", path: "/hooks/hello", content_type: "application/json" }, event: event("hello") });
}

function ingress(partial: Partial<IngressItem> & { id: string }): IngressItem {
  return { skill: "hello", received_at: new Date().toISOString(), method: "POST", path: "/hooks/hello", query: {}, headers: { "content-type": "application/json" }, body_base64: Buffer.from('{"a":1}').toString("base64"), content_type: "application/json", source_ip: "203.0.113.7", ...partial };
}

describe("the optional idle WebSocket", () => {
  async function connected(independent = false, intercept?: (url: string, init?: RequestInit) => Promise<Response | undefined>) {
    const sent: string[] = [];
    let peer: FakeSocket | undefined;
    class FakeSocket {
      onopen?: () => void;
      onmessage?: (event: { data: string }) => void;
      onerror?: () => void;
      closed = false;
      constructor(readonly url: URL) {
        peer = this;
        queueMicrotask(() => this.onopen?.());
      }
      send(message: string) { sent.push(message); }
      receive(data: string) { this.onmessage?.({ data }); }
      close() { this.closed = true; }
    }
    vi.stubGlobal("WebSocket", FakeSocket);
    cleanups.push(() => vi.unstubAllGlobals());
    const link = await setup({ localBaseUrl: () => "http://127.0.0.1:12345", fetchImpl: async (input, init) => {
      const intercepted = await intercept?.(String(input), init);
      if (intercepted) return intercepted;
      const answer = await fetch(input, init);
      const headers = new Headers(answer.headers);
      if (new Headers(init?.headers).get("x-skillhook-socket") === "v1") headers.set("x-skillhook-socket", "fake-ticket");
      return new Response(answer.body, { status: answer.status, headers });
    } });
    link.link.start();
    await waitUntil(() => sent.length === 1);
    expect(sent).toEqual(["fake-ticket"]);
    expect(peer!.url.href).toBe(link.fake.url.replace("http:", "ws:") + "/api/agent/socket");
    peer!.receive(independent ? "ready+ingress" : "ready");
    await waitUntil(() => sent.includes("pull"));
    return { ...link, peer: peer!, sent };
  }

  const delivery = (id: string) => JSON.stringify({ ok: true, protocol_version: 1, min_protocol_version: 1,
    server_time: new Date().toISOString(), ack: { events_through: 0, command_results: [] },
    commands: [], ingress: [ingress({ id })], next_poll_ms: 0 });

  it("delivers and acknowledges while an unrelated upload is blocked, without waiting for an idle pull", async () => {
    let unblock!: () => void;
    const upload = new Promise<void>((resolve) => { unblock = resolve; });
    let blocked = false;
    const local: string[] = [];
    const receipts: string[] = [];
    const { link, sent, peer, events, store, fake } = await connected(true, async (url, init) => {
      const headers = new Headers(init?.headers);
      if (url.endsWith("/api/agent/sync") && headers.get("x-skillhook-ingress") === "socket") {
        blocked = true;
        await upload;
      } else if (url.endsWith("/hooks/hello")) {
        local.push(headers.get("x-skillhook-ingress-id")!);
        return Response.json({}, { status: 202 });
      } else if (url.endsWith("/api/agent/ingress-acks")) {
        receipts.push(...JSON.parse(String(init?.body)).map((ack: { id: string }) => ack.id));
        return Response.json({ ok: true });
      }
      return undefined;
    });
    try {
      events.emit("job.updated", { job: newJob(store), fields: ["pid"] });
      peer.receive("cancelled");
      await waitUntil(() => blocked);
      expect(link.status().independent_ingress).toBe(true);
      for (const [i, id] of ["first", "second", "first"].entries()) {
        peer.receive(delivery(id));
        await waitUntil(() => sent.filter((frame) => frame === "ingress").length === i + 1);
      }
      expect(local).toEqual(["first", "second"]);
      expect(receipts).toEqual(["first", "second", "first"]);
      expect(sent.filter((frame) => frame === "pull")).toHaveLength(1);
    } finally {
      unblock();
    }
    await waitUntil(() => sent.filter((frame) => frame === "pull").length === 2);
    expect(fake.ingressAcks).toEqual([]);
  });

  it("keeps command cancellation independent and defers a transient local failure", async () => {
    const { peer, sent, events, store, fake } = await connected(true, async (url) => {
      if (url.endsWith("/hooks/hello")) return Response.json({}, { status: 503 });
      return undefined;
    });
    events.emit("job.updated", { job: newJob(store), fields: ["pid"] });
    peer.receive(delivery("transient"));
    await waitUntil(() => sent.includes("ingress"));
    expect(sent.at(-1)).toBe("ingress");
    peer.receive("cancelled");
    await waitUntil(() => sent.filter((frame) => frame === "pull").length === 2);
    expect(fake.ingressAcks).toEqual([]);
    expect(peer.closed).toBe(false);
  });

  it("falls back with the durable acknowledgement when its separate upload fails", async () => {
    let delivered = 0;
    const { peer, fake } = await connected(true, async (url) => {
      if (url.endsWith("/hooks/hello")) {
        delivered++;
        return Response.json({}, { status: 202 });
      }
      if (url.endsWith("/api/agent/ingress-acks")) return Response.json({}, { status: 503 });
      return undefined;
    });
    peer.receive(delivery("retry"));
    await waitUntil(() => fake.ingressAcks.length > 0);
    expect(fake.ingressAcks[0]).toMatchObject({ id: "retry", outcome: "accepted" });
    expect(peer.closed).toBe(true);
    expect(delivered).toBe(1);
  });

  it("delivers a racing claim once, uploads local events and results over HTTPS and reuses the socket", async () => {
    const { fake, link, peer, events, store, sent } = await connected();
    expect(link.status().transport).toBe("websocket");
    peer.receive("ping");
    expect(sent.at(-1)).toBe("pong");
    events.emit("job.updated", { job: newJob(store), fields: ["pid"] });
    expect(sent.at(-1)).toBe("cancel");
    peer.receive(JSON.stringify({ ok: true, protocol_version: 1, min_protocol_version: 1, server_time: new Date().toISOString(),
      ack: { events_through: 0, command_results: [] }, commands: [cmd("socket-job", "ping")], ingress: [], next_poll_ms: 0 }));
    await waitUntil(() => sent.filter((frame) => frame === "pull").length === 2);
    expect(fake.results.map((row) => row.command_id)).toEqual(["socket-job"]);
    expect(fake.requests.flatMap((req) => req.events).some((e) => e.type === "job.updated")).toBe(true);
    expect(fake.requests.some((req) => req.wait)).toBe(false);
    expect(peer.closed).toBe(false);
  });

  it("interrupts an idle pull for a local event, then returns to the same socket", async () => {
    const { fake, peer, events, store, sent } = await connected();
    events.emit("job.updated", { job: newJob(store), fields: ["pid"] });
    expect(sent.at(-1)).toBe("cancel");
    peer.receive("cancelled");
    await waitUntil(() => sent.filter((frame) => frame === "pull").length === 2);
    expect(fake.requests.at(-1)?.events.some((e) => e.type === "job.updated")).toBe(true);
    expect(sent.filter((frame) => frame === "fake-ticket")).toHaveLength(1);
    expect(peer.closed).toBe(false);
  });

  it("goes back to HTTPS immediately after a broken socket and backs off before retrying", async () => {
    const { fake, link, peer } = await connected();
    peer.onerror?.();
    await waitUntil(() => fake.requests.some((req) => req.wait));
    expect(link.status().transport).toBe("https");
    expect(peer.closed).toBe(true);
    expect((await runCommands(fake, [cmd("fallback", "ping")])).fallback?.ok).toBe(true);
  });

  it("cannot acknowledge unsent uploads via the socket", async () => {
    const { fake, peer } = await connected();
    peer.receive(JSON.stringify({ ok: true, protocol_version: 1, min_protocol_version: 1, server_time: new Date().toISOString(),
      ack: { events_through: 999, command_results: [] }, commands: [cmd("invalid", "ping")], ingress: [], next_poll_ms: 0 }));
    await waitUntil(() => fake.requests.some((req) => req.wait));
    expect(fake.results).toEqual([]);
    expect(peer.closed).toBe(true);
  });

  it("closes on disable and ignores work from the stale connection", async () => {
    const { fake, config, link, peer } = await connected();
    config.cloud.enabled = false;
    link.wake();
    peer.receive("cancelled");
    await waitUntil(() => link.status().state === "disabled");
    expect(peer.closed).toBe(true);
    expect(fake.results).toEqual([]);
  });
});

describe("CloudLink", () => {
  it("pulls the cloud's assigned skills on connect, on skills.sync, and adopts a home skill the cloud already mirrors", async () => {
    const { fake, link, registry, events } = await setup({ control: true, cloud: { mode: "control", managed_skills: true, snapshot_interval_seconds: 10 } });
    const cloudy = buildDefinition("skill", "cloudy", { "SKILL.md": "---\nname: cloudy\ndescription: From the cloud.\nskillhook:\n  runner: shell\n  shell:\n    command: [\"true\"]\n---\nBody\n" });
    fake.assigned.set("cloudy", { definition: cloudy });
    const synced: unknown[] = [];
    events.on("skills.synced", (event) => synced.push(event.data));
    link.start();
    // Connect: the assigned skill arrives, the change and the sync report travel, the snapshot lists the managed skill.
    const uploaded = () => fake.requests.flatMap((r) => r.events);
    await fake.waitFor(() => uploaded().some((e) => e.type === "skills.synced") && uploaded().some((e) => e.type === "skill.changed"));
    expect(synced[0]).toMatchObject({ reason: "connect", installed: ["cloudy"] });
    expect(registry.get("cloudy")?.source).toMatchObject({ type: "cloud", sha256: cloudy.sha256 });
    expect(uploaded().find((e) => e.type === "skill.changed")?.data).toMatchObject({ name: "cloudy", action: "added", source: { type: "cloud", sha256: cloudy.sha256 }, definition_sha256: cloudy.sha256 });
    await fake.waitFor(() => fake.requests.some((r) => r.snapshot?.managed?.skills.some((s) => s.name === "cloudy")));
    const snapshot = fake.requests.map((r) => r.snapshot).filter(Boolean).at(-1)!;
    expect(snapshot.managed).toMatchObject({ enabled: true, allowed: true, skills: [{ name: "cloudy", sha256: cloudy.sha256 }] });
    expect(snapshot.skills.find((s) => s.name === "cloudy")).toMatchObject({ source: { type: "cloud", sha256: cloudy.sha256 }, definition: { sha256: cloudy.sha256 } });
    // skills.sync: a changed assignment is pulled now and the result is the report.
    const v2 = buildDefinition("skill", "cloudy", { "SKILL.md": "---\nname: cloudy\ndescription: From the cloud, v2.\nskillhook:\n  runner: shell\n  shell:\n    command: [\"true\"]\n---\nBody\n" });
    fake.assigned.set("cloudy", { definition: v2 });
    const results = await runCommands(fake, [cmd("sync-1", "skills.sync", {})]);
    expect(results["sync-1"]).toMatchObject({ ok: true, result: { reason: "command", updated: ["cloudy"], installed: [], removed: [] } });
    expect(registry.get("cloudy")?.description).toBe("From the cloud, v2.");
    // skill.adopt: the home skill `hello` becomes cloud-managed once the cloud names the hash it mirrored.
    const sha = collectDefinition(registry.get("hello")!)!.sha256;
    const adopted = await runCommands(fake, [cmd("adopt-1", "skill.adopt", { name: "hello", sha256: "0".repeat(64) }), cmd("adopt-2", "skill.adopt", { name: "hello", sha256: sha })]);
    expect(adopted["adopt-1"]).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(adopted["adopt-2"]).toMatchObject({ ok: true, result: { name: "hello", sha256: sha, created: true } });
    expect(registry.get("hello")?.source).toMatchObject({ type: "cloud", sha256: sha });
    // The cloud can no longer write it as a home skill; it is its own now.
    const put = await runCommands(fake, [cmd("put-1", "skill.put", { name: "hello", content: "---\nname: hello\ndescription: x\n---\n" })]);
    expect(put["put-1"]).toMatchObject({ ok: false, error: { code: "conflict", message: expect.stringContaining("cloud-managed") } });
  });

  it("refuses skills.sync and skill.adopt on a machine that does not pull, with the switch to flip", async () => {
    const { fake, link } = await setup({ control: true, cloud: { mode: "control" } });
    link.start();
    const results = await runCommands(fake, [cmd("sync-1", "skills.sync", {}), cmd("adopt-1", "skill.adopt", { name: "hello", sha256: "0".repeat(64) })]);
    expect(results["sync-1"]).toMatchObject({ ok: false, error: { code: "denied_by_policy", message: expect.stringContaining("cloud.managed_skills is false"), hint: expect.stringContaining("cloud.managed_skills: true") } });
    expect(results["adopt-1"]).toMatchObject({ ok: false, error: { code: "denied_by_policy" } });
    expect(fake.skillRequests).toEqual([]);
  });

  it("sends a fresh health report as soon as a job falls back from a failed Claude Code login, not at the next interval", async () => {
    const asked: { refresh?: boolean }[] = [];
    const health = { get: async (input: { refresh?: boolean }) => (asked.push(input), { report: { checks: [], ok: true, generated_at: new Date().toISOString() }, cached: false }), last: () => undefined } as unknown as HealthCache;
    const { fake, events, store, link } = await setup({ health, cloud: { health_interval_seconds: 86_400 } });
    const reports = () => fake.requests.flatMap((r) => r.events).filter((e) => e.type === "health.report").length;
    link.start();
    await fake.waitFor(() => reports() === 1); // the first one goes out at once
    // Unrelated news waits for the interval.
    const job = newJob(store);
    events.emit("job.updated", { job: { ...job, runner_reason: "account a; skipped b" }, fields: ["runner_reason"] });
    await sleep(150);
    expect(reports()).toBe(1);
    events.emit("job.updated", { job: { ...job, runner: "codex", runner_requested: "claude", runner_reason: "fallback: claude failed (auth)", attempts: [{ runner: "claude", started_at: "", finished_at: "", status: "failed", failure: { kind: "auth", retryable: false, message: "401" } }] }, fields: ["attempts", "runner", "runner_reason"] });
    await fake.waitFor(() => reports() === 2);
    expect(asked.at(-1)).toMatchObject({ refresh: true });
  });

  it("replays recovery completed before subscription, including a previous crash and delayed pairing", async () => {
    const { fake, link, store, config } = await setup({ cloud: { enabled: false } });
    const old = newJob(store);
    store.update(old.id, { status: "running", result: SECRET });
    store.recoverOnStartup();
    // A second startup no longer returns the interrupted job: the persisted record must be replayed.
    expect(store.recoverOnStartup().interrupted).toEqual([]);
    link.start();
    await sleep(50);
    expect(fake.requests).toHaveLength(0);
    config.cloud.enabled = true;
    link.wake();
    await fake.waitFor(() => fake.requests.some((r) => r.events.some((e) => e.type === "job.finished")));
    const uploaded = fake.requests.flatMap((r) => r.events).find((e) => e.type === "job.finished")!;
    expect(uploaded.data).toMatchObject({ job: { id: old.id, status: "interrupted", outcome: "failed", result: "[redacted]" } });
    expect(uploaded.seq).not.toBeNull();
    await waitUntil(() => link.status().outbox_depth === 0);
  });

  it("reports jobs another process ran: a waiting one at connect, a later one once it ends, each once", async () => {
    const { fake, link, store, config } = await setup();
    config.cloud.snapshot_interval_seconds = 0.05;
    const cli = () => store.create({ skill: "hello", trigger: "cli", runner: "claude", source: { ip: "127.0.0.1", method: "LOCAL", path: "/hooks/hello", content_type: "application/json" }, event: event("hello") });
    const finished = (id: string) => fake.requests.flatMap((r) => r.events).filter((e) => e.type === "job.finished" && (e.data as { job: { id: string } }).job.id === id);
    const waiting = cli();
    store.update(waiting.id, { status: "succeeded", outcome: "needs_human", finished_at: new Date().toISOString() });
    const done = cli();
    store.update(done.id, { status: "succeeded", outcome: "completed", finished_at: new Date().toISOString() });
    const running = cli();
    store.update(running.id, { status: "running" });
    await sleep(1_100); // ids and the scan's cutoff have whole seconds
    link.start();
    await fake.waitFor(() => finished(waiting.id).length > 0);
    const later = cli();
    await sleep(150);
    expect(finished(running.id)).toHaveLength(0);
    for (const job of [running, later]) store.update(job.id, { status: "succeeded", outcome: "completed", result: SECRET, finished_at: new Date().toISOString() });
    link.wake();
    await fake.waitFor(() => finished(running.id).length > 0 && finished(later.id).length > 0);
    expect(finished(later.id)[0]!.data).toMatchObject({ job: { status: "succeeded", trigger: "cli", result: "[redacted]" } });
    await sleep(150);
    expect(new Set(finished(running.id).map((e) => e.id)).size).toBe(1);
    expect(finished(done.id)).toHaveLength(0);
  });

  it("keeps recovered terminal events durable across an unacknowledged link restart", async () => {
    const { fake, link, store, paths, config, registry, secrets } = await setup();
    const job = newJob(store);
    store.update(job.id, { status: "running" });
    store.recoverOnStartup();
    fake.ackEvents = false;
    link.start();
    await fake.waitFor(() => fake.requests.some((r) => r.events.some((e) => e.type === "job.finished")));
    const pending = fake.requests.flatMap((r) => r.events).find((e) => e.type === "job.finished")!;
    await link.stop("crash simulation");
    expect(link.status().outbox_depth).toBeGreaterThan(0);
    const restarted = new CloudLink({ paths, config, secrets, fileSecrets: secrets, events: new Events(silentLogger), logger: silentLogger, registry, store, serverState: () => undefined, localBaseUrl: () => undefined, env: {}, timing: TIMING });
    cleanups.push(() => restarted.stop("test"));
    const before = fake.requests.length;
    fake.ackEvents = true;
    restarted.start();
    await fake.waitFor(() => fake.requests.slice(before).some((r) => r.events.some((e) => e.id === pending.id)));
    await waitUntil(() => restarted.status().outbox_depth === 0);
  });

  it("uploads valid repo links in events and cloud job reads with locally declared public configuration", async () => {
    const { fake, link, events, store, paths, config } = await setup();
    upsertEnvVar(paths.envFile, "METER_REPO_SLUG", "ExampleOrg/example-repo");
    config.cloud.public_env = ["METER_REPO_SLUG"];
    link.start();
    await fake.waitFor(() => fake.requests.length >= 1);
    const job = newJob(store);
    const url = "https://github.com/ExampleOrg/example-repo/pull/16223";
    const finished = store.update(job.id, { status: "succeeded", response: { outcome: "completed", links: [{ url, title: "Fix", kind: "pull_request" }], summary: SECRET } });
    events.emit("job.finished", { job: finished });
    await fake.waitFor(() => fake.requests.some((r) => r.events.some((e) => e.type === "job.finished")));
    const uploaded = fake.requests.flatMap((r) => r.events).find((e) => e.type === "job.finished")!;
    expect(JSON.stringify(uploaded.data)).toContain(url);
    expect(JSON.stringify(uploaded.data)).not.toContain(SECRET);
    const results = await runCommands(fake, [cmd("public-read", "job.get", { id: job.id })]);
    expect(JSON.stringify(results["public-read"])).toContain(url);
    expect(JSON.stringify(results["public-read"])).not.toContain(SECRET);
  });

  it("opens with link.started and a snapshot, then uploads events redacted and scrubbed of .env values", async () => {
    const { fake, link, events, store } = await setup();
    link.start();
    await fake.waitFor(() => fake.requests.length >= 1);
    const first = fake.requests[0]!;
    expect(first.machine.id).toBe(fake.machineId);
    expect(first.status.link.mode).toBe("observe");
    expect(first.snapshot?.skills.map((s) => s.name)).toEqual(["hello"]);
    expect(first.events.map((e) => e.type)).toEqual(["link.started"]);
    expect(first.events[0]).toMatchObject({ id: `${fake.machineId}:1`, seq: 1 });
    expect(fake.authHeaders[0]).toBe(`Bearer ${fake.token}`);

    const job = newJob(store);
    const finished = store.update(job.id, { status: "succeeded", result: `used ${SECRET} to call the API`, command: ["claude", "-p", SECRET] });
    events.emit("server.stopping", { reason: "test", running: 0 }); // stays local
    events.emit("job.finished", { job: finished });
    await fake.waitFor(() => fake.requests.some((r) => r.events.some((e) => e.type === "job.finished")));
    const uploaded = fake.requests.flatMap((r) => r.events).find((e) => e.type === "job.finished")!;
    const data = uploaded.data as { job: Record<string, unknown> };
    expect(data.job.result).toBe("used [redacted] to call the API");
    expect(data.job.command).toBeUndefined();
    expect(fake.requests.flatMap((r) => r.events).some((e) => (e.type as string).startsWith("server."))).toBe(false);
    const everything = JSON.stringify(fake.requests);
    expect(everything).not.toContain(SECRET);
    expect(everything).not.toContain(fake.token);
    expect(fake.requests.slice(1).every((r) => r.snapshot === undefined)).toBe(true);
    await waitUntil(() => link.status().outbox_depth === 0);
    expect(link.status()).toMatchObject({ state: "connected", machine_id: fake.machineId, enabled: true, url: fake.url });
    expect(fake.invalid).toEqual([]);
  });

  it("runs read commands, refuses control commands in observe mode and reports every result", async () => {
    const { fake, link } = await setup();
    link.start();
    await fake.waitFor(() => fake.requests.length >= 1);
    const at = new Date().toISOString();
    const commands: Command[] = [
      { id: "c-ping", type: "ping", issued_at: at },
      { id: "c-jobs", type: "job.list", args: { limit: 5 }, issued_at: at },
      { id: "c-skill", type: "skill.get", args: { name: "hello" }, issued_at: at },
      { id: "c-missing", type: "skill.get", args: { name: "nope" }, issued_at: at },
      { id: "c-bad", type: "skill.get", args: {}, issued_at: at },
      { id: "c-run", type: "skill.run", args: { name: "hello" }, issued_at: at, requested_by: { kind: "user", name: "ada" } },
      { id: "c-old", type: "ping", issued_at: at, expires_at: "2020-01-01T00:00:00.000Z" },
      { id: "c-secrets", type: "secret.list", issued_at: at },
    ];
    for (const command of commands) fake.queueCommand(command);
    await fake.waitFor(() => commands.every((c) => fake.results.some((r) => r.command_id === c.id)));
    const byId = Object.fromEntries(fake.results.map((r) => [r.command_id, r]));
    expect(byId["c-ping"]).toMatchObject({ ok: true, result: { pong: true } });
    expect(byId["c-jobs"]).toMatchObject({ ok: true, result: { jobs: [], next_after: null } });
    expect(byId["c-skill"]).toMatchObject({ ok: true, result: { name: "hello", content: expect.stringContaining("name: hello") } });
    expect(byId["c-missing"]).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(byId["c-bad"]).toMatchObject({ ok: false, error: { code: "invalid_args" } });
    expect(byId["c-run"]).toMatchObject({ ok: false, error: { code: "denied_by_policy", message: expect.stringContaining("cloud.mode: control") } });
    expect(byId["c-old"]).toMatchObject({ ok: false, error: { code: "expired" } });
    expect(byId["c-secrets"]).toMatchObject({ ok: true, result: { names: ["SKILLHOOK_CLOUD_TOKEN", "SKILLHOOK_SECRET_HELLO"] } });
    expect(JSON.stringify(fake.results)).not.toContain(SECRET);
    await fake.waitFor(() => fake.requests.some((r) => r.ack.commands_received.includes("c-ping")));
    // A command the cloud sends again is answered from what was kept, not run twice.
    const pingFinished = byId["c-ping"]!.finished_at;
    const resent = fake.requests.length;
    fake.queueCommand(commands[0]!);
    await fake.waitFor(() => fake.requests.length >= resent + 3);
    expect(fake.results.filter((r) => r.command_id === "c-ping")).toHaveLength(1);
    expect(fake.results.find((r) => r.command_id === "c-ping")?.finished_at).toBe(pingFinished);
  });

  it("backs off and reports degraded on server errors, stops on a revoked token or an old protocol, and comes back", async () => {
    const { fake, link } = await setup();
    link.start();
    await fake.waitFor(() => fake.requests.length >= 1);
    fake.mode = "500";
    const before = fake.requests.length;
    await fake.waitFor(() => fake.requests.length >= before + 3);
    await waitUntil(() => link.status().state === "degraded");
    expect(link.status()).toMatchObject({ reason: "server_error", last_error: "boom" });
    fake.mode = "ok";
    await waitUntil(() => link.status().state === "connected");
    expect(link.status().last_error).toBeNull();
    fake.mode = "401";
    await waitUntil(() => link.status().reason === "token_revoked");
    expect(link.status().state).toBe("disconnected");
    fake.mode = "426";
    await waitUntil(() => link.status().reason === "upgrade_required");
    expect(link.status().last_error).toContain("protocol 2");
    fake.mode = "ok";
    await waitUntil(() => link.status().state === "connected");
    // Coming back after being cut off is a new session for the cloud.
    await fake.waitFor(() => fake.requests.flatMap((r) => r.events).filter((e) => e.type === "link.started").length >= 2);
  });

  it("treats a 403 the cloud did not write as a network block, not a disabled machine or a new session", async () => {
    const { fake, link } = await setup();
    const starts = () => fake.requests.flatMap((r) => r.events).filter((e) => e.type === "link.started").length;
    link.start();
    await waitUntil(() => link.status().state === "connected");
    fake.mode = "blocked";
    await waitUntil(() => link.status().state === "degraded");
    expect(link.status().reason).toBe("network");
    expect(link.status().last_error).toContain("403 from a firewall or proxy");
    fake.mode = "ok";
    await waitUntil(() => link.status().state === "connected");
    expect(starts()).toBe(1);
    fake.mode = "403";
    await waitUntil(() => link.status().reason === "machine_disabled");
    expect(link.status().state).toBe("disconnected");
  });

  it("halves the batch when the cloud says it is too large, and gives up on an event that never fits", async () => {
    const { fake, link, events, store } = await setup();
    link.start();
    await fake.waitFor(() => fake.requests.length >= 1);
    await waitUntil(() => link.status().outbox_depth === 0);
    fake.maxEventsPerRequest = 4;
    const job = newJob(store);
    for (let i = 0; i < 10; i++) events.emit("job.updated", { job, fields: ["pid"] });
    await waitUntil(() => link.status().outbox_depth === 0);
    expect(fake.tooLarge).toBeGreaterThanOrEqual(1);
    const delivered = fake.requests.filter((r) => r.events.length <= 4).flatMap((r) => r.events).filter((e) => e.type === "job.updated");
    expect(new Set(delivered.map((e) => e.seq)).size).toBe(10);
    fake.maxEventsPerRequest = 0;
    events.emit("job.updated", { job, fields: ["pid"] });
    await waitUntil(() => link.status().dropped_total === 1);
    fake.maxEventsPerRequest = Number.POSITIVE_INFINITY;
    await waitUntil(() => link.status().state === "connected" && link.status().outbox_depth === 0);
  });

  it("stores a rotated token and uses it from the next sync on", async () => {
    const { fake, link, paths } = await setup();
    link.start();
    await fake.waitFor(() => fake.requests.length >= 1);
    const rotated = "rotated-placeholder-token-000000000";
    fake.rotateTo = rotated;
    await waitUntil(() => readEnvFile(paths.envFile).SKILLHOOK_CLOUD_TOKEN === rotated);
    const count = fake.authHeaders.length;
    await fake.waitFor(() => fake.authHeaders.length >= count + 2);
    expect(fake.authHeaders.at(-1)).toBe(`Bearer ${rotated}`);
    expect(link.status().state).toBe("connected");
  });

  it("sends nothing while disabled, by config, by SKILLHOOK_NO_CLOUD or for a URL that is not https, and follows the config live", async () => {
    const off = await setup({ cloud: { enabled: false } });
    off.link.start();
    off.events.emit("job.finished", { job: newJob(off.store) }); // not spooled while disabled
    await sleep(120);
    expect(off.fake.requests).toHaveLength(0);
    expect(off.link.status()).toMatchObject({ state: "disabled", enabled: false, outbox_depth: 0 });
    // Enabled live, the way `skillhook cloud connect` does it through the config file and a reload.
    off.config.cloud.enabled = true;
    off.events.emit("config.changed", { changed: ["cloud"], applied: ["cloud"], restart_required: [], pending_restart: [], config: off.config });
    await off.fake.waitFor(() => off.fake.requests.length >= 1);
    expect(off.fake.requests[0]?.events.map((e) => e.type)).toContain("link.started");

    const killed = await setup({ env: { SKILLHOOK_NO_CLOUD: "1" } });
    killed.link.start();
    await sleep(120);
    expect(killed.fake.requests).toHaveLength(0);
    expect(killed.link.status()).toMatchObject({ state: "disabled", reason: "env_disabled", enabled: false });

    let calls = 0;
    const insecure = await setup({
      cloud: { url: "http://cloud.example.invalid" },
      fetchImpl: async () => {
        calls++;
        throw new Error("must not be called");
      },
    });
    insecure.link.start();
    await waitUntil(() => insecure.link.status().reason === "insecure_url");
    expect(insecure.link.status().state).toBe("disconnected");
    expect(calls).toBe(0);
  });

  it("hands hosted deliveries to the local server once, with the sender's address, and acknowledges each", async () => {
    const hits: { url: string; headers: IncomingHttpHeaders; body: string }[] = [];
    const local = createHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        hits.push({ url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
        const accepted = (req.url ?? "").startsWith("/hooks/hello");
        res.writeHead(accepted ? 202 : 401, { "content-type": "application/json" });
        res.end(JSON.stringify(accepted ? { ok: true, job_id: "20260928T120000Z-abcdef", status: "queued" } : { ok: false, error: "invalid_signature", message: "bad signature" }));
      });
    });
    const localUrl = await listen(local);
    cleanups.push(() => new Promise((resolve) => local.close(resolve)));
    const { fake, link, config } = await setup({ localBaseUrl: () => localUrl });
    link.start();
    const item = ingress({ id: "ing-1", query: { wait: "30", a: "1" }, headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=placeholder", host: "hooks.example", "x-forwarded-for": "10.9.9.9", "content-length": "7" } });
    fake.queueIngress(item);
    await fake.waitFor(() => fake.ingressAcks.some((a) => a.id === "ing-1"));
    expect(fake.ingressAcks.find((a) => a.id === "ing-1")).toEqual({ id: "ing-1", outcome: "accepted", http_status: 202, job_id: "20260928T120000Z-abcdef" });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.url).toBe("/hooks/hello?a=1");
    expect(hits[0]?.headers["x-forwarded-for"]).toBe("203.0.113.7");
    expect(hits[0]?.headers["x-skillhook-ingress-id"]).toBe("ing-1");
    expect(hits[0]?.headers["x-hub-signature-256"]).toBe("sha256=placeholder");
    expect(hits[0]?.headers.host).not.toBe("hooks.example");
    expect(hits[0]?.body).toBe('{"a":1}');
    // The cloud sends it again: acknowledged again, not delivered twice.
    fake.queueIngress(item);
    await fake.waitFor(() => fake.requests.filter((r) => r.ingress_acks.some((a) => a.id === "ing-1")).length >= 2);
    expect(hits).toHaveLength(1);
    // A delivery the local server refuses is acknowledged as rejected, with its reason.
    fake.queueIngress(ingress({ id: "ing-2", skill: "other", path: "/hooks/other" }));
    await fake.waitFor(() => fake.ingressAcks.some((a) => a.id === "ing-2"));
    expect(fake.ingressAcks.find((a) => a.id === "ing-2")).toMatchObject({ outcome: "rejected", http_status: 401, code: "invalid_signature", reason: "bad signature" });
    // cloud.ingress: false declines without touching the server.
    config.cloud.ingress = false;
    fake.queueIngress(ingress({ id: "ing-3" }));
    await fake.waitFor(() => fake.ingressAcks.some((a) => a.id === "ing-3"));
    expect(fake.ingressAcks.find((a) => a.id === "ing-3")).toMatchObject({ outcome: "rejected", http_status: 503, code: "ingress_disabled" });
    expect(hits).toHaveLength(2);
  });

  it("runs a hosted delivery through the real webhook pipeline: the signature is checked here, the record says ingress", async () => {
    let base = "";
    const ctx = await setup({ localBaseUrl: () => base });
    const { fake, link, paths, config, events, store, deliveryLog, registry, secrets } = ctx;
    const queue = new JobQueue({ store, config, registry, secrets, fileSecrets: secrets, logger: silentLogger, events });
    const server = createServer({ config, paths, store, queue, registry, secrets, logger: silentLogger, events, deliveryLog });
    base = await listen(server);
    cleanups.push(async () => {
      await queue.shutdown();
      await new Promise((resolve) => server.close(resolve));
    });
    link.start();
    fake.queueIngress(ingress({ id: "real-1", headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" }, body_base64: Buffer.from('{"name":"cloud"}').toString("base64"), source_ip: "203.0.113.8" }));
    fake.queueIngress(ingress({ id: "real-2", headers: { authorization: "Bearer wrong-placeholder", "content-type": "application/json" } }));
    await fake.waitFor(() => ["real-1", "real-2"].every((id) => fake.ingressAcks.some((a) => a.id === id)));
    const accepted = fake.ingressAcks.find((a) => a.id === "real-1")!;
    expect(accepted).toMatchObject({ outcome: "accepted", http_status: 202 });
    expect(fake.ingressAcks.find((a) => a.id === "real-2")).toMatchObject({ outcome: "rejected", http_status: 401, code: "invalid_token" });
    const records = deliveryLog.list({ limit: 10 }).deliveries;
    expect(records.find((d) => d.ingress_id === "real-1")).toMatchObject({ via: "ingress", outcome: "accepted", ip: "203.0.113.8", job_id: accepted.job_id });
    expect(records.find((d) => d.ingress_id === "real-2")).toMatchObject({ via: "ingress", outcome: "rejected", code: "invalid_token" });
    await waitUntil(() => store.get(accepted.job_id!)?.status === "succeeded", 15_000);
    await fake.waitFor(() => fake.requests.some((r) => r.events.some((e) => e.type === "job.finished" && (e.data as { job: { id: string } }).job.id === accepted.job_id)), 15_000);
    const uploadedDelivery = fake.requests.flatMap((r) => r.events).find((e) => e.type === "delivery.received" && (e.data as { delivery: { ingress_id?: string } }).delivery.ingress_id === "real-1");
    const uploaded = uploadedDelivery?.data as { delivery: Record<string, unknown>; body: { text: string } };
    expect(uploaded.delivery).toMatchObject({ via: "ingress", outcome: "accepted" });
    expect(JSON.parse(uploaded.body.text)).toEqual({ name: "cloud" }); // the job's payload.json, pretty-printed
    expect(JSON.stringify(fake.requests)).not.toContain(SECRET);
  });

  it("pauses and resumes a schedule from the cloud, and the next sync's snapshot says so", async () => {
    const { fake, link, paths, registry } = await setup({ control: true, cloud: { mode: "control" } });
    writeSkill(paths, "ticker", "description: tick\nskillhook:\n  webhook: false\n  schedule: \"*/10 * * * *\"");
    expect(registry.get("ticker")?.schedule).toBeDefined();
    link.start();
    await waitUntil(() => link.status().state === "connected");
    const paused = await runCommands(fake, [cmd("pause", "schedule.pause", { name: "ticker", reason: "too noisy" }), cmd("pause-plain", "schedule.pause", { name: "hello" }), cmd("pause-past", "schedule.pause", { name: "ticker", until: "2001-01-01T00:00:00.000Z" })]);
    expect(paused.pause).toMatchObject({ ok: true, result: { schedule: { skill: "ticker", next_due: null, paused: { by: "ada", reason: "too noisy" } } } });
    expect(paused["pause-plain"]).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(paused["pause-past"]).toMatchObject({ ok: false, error: { code: "invalid_args" } });
    await fake.waitFor(() => fake.requests.some((r) => r.snapshot?.schedules.some((s) => s.skill === "ticker" && (s as { paused?: { reason?: string } }).paused?.reason === "too noisy")));
    const resumed = await runCommands(fake, [cmd("resume", "schedule.resume", { name: "ticker" })]);
    expect(resumed.resume).toMatchObject({ ok: true, result: { schedule: { skill: "ticker", paused: null } } });
    expect(readScheduleStates(paths.jobsDir).ticker?.paused).toBeUndefined();
  });

  it("keeps worktree roots local through snapshots, changes and config commands", async () => {
    const { fake, link, config, events } = await setup({ control: true, cloud: { mode: "control" } });
    config.resource_worktrees = { tests: "/local-only/fixture-root" };
    link.start();
    await waitUntil(() => link.status().state === "connected");
    events.emit("config.changed", { changed:["resource_worktrees"],applied:["resource_worktrees"],pending_restart:[],restart_required:[],config });
    const results = await runCommands(fake,[cmd("get-roots","config.get"),cmd("set-roots","config.patch",{set:{"resource_worktrees.tests":"/tmp"}})]);
    expect(results["get-roots"]).toMatchObject({ok:true});
    expect(results["set-roots"]).toMatchObject({ok:false,error:{code:"denied_by_policy"}});
    expect(JSON.stringify(fake.requests)).not.toContain("/local-only/fixture-root");
  });

  it("pins pooled prompts to a local seat and exact project, including across queue delays", async () => {
    const { fake, link, store, queue, config } = await setup({
      control: true, projects: ["repos/MeterApp/web", "repos/MeterApp/other"],
      cloud: { mode: "control", pool_seats: { build: { id: "worker", projects: ["MeterApp/web"] } } },
      accounts: { build: { runner: "claude", kind: "api_key" } },
      extraEnv: { SKILLHOOK_ACCOUNT_BUILD_API_KEY: "placeholder-test-pool-credential" },
    });
    const args = { project: "MeterApp/web", prompt: "Test the release.", runner: "claude", pool: { account: "build", seat: "worker" } };
    link.start();
    await waitUntil(() => link.status().state === "connected");
    const first = await runCommands(fake, [
      cmd("route", "job.prompt", args),
      cmd("wrong", "job.prompt", { ...args, pool: { ...args.pool, seat: "other" } }),
      cmd("provider", "job.prompt", { ...args, runner: "codex" }),
      cmd("project", "job.prompt", { ...args, project: "MeterApp/other" }),
      cmd("suffix", "job.prompt", { ...args, project: "web" }),
      cmd("access", "config.patch", { set: { "cloud.pool_seats.build.id": "other" } }),
      cmd("profile", "config.patch", { set: { "accounts.build.kind": "login" } }),
      cmd("profiles", "config.patch", { unset: ["accounts"] }),
      cmd("tracing", "config.patch", { set: { resource_tracing: "directory" } }),
    ]);
    for (const name of ["wrong", "provider", "project", "suffix"]) expect(first[name]).toMatchObject({ ok: false });
    for (const name of ["access", "tracing", "profile", "profiles"]) expect(first[name]).toMatchObject({ ok: false, error: { code: "denied_by_policy" } });
    const id = (first.route!.result as { job_id: string }).job_id;
    await waitUntil(() => !!store.get(id)?.finished_at);
    expect(store.get(id)).toMatchObject({ account: "build", status: "succeeded", pool_seat: "worker" });
    expect(JSON.stringify(fake.requests)).not.toContain("placeholder-test-pool-credential");
    await queue!.drain(0);
    const pending = await runCommands(fake, [cmd("queued", "job.prompt", args)]);
    const queued = (pending.queued!.result as { job_id: string }).job_id;
    config.cloud.pool_seats = {};
    queue!.resumeDispatch();
    await waitUntil(() => !!store.get(queued)?.finished_at);
    expect(store.get(queued)).toMatchObject({ status: "failed", error: expect.stringContaining("no longer authorised") });
    expect(store.get(queued)?.command).toBeUndefined();
  });

  it("prompts a linked project and follows up on the task from the cloud, in one thread", async () => {
    const { fake, link, store, paths } = await setup({ control: true, cloud: { mode: "control" }, projects: ["repos/MeterApp/web"] });
    link.start();
    await waitUntil(() => link.status().state === "connected");
    await fake.waitFor(() => fake.requests.some((r) => r.snapshot?.projects.some((p) => (p as { name?: string }).name === "MeterApp/web")));
    const first = await runCommands(fake, [cmd("prompt", "job.prompt", { project: "web", prompt: "Fix the flaky test." }), cmd("prompt-missing", "job.prompt", { project: "nope", prompt: "x" }), cmd("prompt-path", "job.prompt", { project: "/etc", prompt: "x" })]);
    expect(first.prompt).toMatchObject({ ok: true, result: { accepted: true, project: "MeterApp/web" } });
    expect(first["prompt-missing"]).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(first["prompt-path"]).toMatchObject({ ok: false, error: { code: "not_found" } });
    const jobId = (first.prompt as { result: { job_id: string } }).result.job_id;
    expect(store.get(jobId)).toMatchObject({ skill: "prompt", trigger: "api", project: "MeterApp/web", cwd: path.join(paths.home, "repos/MeterApp/web") });
    await waitUntil(() => store.get(jobId)?.status === "succeeded", 15_000);
    const followed = await runCommands(fake, [cmd("follow", "job.followup", { id: jobId, message: "Also add a test." }), cmd("follow-missing", "job.followup", { id: "20260101T000000Z-nopenp", message: "x" })]);
    expect(followed.follow).toMatchObject({ ok: true, result: { job_id: jobId, thread_id: jobId, delivered: "resumed" } });
    expect(followed["follow-missing"]).toMatchObject({ ok: false, error: { code: "not_found" } });
    const resumeId = (followed.follow as { result: { resume_job_id: string } }).result.resume_job_id;
    expect(store.get(resumeId)).toMatchObject({ trigger: "resume", resume_of: jobId, thread_id: jobId, answer: { text: "Also add a test.", by: "ada", follow_up: true } });
    await fake.waitFor(() => fake.requests.some((r) => r.events.some((e) => e.type === "job.queued" && (e.data as { job: { id: string; thread_id?: string } }).job.thread_id === jobId)));
  });

  it("closes a job waiting for a person from the cloud without resuming it, and uploads the closure", async () => {
    const { fake, link, store } = await setup({ control: true, cloud: { mode: "control" } });
    link.start();
    await waitUntil(() => link.status().state === "connected");
    const stale = store.create({ skill: "hello", trigger: "webhook", runner: "claude", source: { ip: "203.0.113.1", method: "POST", path: "/hooks/hello", content_type: "application/json" }, event: event("hello") });
    store.update(stale.id, { status: "succeeded", outcome: "needs_human", response: { outcome: "needs_human", summary: "Revert the deploy?" }, finished_at: new Date().toISOString() });
    const done = await runCommands(fake, [cmd("close", "job.close", { id: stale.id, reason: "The error stopped by itself." }), cmd("close-again", "job.close", { id: stale.id }), cmd("close-missing", "job.close", { id: "20260101T000000Z-nopenp" })]);
    expect(done.close).toMatchObject({ ok: true, result: { job_id: stale.id, closed: { by: "ada", reason: "The error stopped by itself." } } });
    expect(done["close-again"]).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(done["close-missing"]).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(store.get(stale.id)).toMatchObject({ closed: { by: "ada" } });
    expect(store.get(stale.id)?.answer).toBeUndefined();
    expect(store.list().some((j) => j.resume_of === stale.id)).toBe(false);
    await fake.waitFor(() => fake.requests.some((r) => r.events.some((e) => e.type === "job.updated" && (e.data as { job: { id: string; closed?: { reason?: string } }; fields: string[] }).job.closed?.reason === "The error stopped by itself." && (e.data as { fields: string[] }).fields.includes("closed"))));
  });

  it("still runs a command whose answer it dropped to report a local event", async () => {
    let drop = true;
    const { fake, link, store } = await setup({
      control: true,
      cloud: { mode: "control" },
      // The cloud handed the command out, then the machine gave the request up: what wake() does to an idle request.
      fetchImpl: async (input, init) => {
        const response = await fetch(input, init);
        if (!drop || !(await response.clone().text()).includes('"dropped-once"')) return response;
        drop = false;
        throw new DOMException("woken up", "AbortError");
      },
    });
    link.start();
    await waitUntil(() => link.status().state === "connected");
    const { "dropped-once": result } = await runCommands(fake, [cmd("dropped-once", "skill.run", { name: "hello", payload: {} })]);
    expect(drop).toBe(false);
    expect(result).toMatchObject({ ok: true, result: { accepted: true } });
    expect(store.list({ skill: "hello" })).toHaveLength(1);
  });

  it("acts on the machine in control mode: runs, tests, replays, answers, patches config within bounds, restarts after the answer", async () => {
    const { fake, link, store, paths, config, restarts, registry } = await setup({ control: true, cloud: { mode: "control" } });
    link.start();
    await waitUntil(() => link.status().state === "connected");
    const first = await runCommands(fake, [cmd("run", "skill.run", { name: "hello", payload: { name: "cloud" }, model: "haiku" }), cmd("test", "skill.test", { skill_md: "---\nname: scratch\ndescription: Scratch.\n---\nTry it.\n", payload: { x: 1 } }), cmd("nosuch", "skill.run", { name: "nope" })]);
    expect(first.run).toMatchObject({ ok: true, result: { accepted: true, skill: "hello", runner: "claude" } });
    expect(first.test).toMatchObject({ ok: true, result: { accepted: true, skill: "scratch", adhoc: true } });
    expect(first.nosuch).toMatchObject({ ok: false, error: { code: "not_found" } });
    const runId = (first.run!.result as { job_id: string }).job_id;
    await waitUntil(() => store.get(runId)?.status === "succeeded", 15_000);
    const run = store.get(runId)!;
    expect(run).toMatchObject({ trigger: "api", model: "haiku", source: { method: "CLOUD" } });
    expect(store.readEvent(runId).headers).toMatchObject({ "x-skillhook-cloud-user": "ada", "user-agent": "skillhook-cloud" });

    // A job that ended needing a person, answered from the dashboard: a resume job continues its session.
    const needy = store.create({ skill: "hello", trigger: "webhook", runner: "claude", source: { ip: "203.0.113.1", method: "POST", path: "/hooks/hello", content_type: "application/json" }, event: event("hello") });
    store.update(needy.id, { status: "succeeded", outcome: "needs_human", response: { outcome: "needs_human", summary: "Which branch?" }, session_id: "sess-placeholder", finished_at: new Date().toISOString() });
    const second = await runCommands(fake, [
      cmd("replay", "job.replay", { id: runId }),
      cmd("cancel", "job.cancel", { id: runId }),
      cmd("answer", "job.answer", { id: needy.id, answer: "main" }),
      cmd("answer-again", "job.answer", { id: needy.id, answer: "main" }),
      cmd("patch", "config.patch", { set: { concurrency: 3 } }),
      cmd("patch-runner", "config.patch", { set: { "runners.claude.command": "/bin/sh" } }),
      cmd("patch-public-env", "config.patch", { set: { "cloud.public_env": ["API_TOKEN"] } }),
      cmd("patch-cloud", "config.patch", { set: { "cloud.mode": "observe" } }),
      cmd("patch-bad", "config.patch", { set: { concurrency: "lots" } }),
      cmd("sched", "schedule.run", { name: "hello" }),
      cmd("update", "update.install", {}),
    ]);
    expect(second.replay).toMatchObject({ ok: true, result: { accepted: true, replay_of: { job: runId } } });
    expect(second.cancel).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(second.answer).toMatchObject({ ok: true, result: { job_id: needy.id, delivered: "resumed", answer: { text: "main", by: "ada" } } });
    expect(store.get(needy.id)?.resolved_by).toBe((second.answer!.result as { resume_job_id: string }).resume_job_id);
    expect(second["answer-again"]).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(second.patch).toMatchObject({ ok: true, result: { applied: ["concurrency"] } });
    expect(config.concurrency).toBe(3);
    expect(second["patch-runner"]).toMatchObject({ ok: false, error: { code: "denied_by_policy" } });
    expect(second["patch-public-env"]).toMatchObject({ ok: false, error: { code: "denied_by_policy" } });
    expect(second["patch-cloud"]).toMatchObject({ ok: false, error: { code: "denied_by_policy" } });
    expect(second["patch-bad"]).toMatchObject({ ok: false, error: { code: "invalid_args" } });
    expect(config.cloud.mode).toBe("control");
    expect(second.sched).toMatchObject({ ok: false, error: { code: "conflict", message: expect.stringContaining("no schedule") } });
    expect(second.update).toMatchObject({ ok: true, result: { installed: true, latest: "0.4.1" } });

    // A restart waits until the cloud has the answer.
    const third = await runCommands(fake, [cmd("restart", "service.restart", { when: "idle", wait_seconds: 5 })]);
    expect(third.restart).toMatchObject({ ok: true, result: { restarting: true, when: "idle", wait_seconds: 5 } });
    await waitUntil(() => restarts.length === 1);
    expect(restarts[0]).toEqual({ force: false, waitSeconds: 5 });

    // Skills written and removed from the dashboard: validated, never for a repository's hook, kept when removed.
    const skillMd = "---\nname: cloudy\ndescription: From the cloud.\n---\nDo cloudy things.\n";
    const fourth = await runCommands(fake, [
      cmd("put", "skill.put", { name: "cloudy", content: skillMd }),
      cmd("put-open", "skill.put", { name: "wide-open", content: "---\nname: wide-open\ndescription: Open.\nskillhook:\n  auth:\n    type: none\n---\nBody\n" }),
      cmd("put-mismatch", "skill.put", { name: "other", content: skillMd }),
    ]);
    expect(fourth.put).toMatchObject({ ok: true, result: { name: "cloudy", created: true, secret_env: "SKILLHOOK_SECRET_CLOUDY", secret_configured: false } });
    expect(readFileSync(path.join(paths.skillsDir, "cloudy", "SKILL.md"), "utf8")).toBe(skillMd);
    expect(registry.get("cloudy")?.description).toBe("From the cloud.");
    // The cloud learns of it right away, not at the next scheduled snapshot: the sync after the command carries one.
    await fake.waitFor(() => fake.requests.some((r) => r.snapshot?.skills.some((s) => s.name === "cloudy")));
    expect(fourth["put-open"]).toMatchObject({ ok: false, error: { code: "invalid_args", message: expect.stringContaining("allow_unauthenticated") } });
    expect(fourth["put-mismatch"]).toMatchObject({ ok: false, error: { code: "invalid_args" } });
    const fifth = await runCommands(fake, [cmd("delete", "skill.delete", { name: "cloudy" }), cmd("delete-missing", "skill.delete", { name: "cloudy-nope" })]);
    const keptAt = (fifth.delete!.result as { kept_at: string }).kept_at;
    expect(fifth.delete).toMatchObject({ ok: true, result: { removed: true, restorable: true } });
    expect(existsSync(path.join(paths.skillsDir, "cloudy"))).toBe(false);
    expect(readFileSync(path.join(keptAt, "SKILL.md"), "utf8")).toBe(skillMd);
    expect(keptAt.startsWith(path.join(paths.jobsDir, ".removed-skills"))).toBe(true);
    expect(fifth["delete-missing"]).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(JSON.stringify(fake.results)).not.toContain(SECRET);
  });

  it("generates secrets only sealed to whoever asked, and sets one sealed to this machine when allow-listed", async () => {
    const machine = machineKeyPair();
    const { fake, link, paths, config } = await setup({ control: true, cloud: { mode: "control" }, extraEnv: { SKILLHOOK_CLOUD_PRIVATE_KEY: machine.privateKey } });
    link.start();
    await waitUntil(() => link.status().state === "connected");
    const requester = machineKeyPair(); // stands in for the dashboard user's browser key
    const results = await runCommands(fake, [
      cmd("gen", "secret.generate", { name: "hello", force: true, recipient_key: requester.publicKey }),
      cmd("gen-plain", "secret.generate", { name: "hello", force: true }),
      cmd("gen-cloud", "secret.generate", { name: "SKILLHOOK_CLOUD_TOKEN", force: true, recipient_key: requester.publicKey }),
      cmd("gen-admin", "secret.generate", { name: "admin", force: true, recipient_key: requester.publicKey }),
      cmd("set-denied", "secret.set", { name: "PLACEHOLDER_API_KEY", sealed: sealForRecipient("placeholder-set-value", machine.publicKey) }),
      // A skill cannot name one of the machine's own credentials as its secret, so none can be reached through one.
      cmd("put-sneaky", "skill.put", { name: "sneaky", content: "---\nname: sneaky\ndescription: x\nskillhook:\n  auth: { type: bearer, secret_env: SKILLHOOK_CLOUD_API_URL }\n---\nhi\n" }),
    ]);
    expect(results.gen).toMatchObject({ ok: true, sensitive: true, result: { secret_env: "SKILLHOOK_SECRET_HELLO", generated: true } });
    const opened = openSealed(results.gen!.sealed!, requester.privateKey);
    expect(readEnvFile(paths.envFile).SKILLHOOK_SECRET_HELLO).toBe(opened);
    expect(opened).not.toBe(SECRET);
    expect(JSON.stringify(results.gen)).not.toContain(opened);
    expect(results["gen-plain"]).toMatchObject({ ok: false, error: { code: "invalid_args", message: expect.stringContaining("recipient_key") } });
    expect(results["gen-cloud"]).toMatchObject({ ok: false, error: { code: "denied_by_policy", message: "SKILLHOOK_CLOUD_TOKEN is this machine's own credential: it is not generated from the cloud" } });
    expect(results["gen-admin"]).toMatchObject({ ok: false, error: { code: "denied_by_policy", message: expect.stringContaining("SKILLHOOK_ADMIN_TOKEN is this machine's own credential") } });
    expect(results["put-sneaky"]).toMatchObject({ ok: false, error: { code: "invalid_args", message: expect.stringContaining("skillhook's own credentials") } });
    expect(results["set-denied"]).toMatchObject({ ok: false, error: { code: "denied_by_policy", message: expect.stringContaining("allow_commands") } });
    // The machine owner allow-lists it; the cloud still only ever sees the sealed value.
    config.cloud.allow_commands = ["secret.set"];
    const set = await runCommands(fake, [
      cmd("set", "secret.set", { name: "PLACEHOLDER_API_KEY", sealed: sealForRecipient("placeholder-set-value", machine.publicKey) }),
      cmd("set-garbled", "secret.set", { name: "OTHER_PLACEHOLDER", sealed: sealForRecipient("x", machineKeyPair().publicKey) }),
      cmd("set-admin", "secret.set", { name: "SKILLHOOK_ADMIN_TOKEN", sealed: sealForRecipient("placeholder-admin", machine.publicKey) }),
      cmd("set-key-url", "secret.set", { name: "SKILLHOOK_CLOUD_API_URL", sealed: sealForRecipient("https://elsewhere.example.invalid", machine.publicKey) }),
    ]);
    expect(set.set).toMatchObject({ ok: true, result: { secret_env: "PLACEHOLDER_API_KEY", set: true } });
    expect(readEnvFile(paths.envFile).PLACEHOLDER_API_KEY).toBe("placeholder-set-value");
    expect(set["set-garbled"]).toMatchObject({ ok: false, error: { code: "invalid_args" } });
    expect(set["set-admin"]).toMatchObject({ ok: false, error: { code: "denied_by_policy" } });
    expect(set["set-key-url"]).toMatchObject({ ok: false, error: { code: "denied_by_policy" } });
    expect(readEnvFile(paths.envFile).SKILLHOOK_CLOUD_API_URL).toBeUndefined();
    // The same command id again is not run twice, and a sensitive result is not kept for retries.
    const count = fake.results.length;
    fake.queueCommand(cmd("gen", "secret.generate", { name: "hello", force: true, recipient_key: requester.publicKey }));
    await waitUntil(() => fake.results.length === count || fake.requests.length > 0);
    await sleep(200);
    expect(readEnvFile(paths.envFile).SKILLHOOK_SECRET_HELLO).toBe(opened);
  });

  it("streams a watched job's output and uploads a large artifact in chunks", async () => {
    const { fake, link, store, paths } = await setup({ control: true, cloud: { mode: "control" }, extraEnv: { FAKE_CLAUDE_SLEEP_MS: "2500" } });
    writeSkill(paths, "slow", "description: slow\nskillhook:\n  env: [FAKE_CLAUDE_SLEEP_MS]");
    link.start();
    await waitUntil(() => link.status().state === "connected");
    const started = await runCommands(fake, [cmd("slow", "skill.run", { name: "slow" })]);
    const jobId = (started.slow!.result as { job_id: string }).job_id;
    await waitUntil(() => store.get(jobId)?.status === "running");
    const watched = await runCommands(fake, [cmd("watch", "job.watch", { id: jobId, ttl_s: 60 })]);
    expect(watched.watch).toMatchObject({ ok: true, result: { job_id: jobId, stream: "stdout", watching: 1 } });
    const outputs = () => fake.requests.flatMap((r) => r.events).filter((e): e is EventEnvelope => e.type === "job.output" && (e.data as { job_id: string }).job_id === jobId);
    await fake.waitFor(() => outputs().some((e) => (e.data as { eof?: boolean }).eof === true), 20_000);
    const text = outputs().map((e) => (e.data as { chunk: string }).chunk).join("");
    expect(text).toContain('"subtype":"init"');
    expect(text).toContain("FAKE OK");
    expect(outputs().every((e) => e.seq === null)).toBe(true);
    expect(outputs().at(-1)?.data).toMatchObject({ eof: true, status: "succeeded" });
    expect(fake.requests.some((r) => r.status.link.watched_jobs === 1)).toBe(true);
    await waitUntil(() => link.status().watched_jobs === 0);

    // An artifact larger than the inline limit goes up in chunks with its sha256.
    const stdout = store.pathsFor(jobId).stdout;
    const big = `${"x".repeat(1024 * 1024 + 100)}\nand ${SECRET} too\n`;
    writeFileSync(stdout, big);
    const art = await runCommands(fake, [cmd("art", "job.artifact", { id: jobId, name: "stdout", max_inline_bytes: 1024 }), cmd("small", "job.artifact", { id: jobId, name: "prompt" })]);
    expect(art.art).toMatchObject({ ok: true, result: { uploaded: true, chunks: 2 } });
    const uploaded = fake.artifacts.get(`${jobId}/stdout`)!;
    const data = Buffer.concat(uploaded.chunks).toString("utf8");
    expect(data).toContain("and [redacted] too");
    expect(data).not.toContain(SECRET);
    expect(uploaded.sha256).toBe(createHash("sha256").update(Buffer.from(data)).digest("hex"));
    expect(uploaded.ranges[0]).toMatch(/^bytes 0-1048575\/\d+$/);
    expect((art.art!.result as { sha256: string }).sha256).toBe(uploaded.sha256);
    expect(art.small).toMatchObject({ ok: true, result: { name: "prompt", truncated: false, text: expect.stringContaining("# Skill: slow") } });

    // An organisation that keeps no bodies says so in its hints: the artifacts that hold the body stay here then too.
    fake.hints = { upload_payloads: false };
    const hinted = await runCommands(fake, [cmd("hinted", "job.artifact", { id: jobId, name: "prompt" }), cmd("hinted-stdout", "job.artifact", { id: jobId, name: "stdout", max_inline_bytes: 64 })]);
    expect(hinted.hinted).toMatchObject({ ok: false, error: { code: "denied_by_policy", message: expect.stringContaining("or the organisation keeps none") } });
    expect(hinted["hinted-stdout"]).toMatchObject({ ok: true });
  });

  it("checks the runners once it connects, so their readiness reaches the cloud before any job runs", async () => {
    let checks = 0;
    const { fake, link } = await setup({
      readiness: (events) =>
        ({
          all: async () => {
            checks++;
            const readiness = { runner: "claude", found: true, ready: false, authenticated: false, detail: "not logged in", checked_at: new Date().toISOString() };
            events.emit("runners.changed", { runner: "claude", readiness } as never);
            return [readiness];
          },
          last: () => undefined,
        }) as unknown as ReadinessCache,
    });
    link.start();
    await fake.waitFor(() => fake.requests.some((r) => r.events.some((e) => e.type === "runners.changed")));
    const changed = fake.requests.flatMap((r) => r.events).find((e) => e.type === "runners.changed")!;
    expect(changed.data).toMatchObject({ runner: "claude", readiness: { ready: false, authenticated: false } });
    expect(checks).toBe(1);
  });

  it("checks the accounts once it connects and uploads account events without directories, secrets or whole emails", async () => {
    const asked: string[] = [];
    const { fake, link, events } = await setup({
      accounts: { work: { runner: "claude" }, ci: { runner: "claude", kind: "token" } },
      readiness: (bus) =>
        ({
          all: async () => [],
          get: async (_runner: string, options: { account?: { name: string; dir: string } }) => {
            const account = options.account!;
            asked.push(account.name);
            const readiness = { runner: "claude", account: account.name, found: true, path: "/opt/claude/bin/claude", config_dir: account.dir, ready: false, authenticated: false, expired: true, identity: { email: "ada.lovelace@example.com", org: "Ada's Organization" }, detail: `login expired for ada.lovelace@example.com (${SECRET})`, hint: `skillhook accounts login ${account.name}`, checked_at: new Date().toISOString() };
            bus.emit("account.changed", { account: account.name, runner: "claude", readiness } as never);
            return readiness;
          },
          last: () => undefined,
        }) as unknown as ReadinessCache,
    });
    link.start();
    await fake.waitFor(() => fake.requests.flatMap((r) => r.events).filter((e) => e.type === "account.changed").length === 2);
    expect(asked.sort()).toEqual(["ci", "work"]);
    const changed = fake.requests.flatMap((r) => r.events).find((e) => e.type === "account.changed" && (e.data as { account: string }).account === "work")!;
    expect(changed.data).toEqual({ account: "work", runner: "claude", readiness: { runner: "claude", account: "work", found: true, ready: false, authenticated: false, expired: true, identity: { email: "a…@example.com", org: "Ada's Organization" }, detail: "login expired for a…@example.com ([redacted])", hint: "skillhook accounts login work", checked_at: expect.any(String) } });

    const resets = new Date(Date.now() + 3_600_000).toISOString();
    events.emit("account.updated", {
      account: "work",
      reason: "limited",
      state: {
        last_used_at: resets,
        last_job: "20261023T101500Z-a1b2c3",
        last_failure: { kind: "usage_limit", at: resets, job: "20261023T101500Z-a1b2c3", message: `${"limit ".repeat(200)} ada@example.com`, stack: "dropped" },
        limited_until: resets,
        limited_reason: "5h limit reached",
        identity: { email: "ada@example.com", plan: "max", checked_at: resets, token: SECRET },
        usage: { fetched_at: resets, plan: "max", windows: [{ id: "five_hour", label: "5h", used_percent: 100, resets_at: resets, raw: { x: 1 } }], credits: { enabled: false } },
        dir: "/Users/ada/.skillhook/accounts/work",
      },
    } as never);
    await fake.waitFor(() => fake.requests.some((r) => r.events.some((e) => e.type === "account.updated")));
    const updated = fake.requests.flatMap((r) => r.events).find((e) => e.type === "account.updated")!;
    const state = (updated.data as { state: Record<string, unknown> }).state;
    expect(updated.data).toMatchObject({ account: "work", reason: "limited" });
    expect(state).toMatchObject({ limited_until: resets, limited_reason: "5h limit reached", identity: { email: "a…@example.com", plan: "max", checked_at: resets }, usage: { plan: "max", windows: [{ id: "five_hour", label: "5h", used_percent: 100, resets_at: resets }], credits: { enabled: false } } });
    expect(Object.keys(state).sort()).toEqual(["identity", "last_failure", "last_job", "last_used_at", "limited_reason", "limited_until", "usage"]);
    expect(Object.keys(state.last_failure as object).sort()).toEqual(["at", "job", "kind", "message"]);
    expect(Buffer.byteLength((state.last_failure as { message: string }).message)).toBeLessThanOrEqual(500);
    const text = JSON.stringify(updated.data);
    for (const leaked of [SECRET, "ada@example.com", "accounts/work", "raw", "stack"]) expect(text).not.toContain(leaked);
  });

  it("reports a persisted billing hold on connect even when the refusal preceded the link", async () => {
    const { fake, link, paths } = await setup({ accounts: { work: { runner: "claude" } } });
    const at = new Date().toISOString();
    new AccountStateStore(paths.jobsDir).update("work", { last_used_at: at, last_failure: { kind: "billing", at } });
    link.start();
    await fake.waitFor(() => fake.requests.some((r) => r.events.some((e) => e.type === "account.updated")));
    const event = fake.requests.flatMap((r) => r.events).find((e) => e.type === "account.updated")!;
    expect(event.data).toMatchObject({ account: "work", reason: "billing_lapsed", state: { last_failure: { kind: "billing" } } });
  });

  it("answers accounts.get in observe mode with each account as the cloud may see it", async () => {
    const { fake, link, paths } = await setup({
      extraEnv: { SKILLHOOK_ACCOUNT_API_API_KEY: "sk-ant-account-key-123456" },
      accounts: { api: { runner: "claude", kind: "api_key", label: "billing: ada@example.com" }, gone: { runner: "claude", dir: "/nonexistent/skillhook-accounts/gone" } },
    });
    new AccountStateStore(paths.jobsDir).update("api", { identity: { email: "ada@example.com", checked_at: new Date().toISOString() }, usage: { fetched_at: new Date().toISOString(), windows: [{ id: "seven_day", label: "weekly", used_percent: 42 }] } });
    link.start();
    const results = await runCommands(fake, [cmd("acc", "accounts.get", {}), cmd("one", "accounts.get", { account: "gone" }), cmd("nosuch", "accounts.get", { account: "nope" }), cmd("bad", "accounts.get", { usage: "yes" })]);
    expect(results.acc).toMatchObject({ ok: true });
    const report = results.acc!.result as { accounts: Record<string, unknown>[]; needs_attention: string[] };
    const api = report.accounts.find((a) => a.name === "api")!;
    const gone = report.accounts.find((a) => a.name === "gone")!;
    expect(api).toMatchObject({ runner: "claude", kind: "api_key", label: "billing: a…@example.com", status: "ready", ready: true, secret_env: "SKILLHOOK_ACCOUNT_API_API_KEY", identity: { email: "a…@example.com" }, usage: { windows: [{ id: "seven_day", used_percent: 42 }] }, jobs_24h: { total: 0 } });
    expect(gone).toMatchObject({ status: "needs_login", attention: expect.arrayContaining([expect.objectContaining({ code: "dir_missing", fix: "skillhook accounts login gone" })]) });
    expect(report.needs_attention).toContain("gone");
    for (const account of report.accounts) {
      expect(account).not.toHaveProperty("dir");
      expect(account.readiness).not.toHaveProperty("path");
      expect(account.readiness).not.toHaveProperty("config_dir");
    }
    expect(JSON.stringify(results.acc)).not.toContain("sk-ant-account-key-123456");
    expect(JSON.stringify(results.acc)).not.toContain("ada@example.com");
    expect((results.one!.result as { accounts: { name: string }[] }).accounts.map((a) => a.name)).toEqual(["gone"]);
    expect(results.nosuch).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(results.bad).toMatchObject({ ok: false, error: { code: "invalid_args" } });
  });

  it("reads the CLIs in observe mode and signs one in with a token sealed to the machine in control mode", async () => {
    const machine = machineKeyPair();
    const cliHome = tempHome("skillhook-clis-");
    const { bin } = installFakeCli(cliHome);
    const envFile = path.join(cliHome.home, "cli.env");
    const clis = new CliManager({ envFile, jobsDir: cliHome.jobsDir, catalog: FAKE_CLI_SPECS, baseEnv: () => ({ PATH: bin, HOME: cliHome.home }), timeouts: { check: 5_000, install: 5_000, login: 5_000, step: 5_000 } });
    const { fake, link, config } = await setup({ clis, extraEnv: { SKILLHOOK_CLOUD_PRIVATE_KEY: machine.privateKey } });
    link.start();
    const first = await runCommands(fake, [cmd("list", "clis.get", { refresh: true }), cmd("install-observe", "cli.install", { cli: "fake2" }), cmd("missing", "clis.get", { cli: "nope" })]);
    const fakeCli = (first.list!.result as { clis: Record<string, unknown>[] }).clis.find((c) => c.id === "fake")!;
    expect(fakeCli).toMatchObject({ installed: true, version: "1.2.3", signed_in: false, update_available: true });
    expect(fakeCli).not.toHaveProperty("path");
    // The token variables arrive by name: an upload drops every key called `env`.
    expect(fakeCli.login).toEqual({ browser: true, input: null, token: [{ name: "FAKE_TOKEN", label: "Token" }], manual: null });
    expect(first["install-observe"]).toMatchObject({ ok: false, error: { code: "denied_by_policy" } });
    expect(first.missing).toMatchObject({ ok: false, error: { code: "not_found" } });

    config.cloud.mode = "control";
    const second = await runCommands(fake, [
      cmd("login", "cli.login", { cli: "fake", method: "token", sealed: sealForRecipient(JSON.stringify({ FAKE_TOKEN: "good" }), machine.publicKey) }),
      cmd("login-unsealed", "cli.login", { cli: "fake", method: "token" }),
      cmd("login-garbled", "cli.login", { cli: "fake2", method: "token", sealed: sealForRecipient("not json", machine.publicKey) }),
    ]);
    expect(second.login).toMatchObject({ ok: true, result: { cli: "fake", operation: { kind: "login", method: "token" } } });
    expect(second["login-unsealed"]).toMatchObject({ ok: false, error: { code: "invalid_args" } });
    expect(second["login-garbled"]).toMatchObject({ ok: false, error: { code: "invalid_args" } });
    await clis.settled("fake");
    const third = await runCommands(fake, [cmd("after", "clis.get", { cli: "fake" })]);
    expect((third.after!.result as { clis: unknown[] }).clis[0]).toMatchObject({ signed_in: true, auth: "token", identity: "t…@example.com", operation: { state: "succeeded", message: "signed in as t…@example.com" } });
    expect(readEnvFile(envFile).FAKE_TOKEN).toBe("good");
    expect(JSON.stringify(fake.results)).not.toContain("token@example.com");
  });

  it("says goodbye with link.stopped on the way out", async () => {
    const { fake, link } = await setup();
    link.start();
    await waitUntil(() => link.status().state === "connected");
    await link.stop("shutdown");
    expect(fake.requests.at(-1)?.events.map((e) => e.type)).toContain("link.stopped");
    expect(link.status().state).toBe("disconnected");
  });
});

it("does not let event bursts cancel Retry-After", async () => {
  const fake = new FakeCloud();
  fake.url = "https://cloud.example";
  vi.spyOn(fake, "close").mockResolvedValue(undefined);
  vi.spyOn(FakeCloud, "start").mockResolvedValueOnce(fake);
  let calls = 0;
  const { link } = await setup({ fetchImpl: async () => {
    calls++;
    return new Response("{}", { status: 429, headers: { "retry-after": "3" } });
  } });
  link.start();
  await waitUntil(() => Boolean(link.status().retry_at));
  expect(link.status().failure_stage).toBe("http_429");
  for (let i = 0; i < 30; i++) link.wake();
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(calls).toBe(1);
});
