import { z } from "zod";
import { readFileSync } from "node:fs";
import { adminRequest, findRunningServer, readServerState } from "../client.js";
import { API_KEY_RE, CloudApiError, fleetClient, JobDetailSchema, JobListSchema, keepApiKey, loginCommand, machineNames, MachineListSchema, MeSchema, storedApiCredentials, type FleetClient, type FleetJob, type Me } from "../cloud/api.js";
import { assertSecureCloudUrl, CLOUD_API_KEY_ENV, CLOUD_API_URL_ENV, CLOUD_PRIVATE_KEY_ENV, CLOUD_TOKEN_ENV, cloudDisabledByEnv, resolveCloudUrl, trimTrailingSlashes, truthy } from "../cloud/config.js";
import { browserLogin, defaultClientName, deviceLogin, openBrowser } from "../cloud/login.js";
import { publicCheckoutLink } from "../cloud/pricing.js";
import { CloudHttpError, cloudRequest } from "../cloud/http.js";
import { cloudStatus, disconnectCloud, machineInfo, pairMachine, writeLinkCredentials } from "../cloud/pair.js";
import { ISSUE_KINDS, ISSUE_SEVERITIES, JOB_OUTCOMES, JOB_STATUSES, type IssueKind, type IssueSeverity } from "../cloud/protocol.js";
import { generateRemoteSecret, secretNameFor } from "../cloud/remote-secret.js";
import { buildIssueReport, IssueReportError, reportIssue, type IssueReportInput } from "../cloud/report.js";
import { machineKeyPair, publicKeyOf, SealError } from "../cloud/seal.js";
import { afterOwnOptions, callTool, fetchCatalog, renderResult, toolInput, ToolInputError, toolName, toolUsage, type Catalog } from "../cloud/tools.js";
import { readEnvFile, removeEnvVar } from "../env.js";
import { errorMessage, printable } from "../util.js";
import { bool, CommandError, formatDuration, num, promptHidden, relativeTime, str, table, UsageError, type Ctx } from "./shared.js";

export const CLOUD_USAGE = `Usage:
  skillhook cloud login --setup --email ADDRESS --org SLUG [--totp] [--url URL]          authorise this admin CLI and its MCP tools for one hour of machine setup
  skillhook cloud connect --no-browser [--org SLUG] [--control] [--url URL]                           request pairing alone from the controller
  skillhook cloud login --no-browser [--connect [--control]] [--org SLUG] [--url URL]                 request sign-in and optionally pairing from the controller
  skillhook cloud approve_machine_setup --devices @devices.json [--preview]             approve up to 50 short codes with individual scopes and modes
  skillhook cloud connect --code XXXX-XXXX [--url URL] [--control|--observe] [--force]   pair this machine with Skillhook Cloud (the dashboard shows the code)
  skillhook cloud connect --token TOKEN [--url URL] [--control|--observe] [--force]      pair with a machine token instead
  skillhook cloud disconnect [--keep-token]                                              stop the link, forget the pairing, revoke the token
  skillhook cloud status
  skillhook cloud report "<title>" [--body TEXT|--body-file PATH|--body -] [--kind ${ISSUE_KINDS.join("|")}] [--severity ${ISSUE_SEVERITIES.join("|")}] [--job ID] [--delivery ID] [--skill NAME] [--email ADDRESS] [--no-diagnostics] [--dry-run]   report a problem to the Skillhook team from this paired machine
  skillhook cloud login [--url URL] [--no-browser]                                       sign in with the browser: approve the code on the cloud's page, and the organisation API key it makes is kept in .env with its cloud
  skillhook cloud login --key [shc_…|-] [--url URL]                                      keep a key from Settings → API keys instead (--key alone asks for it at a terminal, - reads stdin)
  skillhook cloud logout                                                                 forget that key

With the API key, the whole organisation (every command below reads or acts through Skillhook Cloud):
  skillhook cloud overview                                                               what needs a person now: waiting agents, alerts, failing checks, failures, the day's numbers
  skillhook cloud machines                                                               the organisation's machines
  skillhook cloud jobs [--machine M] [--skill S] [--status ${JOB_STATUSES.join("|")}] [--outcome ${JOB_OUTCOMES.join("|")}] [--waiting] [--limit N] [--before CURSOR]
  skillhook cloud job <id>                                                               one job: status, outcome, the question waiting for a person, the result
  skillhook cloud tools [tool]                                                           every tool the cloud offers this key (the dashboard's views and actions); one tool's parameters
  skillhook cloud <tool> [arguments] [--param value]…                                    run one, e.g. answer_job <job> "yes", get_stats --days 30, run_skill <machine> <skill> --payload @event.json
  skillhook cloud secret <machine> <skill|NAME> [--force]                                generate a skill's secret on a machine: shown here once, sealed so the cloud never sees it
  skillhook cloud billing [--portal]                                                     the plan, its renewal, every limit against its use, what the next plan adds; --portal: Stripe's link to invoices and the card (admin)
  skillhook cloud upgrade --plan pro|business [--yearly] [--open]                        a link to buy the plan for a person to open (admin key: Stripe Checkout for the organisation; no key: one that signs them in or up first). Nothing is charged here
  skillhook pricing [--json]                                                             every plan's price, limits and checkout link, no key needed`;

/** The running server re-reads skillhook.json now (it would notice within a few seconds anyway). */
async function notifyReload(ctx: Ctx, baseUrl: string): Promise<void> {
  try {
    await adminRequest(baseUrl, ctx.secrets(), "/config/reload", { method: "POST", timeoutMs: 5_000 });
  } catch {
    /* the file watcher picks it up */
  }
}

export async function cloudCommand(ctx: Ctx): Promise<number> {
  try {
    return await cloudSubcommand(ctx);
  } catch (error) {
    // What the cloud refused, or what this machine lacks for it, is the command's failure (JSON with --json).
    if (error instanceof IssueReportError || error instanceof CloudApiError) throw new CommandError(error.message);
    throw error;
  }
}

