// The health report: every check `skillhook doctor` makes, grouped, plus the deep ones (`skillhook health`): the CLIs'
// versions and logins, every MCP server Claude Code and Codex know, plugins, `codex doctor`, disk space, each skill's
// last run and missing `env:` names. `runDoctor` is `runHealth` without the deep checks. `HealthCache` keeps one report
// per flavour for the server (`GET /health/checks`), coalesces concurrent calls and emits `health.changed`.
import { statfsSync } from "node:fs";
import { mapProbes, type CapacitySnapshot } from "./capacity.js";
import { AGENT_DISK_MINIMUM, diskStatus } from "./disk.js";
import { findRunningServer, localBaseUrl, probeServer } from "./client.js";
import { CLOUD_TOKEN_ENV, cloudDisabledByEnv, isSecureCloudUrl, resolveCloudUrl } from "./cloud/config.js";
import type { LinkStatusView } from "./cloud/link.js";
import { configExists, loadConfig, type Config } from "./config.js";
import { ADMIN_TOKEN_ENV, loadSecrets, readEnvFile, secretFileMode, type Secrets } from "./env.js";
import type { Events } from "./events.js";
import { JobStore, type JobRecord } from "./jobs.js";
import type { Paths } from "./paths.js";
import { configProjects, SkillRegistry } from "./registry.js";
import { jobOutcome } from "./response.js";
import { resolveRunSettings } from "./run.js";
import { probeAccountMcp } from "./account-mcp.js";
import { accountAttention } from "./account-report.js";
import { AccountStateStore, billingLapsed, listAccounts, poolFor, refNames, withAccountEnv } from "./accounts.js";
import { checkAccountReadiness, CLAUDE_TOKEN_REFUSED, claudeLoginWorks, claudeMethod } from "./readiness.js";
import { skillEnvNames } from "./skills.js";
import { checkEnv, missingEnvNames, secretSetFix } from "./env-check.js";
import { baseRunEnv, CLAUDE_API_KEY_VARS, claudeConfigDir, withClaudeAuth, withClaudeConfigDir } from "./runners/env.js";
import { commandParts } from "./runners/types.js";
import { nextRun } from "./schedule.js";
import { userInfo } from "node:os";
import { lingerStatus, runModeOf, serviceStatus } from "./service.js";
import { currentExposures, findTailscale, run, tailscaleStatus, which } from "./tailscale.js";
import { probeClaude, probeCodex, type ClaudeProbe, type CodexProbe } from "./tools.js";
import { autoUpdateEnabled, checkForUpdate, detectInstall, lastInstall, registryUrl, releaseNotesUrl, updateChecksDisabled, updateStatusFromCache } from "./update.js";
import { displayPath, errorMessage, isDirectory } from "./util.js";
import { VERSION } from "./version.js";
import { responsivenessCheck, type StallSummary } from "./loop-monitor.js";
import { memoryCheck, readMemory, type MemoryFacts } from "./memory.js";

export type CheckStatus = "ok" | "warn" | "fail" | "skip";
export type HealthGroup = "system" | "skillhook" | "runners" | "tools" | "skills" | "exposure";
export const HEALTH_GROUPS: HealthGroup[] = ["system", "skillhook", "runners", "tools", "skills", "exposure"];

export interface Check {
  name: string;
  status: CheckStatus;
  detail: string;
  hint?: string;
  group: HealthGroup;
  /** Structured facts behind the line (versions, server lists, sizes) for dashboards. */
  data?: Record<string, unknown>;
}

export interface HealthSummary {
  ok: number;
  warn: number;
  fail: number;
  skip: number;
}

export interface HealthReport {
  checks: Check[];
  ok: boolean;
  summary: HealthSummary;
  groups: Record<HealthGroup, HealthSummary>;
  public_url?: string;
  server?: { base_url: string; running: boolean; version?: string };
  generated_at: string;
  duration_ms: number;
  /** The deep checks (MCP servers, plugins, `codex doctor`, last runs) were included. */
  deep: boolean;
  /** The npm registry was asked and the public URL probed. */
  network: boolean;
}

export interface HealthOptions {
  /** Environment consulted for the update check (`SKILLHOOK_NO_UPDATE_CHECK`, `CI`, `SKILLHOOK_NPM_REGISTRY`) and for the probes' base environment. */
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  /** Probe MCP servers, plugins, the CLIs' own doctor and each skill's last run (one process per listing). Default true. */
  deep?: boolean;
  /** Ask the npm registry for the newest version and probe the public URL. Default true (the server's cache asks for false unless told otherwise). */
  network?: boolean;
  /** Look at Tailscale and the public URL. Default true. */
  exposure?: boolean;
  /** Look at the launchd / systemd service. Default true. */
  service?: boolean;
  /** Read systemd lingering (tests). Default: `loginctl show-user`. */
  linger?: () => Promise<"yes" | "no" | "unknown">;
  /** Facts of the server this runs inside, instead of probing it over HTTP. */
  live?: () => { started_at: string; queue: { running: number; queued: number; capacity?: CapacitySnapshot }; stalls?: StallSummary; rejectedVersion?: string | undefined };
  /** Swap and the processes holding the most memory. Default: `sysctl`/`/proc/meminfo` and `ps`. */
  memory?: () => Promise<MemoryFacts | undefined>;
  /** For the slow probes (`claude mcp list` connects to every server, `codex doctor`). Default 20 s. */
  timeoutMs?: number;
  /** The cloud link of the server this runs inside. */
  cloud?: () => LinkStatusView | undefined;
}

function summarize(checks: Check[]): HealthSummary {
  const summary: HealthSummary = { ok: 0, warn: 0, fail: 0, skip: 0 };
  for (const check of checks) summary[check.status]++;
  return summary;
}

function gib(bytes: number): string {
  return (bytes / 1024 ** 3).toFixed(1);
}

