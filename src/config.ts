import { z } from "zod";
import type { Events } from "./events.js";
import { isPublicEnvName } from "./cloud/redact.js";
import { DEFAULT_CLOUD_URL } from "./cloud/config.js";
import { FallbackSchema } from "./runners/failure.js";
import { readFileSync } from "node:fs";
import { exists, fileStamp, writeJsonFile } from "./util.js";
import type { Paths } from "./paths.js";

export const RunnerNameSchema = z.enum(["claude", "codex", "shell"]);
export type RunnerName = z.infer<typeof RunnerNameSchema>;

/** A command is an executable name/path, or an array whose head is the executable and tail are leading args. */
export const CommandSpecSchema = z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]);
export type CommandSpec = z.infer<typeof CommandSpecSchema>;

export const ClaudePermissionModeSchema = z.enum(["acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"]);
export const CodexSandboxSchema = z.enum(["read-only", "workspace-write", "danger-full-access"]);

export const ClaudeAuthModeSchema = z.enum(["auto", "api_key", "login"]);
export type ClaudeAuthMode = z.infer<typeof ClaudeAuthModeSchema>;

export const ClaudeRunnerConfigSchema = z
  .object({
    /** Executable (default `claude`). Use an absolute path when the server runs as a service. */
    command: CommandSpecSchema.default("claude"),
    /** Unattended runs need a mode that never prompts. `bypassPermissions` is the default; combine `acceptEdits` with `allowed_tools` for tighter control. */
    permission_mode: ClaudePermissionModeSchema.default("bypassPermissions"),
    /** Extra CLI args appended to every claude invocation. */
    args: z.array(z.string()).default([]),
    /**
     * Which credential Claude Code runs and readiness probes use. `auto`: whatever the environment holds (an
     * `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` / `CLAUDE_CODE_OAUTH_TOKEN` wins over the login, as Claude Code itself
     * decides). `login`: those variables are removed, so the subscription login in the configuration directory is used.
     * `api_key`: the key is kept even for a skill with its own `claude.config_dir`, and the runner is ready only with one.
     * Named accounts bring their own credential and are not affected.
     */
    auth: ClaudeAuthModeSchema.default("auto"),
  })
  .strict();

export const CodexRunnerConfigSchema = z
  .object({
    command: CommandSpecSchema.default("codex"),
    /** Maximum direct and nested Codex CLI invocations per UTC day per home. Zero pauses Codex. */
    daily_budget: z.number().int().min(0).max(100000).optional(),
    sandbox: CodexSandboxSchema.default("workspace-write"),
    /** Codex's workspace-write sandbox blocks network by default; webhook automations usually need it. */
    network_access: z.boolean().default(true),
    /** Let the workspace-write sandbox write the git metadata of the checkout and add_dirs (fetch, commit, worktrees). */
    git_write: z.boolean().default(true),
    approval_policy: z.string().default("never"),
    args: z.array(z.string()).default([]),
  })
  .strict();

/** A name for an account: what `account:` in a skill and `skillhook accounts …` use. */
export const AccountNameSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/, "Expected lowercase letters, digits, - and _ (at most 40, starting with a letter or digit)");

/**
 * One login of Claude Code or Codex that runs can use (docs/accounts.md). A `login` account is a configuration
 * directory of its own (`CLAUDE_CONFIG_DIR` / `CODEX_HOME`) logged in with `skillhook accounts login`; a `token`
 * account is a `claude setup-token` token and an `api_key` account an API key, both kept in `.env`.
 */
