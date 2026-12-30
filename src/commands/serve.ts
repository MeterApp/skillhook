import { WebhookPool } from "../webhook-pool.js";
import { AccountWatch } from "../account-watch.js";
import { createControlHandlers } from "../cloud/control.js";
import { CloudLink } from "../cloud/link.js";
import { ManagedSkills } from "../cloud/managed.js";
import { configProjects, SkillRegistry } from "../registry.js";
import { localBaseUrl } from "../client.js";
import { ConfigRef } from "../config.js";
import { DeliveryLog } from "../delivery-log.js";
import { ADMIN_TOKEN_ENV, readEnvFile } from "../env.js";
import { Events } from "../events.js";
import { drainFollowUps } from "../follow-up.js";
import { HealthCache } from "../health.js";
import { CliManager } from "../cli-manager.js";
import { createCliHandlers } from "../cloud/cli-commands.js";
import { ReadinessCache } from "../readiness.js";
import { baseRunEnv } from "../runners/env.js";
import { JobQueue } from "../queue.js";
import { automaticRestartWindow, installStopSignals, prepareRestart } from "../lifecycle.js";
import { createLogger } from "../logger.js";
import { Scheduler } from "../scheduler.js";
import { clearServerState, createServer, writeServerState, type ServerControl } from "../server.js";
import { keptAliveByLaunchd, serviceStatus } from "../service.js";
import { STOP_MESSAGE } from "../service-windows.js";
import { errorMessage, fileStamp } from "../util.js";
import { attemptedRecently, autoUpdateEnabled, checkForUpdate, createConfigProbe, createRestartGate, detectInstall, installedAcceptsConfig, installedVersion, isNewerVersion, lastInstall, releaseNotesUrl, spawnBackgroundRefresh, UPDATE_CHECK_INTERVAL_MS } from "../update.js";
import { VERSION } from "../version.js";
import { DaemonSentry } from "../sentry.js";
import { MissingEnvTracker, secretSetFix, skillEnvStatus } from "../env-check.js";
import { installDaemonErrorReporting } from "../daemon-errors.js";
import { bool, num, str, type Ctx } from "./shared.js";
import { CapacityMonitor } from "../capacity.js";
import { LoopMonitor } from "../loop-monitor.js";

export const SERVE_USAGE = `Usage: skillhook serve [--port N] [--host H] [--log-level debug|info|warn|error] [--pretty]

Runs the webhook server in the foreground until it is stopped (skillhook service install runs it at login instead).
--port and --host override skillhook.json (default 127.0.0.1:8787); logs are JSON lines, readable with --pretty or at a terminal.`;

export async function serveCommand(ctx: Ctx): Promise<number> {
  const sentry = new DaemonSentry({ secrets: () => ctx.secrets(), version: VERSION });
  try { return await runDaemon(ctx, sentry); }
  catch (error) {
    sentry.capture("daemon startup failed", error);
    await sentry.flush(3_000);
    throw error;
  }
}