export function formatUptime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${m}m ${s % 60}s`;
}

/** The `sleep` value of `pmset -g custom` on macOS (AC power when listed), in minutes; undefined when pmset is unavailable or unreadable. */
export async function macSleepMinutes(): Promise<number | undefined> {
  const pmset = which("pmset");
  if (!pmset) return undefined;
  const result = await run(pmset, ["-g", "custom"], { timeoutMs: 5_000 });
  if (result.code !== 0) return undefined;
  let section = "";
  let value: number | undefined;
  let acValue: number | undefined;
  for (const raw of result.stdout.split("\n")) {
    const line = raw.trim();
    if (line.endsWith(":")) {
      section = line.slice(0, -1);
      continue;
    }
    const parts = line.split(/\s+/);
    if (parts[0] === "sleep" && parts[1] !== undefined && /^\d+$/.test(parts[1])) {
      const minutes = Number(parts[1]);
      if (section === "AC Power") acValue = minutes;
      value ??= minutes;
    }
  }
  return acValue ?? value;
}


/** The doctor's hint for a newer version: that the background update installs it, or what to run (and why it did not). */
function updateHint(paths: Paths, config: Config | undefined, latest: string): string {
  const record = lastInstall(paths);
  const failed = record && !record.ok && record.version === latest ? `; the automatic update failed: ${record.error ?? "see logs/update.log"}` : "";
  const install = detectInstall(undefined, latest);
  const automatic = autoUpdateEnabled(config) && Boolean(install.command) && !install.blocked && !failed;
  return `${automatic ? "skillhook installs it in the background (auto_update); now: " : "run: "}skillhook update --install   (notes: ${releaseNotesUrl(latest)})${failed}`;
}

/** How far back `claude fallbacks` looks. */
const FALLBACK_WINDOW_MS = 24 * 3_600_000;

/** Asked for Claude Code and ran on another runner because Claude Code's login did not work (a run refused, or the pre-flight). */
export function claudeLoginFallback(job: JobRecord): boolean {
  if (job.runner_requested !== "claude" || job.runner === "claude") return false;
  const attempts = job.attempts ?? [];
  if (attempts.some((a) => a.runner === "claude" && a.failure?.kind === "auth")) return true;
  // The pre-flight's form (`fallback: claude <readiness detail>`): not ready means logged out, expired or not installed.
  return !attempts.some((a) => a.runner === "claude") && (job.runner_reason ?? "").startsWith("fallback: claude ");
}

/** The `claude fallbacks` row over recent jobs: failing while the newest fallback is newer than Claude Code's newest successful run. */
export function claudeFallbackCheck(jobs: JobRecord[]): { status: CheckStatus; detail: string; hint?: string; data: Record<string, unknown> } {
  // Job ids only have whole seconds, so a listing does not order jobs of the same second: compare what they recorded.
  const fell = jobs.filter(claudeLoginFallback).sort((a, b) => b.created_at.localeCompare(a.created_at));
  const latest = fell[0];
  if (!latest) return { status: "ok", detail: "no job fell back from claude in the last 24 h", data: { count: 0 } };
  const worked = jobs.filter((job) => job.runner === "claude" && job.status === "succeeded" && job.created_at > latest.created_at).sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
  const runners = [...new Set(fell.map((job) => job.runner))].join(", ");
  const skills = [...new Set(fell.map((job) => job.skill))];
  const reason = latest.attempts?.find((a) => a.runner === "claude" && a.failure?.kind === "auth")?.error ?? latest.runner_reason ?? "";
  const data = { count: fell.length, latest_job: latest.id, latest_at: latest.created_at, runners, skills, last_claude_success: worked?.id ?? null };
  if (worked) return { status: "ok", detail: `${fell.length} job(s) fell back from claude in the last 24 h; claude has run since (${worked.id})`, data };
  return {
    status: "fail",
    detail: `${fell.length} job(s) in the last 24 h ran on ${runners} instead of claude because its login failed (${skills.join(", ")}); latest ${latest.id}: ${reason}`,
    hint: "run `claude login` as the user the service runs as (with the CLAUDE_CONFIG_DIR jobs use), then `skillhook runners --refresh`; the row clears once claude runs a job again",
    data,
  };
}

/** The official image sets `SKILLHOOK_CONTAINER=1` (docs/docker.md): no service manager and no Tailscale are expected there. */
function inContainer(env: NodeJS.ProcessEnv): boolean {
  return env.SKILLHOOK_CONTAINER === "1";
}

/** Hosted URLs already receive this machine's webhooks, so a missing tunnel is not a problem to fix. */
export function excuseTunnel(checks: Check[], hosted: number): void {
  const tunnel = hosted ? checks.find((c) => c.name === "tailscale" && c.status === "warn") : undefined;
  if (!tunnel) return;
  tunnel.status = "skip";
  tunnel.detail += `; not needed: ${hosted === 1 ? "a hosted URL" : `${hosted} hosted URLs`} on Skillhook Cloud already ${hosted === 1 ? "receives" : "receive"} webhooks for this machine`;
  delete tunnel.hint;
}

export async function runHealth(paths: Paths, options: HealthOptions = {}): Promise<HealthReport> {
  const started = Date.now();
  const env = options.env ?? process.env;
  const deep = options.deep ?? true;
  const probeCapacity = options.live?.().queue.capacity;
  const network = options.network ?? true;
  const checks: Check[] = [];
  const check = (group: HealthGroup, name: string, status: CheckStatus, detail: string, hint?: string, data?: Record<string, unknown>) => {
    checks.push({ name, status, detail, ...(hint ? { hint } : {}), group, ...(data ? { data } : {}) });
  };

  // system
  const [major] = process.versions.node.split(".").map(Number);
  check("system", "node", (major ?? 0) >= 22 ? "ok" : "fail", `node ${process.versions.node}`, (major ?? 0) >= 22 ? undefined : "skillhook needs Node 22 or newer", { version: process.versions.node, platform: process.platform, arch: process.arch });
  try {
    const stat = statfsSync(isDirectory(paths.home) ? paths.home : "/");
    const free = Number(stat.bavail) * Number(stat.bsize);
    const total = Number(stat.blocks) * Number(stat.bsize);
    const status = diskStatus(free, total);
    check("system", "disk", status, `${gib(free)} GiB free of ${gib(total)} GiB (${Math.floor((1 - free / total) * 100)}% used) for ${paths.home}`, status !== "ok" ? `${free < AGENT_DISK_MINIMUM ? "below the 20 GiB agent jobs need, so they wait up to an hour for space and are then refused" : "agent jobs still run (they need 20 GiB free); this warns from 85% used and fails from 90%"}: free regenerable caches or completed worktrees` : undefined, { free_bytes: free, total_bytes: total });
  } catch (error) {
    check("system", "disk", "skip", `could not read free space: ${errorMessage(error)}`);
  }
  const memory = await (options.memory ?? readMemory)().catch(() => undefined);
  if (memory) {
    const row = memoryCheck(memory);
    check("system", "memory", row.status, row.detail, row.hint, { swap_total_bytes: memory.swap_total_bytes, swap_used_bytes: memory.swap_used_bytes, ...(memory.available_bytes !== undefined ? { available_bytes: memory.available_bytes } : {}), top: memory.top });
  }

  // skillhook: home, config, version
  let config: Config | undefined;
  if (!isDirectory(paths.home)) {
    check("skillhook", "home", "fail", `${paths.home} does not exist`, "run: skillhook init");
  } else {
    try {
      config = loadConfig(paths);
      check("skillhook", "config", "ok", configExists(paths) ? paths.configFile : `defaults (no ${paths.configFile})`);
    } catch (error) {
      check("skillhook", "config", "fail", errorMessage(error));
    }
  }

  if (updateChecksDisabled(env, config)) check("skillhook", "version", "skip", `skillhook ${VERSION} (update check disabled)`, undefined, { current: VERSION });
  else if (!network) {
    const cached = updateStatusFromCache(paths);
    if (cached.latest === null) check("skillhook", "version", "skip", `skillhook ${VERSION} (no recent update check)`, undefined, { current: VERSION });
    else if (cached.available) check("skillhook", "version", "warn", `skillhook ${VERSION}; ${cached.latest} is available`, updateHint(paths, config, cached.latest), { current: VERSION, latest: cached.latest, checked_at: cached.checked_at });
    else check("skillhook", "version", "ok", `skillhook ${VERSION} (latest as of ${cached.checked_at ?? "?"})`, undefined, { current: VERSION, latest: cached.latest, checked_at: cached.checked_at });
  } else {
    const update = await checkForUpdate(paths, { env, config, force: true, timeoutMs: 4_000, fetchImpl: options.fetchImpl });
    if (update.latest === null) check("skillhook", "version", "skip", `skillhook ${VERSION} (could not reach ${registryUrl(env)} to check for updates)`, undefined, { current: VERSION });
    else if (update.available) check("skillhook", "version", "warn", `skillhook ${VERSION}; ${update.latest} is available`, updateHint(paths, config, update.latest), { current: VERSION, latest: update.latest, checked_at: update.checked_at });
    else check("skillhook", "version", "ok", `skillhook ${VERSION} (latest)`, undefined, { current: VERSION, latest: update.latest, checked_at: update.checked_at });
  }

  // skillhook: secrets
  const mode = secretFileMode(paths.envFile);
  if (mode === null) check("skillhook", "secrets", "warn", `${paths.envFile} missing`, "run: skillhook init (or skillhook secret generate admin)");
  else check("skillhook", "secrets", mode === 0o600 ? "ok" : "warn", `${paths.envFile} mode ${mode.toString(8)}`, mode === 0o600 ? undefined : `chmod 600 ${paths.envFile}`);
  const secrets: Secrets = loadSecrets(paths, env);
  const fileSecrets = mode === null ? {} : readEnvFile(paths.envFile);
  check("skillhook", "admin token", secrets[ADMIN_TOKEN_ENV] ? "ok" : "warn", secrets[ADMIN_TOKEN_ENV] ? `${ADMIN_TOKEN_ENV} set` : `${ADMIN_TOKEN_ENV} not set (admin API only reachable from localhost)`, secrets[ADMIN_TOKEN_ENV] ? undefined : "run: skillhook secret generate admin");

  // skills
  const loaded = new SkillRegistry(paths.skillsDir, { projects: configProjects(paths), base: paths.home }).list();
  if (loaded.errors.length) check("skills", "skills", "fail", `${loaded.errors.length} invalid skill(s): ${loaded.errors.map((e) => `${e.name} (${e.error.split("\n")[0]})`).join("; ")}`, "run: skillhook skills validate", { errors: loaded.errors.map((e) => e.name) });
  else check("skills", "skills", loaded.skills.length ? "ok" : "warn", loaded.skills.length ? `${loaded.skills.length} skill(s): ${loaded.skills.map((s) => s.name).join(", ")}` : "no skills yet", loaded.skills.length ? undefined : "run: skillhook skills new <name>", { skills: loaded.skills.map((s) => s.name) });
  if (!loaded.projects.length) check("skills", "projects", "skip", "no linked projects", "skillhook link <repo> serves the hooks a repository declares in skillhook.yaml");
  for (const project of loaded.projects) {
    const broken = project.error ? 1 : project.errors.length;
    check("skills", `project ${displayPath(project.dir)}`, broken ? "fail" : "ok", project.error ?? `${project.hooks.length} hook(s): ${project.hooks.map((h) => h.name).join(", ") || "none"}${project.errors.length ? `; ${project.errors.length} invalid: ${project.errors.map((e) => e.name).join(", ")}` : ""}`, broken ? "run: skillhook skills validate" : undefined, { dir: project.dir, file: project.file, hooks: project.hooks.map((h) => h.name) });
  }

  // The newest job per skill, for the deep per-skill lines.
  const lastJobs = new Map<string, JobRecord>();
  if (deep && config && isDirectory(paths.jobsDir)) {
    try {
      const store = new JobStore(paths.jobsDir, { maxJobs: config.jobs.max_jobs, dedupeWindowSeconds: config.jobs.dedupe_window_seconds });
      for (const job of await store.recent({ limit: 300 })) if (!lastJobs.has(job.skill)) lastJobs.set(job.skill, job);
    } catch {
      /* no jobs to look at */
    }
  }

  const runnersNeeded = new Set<string>();
  /** Claude Code configuration directories that skills name (`claude.config_dir`) → those skills. */
  const claudeDirs = new Map<string, string[]>();
  if (config) {
    for (const skill of loaded.skills) {
      const settings = resolveRunSettings(skill, config);
      runnersNeeded.add(settings.runner);
      // Named accounts supply their own profile; a shell/Codex run does not use Claude's profile at all.
      const configDir = settings.runner === "claude" && !poolFor(skill, config, settings.runner).length ? claudeConfigDir(skill) : undefined;
      if (configDir && skill.enabled) claudeDirs.set(configDir, [...(claudeDirs.get(configDir) ?? []), skill.name]);
      const auth = skill.auth;
      const where = `cwd ${settings.cwd}${skill.source.type === "project" ? `, from ${displayPath(skill.source.file)}` : ""}`;
      const scheduleNote = skill.schedule ? `, schedule ${skill.schedule.cron} (${skill.schedule.timezone})` : "";
      const found: { status: CheckStatus; problem: string; hint: string }[] = [];
      if (!isDirectory(settings.cwd)) found.push({ status: "fail", problem: "cwd does not exist", hint: "cwd does not exist" });
      const missingEnv = skill.enabled ? missingEnvNames(skillEnvNames(skill.config), secrets) : [];
      if (missingEnv.length) found.push({ status: "warn", problem: `missing env: ${missingEnv.join(", ")}`, hint: `run: ${secretSetFix(missingEnv[0]!)}` });
      if (settings.runner === "shell") {
        const spec = skill.config.shell?.command;
        const binary = Array.isArray(spec) ? commandParts(spec).command : undefined;
        if (binary && !binary.includes("/") && !which(binary)) found.push({ status: "fail", problem: `${binary} not found on PATH`, hint: `install ${binary} or give shell.command an absolute path` });
      }
      const status: CheckStatus = found.some((f) => f.status === "fail") ? "fail" : found.length ? "warn" : "ok";
      const problems = found.map((f) => f.problem);
      const hints = found.map((f) => f.hint);
      const last = lastJobs.get(skill.name);
      const lastNote = last ? `, last run ${last.status}${jobOutcome(last) ? ` (${jobOutcome(last)})` : ""} ${last.finished_at ?? last.created_at}` : deep ? ", no runs yet" : "";
      const data = { runner: settings.runner, model: settings.model ?? null, cwd: settings.cwd, ...(configDir ? { claude_config_dir: configDir } : {}), auth: auth.type, schedule: skill.schedule?.cron ?? null, source: skill.source.type, ...(last ? { last_job: { id: last.id, status: last.status, outcome: jobOutcome(last) ?? null, finished_at: last.finished_at ?? null } } : {}), ...(missingEnv.length ? { missing_env: missingEnv } : {}) };
      const suffix = problems.length ? `; ${problems.join("; ")}` : "";
      if (!skill.webhook) check("skills", `skill ${skill.name}`, status, `${settings.runner}${settings.model ? ` ${settings.model}` : ""}${scheduleNote}, schedule only, ${where}${lastNote}${suffix}`, hints[0], data);
      else if (auth.type === "none") {
        const access = auth.allow_ips?.length ? `IP allowlist: ${auth.allow_ips.join(", ")} (no credential required for matching callers)` : "anyone with the URL can trigger it";
        check("skills", `skill ${skill.name}`, status === "fail" ? "fail" : "warn", `auth: none — ${access}${scheduleNote}${lastNote}${suffix}`, hints[0] ?? "set skillhook.auth.type in SKILL.md (or webhook: false for a schedule-only hook)", data);
      } else if (!secrets[auth.secret_env]) check("skills", `skill ${skill.name}`, "fail", `secret ${auth.secret_env} not set (webhooks will get 503)${scheduleNote}${lastNote}${suffix}`, `run: skillhook secret generate ${skill.name}  (or: skillhook secret set ${auth.secret_env}${skill.schedule ? ", or webhook: false when only the schedule should run it" : ""})`, data);
      else check("skills", `skill ${skill.name}`, status, `${settings.runner}${settings.model ? ` ${settings.model}` : ""}, auth ${auth.type}${scheduleNote}, ${where}${lastNote}${suffix}`, hints[0], data);
    }
  }

  // One row for every env: name an enabled skill or hook asks for that this machine does not hold (names only).
  const envReport = checkEnv({ skills: loaded.skills, secrets });
  const envGaps = (envReport.skills ?? []).filter((s) => s.missing.length);
  if (envGaps.length) check("skills", "env", "warn", `missing on this machine: ${envGaps.map((s) => `${s.name} needs ${s.missing.join(", ")}`).join("; ")} (those runs go without them)`, envReport.fixes.map((fix) => `run: ${fix}`).join("  |  "), { missing: envReport.missing, skills: envGaps.map((s) => ({ name: s.name, missing: s.missing, file: s.file })) });
  else if (envReport.skills?.length) check("skills", "env", "ok", `every name the skills ask for is set (${[...new Set(envReport.skills.flatMap((s) => s.names))].length} name(s))`);

  const scheduled = loaded.skills.filter((skill) => skill.schedule && skill.enabled);
  if (scheduled.length) {
    const now = new Date();
    check("skills", "schedules", "ok", `${scheduled.length} scheduled: ${scheduled.map((s) => `${s.name} (${s.schedule?.cron}, next ${nextRun(s.schedule!.spec, now, s.schedule!.timezone)?.toISOString() ?? "never"})`).join("; ")}`, undefined, { skills: scheduled.map((s) => s.name) });
    if (process.platform === "darwin") {
      const sleep = await macSleepMinutes();
      if (sleep === undefined) check("skills", "sleep", "skip", "could not read pmset; schedules only fire while the machine is awake");
      else if (sleep === 0) check("skills", "sleep", "ok", "system sleep is disabled (pmset sleep 0)", undefined, { sleep_minutes: 0 });
      else check("skills", "sleep", "warn", `this Mac sleeps after ${sleep} min; schedules only fire while it is awake (missed slots follow each hook's catch_up)`, "run: sudo pmset -a sleep 0", { sleep_minutes: sleep });
    }
  }

  // runners and tools: probed with the same environment as a job
  const probeEnv = baseRunEnv({ secrets, fileSecrets, processEnv: env });
  const timeoutMs = options.timeoutMs ?? 20_000;
  let claude: ClaudeProbe | undefined;
  let codex: CodexProbe | undefined;
  if (config) {
    const claudeSkills = loaded.skills.filter((skill) => skill.enabled && resolveRunSettings(skill, config).runner === "claude");
    // Account rows and explicit profile rows probe their own identities and MCP configuration below.
    // The unnamed profile matters only when a current skill (or an otherwise unused default) can run as it.
    const wantClaude = claudeSkills.length
      ? claudeSkills.some((skill) => !poolFor(skill, config, "claude").length && !claudeConfigDir(skill))
      : config.defaults.runner === "claude" && !refNames(config.defaults.accounts?.claude).length;
    const wantCodex = runnersNeeded.has("codex") || config.defaults.runner === "codex";
    [claude, codex] = await Promise.all([wantClaude ? probeClaude(config.runners.claude.command, { env: withClaudeAuth(probeEnv, config.runners.claude.auth), deep, timeoutMs }) : undefined, wantCodex ? probeCodex(config.runners.codex.command, { env: probeEnv, deep, timeoutMs }) : undefined]);
  }
  const claudeAuth = config?.runners.claude.auth ?? "auto";
  // `runners.claude.auth`: under `login` a key does not count, under `api_key` only a key does.
  const claudeKey = claudeAuth === "login" ? undefined : CLAUDE_API_KEY_VARS.find((key) => secrets[key]);
  if (claude) {
    const apiKey = Boolean(claudeKey);
    const byLogin = claudeAuth !== "api_key" && claude.auth.loggedIn;
    const version = claude.version ? `${claude.version}, ` : "";
    const data = { found: claude.found, path: claude.path ?? null, version: claude.version ?? null, logged_in: claude.auth.loggedIn, method: claude.auth.method ?? null, api_key: apiKey, auth: claudeAuth };
    // `auth status` says "logged in" for a token that can no longer be refreshed; the control protocol uses it.
    const refused = config !== undefined && claude.found && byLogin && !apiKey && claudeMethod(claude.auth.method) === "subscription" && (await claudeLoginWorks(config.runners.claude.command, withClaudeAuth(probeEnv, config.runners.claude.auth), timeoutMs)) === false;
    if (!claude.found) check("runners", "claude", "fail", claude.auth.detail, "install Claude Code: https://claude.com/claude-code, or set runners.claude.command", data);
    else if (refused) check("runners", "claude", "fail", `${version}${CLAUDE_TOKEN_REFUSED}`, "run `claude login` in a terminal as the user the service runs as (with the CLAUDE_CONFIG_DIR jobs use)", { ...data, expired: true });
    else if (byLogin || apiKey) check("runners", "claude", "ok", `${version}${byLogin ? claude.auth.detail : `${claudeKey} set`}`, undefined, data);
    else if (claudeAuth === "api_key") check("runners", "claude", "fail", `${version}no ANTHROPIC_API_KEY (runners.claude.auth is api_key)`, "skillhook secret set ANTHROPIC_API_KEY, or skillhook config set runners.claude.auth auto", data);
    else if (claudeAuth === "login") check("runners", "claude", "fail", `${version}${claude.auth.detail}`, "run `claude login` in a terminal (runners.claude.auth is login: API keys are not used)", data);
    else check("runners", "claude", "fail", `${version}${claude.auth.detail}`, "run `claude login` in a terminal (subscription) or put ANTHROPIC_API_KEY in .env; without a browser: `claude setup-token` elsewhere, then skillhook secret set CLAUDE_CODE_OAUTH_TOKEN --stdin", data);
  }
  // Each configuration directory skills name is its own login: one that is logged out sends its skills to the fallback.
  if (config && claudeDirs.size) {
    const probes = await mapProbes([...claudeDirs], probeCapacity, async ([dir, skills]) => {
      const dirEnv = withClaudeConfigDir(probeEnv, dir);
      const probe = await probeClaude(config.runners.claude.command, { env: dirEnv, deep: false, timeoutMs });
      const refused = probe.found && probe.auth.loggedIn && !claudeKey && claudeAuth !== "api_key" && claudeMethod(probe.auth.method) === "subscription" && (await claudeLoginWorks(config.runners.claude.command, withClaudeAuth(dirEnv, claudeAuth), timeoutMs)) === false;
      return { dir, skills, probe, refused };
    });
    for (const { dir, skills, probe, refused } of probes) {
      const name = `claude ${displayPath(dir)}`;
      const used = `${skills.length} skill(s): ${skills.join(", ")}`;
      const data = { config_dir: dir, found: probe.found, logged_in: probe.auth.loggedIn, method: probe.auth.method ?? null, account: probe.auth.account ?? null, skills };
      if (!probe.found) {
        check("runners", name, "fail", probe.auth.detail, "install Claude Code: https://claude.com/claude-code, or set runners.claude.command", data);
        continue;
      }
      if (claudeAuth === "api_key" && claudeKey) check("runners", name, "ok", `runs with ${claudeKey} (runners.claude.auth is api_key; ${used})`, undefined, data);
      else if (!isDirectory(dir)) check("runners", name, "fail", `${dir} does not exist (${used})`, `run: CLAUDE_CONFIG_DIR=${dir} claude login`, data);
      else if (refused) check("runners", name, "fail", `${CLAUDE_TOKEN_REFUSED} (${used})`, `run: CLAUDE_CONFIG_DIR=${dir} claude login`, { ...data, expired: true });
      else if (probe.auth.loggedIn) check("runners", name, "ok", `${probe.auth.detail}${probe.auth.account ? ` as ${probe.auth.account}` : ""} (${used})`, undefined, data);
      else check("runners", name, "fail", `${probe.auth.detail} (${used})`, `run: CLAUDE_CONFIG_DIR=${dir} claude login`, data);
    }
  }
  // A job that asked for Claude Code and ran on its fallback because the login failed still succeeds, so nothing else
  // says so: this row fails until Claude Code runs a job again (and the cloud raises an alert on a failing row).
  if (config && claude && isDirectory(paths.jobsDir)) {
    try {
      const store = new JobStore(paths.jobsDir, { maxJobs: config.jobs.max_jobs, dedupeWindowSeconds: config.jobs.dedupe_window_seconds });
      const fallbacks = claudeFallbackCheck(await store.recent({ since: new Date(Date.now() - FALLBACK_WINDOW_MS).toISOString(), limit: 1000 }));
      check("runners", "claude fallbacks", fallbacks.status, fallbacks.detail, fallbacks.hint, fallbacks.data);
    } catch (error) {
      check("runners", "claude fallbacks", "skip", `could not read the jobs: ${errorMessage(error)}`);
    }
  }
  // Every named account is its own login: a logged-out, expired or limited one sends its skills to the pool's next account.
  if (config) {
    const accounts = listAccounts(config, paths.home);
    const states = new AccountStateStore(paths.jobsDir).all();
    const usedBy = new Map<string, string[]>();
    for (const skill of loaded.skills) if (skill.enabled) for (const name of poolFor(skill, config, resolveRunSettings(skill, config).runner)) usedBy.set(name, [...(usedBy.get(name) ?? []), skill.name]);
    const results = await mapProbes(accounts, probeCapacity, async (account) => ({ account, readiness: await checkAccountReadiness(account, config, probeEnv, secrets) }));
    for (const { account, readiness } of results) {
      const state = states[account.name] ?? {};
      const skills = usedBy.get(account.name) ?? [];
      const defaultFor = (["claude", "codex"] as const).filter((runner) => refNames(config.defaults.accounts?.[runner]).includes(account.name));
      const attention = accountAttention(account, readiness, state, config, { skills, defaultFor });
      const worst = attention.find((a) => a.level === "fail") ?? attention.find((a) => a.level === "warn");
      const who = readiness.identity?.email ?? state.identity?.email;
      const data = { account: account.name, runner: account.runner, kind: account.kind, dir: account.dir, ready: readiness.ready && !billingLapsed(state), ...(billingLapsed(state) ? { billing_lapsed: true, billing_checked_at: state.billing_checked_at ?? null, billing_check_result: state.billing_check_result ?? null } : {}), expired: readiness.expired ?? false, email: who ?? null, plan: state.identity?.plan ?? null, limited_until: state.limited_until ?? null, skills, attention: attention.map((a) => a.code) };
      const used = skills.length ? ` (${skills.length} skill(s): ${skills.join(", ")})` : defaultFor.length ? ` (default for ${defaultFor.join(", ")})` : "";
      if (account.disabled) check("runners", `account ${account.name}`, "skip", `disabled${used}`, `skillhook accounts enable ${account.name}`, data);
      else if (worst) check("runners", `account ${account.name}`, worst.level === "fail" ? "fail" : "warn", `${worst.message}${used}`, worst.fix, data);
      else check("runners", `account ${account.name}`, "ok", `${account.runner} ${readiness.detail}${used}`, undefined, data);
    }
    // Each account's own MCP servers, connectors and plugins (its configuration directory); the machine's own login is
    // the `claude mcp` / `codex mcp` rows below.
    if (deep) {
      const probed = results.filter(({ account, readiness }) => readiness.ready && !billingLapsed(states[account.name]) && !account.disabled && account.kind !== "api_key" && !account.defaultDir);
      const listings = await mapProbes(probed, probeCapacity, async ({ account }) => ({ account, mcp: await probeAccountMcp(account, { command: config.runners[account.runner].command, env: withAccountEnv(probeEnv, account, secrets), timeoutMs }) }));
      for (const { account, mcp } of listings) {
        const as = `skillhook accounts exec ${account.name} --`;
        if (mcp.error && !mcp.servers.length) check("tools", `account ${account.name} mcp`, "skip", mcp.error, `skillhook accounts show ${account.name} --mcp`, { account: account.name });
        else if (!mcp.servers.length) check("tools", `account ${account.name} mcp`, "skip", `no MCP servers configured for ${account.name}`, undefined, { account: account.name });
        else if (mcp.error) check("tools", `account ${account.name} mcp`, "warn", `list incomplete: ${mcp.error}`, `skillhook accounts show ${account.name} --mcp`, { account: account.name, servers: mcp.servers.length });
        for (const server of mcp.servers) {
          const name = `account ${account.name} mcp ${server.name}`;
          const target = `${server.target}${server.transport ? ` (${server.transport})` : ""}`;
          const data = { account: account.name, name: server.name, target: server.target, transport: server.transport ?? null, source: server.source ?? null, tools: server.tools ?? null, state: server.state };
          // A warning, not a failure: the account still runs, without that server's tools.
          if (server.state === "connected") check("tools", name, "ok", `${target}: connected${server.tools !== undefined ? `, ${server.tools} tool(s)` : ""}`, undefined, data);
          else if (server.state === "needs_auth") check("tools", name, "warn", `${target}: ${server.detail ?? "needs authentication"}`, account.runner === "claude" ? `${as} claude   then /mcp and authenticate ${server.name}` : `${as} codex mcp login ${server.name}`, data);
          else if (server.state === "failed") check("tools", name, "warn", `${target}: ${server.detail ?? "failed to connect"}`, `${as} ${account.runner} mcp get ${server.name}`, data);
          else check("tools", name, "skip", `${target}: ${server.detail ?? "state unknown"}`, undefined, data);
        }
      }
    }
    for (const skill of loaded.skills) {
      if (!skill.enabled) continue;
      const runner = resolveRunSettings(skill, config).runner;
      const missing = refNames(skill.config.account).filter((name) => !Object.hasOwn(config.accounts, name) || (runner !== "shell" && config.accounts[name]!.runner !== runner));
      if (missing.length) check("skills", `skill ${skill.name} account`, "fail", `names ${missing.map((n) => (Object.hasOwn(config.accounts, n) ? `"${n}" (a ${config.accounts[n]!.runner} account; the skill runs ${runner})` : `"${n}" (not defined)`)).join(", ")}: its jobs fail`, `skillhook accounts add ${missing[0]} --runner ${runner === "codex" ? "codex" : "claude"}, or change account: in the skill`, { skill: skill.name, accounts: missing });
    }
  }
  if (codex) {
    const apiKey = Boolean(secrets.OPENAI_API_KEY);
    const version = codex.version ? `${codex.version}, ` : "";
    const data = { found: codex.found, path: codex.path ?? null, version: codex.version ?? null, logged_in: codex.auth.loggedIn, method: codex.auth.method ?? null, api_key: apiKey };
    if (!codex.found) check("runners", "codex", "fail", codex.auth.detail, "install Codex: npm i -g @openai/codex, or set runners.codex.command", data);
    else if (codex.auth.loggedIn || apiKey) check("runners", "codex", "ok", `${version}${apiKey && !codex.auth.loggedIn ? "OPENAI_API_KEY set" : codex.auth.detail}`, undefined, data);
    else check("runners", "codex", "fail", `${version}${codex.auth.detail}`, "run `codex login` in a terminal (ChatGPT) or put OPENAI_API_KEY in .env", data);
  }
  if (deep && claude?.mcp) {
    const { servers, warnings, error } = claude.mcp;
    if (error && !servers.length) check("tools", "claude mcp", "skip", error, "run `claude mcp list` in a terminal");
    else if (!servers.length) check("tools", "claude mcp", "skip", "no MCP servers configured for Claude Code");
    for (const server of servers) {
      const target = `${server.target}${server.transport ? ` (${server.transport})` : ""}`;
      const data = { name: server.name, target: server.target, transport: server.transport ?? null, state: server.state };
      if (server.state === "connected") check("tools", `claude mcp ${server.name}`, "ok", `${target}: connected`, undefined, data);
      else if (server.state === "needs_auth") check("tools", `claude mcp ${server.name}`, "warn", `${target}: needs authentication`, "authenticate it in an interactive claude session (/mcp); until then its tools are unavailable to unattended runs", data);
      else if (server.state === "failed") check("tools", `claude mcp ${server.name}`, "fail", `${target}: ${server.detail ?? "failed to connect"}`, `run: claude mcp get ${server.name}   (and check the command or URL)`, data);
      else check("tools", `claude mcp ${server.name}`, "skip", `${target}: ${server.detail ?? "state unknown"}`, undefined, data);
    }
    if (error && servers.length) check("tools", "claude mcp", "warn", `list incomplete: ${error}`, "run `claude mcp list` in a terminal", { servers: servers.length });
    if (warnings.length) check("tools", "claude mcp config", "warn", warnings.join("; "), "run `claude mcp list` in a terminal for the full diagnostics", { warnings });
  }
  if (deep && claude?.plugins) {
    const { plugins, error } = claude.plugins;
    if (error) check("tools", "claude plugins", "warn", error, "run `claude plugin list` in a terminal");
    else if (!plugins.length) check("tools", "claude plugins", "skip", "no plugins installed");
    else {
      const disabled = plugins.filter((p) => !p.enabled);
      check("tools", "claude plugins", "ok", `${plugins.length} plugin(s): ${plugins.map((p) => `${p.id}${p.version ? `@${p.version}` : ""}${p.enabled ? "" : " (disabled)"}`).join(", ")}`, undefined, { plugins, disabled: disabled.map((p) => p.id) });
    }
  }
  if (deep && codex?.mcp) {
    const { servers, error } = codex.mcp;
    if (error && !servers.length) check("tools", "codex mcp", "skip", error, "run `codex mcp list` in a terminal");
    else if (!servers.length) check("tools", "codex mcp", "skip", "no MCP servers configured for Codex");
    for (const server of servers) {
      const target = `${server.target}${server.transport ? ` (${server.transport})` : ""}`;
      const data = { name: server.name, target: server.target, transport: server.transport ?? null, enabled: server.enabled, auth_status: server.auth_status ?? null, state: server.state };
      if (server.state === "disabled") check("tools", `codex mcp ${server.name}`, "skip", `${target}: ${server.detail ?? "disabled"}`, undefined, data);
      else if (server.state === "needs_auth") check("tools", `codex mcp ${server.name}`, "warn", `${target}: ${server.detail ?? "needs authentication"}`, `run: codex mcp login ${server.name}`, data);
      else check("tools", `codex mcp ${server.name}`, "ok", `${target}: configured${server.auth_status ? ` (auth ${server.auth_status})` : ""}`, undefined, data);
    }
  }
  if (deep && codex?.doctor) {
    const { overall, checks: items, error } = codex.doctor;
    if (error) check("tools", "codex doctor", "skip", error, "run `codex doctor` in a terminal");
    else {
      const notOk = items.filter((c) => c.status !== "ok" && c.status !== "skip");
      const worst: CheckStatus = notOk.some((c) => c.status === "fail") ? "fail" : notOk.length ? "warn" : "ok";
      check("tools", "codex doctor", worst, `${overall ?? worst}: ${notOk.length ? notOk.map((c) => `${c.id}: ${c.summary}`).join("; ") : `${items.length} check(s) ok`}`, notOk.find((c) => c.remediation)?.remediation, { overall: overall ?? null, checks: items });
    }
  }

  // exposure
  let publicUrl = config?.public_url;
  if (options.exposure !== false) {
    const tailscale = findTailscale();
    if (!tailscale && inContainer(env)) check("exposure", "tailscale", "skip", "not in this container: publish its port behind your own proxy or tunnel, or receive webhooks through Skillhook Cloud's hosted URLs");
    else if (!tailscale) check("exposure", "tailscale", "warn", "tailscale CLI not found", "install from https://tailscale.com/download to get a free permanent HTTPS URL");
    else {
      const status = await tailscaleStatus(tailscale);
      if (!status || status.backendState !== "Running") check("exposure", "tailscale", "warn", `backend ${status?.backendState ?? "unavailable"}`, "open Tailscale and sign in");
      else {
        const exposures = await currentExposures(tailscale);
        const port = config?.port ?? 8787;
        const ours = exposures.find((e) => e.target.endsWith(`:${port}`));
        if (ours) {
          publicUrl = publicUrl ?? ours.url;
          check("exposure", "tailscale", "ok", `${ours.mode === "funnel" ? "Funnel (public)" : "Serve (tailnet only)"}: ${ours.url} -> ${ours.target}`, undefined, { mode: ours.mode, url: ours.url, target: ours.target, dns_name: status.dnsName });
        } else check("exposure", "tailscale", "warn", `connected as ${status.dnsName}; port ${port} not exposed`, "run: skillhook expose tailscale", { dns_name: status.dnsName });
      }
    }
    if (publicUrl && network) {
      const health = await probeServer(publicUrl, 8_000);
      check("exposure", "public url", health ? "ok" : "warn", health ? `${publicUrl} answers (v${health.version})` : `${publicUrl} did not answer`, health ? undefined : "if the server is running, the TLS certificate may still be provisioning; retry in a minute or run: skillhook expose status", { url: publicUrl, version: health?.version ?? null });
    } else if (publicUrl) check("exposure", "public url", "skip", `${publicUrl} (not probed)`, undefined, { url: publicUrl });
  }

  // skillhook: server, service, cloud link
  let server: HealthReport["server"];
  let linkStatus: LinkStatusView | null | undefined;
  let serverRunning = false;
  let serverStatePid: number | undefined;
  if (config && options.live) {
    const live = options.live();
    const baseUrl = localBaseUrl({ host: config.host, port: config.port });
    server = { base_url: baseUrl, running: true, version: VERSION };
    serverRunning = true;
    linkStatus = options.cloud?.() ?? null;
    check("skillhook", "server", "ok", `this server (v${VERSION}), up ${formatUptime((Date.now() - Date.parse(live.started_at)) / 1000)}, ${live.queue.running} running / ${live.queue.queued} queued`, undefined, { base_url: baseUrl, started_at: live.started_at, queue: live.queue });
    const capacity = live.queue.capacity;
    if (capacity) {
      const reduced = capacity.limit < capacity.ceiling;
      const detail = `${capacity.mode} concurrency, ${capacity.limit} of ${capacity.ceiling} slots (${capacity.reason}), ${live.queue.running} running, ${live.queue.queued} queued`;
      check("skillhook", "job capacity", reduced ? "warn" : "ok", detail, reduced ? "Running jobs finish normally. Skillhook raises the limit as the machine recovers." : undefined, { ...capacity });
    }
    if (live.rejectedVersion) {
      check("skillhook", "restart compatibility", "fail", `Installed skillhook ${live.rejectedVersion} rejects this home's config`, "Keep the current server running. Check skillhook.json with the installed CLI before restarting.");
    }
    if (live.stalls) {
      const row = responsivenessCheck(live.stalls);
      check("skillhook", "responsiveness", row.status, row.detail, row.hint, { ...live.stalls });
    }
  } else if (config) {
    const running = await findRunningServer(paths);
    const baseUrl = running?.baseUrl ?? localBaseUrl({ host: config.host, port: config.port });
    server = { base_url: baseUrl, running: Boolean(running), version: running?.health.version };
    serverRunning = Boolean(running);
    serverStatePid = running?.state.pid;
    linkStatus = running?.health.cloud;
    check("skillhook", "server", running ? "ok" : "warn", running ? `running at ${baseUrl} (v${running.health.version}${running.health.queue ? `, ${running.health.queue.running} running / ${running.health.queue.queued} queued` : ""})` : `not running at ${baseUrl}`, running ? undefined : "run: skillhook serve   (or: skillhook service install)", { base_url: baseUrl, running: Boolean(running), version: running?.health.version ?? null });
  }
  excuseTunnel(checks, Object.keys(linkStatus?.ingress_urls ?? {}).length);
  if (config) {
    const cloud = config.cloud;
    const url = resolveCloudUrl(env, cloud);
    if (cloudDisabledByEnv(env)) check("skillhook", "cloud link", "skip", "SKILLHOOK_NO_CLOUD is set; the link never runs", undefined, { enabled: cloud.enabled, url });
    else if (!cloud.enabled) check("skillhook", "cloud link", "skip", "not connected to Skillhook Cloud", "optional: skillhook cloud connect --code <code>   (a person signs in at https://skillhook.dev/pair for it)", { enabled: false, url });
    else if (!fileSecrets[CLOUD_TOKEN_ENV]) check("skillhook", "cloud link", "fail", `cloud.enabled but ${CLOUD_TOKEN_ENV} is not in .env`, "run: skillhook cloud connect --force   (or: skillhook cloud disconnect)", { enabled: true, url, token: false });
    else if (!isSecureCloudUrl(url, env)) check("skillhook", "cloud link", "fail", `${url} is not https`, "set cloud.url to an https URL", { enabled: true, url });
    else if (!serverRunning) check("skillhook", "cloud link", "warn", `configured for ${url} (machine ${cloud.machine_id ?? "unpaired"}, mode ${cloud.mode}); no running server keeps the link`, "run: skillhook serve   (or: skillhook service install)", { enabled: true, url, machine_id: cloud.machine_id ?? null, mode: cloud.mode });
    else if (!linkStatus) check("skillhook", "cloud link", "warn", `configured for ${url}; the running server reports no link state (older server?)`, "restart the server", { enabled: true, url });
    else {
      const detail = `${linkStatus.state}${linkStatus.reason ? ` (${linkStatus.reason})` : ""} · ${url} · machine ${linkStatus.machine_id ?? "?"} · mode ${linkStatus.mode}${linkStatus.last_sync_at ? ` · last sync ${linkStatus.last_sync_at}` : ""}${linkStatus.outbox_depth ? ` · ${linkStatus.outbox_depth} event(s) waiting` : ""}${linkStatus.dropped_total ? ` · ${linkStatus.dropped_total} dropped` : ""}`;
      const status: CheckStatus = linkStatus.state === "connected" ? (linkStatus.dropped_total ? "warn" : "ok") : linkStatus.state === "degraded" || linkStatus.state === "connecting" ? "warn" : "fail";
      check("skillhook", "cloud link", status, detail, status === "ok" ? undefined : (linkStatus.last_error ?? "see the server log; skillhook cloud status"), { ...linkStatus });
    }
  }
  if (options.service !== false && inContainer(env)) check("skillhook", "service", "skip", "runs in a container: its restart policy keeps the server up (docs/docker.md)");
  else if (options.service !== false) {
    const service = await serviceStatus(paths);
    if (service.platform === "unsupported") check("skillhook", "service", "skip", "no launchd/systemd on this platform");
    else {
      // run_mode: is the server that answers (this process under `serve`, else the one in server.json) the service's process?
      const serverPid = options.live ? process.pid : serverRunning ? serverStatePid : undefined;
      const runMode = runModeOf(service, serverPid);
      const linger = service.platform === "systemd" && service.installed ? await (options.linger ?? lingerStatus)() : undefined;
      const data = { platform: service.platform, installed: service.installed, running: service.running, pid: service.pid ?? null, ...(service.home ? { home: service.home, other_home: service.other_home } : {}), run_mode: runMode, ...(linger ? { linger } : {}) };
      const modeNote = runMode === "foreground" ? "; this server runs outside it (started by hand: it stops with its terminal)" : "";
      // `service install` refuses here, so no other row may recommend it.
      if (service.other_home) for (const row of checks) if (row.hint) row.hint = row.hint.replace("skillhook serve   (or: skillhook service install)", `skillhook serve --dir ${paths.home}`);
      if (service.other_home) check("skillhook", "service", "skip", `none for this home; the ${service.platform} service on this machine serves ${service.home}${modeNote}`, `a user has one skillhook service: run this home with skillhook serve --dir ${paths.home}`, data);
      else if (service.running && linger === "no") check("skillhook", "service", "warn", `${service.platform} running (pid ${service.pid}), but lingering is off: it stops when you log out${modeNote}`, `run: loginctl enable-linger ${userInfo().username}`, data);
      else check("skillhook", "service", service.running ? "ok" : service.installed ? "warn" : "skip", service.running ? `${service.platform} running (pid ${service.pid})${modeNote}` : service.installed ? `${service.platform} installed but not running` : runMode === "foreground" ? "not installed; this server was started by hand and stops with its terminal" : "not installed", service.running ? undefined : "run: skillhook service install", data);
    }
  }

  const summary = summarize(checks);
  const groups = Object.fromEntries(HEALTH_GROUPS.map((group) => [group, summarize(checks.filter((c) => c.group === group))])) as Record<HealthGroup, HealthSummary>;
  return { checks, ok: summary.fail === 0, summary, groups, public_url: publicUrl, server, generated_at: new Date(started).toISOString(), duration_ms: Date.now() - started, deep, network };
}

