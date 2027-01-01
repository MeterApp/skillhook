import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { DefinitionSummary } from "./definitions.js";
import { parseFrontmatter } from "./frontmatter.js";
import { AccountRefSchema, TaskNameSchema, ClaudePermissionModeSchema, CodexSandboxSchema, CommandSpecSchema, RunnerNameSchema, type RunnerName } from "./config.js";
import { FallbackSchema, RetrySchema } from "./runners/failure.js";
import { defaultSecretEnvFor, isSkillhookCredential } from "./env.js";
import { isValidTimeZone, parseCron, parseUntilValue, type CronSpec } from "./schedule.js";
import { errorMessage, isDirectory, isValidSkillName } from "./util.js";

// ---------------------------------------------------------------------------
// Frontmatter schema: the standard Agent Skills fields plus a `skillhook:` block.
// ---------------------------------------------------------------------------

export const ConditionSchema = z
  .object({
    /** Dotted path into the parsed payload, e.g. `data.issue.level`. */
    path: z.string().optional(),
    /** Request header name (case-insensitive). */
    header: z.string().optional(),
    /** Query-string parameter. */
    query: z.string().optional(),
    equals: z.unknown().optional(),
    not_equals: z.unknown().optional(),
    in: z.array(z.unknown()).optional(),
    /** Regular expression tested against the stringified value. */
    matches: z.string().optional(),
    exists: z.boolean().optional(),
    contains: z.string().optional(),
  })
  .strict()
  .refine((c) => [c.path, c.header, c.query].filter((v) => v !== undefined).length === 1, {
    message: "A condition needs exactly one of `path`, `header` or `query`",
  });
export type Condition = z.infer<typeof ConditionSchema>;

const secretEnv = z
  .string()
  .regex(/^[A-Z_][A-Z0-9_]*$/, "secret_env must be an ENV_VAR_NAME")
  .refine((name) => !isSkillhookCredential(name), "secret_env cannot be one of skillhook's own credentials (SKILLHOOK_ADMIN_TOKEN, SKILLHOOK_CLOUD_*): generating or setting the skill's secret would overwrite it")
  .optional();
const allowIps = z.array(z.string()).optional();
const tolerance = z.number().int().positive().optional();

export const AuthSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("none"), allow_ips: allowIps }).strict(),
  z
    .object({
      type: z.literal("bearer"),
      secret_env: secretEnv,
      /** Header carrying the token. `authorization` (default) expects `Bearer <token>`; any other header is compared raw. */
      header: z.string().optional(),
      /** Also accept `?token=` for senders that cannot set headers. Tokens in URLs end up in logs; prefer headers. */
      allow_query_token: z.boolean().optional(),
      allow_ips: allowIps,
    })
    .strict(),
  z.object({ type: z.literal("basic"), secret_env: secretEnv, allow_ips: allowIps }).strict(),
  z
    .object({
      type: z.literal("hmac"),
      secret_env: secretEnv,
      header: z.string().optional(),
      /** Prefix to strip from the header value, e.g. `sha256=`. */
      prefix: z.string().optional(),
      encoding: z.enum(["hex", "base64"]).optional(),
      algorithm: z.enum(["sha256", "sha1", "sha512"]).optional(),
      /** Header whose value uniquely identifies a delivery (used for replay de-duplication). */
      delivery_id_header: z.string().optional(),
      /** When set, the signed string is `<timestamp>.<body>` and the timestamp must be fresh. */
      timestamp_header: z.string().optional(),
      tolerance_seconds: tolerance,
      allow_ips: allowIps,
    })
    .strict(),
  z.object({ type: z.literal("github"), secret_env: secretEnv, allow_ips: allowIps }).strict(),
  z.object({ type: z.literal("sentry"), secret_env: secretEnv, allow_ips: allowIps }).strict(),
  z.object({ type: z.literal("linear"), secret_env: secretEnv, allow_ips: allowIps }).strict(),
  z.object({ type: z.literal("standard-webhooks"), secret_env: secretEnv, tolerance_seconds: tolerance, allow_ips: allowIps }).strict(),
  z.object({ type: z.literal("granola"), secret_env: secretEnv, tolerance_seconds: tolerance, allow_ips: allowIps }).strict(),
  z.object({ type: z.literal("svix"), secret_env: secretEnv, tolerance_seconds: tolerance, allow_ips: allowIps }).strict(),
  z.object({ type: z.literal("stripe"), secret_env: secretEnv, tolerance_seconds: tolerance, allow_ips: allowIps }).strict(),
  z.object({ type: z.literal("slack"), secret_env: secretEnv, tolerance_seconds: tolerance, allow_ips: allowIps }).strict(),
]);
export type AuthConfig = z.infer<typeof AuthSchema>;
export type AuthType = AuthConfig["type"];
export const AUTH_TYPES = AuthSchema.options.map((o) => o.shape.type.value) as AuthType[];