export const AccountConfigSchema = z
  .object({
    runner: z.enum(["claude", "codex"]),
    /** `login` (default): a configuration directory with its own login; `token`: a long-lived `claude setup-token` token (Claude only); `api_key`: ANTHROPIC_API_KEY / OPENAI_API_KEY. */
    kind: z.enum(["login", "token", "api_key"]).default("login"),
    /** The configuration directory of a `login` account (`~` allowed). Default `<home>/accounts/<name>`; `~/.claude` / `~/.codex` is the machine's own login. */
    dir: z.string().min(1).optional(),
    /** Link the settings of this directory into the account's own (`~/.codex` / `~/.claude`): Codex shares everything but `auth.json` (config, MCP servers, skills, plugins, sessions), Claude Code shares `settings.json`, `CLAUDE.md`, agents, commands, skills and output styles. Its login stays its own. */
    share_from: z.string().min(1).optional(),
    /** The `.env` name holding the token or key of a `token` / `api_key` account. Default `SKILLHOOK_ACCOUNT_<NAME>_TOKEN` / `_API_KEY`. */
    secret_env: z.string().regex(/^[A-Z_][A-Z0-9_]*$/).optional(),
    /** For people: whose account this is, what pays for it. */
    label: z.string().max(200).optional(),
    /** Never picked for a run while true (a pool skips it, a skill naming only it fails fast). */
    disabled: z.boolean().default(false),
  })
  .strict()
  .refine((a) => !(a.runner === "codex" && a.kind === "token"), { message: "a token account is for Claude Code (`claude setup-token`); a Codex account is `login` or `api_key`" });
export type AccountConfig = z.infer<typeof AccountConfigSchema>;

/** One account, or a pool of accounts of the same runner tried in turn. */
/** The name of a kind of work (`task:` in a skill, a key of `tasks` here): `coding`, `audit`, `support-reply`. */
export const TaskNameSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/, "Expected lowercase letters, digits, - and _ (at most 40, starting with a letter or digit)");
export const AccountRefSchema = z.union([AccountNameSchema, z.array(AccountNameSchema).min(1).max(20)]);
export type AccountRef = z.infer<typeof AccountRefSchema>;