const ICON: Record<CheckStatus, string> = { ok: "✓", warn: "!", fail: "✗", skip: "-" };

/** The report grouped, one line per check, hints indented. */
export function formatHealth(report: HealthReport): string {
  const lines: string[] = [];
  for (const group of HEALTH_GROUPS) {
    const checks = report.checks.filter((c) => c.group === group);
    if (!checks.length) continue;
    lines.push(group);
    for (const c of checks) lines.push(`  ${ICON[c.status]} ${c.name.padEnd(26)} ${c.detail}${c.hint ? `\n      → ${c.hint}` : ""}`);
  }
  lines.push("", `${report.summary.ok} ok, ${report.summary.warn} warnings, ${report.summary.fail} failures, ${report.summary.skip} skipped (${report.deep ? "deep" : "quick"}, ${(report.duration_ms / 1000).toFixed(1)}s)`);
  if (report.public_url) lines.push(`public URL: ${report.public_url}`);
  return lines.join("\n");
}

export interface HealthChange {
  name: string;
  from: CheckStatus | null;
  to: CheckStatus;
}

/** Which checks changed status between two reports (new checks come from `null`). */
export function diffHealth(previous: HealthReport | undefined, next: HealthReport): HealthChange[] {
  const before = new Map(previous?.checks.map((c) => [c.name, c.status]) ?? []);
  const changes: HealthChange[] = [];
  for (const c of next.checks) {
    const from = before.get(c.name) ?? null;
    if (from !== c.status) changes.push({ name: c.name, from, to: c.status });
  }
  return changes;
}