export const ScheduleObjectSchema = z
  .object({
    /** Five-field cron expression (`minute hour day-of-month month day-of-week`) or an alias: `@hourly`, `@daily`, `@midnight`, `@weekly`, `@monthly`, `@yearly`. */
    cron: z.string().min(1),
    /** IANA time zone the expression is read in (default `UTC`). */
    timezone: z.string().optional(),
    /** Slots missed while the server was stopped or the machine asleep: run the most recent one (`latest`, default), every one up to 24 (`all`), or none. */
    catch_up: z.enum(["latest", "all", "none"]).optional(),
    /** When the previous run of this skill is still queued or running at the next slot: skip that slot (default) or queue behind it. */
    overlap: z.enum(["skip", "queue"]).optional(),
    /** Static object merged into the payload of every scheduled run (under the `scheduled_for` and `schedule` fields skillhook adds). */
    payload: z.record(z.string(), z.unknown()).optional(),
    /** The last day (`2027-01-15`, the whole day in `timezone`) or instant (`2027-01-15T17:00:00Z`) a slot may fire; later ones never do. */
    until: z.string().min(1).optional(),
    /** How many times the schedule fires before it ends. Runs started by hand or by a webhook do not count. */
    max_runs: z.number().int().min(1).max(1_000_000).optional(),
    /** Let a scheduled run end the schedule by reporting `schedule_done: true` with its outcome. Without it that report changes nothing, so no run can switch off a monitor. */
    stop_when_done: z.boolean().optional(),
  })
  .strict();
/** A cron expression (read in UTC), a full object, or `false` to cancel a schedule a hook would inherit from its SKILL.md. */
export const ScheduleSchema = z.union([z.string().min(1), z.literal(false), ScheduleObjectSchema]);
export type ScheduleConfig = z.infer<typeof ScheduleSchema>;

/** `${NAME}` in an MCP server's strings: Claude Code replaces it with the run's environment variable, so the value never sits in the skill file or on the command line. */
const ENV_REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}/g;
const CREDENTIAL_HEADER = /^(authorization|proxy-authorization|x-api-key|api-key|x-auth-token)$/i;

/** One MCP server a skill's runs get, in Claude Code's own `mcpServers` shape: a local command (stdio) or a remote URL. */
export const McpServerSchema = z
  .object({
    type: z.enum(["stdio", "http", "sse"]).optional(),
    command: z.string().min(1).optional(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    url: z.url().optional(),
    headers: z.record(z.string(), z.string()).optional(),
  })
  .strict()
  .refine((s) => (s.command === undefined) !== (s.url === undefined), "an MCP server needs exactly one of command (a local server) or url (a remote one)")
  .refine((s) => (s.command !== undefined ? s.type === undefined || s.type === "stdio" : s.type !== "stdio"), "type does not match: stdio goes with command, http or sse with url")
  .refine((s) => s.command !== undefined || (s.args === undefined && s.env === undefined), "args and env belong to a command server")
  .refine((s) => s.url !== undefined || s.headers === undefined, "headers belong to a url server")
  .refine((s) => Object.entries(s.headers ?? {}).every(([name, value]) => !CREDENTIAL_HEADER.test(name) || value.includes("${")), "a credential header must take its value from the machine's .env: write it as ${NAME} (e.g. \"Bearer ${LINEAR_API_KEY}\") and store the value with `skillhook secret set NAME`");
export type McpServer = z.infer<typeof McpServerSchema>;

/** Server names are checked here, not as the record's key type, so the message says which name and why. */
const McpServersSchema = z.record(z.string(), McpServerSchema).superRefine((servers, ctx) => {
  for (const name of Object.keys(servers)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)) ctx.addIssue({ code: "custom", path: [name], message: "an MCP server name is letters, digits, - and _ (at most 64)" });
    else if (/^skillhook/i.test(name)) ctx.addIssue({ code: "custom", path: [name], message: "names starting with skillhook are reserved for the job API" });
  }
});