async function cloudSubcommand(ctx: Ctx): Promise<number> {
  // Before the subcommand (or tool) only skillhook's own options: only a tool's schema says which of its options take a
  // value, so one before the tool's name could swallow it. After `--` every word is an argument, as for every command.
  let at = afterOwnOptions(ctx.rawArgs);
  const ended = ctx.rawArgs[at] === "--";
  if (ended) at++;
  const word = ctx.rawArgs[at];
  if (!ended && word !== undefined && word !== "-" && word.startsWith("-")) throw new UsageError(`Name the subcommand or tool first, then its options: skillhook cloud <subcommand|tool> … ${word} …`, CLOUD_USAGE);
  const sub = word ?? "status";
  const config = ctx.config();
  const env = ctx.io.env;
  switch (sub) {
    case "connect":
    case "login": {
      const signIn = sub === "login";
      if (signIn && !bool(ctx.flags, "connect")) return await login(ctx);
      const request = ctx.flags.browser === false;
      let code = str(ctx.flags, "code");
      const token = str(ctx.flags, "token");
      if (signIn && !request) throw new UsageError("--connect requires --no-browser", CLOUD_USAGE);
      if (request && (ctx.flags.code !== undefined || ctx.flags.token !== undefined || ctx.flags.key !== undefined || ctx.flags.setup !== undefined))
        throw new UsageError("Request pairing without --code, --token, --key or --setup", CLOUD_USAGE);
      if (!request && !code && !token) throw new UsageError("Give --code (a person signs in at the cloud's /pair page for it, e.g. https://skillhook.dev/pair) or --token", CLOUD_USAGE);
      if (code && token) throw new UsageError("Give either --code or --token, not both", CLOUD_USAGE);
      if (bool(ctx.flags, "control") && bool(ctx.flags, "observe")) throw new UsageError("--control and --observe exclude each other", CLOUD_USAGE);
      if (ctx.flags.url !== undefined && !str(ctx.flags, "url")?.trim()) throw new UsageError("--url needs the cloud address", CLOUD_USAGE);
      const url = resolveCloudUrl(env, config.cloud, str(ctx.flags, "url"));
      if (signIn && !str(ctx.flags, "url")) {
        const kept = storedApiCredentials(ctx.paths, env);
        if (kept.url && trimTrailingSlashes(kept.url) !== url) throw new UsageError("This key and machine use different clouds. Name the deployment with --url.", CLOUD_USAGE);
      }
      try {
        assertSecureCloudUrl(url, env);
      } catch (error) {
        throw new CommandError((error as Error).message);
      }
      const existingToken = readEnvFile(ctx.paths.envFile)[CLOUD_TOKEN_ENV];
      if (config.cloud.enabled && config.cloud.machine_id && existingToken && !bool(ctx.flags, "force")) throw new CommandError(`Already connected to ${resolveCloudUrl(env, config.cloud)} as machine ${config.cloud.machine_id}. Use --force to pair again, or: skillhook cloud disconnect`);
      const mode = bool(ctx.flags, "control") ? "control" : "observe";
      if (request) {
        const expectedOrg = str(ctx.flags, "org")?.trim();
        if (!expectedOrg && (mode === "control" || ctx.flags.org !== undefined)) throw new UsageError("Give --org SLUG to pin the approved workspace. This is required for remote control.", CLOUD_USAGE);
        const answer = await deviceLogin({
          url, env, expectedOrg, sleep: ctx.io.sleep, pairing: { requested_mode: mode, pair_only: !signIn },
          onPrompt: ({ code, expiresInSeconds }) => showSetupRequest(ctx, url, code, expiresInSeconds, signIn, mode),
        });
        if (signIn) {
          if (!answer.key || !API_KEY_RE.test(answer.key)) throw new CommandError("Invalid organisation key. Nothing was kept.");
          keepApiKey(ctx.paths, answer.key, url);
        }
        code = answer.pairingCode;
      }
      const state = readServerState(ctx.paths);
      // The machine's own key pair (kept across re-pairing): the cloud seals values for this machine to its public half.
      const storedKey = readEnvFile(ctx.paths.envFile)[CLOUD_PRIVATE_KEY_ENV];
      let keys: { publicKey: string; privateKey: string };
      try {
        keys = storedKey ? { publicKey: publicKeyOf(storedKey), privateKey: storedKey } : machineKeyPair();
      } catch (error) {
        if (!(error instanceof SealError)) throw error;
        keys = machineKeyPair();
      }
      let response;
      try {
        response = await pairMachine({ url, code, token, mode, machine: machineInfo(state, config.public_url), previousMachineId: config.cloud.machine_id, publicKey: keys.publicKey });
      } catch (error) {
        if (error instanceof CloudHttpError) throw new CommandError(`${signIn ? "The CLI key was saved. Retry pairing alone with cloud connect --no-browser. " : ""}Pairing with ${url} failed: ${error.code}: ${error.message}`);
        throw error;
      }
      writeLinkCredentials(ctx.paths, { token: response.machine_token, machineId: response.machine_id, url, mode: response.mode, privateKey: keys.privateKey });
      const running = await findRunningServer(ctx.paths);
      if (running) await notifyReload(ctx, running.baseUrl);
      const lines = [
        ...(signIn ? ["Signed in and saved this CLI’s organisation key."] : []),
        `Connected to ${url} as machine ${response.machine_id} (mode ${response.mode}${response.mode === "observe" ? ": the cloud can look, not act; --control at pairing or cloud.mode: control changes that" : ""}).`,
        `Dashboard: ${response.dashboard_url}`,
        running ? "The running server picks the link up within a few seconds." : "Start the server (skillhook serve, or skillhook service install) to bring the link up.",
        ...(cloudDisabledByEnv(env) ? ["SKILLHOOK_NO_CLOUD is set in this environment: the link will not start until it is unset."] : []),
      ];
      ctx.print(printable(lines.join("\n")), { ok: true, url, machine_id: response.machine_id, mode: response.mode, ...(signIn && { signed_in: true }), dashboard_url: response.dashboard_url, account: response.account, server_running: Boolean(running) });
      return 0;
    }
    case "disconnect": {
      const keepToken = bool(ctx.flags, "keep-token");
      const done = await disconnectCloud(ctx.paths, env, { keepToken, notify: (baseUrl) => notifyReload(ctx, baseUrl) });
      ctx.print(printable(`${done.was_enabled ? "Disconnected from" : "Not connected to"} ${done.url}.${done.token_removed ? (done.revoked ? " Token revoked." : " The cloud could not be told; the token was removed here.") : keepToken ? " Token kept in .env." : ""} The running server stops the link within a few seconds.`), { ok: true, ...done });
      return 0;
    }
    case "status": {
      const data = await cloudStatus(ctx.paths, env);
      const link = data.link;
      const lines = [
        `${data.enabled ? "enabled" : "not connected"} · ${data.url}${data.machine_id ? ` · machine ${data.machine_id}` : ""} · mode ${data.mode} · token ${data.token_present ? "present" : "missing"}${data.env_disabled ? " · SKILLHOOK_NO_CLOUD set" : ""}`,
        ...(link ? [`link: ${link.state}${link.transport ? ` via ${link.transport}` : ""}${link.reason ? ` (${link.reason})` : ""}${link.last_sync_at ? `, last sync ${link.last_sync_at}` : ""}${link.outbox_depth ? `, ${link.outbox_depth} event(s) waiting` : ""}${link.failure_stage ? `, stage ${link.failure_stage}` : ""}${link.retry_at ? `, next retry ${link.retry_at}` : ""}${link.last_error ? `, last error: ${link.last_error}` : ""}`] : data.server_running ? ["link: the running server reports no link state"] : ["link: no running server"]),
        ...(link?.queue ? [`queue: ${link.queue.running} running, ${link.queue.limit} normal slots, ${link.queue.queued} queued, oldest ${Math.round(link.queue.oldest_ms / 1000)}s${Object.entries(link.queue.blocked).map(([why, n]) => ", " + why + " " + n).join("")}`] : []),
        ...(Object.keys(link?.ingress_urls ?? {}).length ? [`hosted URLs: ${Object.entries(link?.ingress_urls ?? {}).map(([skill, u]) => `${skill} ${u}`).join(", ")}`] : []),
        data.api_key.present
          ? `API key: ${data.api_key.url ? `present for ${data.api_key.url}` : `present, kept without its cloud: it goes to the machine's (${data.url}) until skillhook cloud login names one`} (${data.api_key.source === "environment" ? CLOUD_API_KEY_ENV : ctx.paths.envFile}): skillhook cloud overview, skillhook cloud tools`
          : "API key: none (skillhook cloud login reads the whole organisation)",
      ];
      ctx.print(printable(lines.join("\n")), data);
      return 0;
    }
    case "report": {
      const input = await reportInput(ctx);
      if (bool(ctx.flags, "dry-run")) {
        const built = await buildIssueReport(ctx.paths, env, input, { config });
        ctx.print(printable(`Would send to ${built.url}/api/agent/issues (nothing was sent):\n${JSON.stringify(built.request, null, 2)}`), { dry_run: true, ...built });
        return 0;
      }
      const { issue, request } = await reportIssue(ctx.paths, env, input, { config });
      const lines = [
        `Reported as #${issue.number}: ${issue.url}`,
        issue.acknowledged ? `A confirmation email was sent${request.contact_email ? ` to ${request.contact_email}` : ""}.` : "No confirmation email was sent.",
        ...(request.diagnostics ? ["Diagnostics went with it (--dry-run shows them; --no-diagnostics leaves them out)."] : []),
      ];
      ctx.print(printable(lines.join("\n")), issue);
      return 0;
    }
    case "logout": {
      const removed = removeEnvVar(ctx.paths.envFile, CLOUD_API_KEY_ENV);
      removeEnvVar(ctx.paths.envFile, CLOUD_API_URL_ENV);
      const inEnvironment = Boolean(env[CLOUD_API_KEY_ENV]?.trim());
      ctx.print(printable(`${removed ? `Removed ${CLOUD_API_KEY_ENV} from ${ctx.paths.envFile}.` : `No API key was kept in ${ctx.paths.envFile}.`}${inEnvironment ? ` ${CLOUD_API_KEY_ENV} is still set in this environment.` : ""} The key itself works until it is revoked under Settings → API keys.`), { ok: true, removed, env_var_set: inEnvironment });
      return 0;
    }
    case "machines": {
      const client = apiClient(ctx);
      const { data, raw } = await client.get("/machines", MachineListSchema);
      const rows = data.machines.map((m) => [m.name, m.status ?? "", m.mode ?? "", m.skillhook_version ?? "", m.last_seen_at ? relativeTime(m.last_seen_at) : "never"]);
      ctx.print(printable(rows.length ? table(rows, ["machine", "status", "mode", "version", "last seen"]) : `No machine is paired with the organisation yet (${client.url})`), raw);
      return 0;
    }
    case "jobs": {
      const status = str(ctx.flags, "status");
      if (status && !(JOB_STATUSES as readonly string[]).includes(status)) throw new UsageError(`--status must be one of ${JOB_STATUSES.join(", ")}`, CLOUD_USAGE);
      const outcome = str(ctx.flags, "outcome");
      if (outcome && !(JOB_OUTCOMES as readonly string[]).includes(outcome)) throw new UsageError(`--outcome must be one of ${JOB_OUTCOMES.join(", ")}`, CLOUD_USAGE);
      const limit = num(ctx.flags, "limit");
      if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= 100)) throw new UsageError("--limit must be a whole number from 1 to 100", CLOUD_USAGE);
      const waiting = bool(ctx.flags, "waiting");
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries({ machine: str(ctx.flags, "machine"), skill: str(ctx.flags, "skill"), status, outcome, waiting: waiting ? "1" : undefined, limit: limit?.toString(), before: str(ctx.flags, "before") })) if (value) query.set(key, value);
      const client = apiClient(ctx);
      const { data, raw } = await client.get(`/jobs${query.size ? `?${query.toString()}` : ""}`, JobListSchema);
      if (ctx.json) {
        ctx.print("", raw);
        return 0;
      }
      const names = await machineNames(client);
      const rows = data.jobs.map((j) => [j.local_id ?? j.id, machineOf(j, names), j.skill, `${j.status}${j.failure ? ` (${j.failure.kind})` : ""}`, j.response?.outcome ?? j.outcome ?? "", j.waiting_for_human ? "waiting" : (j.progress?.state ?? ""), typeof j.duration_ms === "number" ? formatDuration(j.duration_ms) : "", relativeTime(j.created_at ?? undefined), firstLine(j.waiting_for_human && j.question ? `? ${j.question.text}` : (j.response?.summary ?? j.failure?.message ?? j.result ?? "")).slice(0, 60)]);
      const more = data.next_before && data.jobs.length >= (limit ?? 20) ? `\n(more: --before ${data.next_before})` : "";
      ctx.print(printable(rows.length ? `${table(rows, ["job", "machine", "skill", "status", "outcome", "human", "took", "when", "summary"])}${more}` : waiting ? "No job is waiting for a person" : "No jobs"), raw);
      return 0;
    }
    case "job": {
      const id = ctx.args[1];
      if (!id) throw new UsageError("Missing the job id (the machine's own, or the cloud's)", CLOUD_USAGE);
      const client = apiClient(ctx);
      const { data, raw } = await client.get(`/jobs/${encodeURIComponent(id)}`, JobDetailSchema);
      if (ctx.json) {
        ctx.print("", raw);
        return 0;
      }
      ctx.print(printable(describeJob(data.job, machineOf(data.job, await machineNames(client)))), raw);
      return 0;
    }
    case "overview": {
      const client = apiClient(ctx);
      const data = await callTool(client, "describe_cloud", {});
      ctx.print(printable(describeOverview(data)), data);
      return 0;
    }
    case "tools": {
      const client = apiClient(ctx);
      const catalog = await fetchCatalog(client);
      const name = ctx.args[1];
      if (name) {
        const tool = catalog.tools.find((t) => t.name === toolName(name));
        if (!tool) throw new UsageError(`${client.url} offers no tool "${name}"; skillhook cloud tools lists them`, CLOUD_USAGE);
        ctx.print(printable(toolUsage(tool)), tool);
        return 0;
      }
      ctx.print(printable(describeCatalog(catalog)), catalog);
      return 0;
    }
    case "billing": {
      const client = apiClient(ctx);
      if (bool(ctx.flags, "portal")) {
        const data = await callTool(client, "get_billing_link", {});
        ctx.print(printable(`${String(data.url ?? "")}\n${String(data.note ?? "")}`.trim()), data);
        return 0;
      }
      const data = await callTool(client, "get_billing", {});
      ctx.print(printable(describeBilling(data)), data);
      return 0;
    }
    case "upgrade": {
      const plan = str(ctx.flags, "plan") ?? ctx.args[1];
      if (plan !== "pro" && plan !== "business") throw new UsageError("Name the plan: skillhook cloud upgrade --plan pro|business [--yearly]  (skillhook pricing lists them)", CLOUD_USAGE);
      const interval = bool(ctx.flags, "yearly") || str(ctx.flags, "interval") === "year" ? "year" : "month";
      const credentials = storedApiCredentials(ctx.paths, env);
      // Without a key (nobody signed in here) the cloud's public link still works: it signs the person in, or up, first.
      const link = credentials.key
        ? await callTool(apiClient(ctx), "create_checkout_link", { plan, interval })
        : (await publicCheckoutLink(env, config.cloud, { plan, interval }, { keptUrl: credentials.url, client: "cli" })).raw as Record<string, unknown>;
      const url = String(link.url ?? "");
      const opened = bool(ctx.flags, "open") && url.startsWith("https://") && openBrowser(url, env);
      const said = link.kind === "dashboard" ? `${String(link.note ?? "")}\n${url}` : `${String(link.price ?? plan)}: ${url}\n${String(link.note ?? "Open it in a browser to pay; nothing is charged until a person completes it there.")}`;
      ctx.print(printable(`${said}${opened ? "\n(opened in the browser)" : ""}`), { ...link, opened });
      return 0;
    }
    case "secret": {
      const [, machine, given] = ctx.args;
      if (!machine || !given) throw new UsageError("Name the machine and the skill (or its secret's variable): skillhook cloud secret mac-mini hello", CLOUD_USAGE);
      const client = apiClient(ctx);
      const name = await secretNameFor(client, machine, given);
      const made = await generateRemoteSecret(client, { machine, name, force: bool(ctx.flags, "force") });
      if (made.secret === null) ctx.print(printable(`${made.machine} already has ${name}; --force replaces it (the sender then needs the new value).`), { ok: true, ...made });
      else ctx.print(printable(`${name}=${made.secret}\n\nGenerated on ${made.machine} and kept in its .env (shown once; sealed to this terminal, the cloud never saw it). Configure the sender with this value.`), { ok: true, ...made });
      return 0;
    }
    default:
      return callCloudTool(ctx, sub, at, ended);
  }
}

