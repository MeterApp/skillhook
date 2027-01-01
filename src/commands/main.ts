import { openBrowser } from "../cloud/login.js";
import { ConfigError } from "../config.js";
import { SkillError } from "../skills.js";
import { errorMessage, jsonForTerminal, printable } from "../util.js";
import { VERSION } from "../version.js";
import { bool, CommandError, createCtx, parseArgs, UsageError, type CliIO, type Ctx } from "./shared.js";
import { initCommand, INIT_USAGE } from "./init.js";
import { serveCommand, SERVE_USAGE } from "./serve.js";
import { skillsCommand, SKILLS_USAGE } from "./skills.js";
import { secretCommand, SECRET_USAGE } from "./secret.js";
import { envCommand, ENV_USAGE } from "./env.js";
import { promptCommand, PROMPT_USAGE } from "./prompt.js";
import { runCommand, RUN_USAGE } from "./run.js";
import { sendCommand, SEND_USAGE } from "./send.js";
import { healthCommand, HEALTH_USAGE } from "./health.js";
import { jobCommand, jobUsage } from "./job.js";
import { jobsCommand, JOBS_USAGE } from "./jobs.js";
import { runnersCommand, RUNNERS_USAGE } from "./runners.js";
import { accountsCommand, ACCOUNTS_USAGE } from "./accounts.js";
import { clisCommand, CLIS_USAGE } from "./clis.js";
import { sentryCommand, SENTRY_USAGE } from "./sentry.js";
import { statsCommand, STATS_USAGE } from "./stats.js";
import { deliveriesCommand, DELIVERIES_USAGE } from "./deliveries.js";
import { exposeCommand, EXPOSE_USAGE, urlCommand, URL_USAGE } from "./expose.js";
import { serviceCommand, SERVICE_USAGE } from "./service.js";
import { doctorCommand, DOCTOR_USAGE } from "./doctor.js";
import { cloudCommand, CLOUD_USAGE } from "./cloud.js";
import { pricingCommand, PRICING_USAGE } from "./pricing.js";
import { feedbackCommand, FEEDBACK_USAGE, reviewCommand, reviewsCommand, REVIEW_USAGE } from "./feedback.js";
import { configCommand, CONFIG_USAGE } from "./config.js";
import { mcpCommand, MCP_USAGE } from "./mcp.js";
import { updateCommand, UPDATE_USAGE } from "./update.js";
import { linkCommand, projectsCommand, PROJECTS_USAGE, unlinkCommand } from "./projects.js";
import { schedulesCommand, SCHEDULES_USAGE } from "./schedules.js";
import { markInstallAnnounced, planUpdateNotice, spawnBackgroundRefresh, type UpdateNoticePlan } from "../update.js";
import { readJsonFileOr } from "../util.js";