/** The environment variable names a skill's MCP servers refer to as `${NAME}`: they reach the run like the names in `env:`. */
export function mcpEnvNames(servers: Record<string, McpServer> | undefined): string[] {
  const names = new Set<string>();
  for (const server of Object.values(servers ?? {})) {
    for (const text of [server.command, server.url, ...(server.args ?? []), ...Object.values(server.env ?? {}), ...Object.values(server.headers ?? {})]) {
      for (const match of (text ?? "").matchAll(ENV_REFERENCE)) names.add(match[1]!);
    }
  }
  return [...names];
}

/** Every environment variable name a skill asks for: `env:` plus what its MCP servers refer to. */
export function skillEnvNames(config: { env?: string[]; claude?: { mcp_servers?: Record<string, McpServer> } }): string[] {
  return [...new Set([...(config.env ?? []), ...mcpEnvNames(config.claude?.mcp_servers)])];
}

/** Claude Code options of a skill (the `claude:` key of the `skillhook:` block), and of a whole `skillhook.yaml`. */
export const ClaudeOptionsSchema = z
  .object({
    permission_mode: ClaudePermissionModeSchema.optional(),
    allowed_tools: z.array(z.string()).optional(),
    disallowed_tools: z.array(z.string()).optional(),
    add_dirs: z.array(z.string()).optional(),
    max_budget_usd: z.number().positive().optional(),
    append_system_prompt: z.string().optional(),
    args: z.array(z.string()).optional(),
    /** The Claude Code configuration directory the run uses (`CLAUDE_CONFIG_DIR`), and so the account it is logged in to: one machine can run each repository's hooks as a different `claude login`. `~` is expanded; a relative path is resolved against the skill's directory (a hook's: its repository). */
    config_dir: z.string().min(1).optional(),
    /** MCP servers this skill's runs get besides the ones Claude Code already has, by name: `{ command, args, env }` or `{ url, headers }`. `${NAME}` in any string is filled from the machine's `.env` at run time. Their tools are allowed without a prompt. */
    mcp_servers: McpServersSchema.optional(),
    /** Only the servers in `mcp_servers` (and the job API): Claude Code's own MCP servers, plugins' and the repository's `.mcp.json` are left out of this skill's runs. */
    strict_mcp: z.boolean().optional(),
    /** The run's own Claude credential and configuration directory also reach the agent's commands, as `SKILLHOOK_NESTED_<name>`, for a tool that starts `claude` itself (`claude -p`, the Agent SDK). Claude Code removes its own credential from the environment of the commands it runs, and a login shell may point `CLAUDE_CONFIG_DIR` elsewhere, so without this such a nested run has no login. */
    nested_login: z.boolean().optional(),
  })
  .strict();
export type ClaudeOptions = z.infer<typeof ClaudeOptionsSchema>;

