import { existsSync } from "node:fs";
import path from "node:path";
import { setConfigValue } from "../config.js";
import { cloneDestination, cloneRemote, parseRemote, type RemoteSpec } from "../project-clone.js";
import { refreshProjectDir } from "../project-refresh.js";
import { checkProject } from "../project-check.js";
import { loadProject, PROJECT_FILE_NAMES, type LoadedProject } from "../projects.js";
import { createOps, describeProject, initProject, linkProject, listProjects, resolveBaseUrl, webhookUrl, type LinkResult, type Ops } from "../ops.js";
import { skillSummary } from "../server.js";
import { displayPath } from "../util.js";
import { bool, CommandError, str, UsageError, type Ctx } from "./shared.js";

export const PROJECTS_USAGE = `Usage:
  skillhook link [dir] [--no-secret]        register a repository's ${PROJECT_FILE_NAMES[0]} (or the file itself) with this server; default: .
  skillhook link <remote> [--into DIR] [--no-refresh] [--no-secret]
                                            clone a repository into <home>/repos and link it; remote: github:owner/repo,
                                            an https://, ssh:// or file:// URL, or git@host:owner/repo.git
  skillhook unlink <dir>                    stop serving its hooks (the repository is not touched)
  skillhook projects [list]                 linked projects and their hooks
  skillhook projects init [dir] [--force]   write a starter ${PROJECT_FILE_NAMES[0]} into dir (default: .) and link it
  skillhook projects init [dir] --template company
                                            write a whole operating loop instead: hooks for issues labelled \`agent\`, Sentry
                                            alerts, a daily review and a health probe, with their skills in .claude/skills
  skillhook projects add|remove <dir>       the same as link / unlink
  skillhook projects check [dir] [--strict] check a repository's ${PROJECT_FILE_NAMES[0]} where it is written, without a
                                            server or secrets: exits 1 on what the server would refuse, and with --strict
                                            on warnings too (a missing script, auth: none, one person's home path). Run it
                                            before committing the file, in a pre-commit hook and in CI

A project's ${PROJECT_FILE_NAMES[0]} maps webhook names to what runs: a shell command (run:), a SKILL.md in the
repository (skill:) or inline instructions (prompt:). It is version-controlled with the repository; the hooks
go live on the running server without a restart. Docs: docs/projects.md`;

export async function projectsCommand(ctx: Ctx): Promise<number> {
  const [sub = "list", target] = ctx.args;
  switch (sub) {
    case "list":
    case "ls":
      return listCommand(ctx);
    case "add":
    case "link":
      return link(ctx, target);
    case "remove":
    case "rm":
    case "unlink":
      return unlink(ctx, target);
    case "init":
      return init(ctx, target);
    case "check":
      return check(ctx, target);
    default:
      throw new UsageError(`Unknown projects subcommand "${sub}"`, PROJECTS_USAGE);
  }
}

/** `skillhook link [dir]` */
export async function linkCommand(ctx: Ctx): Promise<number> {
  return link(ctx, ctx.args[0]);
}

/** `skillhook unlink <dir>` */
export async function unlinkCommand(ctx: Ctx): Promise<number> {
  return unlink(ctx, ctx.args[0]);
}

function projectJson(ops: Ops, project: LoadedProject, baseUrl: string): Record<string, unknown> {
  const secrets = ops.secrets();
  return {
    dir: project.dir,
    file: project.file,
    error: project.error ?? null,
    hooks: project.hooks.map((hook) => ({ ...skillSummary(hook, ops.config, secrets), url: webhookUrl(baseUrl, hook.name) })),
    skills: project.skills.map((skill) => ({ name: skill.name, dir: skill.dir, file: skill.file, hooks: skill.hooks, error: skill.error ?? null })),
    errors: project.errors,
  };
}

function hookLines(ops: Ops, project: LoadedProject, baseUrl: string): string[] {
  const secrets = ops.secrets();
  const lines = project.hooks.map((hook) => {
    const summary = skillSummary(hook, ops.config, secrets);
    const auth = summary.auth as { type: string; configured: boolean; how: string };
    const kind = hook.source.type === "project" ? hook.source.kind : "skill";
    const env = summary.env as { missing: string[] };
    return `  ${hook.name.padEnd(24)} ${String(summary.runner).padEnd(6)} ${kind.padEnd(6)} ${`${auth.type}${auth.configured ? "" : " (secret missing)"}`.padEnd(22)} ${webhookUrl(baseUrl, hook.name)}${env.missing.length && hook.enabled ? `  (env missing: ${env.missing.join(", ")})` : ""}`;
  });
  for (const error of project.errors) lines.push(`  ✗ ${error.name}: ${error.error.split("\n")[0]}`);
  if (project.skills.length) lines.push(`  skills: ${project.skills.map((s) => `@${s.name} ${displayPath(s.dir)}${s.error ? " ✗" : s.hooks.length ? ` (${s.hooks.join(", ")})` : " (no hook)"}`).join("; ")}`);
  return lines;
}