export interface HealthCacheDeps {
  /** How long a report stays fresh. */
  ttlMs: () => number;
  /** The options every run starts from (`live`, `timeoutMs`, `env`). */
  options?: () => HealthOptions;
  events?: Events;
}

/**
 * One report per flavour (deep or quick, with or without network), reused within the TTL; concurrent callers share
 * one run. Emits `health.changed` for the first report of a flavour and whenever a check changed status.
 */
export class HealthCache {
  private readonly cached = new Map<string, { report: HealthReport; at: number }>();
  private readonly pending = new Map<string, Promise<HealthReport>>();

  constructor(
    private readonly paths: Paths,
    private readonly deps: HealthCacheDeps,
  ) {}

  async get(input: { deep?: boolean; network?: boolean; refresh?: boolean } = {}): Promise<{ report: HealthReport; cached: boolean }> {
    const deep = input.deep ?? true;
    const network = input.network ?? false;
    const key = `${deep ? "deep" : "quick"}:${network ? "net" : "local"}`;
    const hit = this.cached.get(key);
    if (!input.refresh && hit && Date.now() - hit.at < this.deps.ttlMs()) return { report: hit.report, cached: true };
    const inflight = this.pending.get(key);
    if (inflight) return { report: await inflight, cached: false };
    const promise = runHealth(this.paths, { ...(this.deps.options?.() ?? {}), deep, network }).then(
      (report) => {
        const previous = this.cached.get(key)?.report;
        this.cached.set(key, { report, at: Date.now() });
        this.pending.delete(key);
        const changed = diffHealth(previous, report);
        if (this.deps.events && (!previous || changed.length)) this.deps.events.emit("health.changed", { report, changed });
        return report;
      },
      (error: unknown) => {
        this.pending.delete(key);
        throw error;
      },
    );
    this.pending.set(key, promise);
    return { report: await promise, cached: false };
  }

  /** The newest report of any flavour, without running anything. */
  last(): HealthReport | undefined {
    let newest: { report: HealthReport; at: number } | undefined;
    for (const entry of this.cached.values()) if (!newest || entry.at > newest.at) newest = entry;
    return newest?.report;
  }
}