export const SkillhookBlockSchema = z
  .object({
    runner: RunnerNameSchema.optional(),
    /** The kind of work this is (`coding`, `audit`, …): the machine's `tasks.<name>.runners` then says which runner it prefers and which take over, so one setting moves every skill of a kind. `runner:` and `fallback:` here win; a machine that does not define the task uses its defaults. */
    task: TaskNameSchema.optional(),
    /** The account the run uses (`skillhook accounts`), or a pool of accounts of one runner tried in turn: `work` or `[work, personal]`. Sets the runner when `runner` is not given. Default: `defaults.accounts.<runner>`, else the machine's own login. */
    account: AccountRefSchema.optional(),
    /** Passed to `claude --model` / `codex -m`. Aliases (`opus`, `sonnet`, `haiku`) or full ids. */
    model: z.string().optional(),
    /** `claude --effort` / codex `model_reasoning_effort`. */
    effort: z.string().optional(),
    /** Working directory for the agent (supports `~`). Defaults to the skill directory. */
    cwd: z.string().optional(),
    timeout_seconds: z.number().int().positive().optional(),
    auth: AuthSchema.optional(),
    /** All conditions must hold or the delivery is acknowledged and skipped. */
    when: z.array(ConditionSchema).optional(),
    /** Env var names (from `.env` or the server environment) exposed to the agent. */
    env: z.array(z.string()).optional(),
    /** How many jobs of this skill may run at once (default 1). */
    concurrency: z.number().int().min(1).optional(),
    /** `high`: its jobs start before the rest of the queue, and one at a time may start when every slot is taken (default `normal`). */
    priority: z.enum(["normal", "high"]).optional(),
    /** Reserve the working directory exclusively across skills (default true for Git worktrees, false otherwise). */
    serialize_cwd: z.boolean().optional(),
    dedupe: z
      .object({
        /** Dotted path into the payload whose value identifies the delivery (wins over `header` and the provider header). */
        path: z.string().optional(),
        /** Request header whose value identifies the delivery. */
        header: z.string().optional(),
        /** Ignore a delivery whose payload and query string equal those of a job that is still queued or running (default: `jobs.dedupe_in_flight`, true). */
        in_flight: z.boolean().optional(),
      })
      .strict()
      .optional(),
    claude: ClaudeOptionsSchema.optional(),
    codex: z
      .object({
        sandbox: CodexSandboxSchema.optional(),
        network_access: z.boolean().optional(),
        git_write: z.boolean().optional(),
        profile: z.string().optional(),
        add_dirs: z.array(z.string()).optional(),
        args: z.array(z.string()).optional(),
      })
      .strict()
      .optional(),
    shell: z.object({ command: CommandSpecSchema }).strict().optional(),
    /** Another runner when this one cannot run: `runners` in order of preference, `on` says when (`not_ready`: not installed or not logged in, checked before the run, the default; `auth`, `usage_limit`, `rate_limit`, `crash`: after a run failed that way before the agent produced anything, safe only for idempotent skills). Default: `defaults.fallback` in skillhook.json. */
    fallback: FallbackSchema.optional(),
    /** Run again on the same runner after a failure of the listed kinds (default rate_limit and crash), at most `attempts` more times, `backoff_seconds` (30) apart. Only safe for idempotent skills. */
    retry: RetrySchema.optional(),
    /** How the running agent reaches the job API (progress, asking a person, the outcome): `mcp` (default for claude and codex) injects a per-run MCP server with `job_*` tools, `cli` relies on `skillhook job …` (always available; the default for shell), `none` mentions neither. */
    agent_api: z.enum(["mcp", "cli", "none"]).optional(),
    /** How long `job_ask_human` / `skillhook job ask` waits for a live answer by default (seconds; the job's timeout is paused meanwhile). Default 300. */
    human_wait_seconds: z.number().int().min(1).max(86_400).optional(),
    /** How the job's task outcome is read. `text` (default): the agent may write `response.json` in the job directory; `file`: it is asked to; `structured`: the runner must answer with JSON matching `schema` (`claude --json-schema` / `codex --output-schema`). See docs/skills.md#reporting-the-outcome. */
    response: z
      .object({
        mode: z.enum(["text", "file", "structured"]).optional(),
        /** JSON Schema for the structured answer. Default: `{outcome, summary, links, data}` with `outcome` one of completed, partial, needs_human, nothing_to_do, failed. */
        schema: z.record(z.string(), z.unknown()).optional(),
      })
      .strict()
      .optional(),
    enabled: z.boolean().optional(),
    /** Also run this skill on a cron schedule, without a webhook delivery: `"5 * * * *"` (UTC) or `{ cron, timezone, catch_up, overlap, payload }`. See docs/schedules.md. */
    schedule: ScheduleSchema.optional(),
    /** `false` makes a scheduled skill schedule-only: `POST /hooks/<name>` answers `404 schedule_only` and no secret is required. */
    webhook: z.boolean().optional(),
  })
  .strict();