export const ConfigSchema = z
  .object({
    $schema: z.string().optional(),
    port: z.number().int().min(1).max(65535).default(8787),
    /** Bind address. Keep it on loopback and let Tailscale (or another TLS proxy) expose it. */
    host: z.string().default("127.0.0.1"),
    /** Public base URL (set by `skillhook expose`); informational, used to print webhook URLs. */
    public_url: z.url().optional(),
    /** Trust X-Forwarded-For from loopback proxies (Tailscale Serve/Funnel, cloudflared, ngrok). */
    trust_proxy: z.boolean().default(true),
    defaults: z
      .object({
        runner: RunnerNameSchema.default("claude"),
        model: z.string().optional(),
        effort: z.string().optional(),
        timeout_seconds: z.number().int().positive().default(900),
        cwd: z.string().optional(),
        /** Fallback runners for every skill that does not set its own `fallback:` (`{ runners: [codex], on: [not_ready] }`). */
        fallback: FallbackSchema.optional(),
        /** The account (or pool) each runner uses when a skill names none: `{ "claude": ["work", "personal"], "codex": "pro" }`. */
        accounts: z.object({ claude: AccountRefSchema.optional(), codex: AccountRefSchema.optional() }).strict().optional(),
      })
      .strict()
      .prefault({}),
    /**
     * Which runner each kind of work prefers: `{ "coding": { "runners": ["claude", "codex"] }, "audit": { "runners": ["codex", "claude"] } }`.
     * A skill names its kind with `task:`. The first runner is the one it runs on; the next ones take over, in order, as a
     * `fallback:` would (`on`, default `defaults.fallback.on` plus `near_limit`: also when every account of the preferred
     * runner is close to a usage limit and the next runner has one with usage left). The skill's own `runner:` and `fallback:` win.
     */
    tasks: z.record(TaskNameSchema, FallbackSchema).default({}),
    /** Named logins of Claude Code and Codex (`skillhook accounts`). A skill picks one or a pool with `account:`. */
    accounts: z.record(AccountNameSchema, AccountConfigSchema).default({}),
    account_policy: z
      .object({
        /** How a pool picks among its accounts with usage left: `balanced` (the one running the fewest jobs, then the least used, then the one picked least recently: a round robin that steers away from fuller accounts) or `ordered` (the first, in the order listed). */
        strategy: z.enum(["ordered", "balanced"]).default("balanced"),
        /** A usage window (5-hour, weekly) at or above this percentage puts the account behind every account with more left, so a run does not start on an account about to hit its limit mid-session (100: only an actual limit does). */
        usage_avoid_percent: z.number().int().min(1).max(100).default(90),
        /** Try the pool's next account when a run fails for an account reason (`auth`, `billing`, `usage_limit`) before the agent produced anything. */
        failover: z.boolean().default(true),
        /** How long an account that hit a usage limit is skipped when the limit's reset time is unknown. */
        limited_cooldown_minutes: z.number().int().min(1).max(10_080).default(60),
        /** Ask Anthropic / OpenAI for each subscription account's usage windows every so many minutes while `serve` runs (0: only when a person runs `skillhook accounts usage`). */
        usage_poll_minutes: z.number().int().min(0).max(1440).default(0),
        /** Recheck a lapsed Claude subscription with a single tool-free request while serving. Zero disables rechecks. */
        billing_recheck_minutes: z.number().int().min(0).max(1440).default(15),
        /** Adjust the interval to demand and usable accounts in each job's pool, or keep the fixed interval. */
        billing_recheck_mode: z.enum(["adaptive", "fixed"]).default("adaptive"),
        /** A usage window at or above this percentage makes the account need attention (warn). */
        usage_warn_percent: z.number().int().min(1).max(100).default(85),
        /** `desktop`: while `serve` runs, show a notification (macOS / Linux) when an account stops being usable (logged out, expired, limited, failing to authenticate) and when it recovers. */
        notify: z.enum(["none", "desktop"]).default("none"),
      })
      .strict()
      .prefault({}),
    /** Max jobs running at once across all skills (each skill additionally defaults to 1 at a time). */
    concurrency: z.number().int().min(1).default(2),
    /** While serving, lower the job limit when the host is busy. Fixed always uses concurrency. */
    concurrency_mode: z.enum(["adaptive", "fixed"]).default("adaptive"),
    /** Sample the runner and descendants. Directory adds bounded disk measurements of the job's working directory. */
    resource_tracing: z.enum(["off", "processes", "directory"]).default("processes"),
    /** Local-only parent directories of worktrees. Directory mode attributes observed descendants to labelled children. */
    resource_worktrees: z.record(AccountNameSchema, z.string().min(1).max(4096)
      .refine((dir) => dir.startsWith("~/") || dir.startsWith("/"), "Use an absolute or home-relative directory"))
      .refine((roots) => Object.keys(roots).length <= 8, "Use at most eight worktree parents").optional(),
    // 25 MiB: GitHub's largest delivery. 1 MiB refused Sentry's and GitHub's bigger events (413) until someone raised it.
    max_body_bytes: z.number().int().positive().default(26_214_400),
    /** Upper bound for `?wait=` (synchronous responses). */
    max_wait_seconds: z.number().int().min(0).default(120),
    rate_limit: z
      .object({
        requests_per_minute: z.number().int().positive().default(120),
        auth_failures_per_minute: z.number().int().positive().default(10),
      })
      .strict()
      .prefault({}),
    runners: z
      .object({
        claude: ClaudeRunnerConfigSchema.prefault({}),
        codex: CodexRunnerConfigSchema.prefault({}),
      })
      .strict()
      .prefault({}),
    jobs: z
      .object({
        max_jobs: z.number().int().positive().default(1000),
        dedupe_window_seconds: z.number().int().positive().default(86_400),
        /** Do not queue a webhook whose payload and query string are identical to a job of the same skill that is still queued or running; the response points at that job. `dedupe.in_flight` in a skill overrides it. */
        dedupe_in_flight: z.boolean().default(true),
        /** Payloads larger than this are truncated in the prompt (the full file is always on disk). */
        inline_payload_max_bytes: z.number().int().positive().default(200_000),
      })
      .strict()
      .prefault({}),
    deliveries: z
      .object({
        /** Records kept in `jobs/.delivery-log` (one per request to `/hooks/<skill>`, whatever its outcome). */
        max: z.number().int().positive().default(2000),
        /** Keep the body of a delivery that did not become a job (rejected, filtered), for inspection and replay. Accepted deliveries keep theirs in the job directory. */
        store_bodies: z.boolean().default(true),
        /** How much of such a body is kept, in bytes. */
        body_max_bytes: z.number().int().positive().default(65_536),
      })
      .strict()
      .prefault({}),
    health: z
      .object({
        /** How long `GET /health/checks` (and `skillhook health` through the server) reuse a report before probing again. */
        cache_seconds: z.number().int().min(0).default(60),
        /** How long one slow probe (`claude mcp list`, which connects to every server; `codex doctor`) may take. */
        probe_timeout_seconds: z.number().int().positive().default(20),
        /** How long a runner's readiness (installed, logged in) is trusted before a job re-checks it. */
        readiness_cache_seconds: z.number().int().min(0).default(60),
      })
      .strict()
      .prefault({}),
    /** Extra env var names copied into every agent run (on top of the runner auth vars). */
    env_passthrough: z.array(z.string()).default([]),
    /** Linked projects: directories whose `skillhook.yaml` (or the file itself) contributes hooks. Managed by `skillhook link` / `unlink`; re-read without a restart. */
    projects: z.array(z.string().min(1)).default([]),
    /** Linked Git checkout roots whose actions fetch and fast-forward origin/main before execution. Local opt-in. */
    project_refresh: z.array(z.string().min(1)).default([]),
    /** The opt-in link to Skillhook Cloud (docs/cloud.md). Written by `skillhook cloud connect`; the token lives in `.env` as SKILLHOOK_CLOUD_TOKEN. Nothing leaves the machine while `enabled` is false. */
    cloud: z
      .object({
        enabled: z.boolean().default(false),
        url: z.url().default(DEFAULT_CLOUD_URL),
        /** Fetch a bounded research digest before agent runs with the local operator's Cloud login. */
        research: z.boolean().default(false),
        /** Which local accounts may receive pooled project prompts. Only a person on this machine grants this. */
        pool_seats: z.record(AccountNameSchema, z.object({
          id: AccountNameSchema,
          projects: z.array(z.string().min(1).max(4096)).min(1).max(100),
        }).strict()).optional(),
        /** Assigned by the cloud at pairing. */
        machine_id: z.string().max(200).optional(),
        /** `observe`: the cloud may only read; `control`: it may also run skills, answer jobs, change config and restart. */
        mode: z.enum(["observe", "control"]).default("observe"),
        /** Command types (or `job.*`, `*`) allowed regardless of mode; the only way to allow `secret.set`. */
        allow_commands: z.array(z.string().max(100)).default([]),
        /** Command types (or patterns) the cloud may never run on this machine. */
        deny_commands: z.array(z.string().max(100)).default([]),
        /** Upload webhook payloads (redacted headers, bodies at most 256 KiB) with deliveries. */
        upload_payloads: z.boolean().default(true),
        /** Local declaration of non-sensitive .env configuration; unknown names stay private. */
        public_env: z.array(z.string().refine(isPublicEnvName, "Expected a public environment name, never a credential or SKILLHOOK_* variable")).default([]),
        /** More dotenv files (a shell profile's `~/.env`, an operations file) whose values are scrubbed from every upload, as `.env`'s are. */
        scrub_env_files: z.array(z.string().min(1)).default([]),
        /** Let the cloud ask for job artifacts (transcripts, results) and live output. */
        upload_artifacts: z.boolean().default(true),
        /** Accept hosted-ingress deliveries (webhooks the cloud received for this machine while it was asleep). */
        ingress: z.boolean().default(true),
        /** Answer `definitions.get` and the content of `skill.get`: the text of the skills this machine serves, so the dashboard shows every skill from its own copy. */
        upload_definitions: z.boolean().default(true),
        /** Serve the skills Skillhook Cloud assigns to this machine (`<home>/cloud-skills`): pulled on connect, every snapshot interval and on `skills.sync`, and checked against the cloud before each run. Also needs `mode: control` or `skills.sync` in `allow_commands`. */
        managed_skills: z.boolean().default(false),
        /** Fail a cloud-managed skill's job when the cloud cannot confirm its current definition before the run, instead of running the copy on disk. */
        require_fresh_definitions: z.boolean().default(false),
        snapshot_interval_seconds: z.number().int().min(10).max(86_400).default(60),
        health_interval_seconds: z.number().int().min(60).max(86_400).default(600),
        /** Events kept on disk while the cloud is unreachable (oldest dropped beyond this). */
        outbox_max_events: z.number().int().min(100).max(100_000).default(5000),
      })
      .strict()
      .prefault({}),
    log_level: z.enum(["debug", "info", "warn", "error"]).default("info"),
    /** Ask the npm registry (in the background, at most once an hour) whether a newer skillhook exists. `SKILLHOOK_NO_UPDATE_CHECK=1` and `CI` disable it too, and with it `auto_update`. */
    update_check: z.boolean().default(true),
    /** Install a newer skillhook in the background with the package manager that installed this one; the service restarts itself onto it once no job is running. `false`: only say that it exists. */
    auto_update: z.boolean().default(true),
  })
  .strict();