export const HELP = `skillhook ${VERSION} — webhook in, agent out.

Usage: skillhook <command> [options]

Setup
  init [--runner claude|codex|shell] [--model M] [--port N] [--force]   Create ~/.skillhook: config, secrets, hello skill
  doctor                                                   Check node, config, secrets, skills, claude/codex login, Tailscale, server, service
  health [--quick] [--refresh] [--no-network] [--local]     Doctor plus MCP servers, plugins, codex doctor, disk and last runs, grouped; via the running server when there is one
  sentry [status|test]                                     Read daemon error reporting status; send a fixed verification error (opt-in)
  runners [--refresh] [--local]                            Is each runner installed and logged in: what every job checks before it starts
  accounts [list|show|usage|check|add|login|logout|default|discover|exec|remove …]   Several Claude / Codex logins: state, plan, usage left, what needs attention
  clis [list|install|update|login|logout <cli>]   The CLIs of GitHub, Vercel, Supabase, Stripe, Sentry, …: installed, version, signed in as; install and sign in
  serve [--port N] [--host H] [--log-level L] [--pretty]   Run the webhook server in the foreground
  service install [--force]|uninstall|status|restart|logs [--lines N] [--follow]   Run the server at login (launchd / systemd --user / Windows sign-in)
  expose tailscale [--serve] [--port N] | status | off     Permanent HTTPS URL via Tailscale Funnel (or tailnet-only Serve)
  expose cloudflare | ngrok                                Recipes for other tunnels
  url [skill] [--public|--local]                           Print webhook URLs
  update [--install]                                       Check npm for a newer skillhook; --install upgrades and restarts the service

Skills (SKILL.md files in ~/.skillhook/skills/<name>/)
  skills list | show <name> | new <name> [options] | add <example> [--as NAME] | examples | validate [name] | path <name>
  secret set <NAME|skill|admin> [--value V|--stdin] | generate <NAME|skill|admin|env-check> [--force] | list | unset <NAME>
  env check [--skill S] [--names A,B] [--local]            Which env: names the skills and hooks ask for are not set on this machine (names only; exits 1)

Projects (a repository's skillhook.yaml: webhook name → shell command, SKILL.md or prompt, version-controlled with the code)
  link [dir] [--no-secret] | unlink <dir>                 Serve the hooks a repository declares (default dir: .); stop serving them
  link <remote> [--into DIR] [--no-refresh]               Clone github:owner/repo or a Git URL into <home>/repos, link it and keep it current
  projects [list] | init [dir] [--force]                  List linked projects and their hooks; write a starter skillhook.yaml and link it
  projects init [dir] --template company                  Write a whole operating loop: issue, Sentry, daily and health hooks with their skills
  projects check [dir] [--strict]                         Check a skillhook.yaml before committing it (no server or secrets; for CI and pre-commit)

Running
  run <skill> [--payload JSON|@file|-] [--header "K: v"]... [--runner R] [--model M] [--effort E] [--account A] [--cwd DIR] [--wait S] [--dry-run]
  run --file SKILL.md | --stdin [same options]             Run a SKILL.md that is not installed (kept with the job)
  send <skill> [--payload …] [--wait S] [--url BASE|--public|--local] [--header "K: v"]...   POST a signed test webhook
  schedules list | next <name> [--count N] | run <name> [--wait S] | pause <name> [--until 2h] | resume <name>   Skills with a schedule: next and last runs; fire, pause or resume one
  jobs list [--skill S] [--account A] [--status ST] [--outcome O] [--failure K] [--trigger T] [--waiting] [--since ISO] [--after ID] [--limit N] | show <id> [--result|--prompt|--stdout|--stderr] | logs <id> [-f]
  prompt <project> "<prompt>" [--runner R] [--model M] [--wait S]   Send instructions to an agent in a linked repository (no skill needed)
  jobs answer <id> ["<answer>"] [--option X]... [--by NAME] [--no-resume] [--wait S]   Answer a job that asked (live) or ended needs_human (resumes the session)
  jobs follow-up <id> "<message>" [--by NAME] [--wait S]   More work for a task: live, queued until its job ends, or a resumed session
  jobs cancel <id> | replay <id> [--skip-filters] [--wait S] | resume <id> [--exec] | path <id> | prune [--keep N]
  deliveries list [--skill S] [--outcome O] [--since ISO] [--after ID] [--limit N] | show <id> [--body]   Every webhook received, whatever became of it
  deliveries replay <id> [--force] [--skip-filters] [--runner R] [--model M] [--wait S]   Run a recorded delivery again (no signature check)
  stats [--since 24h|7d|ISO] [--until ISO] [--skill S]      Jobs by status, outcome, runner and failure; durations, cost, tokens; deliveries; per skill

Agents
  mcp [--print-config]                                     MCP server over stdio (tools for Claude Code, Codex, Cursor, …)
  mcp --cloud                                              Skillhook Cloud's tools over stdio: the whole organisation, with the key of cloud login
  mcp --job                                                The per-run job API as an MCP server (the runners start it; needs $SKILLHOOK_JOB_ID/$SKILLHOOK_JOB_DIR)
  job progress "<msg>" [--title T] [--state working|blocked] [--percent N] | ask "<question>" [--option A]... [--recommended A] [--multiple] [--wait S]
  job outcome <o> [--headline H] [--summary S] [--link [kind:][title](URL)]... [--option A]... | note "<text>" | context
                                                           Inside a run: report progress, ask a person (waits for the answer), report the outcome
  config show | get <key> | set <key> <value> | unset <key> | reload | path   set/unset tell the running server; most keys apply live, host/port at the next start
  cloud connect --code XXXX-XXXX [--control] | disconnect | status   Pair this machine with Skillhook Cloud (opt-in; a person signs in at https://skillhook.dev/pair for the code)
  cloud report "<title>" [--body T|--body-file F|--body -] [--kind K] [--severity S] [--job ID] [--email E] [--no-diagnostics] [--dry-run]
                                                           Report a problem to the Skillhook team from a paired machine, with its diagnostics (scrubbed)
  cloud login [--url U] [--no-browser] | logout            Sign in with the browser: the organisation API key it makes is kept here (never the machine token)
  cloud login --setup --email ADDRESS --org SLUG          Enable machine setup for one hour as an admin, with an email code
  cloud connect --no-browser | login --no-browser [--connect]   Request pairing, CLI access or both from another machine
  cloud approve_machine_setup --devices @file [--preview]   Approve one or more machines by short code
  cloud login --key [shc_…|-]                              Keep a key from Settings → API keys instead (--key alone asks for it at a terminal)
  cloud overview | machines | jobs [--waiting] … | job <id>   What needs a person across the organisation; its machines and jobs
  cloud tools [tool] | <tool> [args] [--param value]…      Everything the dashboard shows and does, by name (answer_job, run_skill, get_stats, …)
  cloud enable_hosted_url <machine> <skill>                A URL that takes the skill's webhooks while this machine sleeps (admin key)
  cloud secret <machine> <skill|NAME> [--force]            A skill's secret generated on a machine, opened only here
  cloud billing [--portal] | upgrade --plan pro|business [--yearly] [--open]   The organisation's plan and usage; a link to buy a plan (nothing is charged here)
  pricing                                                  Skillhook Cloud's plans: prices, limits and the link that buys each, no key needed
  feedback list|show <n>|mine|request "<title>"|report "<title>" [--last] [--job ID]|upvote <n> [--remove]|comment <n> "<text>"   The feedback board: ask for features, report issues, vote
  review --rating 1-5 [--likes …] [--dislikes …] | reviews  Post or edit your organisation's review of Skillhook; read the reviews

Global options: --dir <path> (default $SKILLHOOK_HOME or ~/.skillhook), --json, --help, --version
skillhook <command> --help (or skillhook help <command>) prints its usage and runs nothing; a mistake prints it too.
Docs of this version: https://github.com/MeterApp/skillhook/tree/v${VERSION}/docs   For agents: https://raw.githubusercontent.com/MeterApp/skillhook/v${VERSION}/llms.txt
`;