export type SkillhookBlock = z.infer<typeof SkillhookBlockSchema>;

export const SkillFrontmatterSchema = z
  .object({
    name: z.string(),
    description: z.string().min(1).max(1024),
    license: z.string().optional(),
    compatibility: z.string().max(500).optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    "allowed-tools": z.string().optional(),
    skillhook: SkillhookBlockSchema.optional(),
  })
  .passthrough();

// ---------------------------------------------------------------------------
// Normalized auth (presets expanded, defaults applied)
// ---------------------------------------------------------------------------

export type NormalizedAuth =
  | { type: "none"; allow_ips?: string[] }
  | { type: "bearer"; secret_env: string; header: string; allow_query_token: boolean; allow_ips?: string[] }
  | { type: "basic"; secret_env: string; allow_ips?: string[] }
  | {
      type: "hmac";
      secret_env: string;
      header: string;
      prefix: string;
      encoding: "hex" | "base64";
      algorithm: "sha256" | "sha1" | "sha512";
      delivery_id_header?: string;
      timestamp_header?: string;
      tolerance_seconds: number;
      preset?: "github" | "sentry" | "linear";
      allow_ips?: string[];
    }
  | { type: "standard-webhooks"; secret_env: string; tolerance_seconds: number; preset?: "granola" | "svix"; allow_ips?: string[] }
  | { type: "stripe"; secret_env: string; tolerance_seconds: number; allow_ips?: string[] }
  | { type: "slack"; secret_env: string; tolerance_seconds: number; allow_ips?: string[] };

export const DEFAULT_TOLERANCE_SECONDS = 300;

export function normalizeAuth(skillName: string, auth: AuthConfig | undefined): NormalizedAuth {
  const fallbackEnv = defaultSecretEnvFor(skillName);
  const a = auth ?? { type: "bearer" as const };
  const secret_env = "secret_env" in a && a.secret_env ? a.secret_env : fallbackEnv;
  const allow_ips = a.allow_ips;
  switch (a.type) {
    case "none":
      return { type: "none", allow_ips };
    case "bearer":
      return { type: "bearer", secret_env, header: (a.header ?? "authorization").toLowerCase(), allow_query_token: a.allow_query_token ?? false, allow_ips };
    case "basic":
      return { type: "basic", secret_env, allow_ips };
    case "hmac":
      return {
        type: "hmac",
        secret_env,
        header: (a.header ?? "x-signature-256").toLowerCase(),
        prefix: a.prefix ?? "",
        encoding: a.encoding ?? "hex",
        algorithm: a.algorithm ?? "sha256",
        delivery_id_header: a.delivery_id_header?.toLowerCase(),
        timestamp_header: a.timestamp_header?.toLowerCase(),
        tolerance_seconds: a.tolerance_seconds ?? DEFAULT_TOLERANCE_SECONDS,
        allow_ips,
      };
    case "github":
      return { type: "hmac", secret_env, header: "x-hub-signature-256", prefix: "sha256=", encoding: "hex", algorithm: "sha256", delivery_id_header: "x-github-delivery", tolerance_seconds: DEFAULT_TOLERANCE_SECONDS, preset: "github", allow_ips };
    case "sentry":
      return { type: "hmac", secret_env, header: "sentry-hook-signature", prefix: "", encoding: "hex", algorithm: "sha256", delivery_id_header: "request-id", tolerance_seconds: DEFAULT_TOLERANCE_SECONDS, preset: "sentry", allow_ips };
    case "linear":
      return { type: "hmac", secret_env, header: "linear-signature", prefix: "", encoding: "hex", algorithm: "sha256", delivery_id_header: "linear-delivery", tolerance_seconds: DEFAULT_TOLERANCE_SECONDS, preset: "linear", allow_ips };
    case "standard-webhooks":
      return { type: "standard-webhooks", secret_env, tolerance_seconds: a.tolerance_seconds ?? DEFAULT_TOLERANCE_SECONDS, allow_ips };
    case "granola":
      return { type: "standard-webhooks", secret_env, tolerance_seconds: a.tolerance_seconds ?? DEFAULT_TOLERANCE_SECONDS, preset: "granola", allow_ips };
    case "svix":
      return { type: "standard-webhooks", secret_env, tolerance_seconds: a.tolerance_seconds ?? DEFAULT_TOLERANCE_SECONDS, preset: "svix", allow_ips };
    case "stripe":
      return { type: "stripe", secret_env, tolerance_seconds: a.tolerance_seconds ?? DEFAULT_TOLERANCE_SECONDS, allow_ips };
    case "slack":
      return { type: "slack", secret_env, tolerance_seconds: a.tolerance_seconds ?? DEFAULT_TOLERANCE_SECONDS, allow_ips };
  }
}