/** What a login says: whose key it kept and where, and what to run next. */
function loggedIn(ctx: Ctx, url: string, key: string, me: Me): string[] {
  const fromEnvironment = ctx.io.env[CLOUD_API_KEY_ENV]?.trim();
  return [
    `Logged in to ${url} as ${me.organisation.name}: key "${me.key.name}" (${me.key.scopes.join(", ") || "no scopes"}), kept in ${ctx.paths.envFile} with its cloud (${CLOUD_API_KEY_ENV}, ${CLOUD_API_URL_ENV}).`,
    ...(fromEnvironment && fromEnvironment !== key ? [`${CLOUD_API_KEY_ENV} is also set in this environment, and wins over .env.`] : []),
    "Next: skillhook cloud overview (what needs attention), skillhook cloud tools (everything this key can do); agents get the same as the skillhook-cloud MCP server (skillhook mcp --cloud).",
  ];
}

function showSetupRequest(ctx: Ctx, url: string, code: string, expires: number, login: boolean, mode?: "observe" | "control") {
  if (!/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/.test(code)) throw new CommandError("Unexpected sign-in code format.");
  const device = { code, ...(login && { scope: "fleet:read" }), ...(mode && { mode }) };
  if (ctx.json) ctx.warn(JSON.stringify({ event: "machine_setup", url, expires_in: expires, device }));
  else ctx.warn(printable(`Approve on your trusted controller for ${url} within ${expires} seconds:\n  skillhook cloud approve_machine_setup --devices '${JSON.stringify([device])}'`));
}