export type Config = z.infer<typeof ConfigSchema>;
export type ConfigInput = z.input<typeof ConfigSchema>;

export function defaultConfig(): Config {
  return ConfigSchema.parse({});
}

export class ConfigError extends Error {
  constructor(
    message: string,
    public readonly file: string,
  ) {
    super(message);
    this.name = "ConfigError";
  }
}

export function configExists(paths: Paths): boolean {
  return exists(paths.configFile);
}

export function loadConfig(paths: Paths): Config {
  if (!exists(paths.configFile)) return defaultConfig();
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(paths.configFile, "utf8"));
  } catch (error) {
    throw new ConfigError(`Cannot parse ${paths.configFile}: ${(error as Error).message}`, paths.configFile);
  }
  const result = ConfigSchema.safeParse(raw);
  if (!result.success) {
    throw new ConfigError(`Invalid ${paths.configFile}:\n${z.prettifyError(result.error)}`, paths.configFile);
  }
  return result.data;
}

/** Reads the raw (unvalidated, un-defaulted) config object so edits do not bake defaults into the file. */
export function readRawConfig(paths: Paths): Record<string, unknown> {
  if (!exists(paths.configFile)) return {};
  return JSON.parse(readFileSync(paths.configFile, "utf8")) as Record<string, unknown>;
}