// ---------------------------------------------------------------------------
// Normalized schedule (cron parsed, defaults applied)
// ---------------------------------------------------------------------------

export interface NormalizedSchedule {
  /** The expression as written (aliases expanded). */
  cron: string;
  timezone: string;
  catch_up: "latest" | "all" | "none";
  overlap: "skip" | "queue";
  payload?: Record<string, unknown>;
  /** A date (its whole day in `timezone`) or an ISO instant; see `isPastUntil`. */
  until?: string;
  max_runs?: number;
  stop_when_done: boolean;
  spec: CronSpec;
}

/** Parses and validates a `schedule:` value; throws `SkillError` so an unusable schedule stops the skill from loading rather than silently never firing. */
export function normalizeSchedule(skillName: string, schedule: ScheduleConfig | undefined, dir: string): NormalizedSchedule | undefined {
  if (schedule === undefined || schedule === false) return undefined;
  const object = typeof schedule === "string" ? { cron: schedule } : schedule;
  let spec: CronSpec;
  try {
    spec = parseCron(object.cron);
  } catch (error) {
    throw new SkillError(`Skill "${skillName}": invalid schedule: ${errorMessage(error)}`, dir);
  }
  const timezone = object.timezone ?? "UTC";
  if (!isValidTimeZone(timezone)) throw new SkillError(`Skill "${skillName}": unknown time zone "${timezone}" in schedule (use an IANA name such as Europe/Berlin)`, dir);
  const until = object.until === undefined ? undefined : parseUntilValue(object.until);
  if (object.until !== undefined && until === undefined) throw new SkillError(`Skill "${skillName}": schedule.until "${object.until}" is neither a date (2027-01-15) nor an instant with an offset (2027-01-15T17:00:00Z)`, dir);
  return {
    cron: spec.text,
    timezone,
    catch_up: object.catch_up ?? "latest",
    overlap: object.overlap ?? "skip",
    payload: object.payload,
    ...(until !== undefined ? { until } : {}),
    ...(object.max_runs !== undefined ? { max_runs: object.max_runs } : {}),
    stop_when_done: object.stop_when_done ?? false,
    spec,
  };
}

/** The `schedule` and `webhook` fields of a `Skill`, validated together: a hook that is neither reachable nor scheduled can never run. */
export function resolveSchedule(skillName: string, config: SkillhookBlock, dir: string): { schedule?: NormalizedSchedule; webhook: boolean } {
  const schedule = normalizeSchedule(skillName, config.schedule, dir);
  const webhook = config.webhook !== false;
  if (!webhook && !schedule) throw new SkillError(`Skill "${skillName}": \`webhook: false\` needs a \`schedule\`; without either the skill could never run`, dir);
  return schedule ? { schedule, webhook } : { webhook };
}