async function authoriseSetup(ctx: Ctx, url: string): Promise<number> {
  const email = str(ctx.flags, "email");
  const org = str(ctx.flags, "org");
  if (ctx.flags.setup !== true || ctx.flags.key !== undefined || !email || !org || (!ctx.io.isTTY && !bool(ctx.flags, "stdin")))
    throw new UsageError("Use cloud login --setup --email ADDRESS --org SLUG at a terminal (--stdin reads the email code and optional --totp on separate lines)", CLOUD_USAGE);
  const env = ctx.io.env;
  if (cloudDisabledByEnv(env)) throw new CommandError("SKILLHOOK_NO_CLOUD is set.");
  assertSecureCloudUrl(url, env);
  const credentials = storedApiCredentials(ctx.paths, env);
  if (credentials.key) {
    const client = apiClient(ctx);
    if (client.url !== url) throw new CommandError("The current key belongs to a different cloud. Use a separate --dir.");
    const { data } = await client.get("/me", MeSchema);
    if (data.organisation.slug !== org || data.role !== "admin") throw new CommandError("The current key must be your own admin key for this organisation. Use a separate --dir for a new sign-in.");
    ctx.warn(printable(`Every holder of admin key "${data.key.name}" will be able to set up machines for one hour. Use a separate --dir if this key is shared.`));
  } else {
    ctx.warn("This creates a new admin key here. Its additional setup permission expires in one hour.");
  }
  ctx.warn(printable(`Machine setup for ${org} on ${url} can pair machines and approve CLI keys up to admin. Those grants last until revoked.`));
  const path = "/api/auth/device/setup";
  try {
    await cloudRequest(url, path, { redirect: "error", body: { action: "send", email } });
    const lines = bool(ctx.flags, "stdin") ? (await readStdin(ctx)).trim().split(/\s+/) : undefined;
    const otp = lines ? lines[0] : await promptHidden("Enter the code from your sign-in email (leave the link unopened): ");
    const totp = bool(ctx.flags, "totp") ? (lines ? lines[1] : await promptHidden("Authenticator code: ")) : undefined;
    if (!otp || !/^\d{6,8}$/.test(otp) || (bool(ctx.flags, "totp") && !/^\d{6}$/.test(totp ?? ""))) throw new CommandError("Invalid code format.");
    const answer = await cloudRequest(url, path, { redirect: "error", token: credentials.key, body: { action: "verify", email, otp, totp, org, client_name: defaultClientName() } });
    const result = z.object({ organisation: z.literal(org), access_token: z.string().regex(API_KEY_RE).optional(), machine_setup_until: z.iso.datetime() }).safeParse(answer.body);
    if (!result.success || Boolean(result.data.access_token) === Boolean(credentials.key)) throw new CommandError("Unexpected machine setup response.");
    if (result.data.access_token) keepApiKey(ctx.paths, result.data.access_token, url);
    const until = result.data.machine_setup_until;
    ctx.print(printable(`Machine setup enabled for ${org} until ${until}. Use skillhook cloud approve_machine_setup or restart skillhook mcp --cloud to load it.`), { ok: true, organisation: org, url, machine_setup_until: until });
    return 0;
  } catch (error) {
    if (error instanceof CloudHttpError) throw new CommandError(printable(`Machine setup failed (${error.status}): ${error.message}`));
    throw error;
  }
}