export function writeConfig(paths: Paths, config: ConfigInput | Record<string, unknown>): void {
  const validated = ConfigSchema.safeParse(config);
  if (!validated.success) throw new ConfigError(`Refusing to write invalid config:\n${z.prettifyError(validated.error)}`, paths.configFile);
  writeJsonFile(paths.configFile, config);
}

/** Sets (or, with `undefined`, removes) a dotted key in a raw config object; prototype keys are refused. */
function assignDotted(raw: Record<string, unknown>, dotted: string, value: unknown, file: string): void {
  const segments = dotted.split(".");
  let cursor: Record<string, unknown> = raw;
  for (const segment of segments.slice(0, -1)) {
    // `__proto__`, `constructor` and `prototype` would walk into Object.prototype instead of the config file.
    if (segment === "" || segment === "__proto__" || segment === "constructor" || segment === "prototype") throw new ConfigError(`Invalid config key "${dotted}"`, file);
    const next = cursor[segment];
    if (typeof next !== "object" || next === null || Array.isArray(next)) cursor[segment] = {};
    cursor = cursor[segment] as Record<string, unknown>;
  }
  const last = segments[segments.length - 1] as string;
  if (last === "" || last === "__proto__" || last === "constructor" || last === "prototype") throw new ConfigError(`Invalid config key "${dotted}"`, file);
  if (value === undefined) delete cursor[last];
  else cursor[last] = value;
}

/** Sets a dotted key (`defaults.model`) in the raw config file, validating the result. */
export function setConfigValue(paths: Paths, dotted: string, value: unknown): Record<string, unknown> {
  const raw = readRawConfig(paths);
  assignDotted(raw, dotted, value, paths.configFile);
  writeConfig(paths, raw);
  return raw;
}

export interface ConfigPatch {
  /** Dotted keys to set (`{"defaults.model": "sonnet", "concurrency": 3}`). */
  set?: Record<string, unknown>;
  /** Dotted keys to remove. */
  unset?: string[];
}