export interface Command {
  run: (ctx: Ctx) => Promise<number | void> | number | void;
  /** What `skillhook <command> … --help` prints instead of running it; a function of the subcommand when that changes it. */
  usage: string | ((args: string[]) => string);
}

export const COMMANDS: Record<string, Command> = {
  init: { run: initCommand, usage: INIT_USAGE },
  serve: { run: serveCommand, usage: SERVE_USAGE },
  skills: { run: skillsCommand, usage: SKILLS_USAGE },
  skill: { run: skillsCommand, usage: SKILLS_USAGE },
  secret: { run: secretCommand, usage: SECRET_USAGE },
  secrets: { run: secretCommand, usage: SECRET_USAGE },
  env: { run: envCommand, usage: ENV_USAGE },
  run: { run: runCommand, usage: RUN_USAGE },
  prompt: { run: promptCommand, usage: PROMPT_USAGE },
  send: { run: sendCommand, usage: SEND_USAGE },
  jobs: { run: jobsCommand, usage: JOBS_USAGE },
  job: { run: jobCommand, usage: jobUsage },
  deliveries: { run: deliveriesCommand, usage: DELIVERIES_USAGE },
  delivery: { run: deliveriesCommand, usage: DELIVERIES_USAGE },
  expose: { run: exposeCommand, usage: EXPOSE_USAGE },
  url: { run: urlCommand, usage: URL_USAGE },
  urls: { run: urlCommand, usage: URL_USAGE },
  service: { run: serviceCommand, usage: SERVICE_USAGE },
  doctor: { run: doctorCommand, usage: DOCTOR_USAGE },
  health: { run: healthCommand, usage: HEALTH_USAGE },
  runners: { run: runnersCommand, usage: RUNNERS_USAGE },
  accounts: { run: accountsCommand, usage: ACCOUNTS_USAGE },
  clis: { run: clisCommand, usage: CLIS_USAGE },
  cli: { run: clisCommand, usage: CLIS_USAGE },
  account: { run: accountsCommand, usage: ACCOUNTS_USAGE },
  sentry: { run: sentryCommand, usage: SENTRY_USAGE },
  stats: { run: statsCommand, usage: STATS_USAGE },
  config: { run: configCommand, usage: CONFIG_USAGE },
  cloud: { run: cloudCommand, usage: CLOUD_USAGE },
  pricing: { run: pricingCommand, usage: PRICING_USAGE },
  feedback: { run: feedbackCommand, usage: FEEDBACK_USAGE },
  review: { run: reviewCommand, usage: REVIEW_USAGE },
  reviews: { run: reviewsCommand, usage: REVIEW_USAGE },
  mcp: { run: mcpCommand, usage: MCP_USAGE },
  update: { run: updateCommand, usage: UPDATE_USAGE },
  upgrade: { run: updateCommand, usage: UPDATE_USAGE },
  link: { run: linkCommand, usage: PROJECTS_USAGE },
  unlink: { run: unlinkCommand, usage: PROJECTS_USAGE },
  projects: { run: projectsCommand, usage: PROJECTS_USAGE },
  project: { run: projectsCommand, usage: PROJECTS_USAGE },
  schedules: { run: schedulesCommand, usage: SCHEDULES_USAGE },
  schedule: { run: schedulesCommand, usage: SCHEDULES_USAGE },
};