async function login(ctx: Ctx): Promise<number> {
  const env = ctx.io.env;
  const config = ctx.config();
  const url = str(ctx.flags, "url")?.trim() || undefined;
  if (ctx.flags.url === true || (ctx.flags.url !== undefined && !url)) throw new UsageError("--url needs the cloud's address, like https://cloud.example.com", CLOUD_USAGE);
  // The cloud named here (else the one logged in to before, else the machine's) is the one the key is checked against,
  // kept with it, and the only one it is ever sent to: changing cloud.url later moves neither the key nor this
  // machine's link. With two to choose from the key could be for either, and it must not be sent to the other; a
  // machine that names no cloud has Skillhook Cloud's own, which is one of the two like any other. Signing in with
  // the browser asks the same: the person approves on that cloud, and the key it makes goes to that cloud only.
  const before = env[CLOUD_API_URL_ENV]?.trim() || readEnvFile(ctx.paths.envFile)[CLOUD_API_URL_ENV] || undefined;
  const machineCloud = resolveCloudUrl(env, config.cloud);
  if (!url && before && trimTrailingSlashes(before) !== machineCloud) throw new UsageError(`The key kept here was for ${before}, and this machine's cloud is ${machineCloud}: name the one to log in to, skillhook cloud login --url https://…`, CLOUD_USAGE);
  if (ctx.flags.control !== undefined || ctx.flags.observe !== undefined) throw new UsageError("Pairing modes require --connect --no-browser", CLOUD_USAGE);
  if (ctx.flags.setup !== undefined) return await authoriseSetup(ctx, resolveCloudUrl(env, config.cloud, url ?? before));
  if (ctx.flags.org !== undefined && (!str(ctx.flags, "org")?.trim() || ctx.flags.browser !== false || ctx.flags.key !== undefined))
    throw new UsageError("--org SLUG requires --no-browser and controller approval", CLOUD_USAGE);
  if (ctx.flags.key === undefined || ctx.flags.key === false) return await browserSignIn(ctx, url ?? before);
  let given = str(ctx.flags, "key");
  if (!given && ctx.io.isTTY) given = await promptHidden("Organisation API key (dashboard → Settings → API keys): ");
  if (!given) throw new UsageError("--key needs the organisation API key: --key shc_…, or --key - to read it from stdin (Settings → API keys on the dashboard); at a terminal, --key alone asks for it. Without --key, skillhook cloud login signs in with the browser", CLOUD_USAGE);
  const key = (given === "-" ? await readStdin(ctx) : given).trim();
  if (!API_KEY_RE.test(key)) throw new UsageError("That is not an organisation API key: those are shc_ followed by letters, digits, - and _ (Settings → API keys on the dashboard)", CLOUD_USAGE);
  const client = fleetClient(env, config.cloud, { key, url: undefined }, { url: url ?? before });
  const { data: me } = await client.get("/me", MeSchema);
  keepApiKey(ctx.paths, key, client.url);
  ctx.print(printable(loggedIn(ctx, client.url, key, me).join("\n")), { ok: true, method: "key", url: client.url, organisation: me.organisation, key: me.key, role: me.role, env_file: ctx.paths.envFile });
  return 0;
}

/**
 * `skillhook cloud login` without --key: signing in with the browser (src/cloud/login.ts). The link and the code go to
 * stderr, so --json keeps stdout for the answer. The key the cloud hands over is new and that cloud's own, so it is kept
 * at once, then read back with /me for what to say: a key lost to a failed read would be one nobody has.
 */
