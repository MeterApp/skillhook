import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { CliError, CliManager, type CliOperationView, type CliView } from "../cli-manager.js";
import { readEnvFile } from "../env.js";
import { baseRunEnv } from "../runners/env.js";
import { which } from "../tailscale.js";
import { bool, CommandError, table, UsageError, type Ctx } from "./shared.js";

export const CLIS_USAGE = `Usage: skillhook clis [list] [--refresh]
       skillhook clis install|update <cli>
       skillhook clis login <cli> [--token]
       skillhook clis logout <cli>

The command-line tools of the systems your agents work with (GitHub, Vercel, Supabase, Stripe, Sentry, Google Cloud,
…): whether each is installed, its version and whether a newer one exists (--refresh asks its package manager), and
who it is signed in as. install / update use Homebrew or npm, as the catalogue says for each one. login runs the CLI's
own sign-in in this terminal; with --token it keeps a token in .env instead and passes it to every run: the CLI's
variable from this process's environment (GH_TOKEN=… skillhook clis login gh --token), or KEY=VALUE lines on stdin
(one bare value for a CLI with one field). Skillhook Cloud does the same from a machine's CLIs tab (docs/clis.md).`;

function manager(ctx: Ctx): CliManager {
  return new CliManager({ envFile: ctx.paths.envFile, jobsDir: ctx.paths.jobsDir, baseEnv: () => baseRunEnv({ secrets: ctx.secrets(), fileSecrets: readEnvFile(ctx.paths.envFile), processEnv: ctx.io.env }) });
}

function stateOf(view: CliView): string {
  if (!view.installed) return "not installed";
  if (view.signed_in === null) return view.login.browser || view.login.token.length ? "unknown" : "n/a";
  return view.signed_in ? `signed in${view.identity ? ` as ${view.identity}` : ""}${view.auth === "token" ? " (token)" : ""}` : "not signed in";
}

function versionOf(view: CliView): string {
  if (!view.installed) return "";
  return `${view.version ?? "?"}${view.update_available ? ` → ${view.latest}` : ""}`;
}

async function waitFor(ctx: Ctx, clis: CliManager, id: string): Promise<CliOperationView> {
  const op = await clis.settled(id);
  if (!op) throw new CommandError(`no operation ran for ${id}`);
  return op;
}

function finish(ctx: Ctx, id: string, op: CliOperationView): number {
  const ok = op.state === "succeeded";
  const text = ok ? `${id}: ${op.message ?? "done"}` : `${id}: ${op.kind} ${op.state}${op.message ? `: ${op.message}` : ""}${op.output_tail ? `\n\n${op.output_tail}` : ""}`;
  ctx.print(text, { cli: id, operation: op });
  return ok ? 0 : 1;
}

async function readTokens(ctx: Ctx, view: CliView): Promise<Record<string, string>> {
  const fields = view.login.token;
  const values: Record<string, string> = {};
  for (const f of fields) {
    const value = ctx.io.env[f.name];
    if (typeof value === "string" && value.trim()) values[f.name] = value.trim();
  }
  if (Object.keys(values).length === fields.length) return values;
  if (ctx.io.isTTY && !bool(ctx.flags, "stdin")) throw new UsageError(`Give ${fields.map((f) => f.name).join(", ")} in the environment, or as KEY=VALUE lines on stdin`, CLIS_USAGE);
  const text = ctx.io.stdin ? await ctx.io.stdin() : readFileSync(0, "utf8");
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (fields.length === 1 && lines.length === 1 && !lines[0]!.startsWith(`${fields[0]!.name}=`)) return { [fields[0]!.name]: lines[0]! };
  for (const line of lines) {
    const eq = line.indexOf("=");
    if (eq > 0) values[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return values;
}

/** The CLI's own browser sign-in in this terminal: a person is here, so it may prompt and open the browser itself. */
function interactive(command: string, args: string[], env: Record<string, string>): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env, stdio: "inherit" });
    child.on("error", () => resolve(127));
    child.on("close", (code) => resolve(code ?? 1));
  });
}

/** `skillhook clis`: the catalogue's CLIs on this machine; install, update, sign in, sign out. */
export async function clisCommand(ctx: Ctx): Promise<number> {
  const [sub = "list", id] = ctx.args;
  const clis = manager(ctx);
  try {
    if (sub === "list" || sub === "ls") {
      const report = await clis.report({ refresh: bool(ctx.flags, "refresh"), only: id });
      const rows = report.clis.map((v) => [v.id, v.service, versionOf(v), v.installed ? (v.manager ?? "") : v.install_with ? `install with ${v.install_with}` : "", stateOf(v)]);
      ctx.print(table(rows, ["cli", "service", "version", "via", "sign-in"]), report);
      return 0;
    }
    if (!id) throw new UsageError(`skillhook clis ${sub} needs a CLI (skillhook clis lists them)`, CLIS_USAGE);
    if (sub === "install") {
      clis.install(id);
      return finish(ctx, id, await waitFor(ctx, clis, id));
    }
    if (sub === "update" || sub === "upgrade") {
      clis.update(id);
      return finish(ctx, id, await waitFor(ctx, clis, id));
    }
    if (sub === "logout") {
      clis.logout(id);
      return finish(ctx, id, await waitFor(ctx, clis, id));
    }
    if (sub === "login") {
      const spec = clis.spec(id);
      if (bool(ctx.flags, "token")) {
        const [view] = (await clis.report({ only: id })).clis;
        clis.login(id, "token", await readTokens(ctx, view!));
        return finish(ctx, id, await waitFor(ctx, clis, id));
      }
      const env = clis.env();
      delete env.BROWSER;
      const bin = which(spec.bin, env.PATH);
      if (!bin) throw new CommandError(`${spec.name} is not installed: skillhook clis install ${id}`);
      if (!spec.browser) {
        if (spec.manual) return interactive(bin, spec.manual.split(" ").slice(1), env);
        throw new CommandError(`${spec.name} signs in with a token here: skillhook clis login ${id} --token`);
      }
      let code = await interactive(bin, spec.browser.start, env);
      if (code === 0 && spec.browser.finish) code = await interactive(bin, spec.browser.finish, env);
      for (const after of code === 0 ? (spec.browser.after ?? []) : []) await interactive(bin, after, env);
      return code;
    }
    throw new UsageError(`Unknown subcommand: clis ${sub}`, CLIS_USAGE);
  } catch (error) {
    if (error instanceof CliError) throw new CommandError(error.message);
    throw error;
  }
}