/** The usage `skillhook <name> [args…] --help` prints. */
export function usageOf(command: Command, args: string[]): string {
  return typeof command.usage === "function" ? command.usage(args) : command.usage;
}

/** Commands whose output must stay clean, or that handle update checks themselves. */
const NO_UPDATE_NOTICE = new Set(["serve", "mcp", "update", "upgrade", "version", "help"]);
/** Commands that never start the background update: `serve` runs its own, `update` is it, `job` runs inside a job. */
const NO_BACKGROUND_UPDATE = new Set(["serve", "update", "upgrade", "version", "help", "job"]);

export function nodeVersionProblem(version: string = process.versions.node): string | undefined {
  const major = Number(version.split(".")[0]);
  if (major >= 22) return undefined;
  return `skillhook needs Node 22 or newer; this is Node ${version}. Install a current Node from https://nodejs.org (or with your version manager) and run the command again.`;
}

/**
 * Before a command: start the background update (the registry check and, with `auto_update`, the install) when the
 * cached answer is stale or a newer version waits to be installed. That holds for people, scripts, agents and MCP
 * hosts alike, since none of them waits for it; the next command runs the new version. Never fails the command.
 */
function beginUpdate(ctx: Ctx, command: string): UpdateNoticePlan | undefined {
  if (NO_BACKGROUND_UPDATE.has(command) || (command === "mcp" && bool(ctx.flags, "job"))) return undefined;
  try {
    const rawConfig = readJsonFileOr<{ update_check?: boolean; auto_update?: boolean }>(ctx.paths.configFile, {});
    const plan = planUpdateNotice(ctx.paths, { env: ctx.io.env, config: rawConfig });
    if (plan.refresh) spawnBackgroundRefresh(ctx.paths, ctx.io.env);
    return plan;
  } catch {
    return undefined;
  }
}