async function browserSignIn(ctx: Ctx, override: string | undefined): Promise<number> {
  const env = ctx.io.env;
  const config = ctx.config();
  if (truthy(env.CI) && ctx.flags.browser !== false) throw new UsageError("Signing in with the browser needs a person at it. In CI, give the key: --key - with it on stdin, or SKILLHOOK_CLOUD_API_KEY (and SKILLHOOK_CLOUD_API_URL) in the environment", CLOUD_USAGE);
  const url = resolveCloudUrl(env, config.cloud, override);
  const { key, scope } = await browserLogin({
    expectedOrg: str(ctx.flags, "org")?.trim(),
    url,
    env,
    sleep: ctx.io.sleep,
    onPrompt: (prompt) => {
      if (ctx.flags.browser === false) {
        showSetupRequest(ctx, url, prompt.code, prompt.expiresInSeconds, true);
        if (ctx.json || ctx.flags.org !== undefined) return;
      }
      const opened = ctx.flags.browser !== false && Boolean(ctx.io.openUrl?.(prompt.url));
      const minutes = Math.max(1, Math.round(prompt.expiresInSeconds / 60));
      ctx.warn(printable(["", `Sign in to ${url} to log this computer in:`, `  ${prompt.url}`, "", `Check that the page shows this code: ${prompt.code}`, "", `${opened ? "Opened your browser (--no-browser to skip)." : "Open the link in a browser where you can sign in."} Waiting for your approval (the code expires in ${minutes} minutes; Ctrl-C stops)…`].join("\n")));
    },
  });
  if (!API_KEY_RE.test(key)) throw new CommandError(`${url} handed over something that is not an organisation API key; nothing was kept`);
  keepApiKey(ctx.paths, key, url);
  let me: Me;
  try {
    ({ data: me } = await fleetClient(env, config.cloud, { key, url }).get("/me", MeSchema));
  } catch (error) {
    const problem = errorMessage(error);
    ctx.print(printable(`Logged in to ${url}: the new key (${scope ?? "?"}) is kept in ${ctx.paths.envFile} with its cloud, but reading its details failed: ${problem}\nskillhook cloud status shows it; skillhook cloud overview uses it.`), { ok: true, method: "browser", url, scope, env_file: ctx.paths.envFile, warning: problem });
    return 0;
  }
  ctx.print(printable(loggedIn(ctx, url, key, me).join("\n")), { ok: true, method: "browser", url, organisation: me.organisation, key: me.key, role: me.role, env_file: ctx.paths.envFile });
  return 0;
}

/** A client with the organisation API key kept here (or in the environment), for the cloud it was checked against. */
function apiClient(ctx: Ctx): FleetClient {
  return fleetClient(ctx.io.env, ctx.config().cloud, storedApiCredentials(ctx.paths, ctx.io.env), { client: "cli" });
}

/** What get_billing says, for a person: the plan, its renewal, every limit against its use, what the next plan adds. */
function describeBilling(data: Record<string, unknown>): string {
  const b = data as {
    plan?: { name?: string; status?: string | null; interval?: string | null; cancel_at_period_end?: boolean };
    renews_at?: string | null;
    ends_at?: string | null;
    usage?: Record<string, { used?: number; limit?: number | null; remaining?: number | null; reached?: boolean }>;
    enforced?: boolean;
    next_plan?: { name?: string; price?: { monthly?: number | null } | null; raises?: Record<string, { from?: number | null; to?: number | null }>; checkout_url?: string | null } | null;
    checkout_url?: string;
    billing_url?: string;
    note?: string;
  };
  if (!b.plan || !b.usage) return renderResult(data);
  const when = b.ends_at ? `ends ${b.ends_at.slice(0, 10)}` : b.renews_at ? `renews ${b.renews_at.slice(0, 10)}` : "";
  const lines = [`${b.plan.name ?? "?"}${b.plan.interval ? `, billed ${b.plan.interval === "year" ? "yearly" : "monthly"}` : ""}${b.plan.status ? ` (${b.plan.status})` : ""}${when ? `, ${when}` : ""}`, ""];
  const rows = Object.entries(b.usage).map(([name, state]) => [name.replaceAll("_", " "), String(state.used ?? 0), state.limit === null ? "unlimited" : String(state.limit ?? ""), state.reached ? "full" : state.remaining === null ? "" : String(state.remaining ?? "")]);
  lines.push(table(rows, ["limit", "used", "of", "left"]));
  if (b.enforced === false) lines.push("", b.note ?? "Plans are not enforced on this cloud.");
  const next = b.next_plan;
  if (next?.name) {
    const raises = Object.entries(next.raises ?? {}).map(([name, change]) => `${name.replaceAll("_", " ")} ${change.from ?? "∞"} → ${change.to ?? "unlimited"}`);
    lines.push("", `${next.name}${next.price?.monthly ? ` ($${next.price.monthly} a month)` : ""} adds: ${raises.join(", ") || "more of everything"}`);
    if (next.checkout_url) lines.push(`Upgrade: skillhook cloud upgrade --plan ${next.name.toLowerCase()} (or open ${next.checkout_url})`);
  }
  if (b.billing_url) lines.push(`Billing page (switch, cancel, invoices): ${b.billing_url}`);
  return lines.join("\n");
}

/**
 * `skillhook cloud <tool> …`: any tool of the cloud's catalogue, its input from the words after its name (`at` in the
 * command line), read with its schema (a switch never takes the next word, a text parameter does) rather than as the
 * flags of every command; after a `--` before the name (`ended`), all of them as arguments.
 */