async function listCommand(ctx: Ctx): Promise<number> {
  const ops = createOps(ctx.paths, { env: ctx.io.env });
  const projects = listProjects(ops);
  const { baseUrl, source } = await resolveBaseUrl(ops);
  const lines: string[] = [];
  if (!projects.length) lines.push(`No linked projects. Register a repository's ${PROJECT_FILE_NAMES[0]} with: skillhook link <dir>   (or create one: skillhook projects init <dir>)`);
  for (const project of projects) {
    if (lines.length) lines.push("");
    lines.push(`${describeProject(project)}${project.error ? `  ✗ ${project.error}` : `  ${project.hooks.length} hook(s)${project.errors.length ? `, ${project.errors.length} invalid` : ""}`}`);
    lines.push(...hookLines(ops, project, baseUrl));
  }
  if (projects.length) lines.push("", `URLs use the ${source} base URL ${baseUrl}`);
  ctx.print(lines.join("\n"), { projects: projects.map((p) => projectJson(ops, p, baseUrl)), base_url: baseUrl, base_url_source: source });
  return projects.some((p) => p.error || p.errors.length) ? 1 : 0;
}

async function printLinked(ctx: Ctx, ops: Ops, result: LinkResult, intro: string[], extra: Record<string, unknown> = {}): Promise<number> {
  const { baseUrl } = await resolveBaseUrl(ops);
  const lines = [...intro, `${result.added ? "Linked" : "Already linked:"} ${describeProject(result.project)} → ${displayPath(ops.paths.configFile)}`, "", ...hookLines(ops, result.project, baseUrl)];
  for (const error of result.errors.filter((e) => !result.project.errors.some((p) => p.name === e.name))) lines.push(`  ✗ ${error.name}: ${error.error.split("\n")[0]}`);
  const generated = result.secrets.filter((s) => s.generated);
  if (generated.length) lines.push("", "Secrets generated (shown once; stored in .env):", ...generated.map((s) => `  ${s.env}=${s.generated}`));
  const secrets = ops.secrets();
  const provider: { name: string; env: string }[] = [];
  for (const hook of result.project.hooks) {
    const auth = hook.auth;
    if (auth.type !== "none" && !result.secrets.some((s) => s.hook === hook.name) && !secrets[auth.secret_env]) provider.push({ name: hook.name, env: auth.secret_env });
  }
  if (provider.length) lines.push("", "Provider secrets to paste:", ...provider.map((p) => `  skillhook secret set ${p.env}        # ${p.name}`));
  const first = result.project.hooks[0];
  lines.push("", "Hooks are live on the running server without a restart. Commit the file with the repository.", ...(first ? [`Test one: skillhook run ${first.name} --payload '{}' --dry-run`] : []));
  ctx.print(lines.join("\n"), {
    ok: result.errors.length === 0,
    ...extra,
    entry: result.entry,
    added: result.added,
    project: projectJson(ops, result.project, baseUrl),
    secrets: result.secrets.map((s) => ({ hook: s.hook, env: s.env, secret: s.generated ?? null, existed: s.existed })),
    errors: result.errors,
  });
  return result.errors.length ? 1 : 0;
}

async function link(ctx: Ctx, target: string | undefined): Promise<number> {
  const ops = createOps(ctx.paths, { env: ctx.io.env });
  let remote: RemoteSpec | undefined;
  try {
    remote = target ? parseRemote(target) : undefined;
  } catch (error) {
    throw new CommandError((error as Error).message);
  }
  if (remote) return linkRemote(ctx, ops, remote);
  let result: LinkResult;
  try {
    result = linkProject(ops, target ?? ".", { noSecret: bool(ctx.flags, "no-secret") });
  } catch (error) {
    throw new CommandError((error as Error).message);
  }
  return printLinked(ctx, ops, result, []);
}