/**
 * After a command, on stderr, for a person at a terminal only (never with --json, never for scripts): once, that the
 * background update installed the version now running; otherwise a newer version it will not install by itself.
 */
function noticeUpdate(ctx: Ctx, command: string, plan: UpdateNoticePlan | undefined): void {
  if (!plan || !ctx.io.isTTY || ctx.json || NO_UPDATE_NOTICE.has(command)) return;
  try {
    if (plan.announce) {
      ctx.io.stderr(`\n${plan.announce}\n`);
      markInstallAnnounced(ctx.paths);
    } else if (plan.notice) ctx.io.stderr(`\n${plan.notice}\n`);
  } catch {
    /* a failed update notice never fails the command */
  }
}

export function defaultIO(): CliIO {
  return {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    env: process.env,
    isTTY: Boolean(process.stdin.isTTY),
    openUrl: (url) => openBrowser(url, process.env),
  };
}

export async function main(argv: string[], io: CliIO = defaultIO()): Promise<number> {
  const nodeProblem = nodeVersionProblem();
  if (nodeProblem) {
    io.stderr(`${nodeProblem}\n`);
    return 1;
  }
  const { flags, positionals, positionalIndexes } = parseArgs(argv);
  // `skillhook help jobs` is `skillhook jobs --help`.
  const help = bool(flags, "help", "h") || positionals[0] === "help";
  const offset = positionals[0] === "help" ? 1 : 0;
  const [name, ...rest] = positionals.slice(offset);
  if (flags.version === true || flags.v === true || name === "version") {
    io.stdout(`${VERSION}\n`);
    return 0;
  }
  if (!name || name === "help") {
    io.stdout(HELP);
    return help ? 0 : 1;
  }
  const command = COMMANDS[name];
  if (!command) {
    io.stderr(`Unknown command "${name}".\n\n${HELP}`);
    return 1;
  }
  const at = positionalIndexes[offset] ?? argv.length;
  const ctx = createCtx(flags, rest, io, [...argv.slice(0, at), ...argv.slice(at + 1)]);
  if (help) {
    // Checked here, before any command code runs, so no command can forget it: `jobs prune --help` must not prune.
    const usage = usageOf(command, rest);
    ctx.print(usage, { ok: true, command: name, usage });
    return 0;
  }
  const update = beginUpdate(ctx, name);
  try {
    const code = await command.run(ctx);
    noticeUpdate(ctx, name, update);
    return typeof code === "number" ? code : 0;
  } catch (error) {
    // Messages can carry text from the cloud, machines and senders: a terminal gets it without control characters.
    if (error instanceof UsageError) {
      io.stderr(printable(`${error.message}\n${error.usage ? `\n${error.usage}\n` : ""}`));
      return 2;
    }
    if (error instanceof CommandError) {
      if (ctx.json) io.stdout(`${jsonForTerminal({ ok: false, error: error.message })}\n`);
      else io.stderr(`${printable(error.message)}\n`);
      return error.exitCode;
    }
    if (error instanceof ConfigError || error instanceof SkillError) {
      if (ctx.json) io.stdout(`${jsonForTerminal({ ok: false, error: error.message })}\n`);
      else io.stderr(`${printable(error.message)}\n`);
      return 1;
    }
    io.stderr(`error: ${printable(errorMessage(error))}\n`);
    if (io.env.SKILLHOOK_DEBUG) io.stderr(`${(error as Error).stack ?? ""}\n`);
    return 1;
  }
}