/** Human-readable description of what a sender must do to authenticate. */
export function describeAuth(auth: NormalizedAuth): string {
  switch (auth.type) {
    case "none":
      return "no authentication (anyone who knows the URL can trigger this skill)";
    case "bearer":
      return auth.header === "authorization" ? `Authorization: Bearer <$${auth.secret_env}>` : `${auth.header}: <$${auth.secret_env}>`;
    case "basic":
      return `HTTP Basic auth, user:password from $${auth.secret_env}`;
    case "hmac":
      return `${auth.preset ? `${auth.preset} ` : ""}HMAC-${auth.algorithm.toUpperCase()} of the body in ${auth.header}${auth.prefix ? ` (prefix ${auth.prefix})` : ""}, secret $${auth.secret_env}`;
    case "standard-webhooks":
      return `${auth.preset ? `${auth.preset} ` : ""}Standard Webhooks signature (webhook-id/-timestamp/-signature), secret $${auth.secret_env}`;
    case "stripe":
      return `Stripe-Signature (t=,v1=), signing secret $${auth.secret_env}`;
    case "slack":
      return `Slack signing secret (X-Slack-Signature / X-Slack-Request-Timestamp), $${auth.secret_env}`;
  }
}

// ---------------------------------------------------------------------------
// Skill loading
// ---------------------------------------------------------------------------

/** Where a skill came from: its own directory under `<home>/skills`, a hook in a linked project's `skillhook.yaml`, or a definition Skillhook Cloud assigned to this machine. */
export type SkillSource =
  | { type: "home" }
  | {
      /** A cloud-managed skill: the definition with this hash, pulled from Skillhook Cloud into `<home>/cloud-skills` (docs/cloud.md#cloud-managed-skills). */
      type: "cloud";
      sha256: string;
      installed_at: string;
    }
  | {
      type: "project";
      /** The project (repository) directory. */
      dir: string;
      /** The `skillhook.yaml` that defines the hook. */
      file: string;
      /** How the hook is implemented: a `SKILL.md` in the project, an inline `prompt`, or a shell command (`run`). */
      kind: "skill" | "prompt" | "run";
      /** For a `skill` hook that refers to a skill declared under `skills:` (`skill: "@name"`): that name. */
      skill?: string;
    }
  | {
      /** A SKILL.md supplied with the request and kept in the job directory (`jobs/<job>/skill/<name>/`); never in the registry. */
      type: "adhoc";
      job: string;
    };

export interface Skill {
  name: string;
  description: string;
  /** Directory whose files the agent may use (`--add-dir`, `{{skill_dir}}`): the skill directory, or the project directory for `run`/`prompt` hooks. */
  dir: string;
  /** The file that defines the skill: `SKILL.md`, or the project's `skillhook.yaml` for `run`/`prompt` hooks. */
  file: string;
  /** Markdown instructions (frontmatter removed). */
  body: string;
  frontmatter: Record<string, unknown>;
  config: SkillhookBlock;
  auth: NormalizedAuth;
  /** The cron schedule this skill runs on, when it has one (`schedule:` in the block). */
  schedule?: NormalizedSchedule;
  /** False for schedule-only skills (`webhook: false`): `POST /hooks/<name>` answers 404 and no secret is required. */
  webhook: boolean;
  /** From the standard `allowed-tools` frontmatter field, mapped to `claude --allowedTools`. */
  allowedTools: string[];
  enabled: boolean;
  /** Set when the file exists but is invalid; the skill is then not routable. */
  error?: string;
  mtimeMs: number;
  source: SkillSource;
  /** The content hash of the files that define the skill (src/definitions.ts), set by the registry; absent for an ad-hoc skill. */
  definition?: DefinitionSummary;
}

export class SkillError extends Error {
  constructor(
    message: string,
    public readonly dir: string,
  ) {
    super(message);
    this.name = "SkillError";
  }
}

export function skillFile(dir: string): string {
  return path.join(dir, "SKILL.md");
}

export function parseSkillDocument(text: string, dir: string): Skill {
  const fm = parseFrontmatter(text);
  if (!fm.present) throw new SkillError(`SKILL.md has no frontmatter; it needs at least name and description`, dir);
  const parsed = SkillFrontmatterSchema.safeParse(fm.data);
  if (!parsed.success) throw new SkillError(`Invalid SKILL.md frontmatter:\n${z.prettifyError(parsed.error)}`, dir);
  const data = parsed.data;
  const dirName = path.basename(dir);
  if (!isValidSkillName(data.name)) {
    throw new SkillError(`Invalid skill name "${data.name}": use 1-64 lowercase letters, digits and single hyphens`, dir);
  }
  if (data.name !== dirName) {
    throw new SkillError(`Skill name "${data.name}" must match its directory name "${dirName}"`, dir);
  }
  const config = data.skillhook ?? {};
  const { schedule, webhook } = resolveSchedule(data.name, config, dir);
  const allowedTools = (data["allowed-tools"] ?? "")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
  return {
    name: data.name,
    description: data.description,
    dir,
    file: skillFile(dir),
    body: fm.body.trim(),
    frontmatter: fm.data,
    config,
    auth: normalizeAuth(data.name, config.auth),
    schedule,
    webhook,
    allowedTools,
    enabled: config.enabled !== false,
    mtimeMs: 0,
    source: { type: "home" },
  };
}

