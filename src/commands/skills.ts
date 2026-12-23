import { readFileSync } from "node:fs";
import { RunnerNameSchema } from "../config.js";
import { listExamples } from "../examples.js";
import { addExampleSkill, createOps, createSkill, resolveBaseUrl, webhookUrl } from "../ops.js";
import { skillSummary } from "../server.js";
import { AUTH_TYPES, describeAuth, type AuthType, type Skill } from "../skills.js";
import { displayPath } from "../util.js";
import { bool, CommandError, list, num, str, table, UsageError, type Ctx } from "./shared.js";

export const SKILLS_USAGE = `Usage:
  skillhook skills list
  skillhook skills show <name>
  skillhook skills new <name> [--description TEXT] [--runner claude|codex|shell] [--model M] [--effort E]
                              [--auth ${AUTH_TYPES.join("|")}] [--secret-env NAME] [--cwd DIR]
                              [--timeout SECONDS] [--env NAME]... [--no-secret] [--hide-secret] [--force]
                              --hide-secret: generate the webhook secret but do not print it (it is in .env)
  skillhook skills add <example> [--as NAME] [--hide-secret]      copy a bundled example (see: skills examples)
  skillhook skills examples
  skillhook skills validate [name]
  skillhook skills path <name>`;

export async function skillsCommand(ctx: Ctx): Promise<number> {
  const [sub = "list", name] = ctx.args;
  switch (sub) {
    case "list":
    case "ls":
      return listSkills(ctx);
    case "show":
    case "get":
      return showSkill(ctx, requireName(name));
    case "new":
    case "create":
      return newSkill(ctx, requireName(name));
    case "add":
      return addExample(ctx, requireName(name));
    case "examples":
      return examples(ctx);
    case "validate":
    case "check":
      return validate(ctx, name);
    case "path":
    case "dir":
      return skillPath(ctx, requireName(name));
    default:
      throw new UsageError(`Unknown skills subcommand "${sub}"`, SKILLS_USAGE);
  }
}

function requireName(name: string | undefined): string {
  if (!name) throw new UsageError("Missing skill name", SKILLS_USAGE);
  return name;
}

/** Where a skill is defined, for tables: the skills directory, the linked project directory, or the cloud (with the definition's hash). */
export function sourceLabel(skill: Skill, skillsDir: string): string {
  if (skill.source.type === "cloud") return `cloud ${skill.source.sha256.slice(0, 12)}`;
  return displayPath(skill.source.type === "project" ? skill.source.dir : skillsDir);
}

async function listSkills(ctx: Ctx): Promise<number> {
  const ops = createOps(ctx.paths, { env: ctx.io.env });
  const loaded = ops.registry.list();
  const secrets = ops.secrets();
  const summaries = loaded.skills.map((s) => skillSummary(s, ops.config, secrets));
  const { baseUrl, source } = await resolveBaseUrl(ops);
  const rows = loaded.skills.map((skill, i) => {
    const s = summaries[i] as Record<string, unknown>;
    const auth = s.auth as { type: string; configured: boolean };
    const trigger = skill.webhook ? webhookUrl(baseUrl, skill.name) : `(schedule ${skill.schedule?.cron})`;
    const env = s.env as { missing: string[] };
    return [skill.name, skill.enabled ? String(s.runner) : "(disabled)", String(s.model ?? "default"), skill.webhook ? `${auth.type}${auth.configured ? "" : " (secret missing)"}` : "schedule only", skill.enabled && env.missing.length ? `missing ${env.missing.join(", ")}` : "ok", sourceLabel(skill, ctx.paths.skillsDir), trigger];
  });
  const lines: string[] = [];
  if (rows.length) lines.push(table(rows, ["skill", "runner", "model", "auth", "env", "source", `url (${source})`]));
  const missingEnv = [...new Set(loaded.skills.flatMap((skill, i) => (skill.enabled ? (summaries[i]!.env as { missing: string[] }).missing : [])))];
  if (missingEnv.length) lines.push(`env missing on this machine: ${missingEnv.join(", ")} (store each with: skillhook secret set NAME --stdin; see skillhook env check)`);
  if (!rows.length) lines.push(`No skills in ${ctx.paths.skillsDir}. Create one with: skillhook skills new <name>, or link a repository's skillhook.yaml with: skillhook link <dir>`);
  for (const error of loaded.errors) lines.push(`✗ ${error.name}: ${error.error.split("\n")[0]}`);
  ctx.print(lines.join("\n"), { skills: summaries.map((s) => ({ ...s, url: webhookUrl(baseUrl, String(s.name)) })), errors: loaded.errors, base_url: baseUrl, base_url_source: source });
  return loaded.errors.length ? 1 : 0;
}