async function callCloudTool(ctx: Ctx, given: string, at: number, ended: boolean): Promise<number> {
  if (!/^[a-z][a-z0-9_-]*$/i.test(given)) throw new UsageError(`Unknown cloud subcommand "${given}"`, CLOUD_USAGE);
  let client: FleetClient;
  try {
    client = apiClient(ctx);
  } catch (error) {
    // Without a key a mistyped subcommand is still most likely; anything else (the kill switch, the URL) says itself.
    if (error instanceof CloudApiError && error.code === "no_key") throw new UsageError(`Unknown cloud subcommand "${given}" (the cloud's tools, skillhook cloud tools, need an organisation API key: skillhook cloud login)`, CLOUD_USAGE);
    throw error;
  }
  const catalog = await fetchCatalog(client);
  const tool = catalog.tools.find((t) => t.name === toolName(given));
  if (!tool) throw new UsageError(`Unknown cloud subcommand or tool "${given}"; skillhook cloud tools lists the tools`, CLOUD_USAGE);
  let input: Record<string, unknown>;
  try {
    input = await toolInput(tool, [...(ended ? ["--"] : []), ...ctx.rawArgs.slice(at + 1)], {
      stdin: () => readStdin(ctx),
      file: (path: string) => {
        try {
          return readFileSync(path, "utf8");
        } catch (error) {
          throw new ToolInputError(`Cannot read ${path}: ${(error as Error).message}`);
        }
      },
    });
  } catch (error) {
    if (error instanceof ToolInputError) throw new UsageError(error.message, toolUsage(tool));
    throw error;
  }
  if (tool.name === "approve_machine_setup" && tool.allowed === false) throw new CommandError("An admin must authorise this CLI first: skillhook cloud login --setup --email ADDRESS --org SLUG");
  if (tool.allowed === false) throw new CommandError(`${tool.name} needs a key with the ${tool.scope ?? "?"} scope; this one has ${catalog.key?.scopes?.join(", ") || "?"}. Log in again and choose that access: ${loginCommand(client.url)}`);
  const result = await callTool(client, tool.name, input);
  ctx.print(renderResult(result), result);
  if (tool.name === "approve_machine_setup" && Array.isArray(result.results) && result.results.some((entry) => entry?.error)) return 1;
  return 0;
}

function describeCatalog(catalog: Catalog): string {
  const firstSentence = (text: string) => (text.split(/(?<=\.)\s/)[0] ?? text).slice(0, 100);
  const rows = catalog.tools.map((t) => [t.name, t.scope ?? "", t.allowed === false ? "no" : "yes", firstSentence(t.title ?? t.description)]);
  return [`${catalog.organisation?.name ?? "?"} · key "${catalog.key?.name ?? "?"}" (${catalog.key?.scopes?.join(", ") ?? "?"})`, "", table(rows, ["tool", "scope", "allowed", "what"]), "", "skillhook cloud tools <tool> shows a tool's parameters; skillhook cloud <tool> … runs it (--json for the answer as it came)."].join("\n");
}

type Brief = { id?: string; local_id?: string | null; machine?: string | null; skill?: string; status?: string; outcome?: string | null; question?: { text?: string; options?: string[] | null } | null; failure?: { kind?: string } | null; code?: string | null; reason?: string | null; created_at?: string; received_at?: string; waiting_since?: string | null };

/** `skillhook cloud overview`: describe_cloud as a page, the most pressing things first. */
function describeOverview(data: Record<string, unknown>): string {
  const o = data as {
    organisation?: { name?: string };
    key?: { name?: string; scopes?: string[] };
    machines?: { total?: number; online?: number; list?: { name?: string; status?: string; mode?: string; skillhook_version?: string | null; last_seen_at?: string | null; runners_not_ready?: { runner?: string | null; detail?: string | null }[] }[] };
    waiting_for_a_person?: number;
    needs_attention?: { waiting_jobs?: Brief[]; open_alerts?: { count?: number; recent?: { type?: string; title?: string; opened_at?: string }[] }; failing_checks?: { machine?: string | null; name?: string; status?: string; detail?: string | null; hint?: string | null }[]; failed_jobs_24h?: { count?: number; recent?: Brief[] }; rejected_deliveries_24h?: { count?: number; recent?: Brief[] } };
    last_24h?: { jobs?: { total?: number; succeeded?: number; failed?: number; running?: number; needs_human?: number; cost_usd?: number }; deliveries?: { total?: number; accepted?: number; rejected?: number } };
    next_steps?: string[];
  };
  if (!o.machines || !o.needs_attention) return renderResult(data);
  const attention = o.needs_attention;
  const id = (b: Brief) => b.local_id ?? b.id ?? "?";
  const lines = [`${o.organisation?.name ?? "?"} · key "${o.key?.name ?? "?"}" (${o.key?.scopes?.join(", ") ?? "?"}) · ${o.machines.online ?? 0}/${o.machines.total ?? 0} machines online`];
  const section = (title: string, rows: string[]) => {
    if (rows.length) lines.push("", title, ...rows.map((row) => `  ${row}`));
  };
  section(
    `Waiting for a person (${o.waiting_for_a_person ?? 0})`,
    (attention.waiting_jobs ?? []).map((j) => `${id(j)}  ${j.skill ?? "?"} on ${j.machine ?? "?"}: ${firstLine(j.question?.text ?? "finished needing a person")}${j.question?.options?.length ? ` [${j.question.options.join(" | ")}]` : ""}`),
  );
  section(`Open alerts (${attention.open_alerts?.count ?? 0})`, (attention.open_alerts?.recent ?? []).map((a) => `${a.type ?? "?"}: ${firstLine(a.title ?? "")}  ${relativeTime(a.opened_at)}`));
  section("Failing health checks", (attention.failing_checks ?? []).map((c) => `${c.machine ?? "?"}  ${c.name ?? "?"} (${c.status ?? "?"})${c.detail ? `: ${firstLine(c.detail)}` : ""}${c.hint ? `  fix: ${firstLine(c.hint)}` : ""}`));
  section(`Failed jobs, 24 h (${attention.failed_jobs_24h?.count ?? 0})`, (attention.failed_jobs_24h?.recent ?? []).map((j) => `${id(j)}  ${j.skill ?? "?"} on ${j.machine ?? "?"}: ${j.status ?? "?"}${j.failure?.kind ? ` (${j.failure.kind})` : ""}  ${relativeTime(j.created_at)}`));
  section(`Rejected webhooks, 24 h (${attention.rejected_deliveries_24h?.count ?? 0})`, (attention.rejected_deliveries_24h?.recent ?? []).map((d) => `${id(d)}  ${d.skill ?? "?"} on ${d.machine ?? "?"}: ${d.code ?? ""}${d.reason ? ` ${firstLine(d.reason)}` : ""}  ${relativeTime(d.received_at)}`));
  const jobs = o.last_24h?.jobs;
  const deliveries = o.last_24h?.deliveries;
  if (jobs || deliveries) lines.push("", `Last 24 h: ${jobs?.total ?? 0} jobs (${jobs?.succeeded ?? 0} succeeded, ${jobs?.failed ?? 0} failed, ${jobs?.running ?? 0} running)${typeof jobs?.cost_usd === "number" ? `, $${jobs.cost_usd.toFixed(2)}` : ""}; ${deliveries?.total ?? 0} webhooks (${deliveries?.accepted ?? 0} accepted, ${deliveries?.rejected ?? 0} rejected)`);
  const machines = (o.machines.list ?? []).map((m) => [m.name ?? "?", m.status ?? "", m.mode ?? "", m.skillhook_version ?? "", m.last_seen_at ? relativeTime(m.last_seen_at) : "never", (m.runners_not_ready ?? []).map((r) => `${r.runner ?? "?"} not ready`).join(", ")]);
  if (machines.length) lines.push("", table(machines, ["machine", "status", "mode", "version", "last seen", "runners"]));
  section("Next steps", (o.next_steps ?? []).map((step) => `- ${step}`));
  return lines.join("\n");
}