export function loadSkill(dir: string): Skill {
  const file = skillFile(dir);
  let text: string;
  let mtimeMs = 0;
  try {
    text = readFileSync(file, "utf8");
    mtimeMs = statSync(file).mtimeMs;
  } catch {
    throw new SkillError(`No SKILL.md in ${dir}`, dir);
  }
  const skill = parseSkillDocument(text, dir);
  skill.mtimeMs = mtimeMs;
  return skill;
}

/** The SKILL.md an ad-hoc job keeps in its directory (`<skillDir>/<name>/SKILL.md`), loaded from there rather than from the registry. */
export function loadAdhocSkill(skillDir: string, jobId: string, name: string): Skill {
  if (!isValidSkillName(name)) throw new SkillError(`Invalid skill name "${name}"`, skillDir);
  const skill = loadSkill(path.join(skillDir, name));
  skill.source = { type: "adhoc", job: jobId };
  return skill;
}

export interface SkillLoadResult {
  skills: Skill[];
  errors: { dir: string; name: string; error: string }[];
}

export function loadSkills(skillsDir: string): SkillLoadResult {
  const result: SkillLoadResult = { skills: [], errors: [] };
  if (!isDirectory(skillsDir)) return result;
  const entries = readdirSync(skillsDir, { withFileTypes: true })
    .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && !e.name.startsWith(".") && !e.name.startsWith("_"))
    .map((e) => e.name)
    .sort();
  for (const name of entries) {
    const dir = path.join(skillsDir, name);
    if (!isDirectory(dir)) continue;
    try {
      result.skills.push(loadSkill(dir));
    } catch (error) {
      result.errors.push({ dir, name, error: (error as Error).message });
    }
  }
  return result;
}

/** Frontmatter + body for a freshly scaffolded skill. */
export function renderSkillTemplate(options: {
  name: string;
  description: string;
  runner?: RunnerName;
  model?: string;
  authType?: AuthType;
  cwd?: string;
  instructions?: string;
}): string {
  const auth = options.authType ?? "bearer";
  const lines = [
    "---",
    `name: ${options.name}`,
    `description: ${JSON.stringify(options.description)}`,
    "skillhook:",
    ...(options.runner ? [`  runner: ${options.runner}`] : ["  # runner: claude   # claude | codex | shell (default: server default)"]),
    ...(options.model ? [`  model: ${options.model}`] : ["  # model: opus     # any model your runner accepts (opus, sonnet, haiku, gpt-…)"]),
    ...(options.cwd ? [`  cwd: ${options.cwd}`] : ["  # cwd: ~/dev/your-repo   # where the agent works (default: this folder)"]),
    "  timeout_seconds: 900",
    "  auth:",
    `    type: ${auth}`,
    `    # secret_env: ${defaultSecretEnvFor(options.name)}   # default; set it with: skillhook secret generate ${options.name}`,
    "  # when:                       # only run when the payload matches",
    "  #   - path: action",
    "  #     equals: created",
    "  # env: [GITHUB_TOKEN]         # secrets from .env to expose to the agent",
    "---",
    "",
    options.instructions?.trim() ||
      [
        `# ${options.name}`,
        "",
        "You were triggered by a webhook. The payload is appended below as JSON.",
        "",
        "1. Read the payload and decide what needs to happen.",
        "2. Do the work.",
        "3. Finish with a short summary of what you did and anything a human must follow up on.",
      ].join("\n"),
    "",
  ];
  return lines.join("\n");
}