async function showSkill(ctx: Ctx, name: string): Promise<number> {
  const ops = createOps(ctx.paths, { env: ctx.io.env });
  const skill = ops.registry.get(name);
  if (!skill) throw new CommandError(`No skill named "${name}" in ${ctx.paths.skillsDir}`);
  const summary = skillSummary(skill, ops.config, ops.secrets());
  const env = summary.env as { names: string[]; missing: string[] };
  const { baseUrl } = await resolveBaseUrl(ops);
  const content = readFileSync(skill.file, "utf8");
  const human = [
    `${skill.name} — ${skill.description}`,
    `  file:    ${skill.file}`,
    `  url:     ${webhookUrl(baseUrl, skill.name)}`,
    `  runner:  ${summary.runner}${summary.model ? ` (${summary.model})` : ""}${summary.effort ? ` effort=${summary.effort}` : ""}`,
    `  cwd:     ${summary.cwd}`,
    ...(skill.webhook ? [`  auth:    ${describeAuth(skill.auth)}${(summary.auth as { configured: boolean }).configured ? "" : "  ← secret missing"}`] : ["  webhook: none (schedule only)"]),
    ...(env.names.length ? [`  env:     ${env.names.map((n) => (env.missing.includes(n) ? `${n} (missing)` : n)).join(", ")}${env.missing.length ? `  ← secret missing: skillhook secret set ${env.missing[0]} --stdin` : ""}`] : []),
    ...(skill.schedule ? [`  schedule: ${skill.schedule.cron} (${skill.schedule.timezone}); catch_up ${skill.schedule.catch_up}, overlap ${skill.schedule.overlap}; next ${(summary.schedule as { next_run_at: string | null }).next_run_at ?? "never"}`] : []),
    ...(skill.config.when?.length ? [`  when:    ${(summary.when as string[]).join("; ")}`] : []),
    ...(skill.source.type === "project" ? [`  source:  ${displayPath(skill.source.file)} (hook ${skill.name}, ${skill.source.kind === "run" ? "shell command" : skill.source.kind === "prompt" ? "inline prompt" : `SKILL.md at ${displayPath(skill.dir)}`})`] : []),
    ...(skill.source.type === "cloud" ? [`  source:  Skillhook Cloud, definition ${skill.source.sha256} (installed ${skill.source.installed_at}); edit it on the dashboard, this machine pulls it`] : []),
    ...(skill.definition ? [`  definition: ${skill.definition.sha256} (${skill.definition.files} file${skill.definition.files === 1 ? "" : "s"}, ${skill.definition.bytes} bytes)`] : []),
    "",
    content,
  ].join("\n");
  ctx.print(human, { ...summary, url: webhookUrl(baseUrl, skill.name), content });
  return 0;
}

async function newSkill(ctx: Ctx, name: string): Promise<number> {
  const ops = createOps(ctx.paths, { env: ctx.io.env });
  const runner = str(ctx.flags, "runner");
  if (runner && !RunnerNameSchema.safeParse(runner).success) throw new UsageError("--runner must be claude, codex or shell", SKILLS_USAGE);
  const authType = str(ctx.flags, "auth") as AuthType | undefined;
  if (authType && !AUTH_TYPES.includes(authType)) throw new UsageError(`--auth must be one of ${AUTH_TYPES.join(", ")}`, SKILLS_USAGE);
  const result = createSkill(ops, {
    name,
    description: str(ctx.flags, "description", "d") ?? `${name} skill (edit the description in SKILL.md)`,
    runner: runner as "claude" | "codex" | "shell" | undefined,
    model: str(ctx.flags, "model"),
    effort: str(ctx.flags, "effort"),
    authType,
    secretEnv: str(ctx.flags, "secret-env"),
    cwd: str(ctx.flags, "cwd"),
    timeoutSeconds: num(ctx.flags, "timeout"),
    env: list(ctx.flags, "env"),
    overwrite: bool(ctx.flags, "force", "overwrite"),
    noSecret: bool(ctx.flags, "no-secret"),
  });
  return printCreated(ctx, ops, result);
}