async function runDaemon(ctx: Ctx, sentry: DaemonSentry): Promise<number> {
  const events = new Events();
  // One live config object for everything in this process; reloads patch it in place (see ConfigRef).
  const configRef = new ConfigRef(ctx.paths, ctx.config(), {
    events,
    onChange: (applied, next) => {
      if (applied.includes("log_level") && !str(ctx.flags, "log-level")) logger.setLevel(next.log_level);
      if (applied.includes("jobs")) store.configure({ maxJobs: next.jobs.max_jobs, dedupeWindowSeconds: next.jobs.dedupe_window_seconds });
    },
  });
  const config = configRef.current;
  const port = num(ctx.flags, "port") ?? config.port;
  const host = str(ctx.flags, "host") ?? config.host;
  const logger = createLogger({ onError: (operation, cause) => { sentry.capture(operation, cause); }, level: (str(ctx.flags, "log-level") as "info" | undefined) ?? config.log_level, format: bool(ctx.flags, "pretty") || (ctx.io.isTTY && !ctx.json) ? "pretty" : "json" });
  events.setLogger(logger);
  // The registry reads the live config's switch for cloud-managed skills (ctx.registry() would read a copy loaded once).
  const registry = new SkillRegistry(ctx.paths.skillsDir, { projects: configProjects(ctx.paths), cloudSkillsDir: ctx.paths.cloudSkillsDir, managedEnabled: () => config.cloud.managed_skills });
  registry.onChange((change) => events.emit("skill.changed", change));
  // A hook that arrives (a project refresh, an edit) asking for an env: name this machine does not hold is logged once
  // as an error (Sentry gets the static operation name only). Runs still start: tools degrade without the key; the
  // block is at merge time (GET /env/check, docs/operations.md).
  const envTracker = new MissingEnvTracker();
  registry.onChange((change) => {
    if (change.action === "removed") return;
    setImmediate(() => {
      try {
        const skill = registry.get(change.name);
        const missing = skill ? envTracker.newlyMissing(skill, ctx.secrets()) : [];
        if (skill && missing.length) logger.error("skill secret missing", { skill: skill.name, missing_env: missing, ...(skill.source.type === "project" ? { file: skill.source.file } : {}), fix: missing.map(secretSetFix) });
      } catch {
        /* an invalid skill is reported where it is loaded */
      }
    });
  });
  const store = ctx.store();
  const deliveryLog = new DeliveryLog(ctx.paths.jobsDir, () => config.deliveries);
  const secrets = () => ctx.secrets();
  const readiness = new ReadinessCache({ config: () => config, env: () => baseRunEnv({ secrets: secrets(), fileSecrets: readEnvFile(ctx.paths.envFile), processEnv: ctx.io.env }), secrets, ttlMs: () => config.health.readiness_cache_seconds * 1000, events });
  // Skills Skillhook Cloud assigns to this machine (docs/cloud.md#cloud-managed-skills): idle until cloud.managed_skills is on.
  const managed = new ManagedSkills({ paths: ctx.paths, config, secrets, logger, events, registry, env: ctx.io.env });
  const accounts: AccountWatch = new AccountWatch({ demand: () => queue.accountDemand(), capacity: () => queue.stats().capacity, config, paths: ctx.paths, events, logger, readiness, registry, store, secrets, baseEnv: () => baseRunEnv({ secrets: secrets(), fileSecrets: readEnvFile(ctx.paths.envFile), processEnv: ctx.io.env }) });
  const queue = new JobQueue({ store, config, registry, secrets, fileSecrets: () => readEnvFile(ctx.paths.envFile), logger, events, readiness, managed, accountWatch: accounts });
  const scheduler = new Scheduler({ registry, store, queue, config, logger, events });
  // Follow-ups sent while a job was queued or running continue its session once it ends (src/follow-up.ts).
  events.on("job.finished", ({ data: { job } }) => {
    const resumed = drainFollowUps({ config, store, registry }, job, { queue, events });
    if (resumed) logger.info("follow-ups continue the job", { job: job.id, resume_job: resumed.id });
  });
  // The catalogue's CLIs (docs/clis.md): installs and sign-ins the cloud starts run here, in the background.
  const clis = new CliManager({ envFile: ctx.paths.envFile, jobsDir: ctx.paths.jobsDir, baseEnv: () => baseRunEnv({ secrets: secrets(), fileSecrets: readEnvFile(ctx.paths.envFile), processEnv: ctx.io.env }) });
  const startedAt = new Date().toISOString();
  let link: CloudLink | undefined;
  // A stall is the whole server waiting (usually the host paging): say so in the log and in the health report.
  const capacity = new CapacityMonitor(config, (snapshot) => queue.updateCapacity(snapshot));
  const loop = new LoopMonitor({ onStall: (stall) => {
    capacity.stall(stall.ms);
    logger.warn("server was blocked", { ms: stall.ms, cpu_ms: stall.cpu_ms, ...(stall.during ? { during: stall.during } : {}), since: stall.at });
  } });
  events.on("config.changed", ({ data }) => {
    if (data.applied.includes("concurrency") || data.applied.includes("concurrency_mode")) capacity.sample();
  });
  let rejectedVersion: string | undefined;
  const health = new HealthCache(ctx.paths, { ttlMs: () => config.health.cache_seconds * 1000, options: () => ({ env: ctx.io.env, timeoutMs: config.health.probe_timeout_seconds * 1000, live: () => ({ started_at: startedAt, queue: queue.stats(), stalls: loop.summary(), rejectedVersion }), cloud: () => link?.status() }), events });
  let shuttingDown = false;
  let removeFatalHandlers = () => {};
  const stop = async (reason: string, options: { force: boolean; waitSeconds: number }) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("shutdown requested", { reason, running: queue.stats().running, force: options.force, wait_seconds: options.waitSeconds });
    // Keep HTTP intake, cloud sync, questions, and the scheduler alive during the bounded drain.
    // Only dispatch pauses: a retry belongs to an already-running execution and must finish normally.
    if (!(await prepareRestart(queue, options))) {
      shuttingDown = false;
      logger.info("restart deferred; jobs still running after the wait", { running: queue.stats().running });
      return;
    }
    events.emit("server.stopping", { reason, running: queue.stats().running });
    scheduler.stop();
    accounts.stop();
    loop.stop();
    capacity.stop();
    clis.stopAll();
    server.close();
    await link?.stop(reason);
    queue.preservePendingOrder();
    clearServerState(ctx.paths);
    await sentry.flush(3_000);
    removeFatalHandlers();
    process.exit(0);
  };
  const control: ServerControl = {
    supervised: async () => {
      const status = await serviceStatus(ctx.paths);
      return (status.running && status.pid === process.pid) || keptAliveByLaunchd(ctx.io.env);
    },
    restart: (options) => void stop("restart", options),
  };
  // Source runs under tsx have no compiled worker entry. Published installs
  // always include it alongside the server.
  const webhooks = import.meta.url.endsWith(".js") ? new WebhookPool() : undefined;
  const server = createServer({ webhooks, config, paths: ctx.paths, store, queue, registry, secrets, logger, sentry, events, deliveryLog, health, readiness, configRef, control, cloud: () => link?.status(), schedules: () => scheduler.status(), scheduleControl: scheduler });

  server.once("close", () => webhooks?.close());
  const loaded = registry.list();
  for (const error of loaded.errors) logger.error("skill failed to load", { skill: error.name, error: error.error });
  for (const project of loaded.projects) if (!project.error) logger.info("project linked", { dir: project.dir, file: project.file, hooks: project.hooks.map((h) => h.name) });
  const current = secrets();
  envTracker.prime(loaded.skills, current);
  for (const skill of loaded.skills) {
    const missingEnv = skill.enabled ? skillEnvStatus(skill, current).missing : [];
    if (missingEnv.length) logger.warn("skill env missing", { skill: skill.name, missing_env: missingEnv, fix: missingEnv.map(secretSetFix) });
  }
  for (const skill of loaded.skills) {
    if (!skill.webhook) continue; // schedule-only: nothing to deliver, no secret needed
    if (skill.auth.type === "none") logger.warn("skill has no authentication", { skill: skill.name });
    else if (!current[skill.auth.secret_env]) logger.warn("skill secret not set; deliveries will get 503", { skill: skill.name, secret_env: skill.auth.secret_env });
  }
  if (!current[ADMIN_TOKEN_ENV]) logger.warn("admin token not set; admin endpoints are only reachable from localhost", { env: ADMIN_TOKEN_ENV });

  store.deferPruning((error) => logger.warn("job retention failed", { error: errorMessage(error) }));
  const recovered = store.recoverOnStartup();
  if (recovered.interrupted.length) logger.warn("marked jobs interrupted from a previous run", { jobs: recovered.interrupted.map((j) => j.id) });
  capacity.start();
  for (const job of recovered.queued) queue.enqueue(job);
  accounts.start();
  loop.start();

  await new Promise<void>((resolve, reject) => {
    const onStartupError = (error: Error) => { scheduler.stop(); accounts.stop(); loop.stop(); capacity.stop(); reject(error); };
    server.once("error", onStartupError);
    server.listen(port, host, () => { server.removeListener("error", onStartupError); resolve(); });
  });
  const address = server.address();
  const boundPort = typeof address === "object" && address ? address.port : port;
  const state = { pid: process.pid, host, port: boundPort, started_at: startedAt, version: VERSION, public_url: config.public_url };
  writeServerState(ctx.paths, state);
  events.emit("server.started", { state });
  // The cloud link idles until `skillhook cloud connect` enabled it (docs/cloud.md); it re-reads the config every few seconds.
  const fileSecrets = () => readEnvFile(ctx.paths.envFile);
  const cloudControl = { ...createControlHandlers({ paths: ctx.paths, config, configRef, secrets, fileSecrets, registry, store, deliveryLog, queue, events, logger, serverControl: control, scheduler, managed }), ...createCliHandlers(clis, fileSecrets) };
  link = new CloudLink({ threadedWebhooks: !!webhooks, paths: ctx.paths, config, secrets, fileSecrets, events, logger, registry, store, deliveryLog, schedules: () => scheduler.status(), health, readiness, serverState: () => state, localBaseUrl: () => localBaseUrl({ host, port: boundPort }), env: ctx.io.env, reportWaiting: () => queue.reportWaiting(), queueReport: () => queue.queueReport(), queueStats: () => queue.stats(), runningJobs: () => queue.stats().running_ids, control: cloudControl, managed });
  link.start();
  // The scheduler starts after the cloud link subscribed: its first tick reports the slots missed while the server was
  // down (schedule.fired caught_up, schedule.skipped), and an event published before the link listens never reaches the cloud.
  scheduler.start();
  for (const job of recovered.interrupted) events.emit("job.finished", { job });
  logger.info("skillhook listening", { url: `http://${host}:${boundPort}`, public_url: config.public_url, skills: loaded.skills.map((s) => s.name), concurrency: config.concurrency, home: ctx.paths.home, version: VERSION });
  if (config.public_url) for (const skill of loaded.skills) logger.info("webhook url", { skill: skill.name, url: `${config.public_url}/hooks/${skill.name}` });

  // Updates: the server asks the registry hourly. With auto_update on, a newer version is installed in the background
  // (`update --refresh`, as for any command) and the server restarts itself onto it once no job is running; launchd or
  // systemd starts it again. Otherwise it logs the newer version once.
  const logged = new Set<string>();
  const checkUpdates = async () => {
    try {
      const status = await checkForUpdate(ctx.paths, { env: ctx.io.env, config });
      if (!status.available || !status.latest) return;
      const install = detectInstall(undefined, status.latest);
      if (autoUpdateEnabled(config) && install.command && !install.blocked) {
        if (!attemptedRecently(lastInstall(ctx.paths), status.latest) && spawnBackgroundRefresh(ctx.paths, ctx.io.env)) logger.info("installing update in the background", { current: status.current, latest: status.latest, command: install.display, release_notes: releaseNotesUrl(status.latest) });
      } else if (!logged.has(status.latest)) {
        logged.add(status.latest);
        logger.info("update available", { current: status.current, latest: status.latest, command: install.display, ...(install.blocked ? { blocked: install.blocked } : {}), release_notes: releaseNotesUrl(status.latest) });
      }
    } catch {
      /* never fatal */
    }
  };
  void checkUpdates();
  setInterval(() => void checkUpdates(), UPDATE_CHECK_INTERVAL_MS).unref();
  // A newer skillhook on disk (installed in the background, by `update --install`, from the cloud or with npm) runs only
  // after a restart. A source checkout is left to its developer.
  if (detectInstall().method !== "source") {
    let waitingFor = "";
    const restartGate = createRestartGate();
    const checkConfig = createConfigProbe(() => installedAcceptsConfig(ctx.paths, { env: ctx.io.env }));
    const restartWindow = automaticRestartWindow();
    setInterval(() => {
      void (async () => {
        const installed = installedVersion();
        if (rejectedVersion !== installed) rejectedVersion = undefined;
        if (shuttingDown || !installed || !isNewerVersion(installed, VERSION)) return;
        const reason = !autoUpdateEnabled(config) ? "auto_update is off" : !(await control.supervised()) ? "not run by the background service" : undefined;
        // A version that rejects this home's config would exit at start and launchd/systemd would restart it in a loop:
        // keep running this version and retry every minute (an edit of skillhook.json or a later release clears it).
        const check = await checkConfig(installed, fileStamp(ctx.paths.configFile), Boolean(reason));
        if (shuttingDown) return;
        // An inconclusive check (a timeout under load) never overrides an earlier rejection (RA-023).
        if (check.ok !== undefined) rejectedVersion = check.ok ? undefined : installed;
        // Manual timeouts must not count towards the automatic restart threshold.
        const decision = reason && check.ok === undefined ? "keep" : restartGate(installed, check);
        if (check.ok === false) {
          if (waitingFor !== `${installed}:config:${check.error}`) logger.error("newer version installed but it rejects the current config; keeping this version running", { running: VERSION, installed, error: check.error });
          waitingFor = `${installed}:config:${check.error}`;
          return;
        }
        if (decision === "keep" && check.ok === undefined) {
          if (waitingFor !== `${installed}:inconclusive`) logger.warn("could not check the installed version against the config; keeping this version running for now", { running: VERSION, installed, error: check.error });
          waitingFor = `${installed}:inconclusive`;
          return;
        }
        if (reason) {
          if (waitingFor !== `${installed}:${reason}`) logger.info("newer version installed; restart to run it", { running: VERSION, installed, waiting_for: reason });
          waitingFor = `${installed}:${reason}`;
          return;
        }
        // Recheck after async config validation. Only automatic restarts
        // share this cooldown. Operator requests keep their requested wait.
        if (!autoUpdateEnabled(config)) return;
        const waitSeconds = restartWindow(queue.stats().running);
        if (waitSeconds === null) return;
        if (check.ok === undefined) logger.warn("could not check the installed version against the config after repeated tries; restarting", { running: VERSION, installed, error: check.error });
        logger.info("restarting to run the newly installed version", { running: VERSION, installed });
        control.restart({ force: false, waitSeconds });
      })();
    }, 60_000).unref();
  }

  // A manual edit of skillhook.json is picked up within a few seconds (`skillhook config set` also tells the server).
  setInterval(() => {
    const reload = configRef.poll((error) => logger.error("config file is invalid; keeping the running settings", { error: errorMessage(error) }, error));
    if (reload?.changed.length) logger.info("config reloaded", { applied: reload.applied, restart_required: reload.restart_required });
  }, 5_000).unref();
  removeFatalHandlers = installDaemonErrorReporting(sentry, {
    beforeExit: () => {
      server.close();
      scheduler.stop();
      accounts.stop();
      capacity.stop();
      void queue.drain(0);
    },
  });

  installStopSignals((signal) => void stop(signal, { force: true, waitSeconds: 0 }));
  // Under the Windows service the supervisor holds a channel to this process: it asks to stop over it, and when the
  // supervisor is gone nothing would restart this server or answer for it.
  if (process.send) {
    process.on("message", (message) => { if (message === STOP_MESSAGE) void stop("service stop", { force: true, waitSeconds: 0 }); });
    process.once("disconnect", () => void stop("service supervisor gone", { force: true, waitSeconds: 0 }));
  }
  await new Promise(() => {
    /* run until signalled */
  });
  return 0;
}