/** Applies several changes to the raw config file in one validated write. `$schema` is not a setting. */
export function updateConfig(paths: Paths, patch: ConfigPatch): { raw: Record<string, unknown>; config: Config } {
  const raw = readRawConfig(paths);
  const keys = [...Object.keys(patch.set ?? {}), ...(patch.unset ?? [])];
  for (const key of keys) if (key === "$schema" || key.startsWith("$schema.")) throw new ConfigError(`"$schema" is not a setting`, paths.configFile);
  for (const [key, value] of Object.entries(patch.set ?? {})) assignDotted(raw, key, value, paths.configFile);
  for (const key of patch.unset ?? []) assignDotted(raw, key, undefined, paths.configFile);
  writeConfig(paths, raw);
  return { raw, config: ConfigSchema.parse(raw) };
}

/** Keys that only a restart applies: the bind address. Everything else the running server takes over on reload. */
export const RESTART_CONFIG_KEYS: (keyof Config)[] = ["host", "port"];
export const HOT_CONFIG_KEYS: (keyof Config)[] = (Object.keys(ConfigSchema.shape) as (keyof Config)[]).filter((key) => key !== "$schema" && !RESTART_CONFIG_KEYS.includes(key));

/** Top-level keys whose values differ. */
export function diffConfig(before: Config, after: Config): (keyof Config)[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)] as (keyof Config)[]);
  return [...keys].filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
}

export interface ConfigReload {
  changed: (keyof Config)[];
  /** Applied to the live config now. */
  applied: (keyof Config)[];
  /** Changed in the file, effective at the next start. */
  restart_required: (keyof Config)[];
  pending_restart: (keyof Config)[];
}

/**
 * The running server's config: one object, shared by the server, the queue, the scheduler and every run, patched in
 * place on `reload()` so nothing needs a new reference. Restart-only keys are remembered as `pendingRestart()`.
 */
export class ConfigRef {
  readonly current: Config;
  private readonly pending = new Set<keyof Config>();
  /** The restart-only values this process started with; a file that returns to them clears the pending restart. */
  private readonly startedWith: Record<string, string>;
  private stamp = "";

  constructor(
    private readonly paths: Paths,
    initial: Config,
    private readonly deps: { events?: Events; onChange?: (applied: (keyof Config)[], config: Config) => void } = {},
  ) {
    this.current = initial;
    this.startedWith = Object.fromEntries(RESTART_CONFIG_KEYS.map((key) => [key, JSON.stringify(initial[key])]));
    this.stamp = this.mtime();
  }

  get(): Config {
    return this.current;
  }

  pendingRestart(): (keyof Config)[] {
    return [...this.pending];
  }

  private mtime(): string {
    return fileStamp(this.paths.configFile);
  }

  /** Re-reads the file (throws `ConfigError` when it is invalid; the live config is then untouched). */
  reload(): ConfigReload {
    this.stamp = this.mtime(); // this version of the file has been looked at, valid or not
    const next = loadConfig(this.paths);
    const changed = diffConfig(this.current, next);
    const applied: (keyof Config)[] = [];
    const restart: (keyof Config)[] = [];
    for (const key of changed) {
      if (RESTART_CONFIG_KEYS.includes(key)) restart.push(key);
      else {
        (this.current as Record<string, unknown>)[key] = next[key];
        applied.push(key);
      }
    }
    for (const key of RESTART_CONFIG_KEYS) {
      if (JSON.stringify(next[key]) !== this.startedWith[key]) this.pending.add(key);
      else this.pending.delete(key);
    }
    const result: ConfigReload = { changed, applied, restart_required: restart, pending_restart: this.pendingRestart() };
    if (changed.length) {
      this.deps.onChange?.(applied, this.current);
      this.deps.events?.emit("config.changed", { ...result, config: this.current });
    }
    return result;
  }

  /** Reloads when the file changed (`fileStamp`) (what `serve` polls every few seconds); errors go to `onError`. */
  poll(onError?: (error: unknown) => void): ConfigReload | undefined {
    if (this.mtime() === this.stamp) return undefined;
    try {
      return this.reload();
    } catch (error) {
      onError?.(error);
      return undefined;
    }
  }
}

/** Parses a CLI value: JSON when it looks like JSON, otherwise a string. */
export function coerceConfigValue(text: string): unknown {
  const trimmed = text.trim();
  if (/^(true|false|null|-?\d+(\.\d+)?|\[.*\]|\{.*\})$/s.test(trimmed)) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return text;
    }
  }
  return text;
}
