import { adminRequest, findRunningServer } from "../client.js";
import { checkEnv, parseEnvNames, type EnvCheckReport } from "../env-check.js";
import { createOps } from "../ops.js";
import { displayPath } from "../util.js";
import { bool, CommandError, str, UsageError, type Ctx } from "./shared.js";

export const ENV_USAGE = `Usage:
  skillhook env check [--skill S] [--names A,B] [--local]   which environment variables the skills ask for are not set here

Every enabled skill and hook asks for the names in its env: list and the \${NAME} references of its MCP servers; a name
is set when <home>/.env or the server's environment holds a non-empty value. Asks the running server when there is one
(--local checks in this process). --names checks the given names instead; --skill one skill. Prints names only, never
values. Exits 1 when anything is missing; fix each with: skillhook secret set NAME --stdin`;

/** `skillhook env check`: what the skills ask for that this machine does not hold. Names only. */
export async function envCommand(ctx: Ctx): Promise<number> {
  const [sub = "check"] = ctx.args;
  if (sub !== "check") throw new UsageError(`Unknown env subcommand "${sub}"`, ENV_USAGE);
  const skill = str(ctx.flags, "skill");
  const rawNames = str(ctx.flags, "names");
  let names: string[] | undefined;
  try {
    names = rawNames === undefined ? undefined : parseEnvNames(rawNames);
  } catch (error) {
    throw new UsageError(`--names: ${(error as Error).message}`, ENV_USAGE);
  }
  if (names && !names.length) throw new UsageError("--names needs at least one name", ENV_USAGE);
  if (names && skill) throw new UsageError("give --names or --skill, not both", ENV_USAGE);

  const running = bool(ctx.flags, "local") ? undefined : await findRunningServer(ctx.paths);
  let report: EnvCheckReport;
  if (running) {
    const query = new URLSearchParams();
    if (names) query.set("names", names.join(","));
    if (skill) query.set("skill", skill);
    const response = await adminRequest<EnvCheckReport & { error?: string; message?: string }>(running.baseUrl, ctx.secrets(), `/env/check${query.size ? `?${query}` : ""}`, { timeoutMs: 30_000 });
    if (response.status >= 400) throw new CommandError(`Could not check the environment at ${running.baseUrl}: ${String(response.body.error)}: ${String(response.body.message)}`);
    report = response.body;
  } else {
    const ops = createOps(ctx.paths, { env: ctx.io.env });
    const loaded = ops.registry.list();
    if (skill && !loaded.skills.some((s) => s.name === skill)) throw new CommandError(`No skill named "${skill}"`);
    report = checkEnv({ skills: loaded.skills, secrets: ops.secrets(), names, skill });
  }

  const lines: string[] = [];
  if (report.names) {
    for (const entry of report.names) lines.push(`  ${entry.set ? "✓" : "✗"} ${entry.name}${entry.set ? "" : "  missing"}`);
  } else {
    for (const s of report.skills ?? []) {
      const state = s.missing.length ? `missing ${s.missing.join(", ")}` : `ok (${s.names.join(", ") || "asks for nothing"})`;
      lines.push(`  ${s.missing.length ? "✗" : "✓"} ${s.name.padEnd(28)} ${state}  ${displayPath(s.file)}`);
    }
    if (!report.skills?.length) lines.push("  No enabled skill asks for environment variables.");
  }
  lines.push("", report.ok ? "Nothing is missing." : `Missing on this machine: ${report.missing.join(", ")}. Store each one (the value comes from stdin):`);
  for (const fix of report.fixes) lines.push(`  ${fix}`);
  if (running) lines.push(`(from the server at ${running.baseUrl})`);
  ctx.print(lines.join("\n"), { ...report, via: running ? "server" : "local" });
  return report.ok ? 0 : 1;
}