async function readStdin(ctx: Ctx): Promise<string> {
  return ctx.io.stdin ? await ctx.io.stdin() : readFileSync(0, "utf8");
}

/** The title (the argument or --title), the body (--body TEXT, --body - for stdin, or --body-file), the rest as given. */
async function reportInput(ctx: Ctx): Promise<IssueReportInput> {
  const argument = ctx.args.slice(1).join(" ").trim();
  const flagged = str(ctx.flags, "title")?.trim();
  if (argument && flagged) throw new UsageError("Give the title once: as the argument or with --title", CLOUD_USAGE);
  const title = flagged || argument;
  if (!title) throw new UsageError('Missing the title: skillhook cloud report "what went wrong"', CLOUD_USAGE);
  const kind = str(ctx.flags, "kind");
  if (kind && !(ISSUE_KINDS as readonly string[]).includes(kind)) throw new UsageError(`--kind must be one of ${ISSUE_KINDS.join(", ")}`, CLOUD_USAGE);
  const severity = str(ctx.flags, "severity");
  if (severity && !(ISSUE_SEVERITIES as readonly string[]).includes(severity)) throw new UsageError(`--severity must be one of ${ISSUE_SEVERITIES.join(", ")}`, CLOUD_USAGE);
  if (ctx.flags.body === true) throw new UsageError("--body needs the text, or - to read it from stdin", CLOUD_USAGE);
  if (ctx.flags["body-file"] === true) throw new UsageError("--body-file needs a path", CLOUD_USAGE);
  const inline = str(ctx.flags, "body");
  const file = str(ctx.flags, "body-file");
  if (inline !== undefined && file !== undefined) throw new UsageError("Give --body or --body-file, not both", CLOUD_USAGE);
  let body = inline === "-" ? await readStdin(ctx) : inline;
  if (file !== undefined) {
    try {
      body = readFileSync(file, "utf8");
    } catch (error) {
      throw new CommandError(`Cannot read ${file}: ${(error as Error).message}`);
    }
  }
  const email = str(ctx.flags, "email");
  const job = str(ctx.flags, "job");
  const delivery = str(ctx.flags, "delivery");
  const skill = str(ctx.flags, "skill");
  return {
    title,
    ...(body ? { body } : {}),
    ...(kind ? { kind: kind as IssueKind } : {}),
    ...(severity ? { severity: severity as IssueSeverity } : {}),
    ...(email ? { contact_email: email } : {}),
    ...(job ? { job_id: job } : {}),
    ...(delivery ? { delivery_id: delivery } : {}),
    ...(skill ? { skill } : {}),
    diagnostics: !(ctx.flags.diagnostics === false || ["false", "0", "no", "off"].includes(str(ctx.flags, "diagnostics")?.toLowerCase() ?? "")),
  };
}

function firstLine(text: string): string {
  return text.split("\n")[0] ?? "";
}

function machineOf(job: FleetJob, names: Map<string, string>): string {
  return (job.machine_id && names.get(job.machine_id)) || job.machine_id || "?";
}

function describeJob(job: FleetJob, machine: string): string {
  const outcome = job.response?.outcome ?? job.outcome;
  const waiting = job.waiting_for_human === true;
  return [
    `${job.local_id ?? job.id}  ${job.skill}  ${job.status}${outcome ? `  (${outcome})` : ""}${waiting ? "  WAITING FOR A PERSON" : ""}`,
    `  machine:   ${machine}`,
    ...(job.question ? [`  question:  ${firstLine(job.question.text)}${job.question.options?.length ? ` [${job.question.options.join(" | ")}]` : ""}${waiting ? "  (answer it on the dashboard)" : ""}`] : []),
    ...(job.answer ? [`  answer:    ${job.answer.option ? `${job.answer.option}: ` : ""}${firstLine(job.answer.text)}${job.answer.by ? ` (${job.answer.by})` : ""}`] : []),
    ...(job.progress ? [`  progress:  ${job.progress.state}${job.progress.message ? `: ${firstLine(job.progress.message)}` : ""}${typeof job.progress.percent === "number" ? ` (${job.progress.percent}%)` : ""}`] : []),
    ...(job.response?.summary ? [`  outcome:   ${outcome ?? "?"}: ${firstLine(job.response.summary)}`] : []),
    ...(job.failure ? [`  failure:   ${job.failure.kind}${job.failure.message ? `: ${firstLine(job.failure.message)}` : ""}`] : []),
    `  runner:    ${job.runner ?? "?"}${job.model ? ` (${job.model})` : ""}${job.trigger ? `, trigger ${job.trigger}` : ""}`,
    `  created:   ${job.created_at ?? "?"}${typeof job.duration_ms === "number" ? `  took ${formatDuration(job.duration_ms)}` : ""}${typeof job.cost_usd === "number" ? `  $${job.cost_usd.toFixed(4)}` : ""}`,
    `  ids:       ${job.id} (cloud)${job.local_id ? `, ${job.local_id} (machine)` : ""}`,
    ...(job.dashboard_url ? [`  dashboard: ${job.dashboard_url}`] : []),
    ...(job.result ? ["", "result:", job.result] : []),
  ].join("\n");
}