/** `skillhook link <remote>`: clone under <home>/repos (or --into), link, and keep the checkout current before each job. */
async function linkRemote(ctx: Ctx, ops: Ops, remote: RemoteSpec): Promise<number> {
  const dest = cloneDestination(ctx.paths.home, remote, str(ctx.flags, "into"));
  let clone: Awaited<ReturnType<typeof cloneRemote>>;
  try {
    clone = await cloneRemote(remote, dest, ctx.io.env);
  } catch (error) {
    throw new CommandError((error as Error).message);
  }
  const intro = [`${clone.cloned ? "Cloned" : "Already cloned:"} ${remote.url} → ${displayPath(clone.dir)}`];
  const base = { remote: remote.url, dir: clone.dir, cloned: clone.cloned, branch: clone.branch };
  if (!PROJECT_FILE_NAMES.some((name) => existsSync(path.join(clone.dir, name)))) {
    ctx.print([...intro, "", `It has no ${PROJECT_FILE_NAMES[0]} yet, so nothing is linked. Write a starter file and link it with:`, `  skillhook projects init ${displayPath(clone.dir)}`].join("\n"), { ok: false, ...base, linked: false, refresh: false });
    return 1;
  }
  let result: LinkResult;
  try {
    result = linkProject(ops, clone.dir, { noSecret: bool(ctx.flags, "no-secret") });
  } catch (error) {
    throw new CommandError((error as Error).message);
  }
  // `project_refresh` follows origin/main only (docs/projects.md); another default branch stays as cloned.
  const noRefresh = ctx.flags.refresh === false;
  let refresh = false;
  if (!noRefresh) {
    const current = ops.config.project_refresh;
    if (refreshProjectDir(current, clone.dir, ctx.paths.home)) refresh = true;
    else if (clone.branch === "main") {
      setConfigValue(ctx.paths, "project_refresh", [...current, clone.dir]);
      refresh = true;
    }
  }
  intro.push(refresh ? "Before each of its jobs skillhook fetches origin/main and fast-forwards this checkout (project_refresh)." : noRefresh ? "The checkout is not refreshed before jobs (--no-refresh); pull it yourself." : `The checkout is on "${clone.branch || "a detached commit"}", not main, so it is not refreshed before jobs; pull it yourself.`);
  return printLinked(ctx, ops, result, intro, { ...base, linked: true, refresh });
}

async function unlink(ctx: Ctx, target: string | undefined): Promise<number> {
  if (!target) throw new UsageError("Missing project directory", PROJECTS_USAGE);
  const ops = createOps(ctx.paths, { env: ctx.io.env });
  const { unlinkProject } = await import("../ops.js");
  const result = unlinkProject(ops, target);
  ctx.print(result.removed ? `Unlinked ${displayPath(result.entry)}; its hooks now answer 404. The repository was not touched.` : `${displayPath(result.entry)} was not linked`, { ok: result.removed, entry: result.entry, removed: result.removed });
  return result.removed ? 0 : 1;
}

/** `skillhook projects check [dir] [--strict]`: never touches the home, the server or the secrets. */
function check(ctx: Ctx, target: string | undefined): number {
  const result = checkProject(loadProject(target ?? "."));
  const strict = bool(ctx.flags, "strict");
  const failed = result.errors.length > 0 || (strict && result.warnings.length > 0);
  const lines = [
    ...result.errors.map((e) => `✗ ${e.name}: ${e.error}`),
    ...result.warnings.map((w) => `! ${w.name}: ${w.warning}`),
    failed ? "" : `✓ ${displayPath(result.file)}: ${result.hooks.length} hook(s)${result.warnings.length ? `, ${result.warnings.length} warning(s)` : ""}`,
  ].filter(Boolean);
  ctx.print(lines.join("\n"), { ok: !failed, file: result.file, hooks: result.hooks, errors: result.errors, warnings: result.warnings, strict });
  return failed ? 1 : 0;
}

async function init(ctx: Ctx, target: string | undefined): Promise<number> {
  const ops = createOps(ctx.paths, { env: ctx.io.env });
  let result: ReturnType<typeof initProject>;
  try {
    result = initProject(ops, target ?? ".", { force: bool(ctx.flags, "force"), noSecret: bool(ctx.flags, "no-secret"), template: str(ctx.flags, "template") });
  } catch (error) {
    throw new CommandError((error as Error).message);
  }
  if (result.template) {
    const t = result.template;
    const intro = [
      `Wrote the "${str(ctx.flags, "template")}" template into ${displayPath(path.dirname(result.file))} for ${t.repo} (hooks named ${t.project}-…):`,
      ...t.written.map((f) => `  + ${f}`),
      ...t.kept.map((f) => `  = ${f} (already there, kept; --force overwrites)`),
      ...(t.repo === "OWNER/REPO" ? ["", "No GitHub origin found: replace OWNER/REPO in those files with the repository's owner/name."] : []),
      "",
      "Read .claude/skills/company-rules.md first: it says what the agents decide alone and what they bring to you.",
      `Each hook's setup (the GitHub webhook, Sentry, HEALTH_URL) is in the comments of ${path.basename(result.file)}.`,
      "",
    ];
    return printLinked(ctx, ops, result.link, intro, { file: result.file, written: result.written, template: { name: str(ctx.flags, "template"), ...t } });
  }
  const intro = result.written ? [`Wrote ${displayPath(result.file)} with a starter hook; edit it, check it with skillhook projects check --strict (add that to CI or a pre-commit hook), then commit it with the repository.`] : [`${displayPath(result.file)} already exists (pass --force to overwrite it).`];
  return printLinked(ctx, ops, result.link, intro, { file: result.file, written: result.written });
}