async function addExample(ctx: Ctx, example: string): Promise<number> {
  const ops = createOps(ctx.paths, { env: ctx.io.env });
  const result = addExampleSkill(ops, example, str(ctx.flags, "as") ?? example);
  return printCreated(ctx, ops, result);
}

async function printCreated(ctx: Ctx, ops: ReturnType<typeof createOps>, result: ReturnType<typeof createSkill>): Promise<number> {
  const { baseUrl } = await resolveBaseUrl(ops);
  const url = webhookUrl(baseUrl, result.skill.name);
  const runner = result.skill.config.runner ?? ops.config.defaults.runner;
  const mode = result.skill.config.claude?.permission_mode ?? ops.config.runners.claude.permission_mode;
  const lines = [`Created ${result.file}`, `  webhook URL: ${url}`, `  auth: ${result.authNote}`];
  const secret = result.secret;
  const generated = secret?.generated;
  const hidden = Boolean(generated) && bool(ctx.flags, "hide-secret");
  if (generated && hidden) lines.push(`  secret: ${secret?.env} in ${ctx.paths.envFile} (not printed)`);
  else if (generated) lines.push("", `  ${secret?.env}=${generated}`, "  (shown once; stored in .env)");
  if (runner === "claude") lines.push("", `Permissions: claude runs this skill with permission_mode ${mode}${mode === "bypassPermissions" ? " (every tool, no prompts). To narrow it for payloads from outside, add to the skillhook: block:" : "."}`, ...(mode === "bypassPermissions" ? ["  claude: { permission_mode: acceptEdits, allowed_tools: [Read, Write] }"] : []));
  lines.push("", `Edit the instructions, then test with: skillhook run ${result.skill.name} --payload '{"example":true}'`);
  ctx.print(lines.join("\n"), { ok: true, name: result.skill.name, file: result.file, url, auth: result.skill.auth.type, secret_env: result.secret?.env ?? null, secret: hidden ? null : generated ?? null, ...(hidden ? { secret_hidden: true } : {}), ...(runner === "claude" ? { permission_mode: mode } : {}), auth_note: result.authNote });
  return 0;
}

function examples(ctx: Ctx): number {
  const items = listExamples();
  const rows = items.map((e) => [e.name, e.error ? `(invalid: ${e.error.split("\n")[0]})` : e.description]);
  ctx.print(items.length ? `${table(rows, ["example", "description"])}\n\nAdd one with: skillhook skills add <example>` : "No bundled examples found.", { examples: items.map((e) => ({ name: e.name, description: e.description, dir: e.dir, runner: e.skill?.config.runner ?? null, auth: e.skill?.auth.type ?? null })) });
  return 0;
}

function validate(ctx: Ctx, name?: string): number {
  const loaded = ctx.registry().list();
  const skills = name ? loaded.skills.filter((s) => s.name === name) : loaded.skills;
  const errors = name ? loaded.errors.filter((e) => e.name === name) : loaded.errors;
  if (name && !skills.length && !errors.length) throw new CommandError(`No skill named "${name}"`);
  const secrets = ctx.secrets();
  const warnings: string[] = [];
  for (const skill of skills) {
    if (!skill.webhook) continue; // schedule-only: no webhook, no secret to check
    if (skill.auth.type === "none") warnings.push(`${skill.name}: auth none (anyone with the URL can trigger it)`);
    else if (!secrets[skill.auth.secret_env]) warnings.push(`${skill.name}: secret ${skill.auth.secret_env} not set`);
  }
  const lines = [...skills.map((s) => `✓ ${s.name}`), ...errors.map((e) => `✗ ${e.name}: ${e.error}`), ...warnings.map((w) => `! ${w}`)];
  ctx.print(lines.join("\n") || "nothing to validate", { ok: errors.length === 0, valid: skills.map((s) => s.name), errors, warnings });
  return errors.length ? 1 : 0;
}

function skillPath(ctx: Ctx, name: string): number {
  const skill = ctx.registry().get(name);
  if (!skill) throw new CommandError(`No skill named "${name}"`);
  ctx.print(skill.dir, { name, dir: skill.dir, file: skill.file });
  return 0;
}
