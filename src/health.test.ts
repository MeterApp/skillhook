import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { formatDoctor, runDoctor } from "./doctor.js";
import { Events } from "./events.js";
import { excuseTunnel, claudeFallbackCheck, claudeLoginFallback, diffHealth, formatHealth, formatUptime, HealthCache, runHealth, type HealthReport } from "./health.js";
import { JobStore, type JobRecord } from "./jobs.js";
import { CLAUDE_TOKEN_REFUSED } from "./readiness.js";
import { silentLogger } from "./logger.js";
import type { Paths } from "./paths.js";
import { FAKE_CLAUDE, FAKE_CODEX, tempHome, writeConfigFile, writeEnv, writeSkill } from "./test-support/helpers.js";
import type { WebhookEvent } from "./payload.js";

const NO_NET = { SKILLHOOK_NO_UPDATE_CHECK: "1" };
const OFFLINE = { env: NO_NET, network: false, exposure: false, service: false, memory: async () => undefined } as const;

function home(): Paths {
  const paths = tempHome("skillhook-health-");
  writeConfigFile(paths, { runners: { claude: { command: FAKE_CLAUDE }, codex: { command: FAKE_CODEX } } });
  writeEnv(paths, { SKILLHOOK_ADMIN_TOKEN: "t", SKILLHOOK_SECRET_BETA: "b", SKILLHOOK_SECRET_ALPHA: "a", SKILLHOOK_SECRET_CODY: "c", SKILLHOOK_SECRET_SHELLY: "s" });
  writeSkill(paths, "beta", "description: b");
  writeSkill(paths, "alpha", "description: a\nskillhook:\n  env: [MISSING_VAR]");
  writeSkill(paths, "cody", "description: c\nskillhook:\n  runner: codex");
  writeSkill(paths, "shelly", "description: s\nskillhook:\n  runner: shell\n  shell:\n    command: [\"definitely-not-a-binary-xyz\", \"x\"]");
  return paths;
}

function byName(report: HealthReport, name: string) {
  return report.checks.find((c) => c.name === name);
}

describe("runHealth", () => {
  it("reports a config rejected by a manually installed version even with registry checks disabled", async () => {
    const live = () => ({ started_at: new Date().toISOString(), queue: { running: 0, queued: 0 }, rejectedVersion: "9.0.0" });
    const report = await runHealth(home(), { ...OFFLINE, deep: false, live });
    expect(byName(report, "restart compatibility")).toMatchObject({ status: "fail", detail: expect.stringContaining("9.0.0") });
  });
  it("skips the service check in the container image, where no service manager is expected", async () => {
    const paths = home();
    const report = await runHealth(paths, { ...OFFLINE, env: { ...NO_NET, SKILLHOOK_CONTAINER: "1" }, service: true, deep: false });
    expect(byName(report, "service")).toMatchObject({ status: "skip", detail: expect.stringContaining("runs in a container") });
    expect(byName(report, "service")?.hint).toBeUndefined();
  });

  it("reports the IP restriction on credential-free hooks without hiding other failures", async () => {
    const paths = home();
    writeSkill(paths, "internal", "description: local dispatch\nskillhook:\n  auth:\n    type: none\n    allow_ips: [localhost]");
    writeSkill(paths, "public", "description: public dispatch\nskillhook:\n  auth:\n    type: none");
    writeSkill(paths, "broken-internal", `description: broken local dispatch\nskillhook:\n  cwd: ${path.join(paths.home, "absent-cwd")}\n  auth:\n    type: none\n    allow_ips: [localhost]`);
    const report = await runHealth(paths, OFFLINE);
    expect(byName(report, "skill internal")).toMatchObject({ status: "warn", detail: expect.stringContaining("IP allowlist: localhost (no credential required for matching callers)") });
    expect(byName(report, "skill internal")?.detail).not.toContain("anyone with the URL");
    expect(byName(report, "skill public")).toMatchObject({ status: "warn", detail: expect.stringContaining("anyone with the URL") });
    expect(byName(report, "skill broken-internal")).toMatchObject({ status: "fail", detail: expect.stringContaining("cwd does not exist") });
  });

  it("groups every check and probes the CLIs, their MCP servers, plugins and doctors when deep", async () => {
    const paths = home();
    const store = new JobStore(paths.jobsDir, { maxJobs: 100, dedupeWindowSeconds: 60 });
    const event: WebhookEvent = { id: "", skill: "beta", trigger: "webhook", received_at: new Date().toISOString(), method: "POST", path: "/hooks/beta", query: {}, headers: {}, source_ip: "1.1.1.1", content_type: "application/json", content_length: 2, body_kind: "json", payload: {} };
    const job = store.create({ skill: "beta", trigger: "webhook", runner: "claude", source: { ip: "", method: "POST", path: "", content_type: null }, event });
    store.update(job.id, { status: "succeeded", outcome: "completed", finished_at: "2026-09-28T12:00:00.000Z" });

    const report = await runHealth(paths, { ...OFFLINE, deep: true });
    expect(report).toMatchObject({ deep: true, network: false, ok: false });
    expect(Object.keys(report.groups)).toEqual(["system", "skillhook", "runners", "tools", "skills", "exposure"]);
    expect(byName(report, "node")).toMatchObject({ group: "system", status: "ok", data: { platform: process.platform } });
    expect(["ok", "warn", "fail"]).toContain(byName(report, "disk")?.status);
    expect(byName(report, "version")).toMatchObject({ group: "skillhook", status: "skip" });
    expect(byName(report, "secrets")).toMatchObject({ status: "ok" });
    expect(byName(report, "admin token")).toMatchObject({ status: "ok" });
    expect(byName(report, "skills")).toMatchObject({ group: "skills", status: "ok", data: { skills: ["alpha", "beta", "cody", "shelly"] } });
    expect(byName(report, "skill alpha")).toMatchObject({ status: "warn", detail: expect.stringContaining("missing env: MISSING_VAR"), hint: "run: skillhook secret set MISSING_VAR --stdin", data: { missing_env: ["MISSING_VAR"] } });
    expect(byName(report, "env")).toMatchObject({ group: "skills", status: "warn", detail: expect.stringContaining("alpha needs MISSING_VAR"), hint: "run: skillhook secret set MISSING_VAR --stdin", data: { missing: ["MISSING_VAR"], skills: [{ name: "alpha", missing: ["MISSING_VAR"] }] } });
    expect(byName(report, "skill beta")).toMatchObject({ status: "ok", detail: expect.stringContaining(`last run succeeded (completed) 2026-09-28T12:00:00.000Z`), data: { last_job: { id: job.id, status: "succeeded", outcome: "completed" } } });
    expect(byName(report, "skill cody")?.detail).toContain("no runs yet");
    expect(byName(report, "skill shelly")).toMatchObject({ status: "fail", detail: expect.stringContaining("definitely-not-a-binary-xyz not found on PATH") });
    expect(byName(report, "claude")).toMatchObject({ group: "runners", status: "ok", detail: "2.1.270, logged in (claude.ai)", data: { version: "2.1.270", logged_in: true } });
    expect(byName(report, "codex")).toMatchObject({ group: "runners", status: "ok", detail: "0.153.4, Logged in using ChatGPT" });
    expect(byName(report, "claude mcp stitch")).toMatchObject({ group: "tools", status: "ok", detail: "https://stitch.example/mcp (HTTP): connected" });
    expect(byName(report, "claude mcp sentry")).toMatchObject({ status: "warn", hint: expect.stringContaining("/mcp") });
    expect(byName(report, "claude mcp slack")).toMatchObject({ status: "fail", detail: "npx mcp-remote https://slack.example/mcp: CONNECTION_CLOSED: Connection closed", hint: "run: claude mcp get slack   (and check the command or URL)" });
    expect(byName(report, "claude mcp config")).toMatchObject({ status: "warn", detail: expect.stringContaining("CROWDIN_API_TOKEN") });
    expect(byName(report, "claude plugins")).toMatchObject({ status: "ok", detail: "2 plugin(s): supabase@claude-plugins-official@0.1.15, car-image@meterapp@1.0.0 (disabled)", data: { disabled: ["car-image@meterapp"] } });
    expect(byName(report, "codex mcp analytics-mcp")).toMatchObject({ status: "ok", detail: expect.stringContaining("configured (auth unsupported)") });
    expect(byName(report, "codex mcp codex_app")).toMatchObject({ status: "skip", detail: expect.stringContaining("disabled in config") });
    expect(byName(report, "codex mcp linear")).toMatchObject({ status: "warn", hint: "run: codex mcp login linear" });
    expect(byName(report, "codex doctor")).toMatchObject({ status: "warn", detail: "warning: mcp.servers: 1 MCP server needs login", hint: "run `codex mcp login linear`" });
    expect(byName(report, "server")).toMatchObject({ group: "skillhook", status: "warn", detail: expect.stringContaining("not running") });
    expect(report.checks.some((c) => c.group === "exposure")).toBe(false);
    expect(byName(report, "service")).toBeUndefined();
    expect(report.groups.tools).toEqual({ ok: 4, warn: 4, fail: 1, skip: 1 });
    expect(report.summary.fail).toBe(2 + (byName(report, "disk")?.status === "fail" ? 1 : 0));
    const text = formatHealth(report);
    expect(text).toContain("tools\n");
    expect(text).toContain("✗ claude mcp slack");
    expect(text).toContain("→ run: codex mcp login linear");
    expect(text).toContain(`${report.summary.fail} failures`);
  });

  it("explains the live concurrency reduction without failing health for a busy host", async () => {
    const capacity = { mode: "adaptive", ceiling: 8, limit: 2, reason: "load", load_per_cpu: 3 } as const;
    const report = await runHealth(home(), { ...OFFLINE, deep: false, live: () => ({ started_at: new Date().toISOString(), queue: { running: 4, queued: 7, capacity } }) });
    expect(byName(report, "job capacity")).toMatchObject({ status: "warn", detail: expect.stringContaining("2 of 8 slots (load)"), data: capacity });
  });

  it("stays quick without deep, reads the login state from the CLIs' config directories and describes a live server", async () => {
    const paths = home();
    const quick = await runHealth(paths, { ...OFFLINE, deep: false, live: () => ({ started_at: new Date(Date.now() - 3_600_000).toISOString(), queue: { running: 1, queued: 2 } }) });
    expect(quick.deep).toBe(false);
    expect(quick.checks.some((c) => c.group === "tools")).toBe(false);
    expect(byName(quick, "skill beta")?.detail).not.toContain("last run");
    expect(byName(quick, "claude")).toMatchObject({ status: "ok", detail: "2.1.270, logged in (claude.ai)" });
    expect(byName(quick, "server")).toMatchObject({ status: "ok", detail: expect.stringContaining("this server"), data: { queue: { running: 1, queued: 2 } } });
    expect(byName(quick, "server")?.detail).toContain("up 1h 0m");
    // Logged-out CLIs, seen through the same environment the jobs get (CLAUDE_CONFIG_DIR / CODEX_HOME from .env).
    const claudeDir = path.join(paths.home, "claude-config");
    const codexDir = path.join(paths.home, "codex-home");
    mkdirSync(claudeDir, { recursive: true });
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(path.join(claudeDir, "logged-out"), "");
    writeFileSync(path.join(codexDir, "logged-out"), "");
    writeEnv(paths, { SKILLHOOK_ADMIN_TOKEN: "t", SKILLHOOK_SECRET_BETA: "b", SKILLHOOK_SECRET_ALPHA: "a", SKILLHOOK_SECRET_CODY: "c", SKILLHOOK_SECRET_SHELLY: "s", CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: codexDir });
    const out = await runHealth(paths, { ...OFFLINE, deep: false });
    expect(byName(out, "claude")).toMatchObject({ status: "fail", detail: "2.1.270, not logged in", hint: expect.stringContaining("claude login") });
    expect(byName(out, "codex")).toMatchObject({ status: "fail", detail: "0.153.4, Not logged in" });
    // An API key in .env is enough.
    writeEnv(paths, { SKILLHOOK_ADMIN_TOKEN: "t", SKILLHOOK_SECRET_BETA: "b", SKILLHOOK_SECRET_ALPHA: "a", SKILLHOOK_SECRET_CODY: "c", SKILLHOOK_SECRET_SHELLY: "s", CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: codexDir, ANTHROPIC_API_KEY: "sk-test", OPENAI_API_KEY: "sk-test" });
    const keyed = await runHealth(paths, { ...OFFLINE, deep: false });
    expect(byName(keyed, "claude")).toMatchObject({ status: "ok", detail: "2.1.270, ANTHROPIC_API_KEY set", data: { api_key: true, logged_in: false } });
    expect(byName(keyed, "codex")).toMatchObject({ status: "ok", detail: "0.153.4, OPENAI_API_KEY set" });
    // runners.claude.auth: login ignores the key (and the directory is logged out); api_key needs only the key.
    writeConfigFile(paths, { runners: { claude: { command: FAKE_CLAUDE, auth: "login" }, codex: { command: FAKE_CODEX } } });
    expect(byName(await runHealth(paths, { ...OFFLINE, deep: false }), "claude")).toMatchObject({ status: "fail", detail: "2.1.270, not logged in", hint: expect.stringContaining("runners.claude.auth is login"), data: { api_key: false, auth: "login" } });
    writeConfigFile(paths, { runners: { claude: { command: FAKE_CLAUDE, auth: "api_key" }, codex: { command: FAKE_CODEX } } });
    expect(byName(await runHealth(paths, { ...OFFLINE, deep: false }), "claude")).toMatchObject({ status: "ok", detail: "2.1.270, ANTHROPIC_API_KEY set", data: { auth: "api_key" } });
    writeEnv(paths, { SKILLHOOK_ADMIN_TOKEN: "t", SKILLHOOK_SECRET_BETA: "b", SKILLHOOK_SECRET_ALPHA: "a", SKILLHOOK_SECRET_CODY: "c", SKILLHOOK_SECRET_SHELLY: "s" });
    expect(byName(await runHealth(paths, { ...OFFLINE, deep: false }), "claude")).toMatchObject({ status: "fail", detail: expect.stringContaining("runners.claude.auth is api_key"), hint: expect.stringContaining("skillhook secret set ANTHROPIC_API_KEY") });
    writeConfigFile(paths, { runners: { claude: { command: FAKE_CLAUDE }, codex: { command: FAKE_CODEX } } });
    // doctor is the quick flavour, printed flat.
    const doctor = await runDoctor(paths, { env: NO_NET });
    expect(doctor.deep).toBe(false);
    expect(doctor.checks.map((c) => c.name)).toEqual(expect.arrayContaining(["node", "config", "version", "secrets", "admin token", "skills", "projects", "skill beta", "claude", "codex", "server"]));
    expect(formatDoctor(doctor)).toMatch(/\d+ ok, \d+ warnings, \d+ failures$/m);
    expect(formatUptime(59)).toBe("0m 59s");
    expect(formatUptime(3725)).toBe("1h 2m");
    expect(formatUptime(90_000)).toBe("1d 1h");
  });

  it("reports a missing home and a broken config without probing anything", async () => {
    const paths = tempHome("skillhook-health-");
    const missing = await runHealth(path.join(paths.home, "nope") === paths.home ? paths : { ...paths, home: path.join(paths.home, "nope"), configFile: path.join(paths.home, "nope", "skillhook.json"), envFile: path.join(paths.home, "nope", ".env"), skillsDir: path.join(paths.home, "nope", "skills"), jobsDir: path.join(paths.home, "nope", "jobs") }, { ...OFFLINE, deep: true });
    expect(byName(missing, "home")).toMatchObject({ status: "fail", hint: "run: skillhook init" });
    expect(missing.checks.some((c) => c.group === "runners" || c.group === "tools")).toBe(false);
    writeFileSync(paths.configFile, "{ not json");
    const broken = await runHealth(paths, { ...OFFLINE, deep: true });
    expect(byName(broken, "config")?.status).toBe("fail");
    expect(broken.ok).toBe(false);
  });
});

describe("cloud link check", () => {
  it("is skipped until the machine is paired, fails on a missing token and names what the server reports", async () => {
    const paths = home();
    const skipped = await runHealth(paths, { ...OFFLINE, deep: false });
    expect(byName(skipped, "cloud link")).toMatchObject({ group: "skillhook", status: "skip", hint: expect.stringContaining("skillhook cloud connect") });
    writeConfigFile(paths, { runners: { claude: { command: FAKE_CLAUDE }, codex: { command: FAKE_CODEX } }, cloud: { enabled: true, url: "https://cloud.example", machine_id: "m_1" } });
    const noToken = await runHealth(paths, { ...OFFLINE, deep: false });
    expect(byName(noToken, "cloud link")).toMatchObject({ status: "fail", detail: expect.stringContaining("SKILLHOOK_CLOUD_TOKEN") });
    writeEnv(paths, { SKILLHOOK_ADMIN_TOKEN: "t", SKILLHOOK_SECRET_BETA: "b", SKILLHOOK_SECRET_ALPHA: "a", SKILLHOOK_SECRET_CODY: "c", SKILLHOOK_SECRET_SHELLY: "s", SKILLHOOK_CLOUD_TOKEN: "placeholder-cloud-token" });
    const noServer = await runHealth(paths, { ...OFFLINE, deep: false });
    expect(byName(noServer, "cloud link")).toMatchObject({ status: "warn", detail: expect.stringContaining("no running server") });
    const live = { started_at: new Date().toISOString(), queue: { running: 0, queued: 0 } };
    const view = { state: "connected" as const, mode: "observe" as const, outbox_depth: 0, dropped_total: 0, watched_jobs: 0, enabled: true, url: "https://cloud.example", machine_id: "m_1", last_sync_at: "2026-09-28T12:00:00.000Z", last_error: null, connected_since: "2026-09-28T11:00:00.000Z", syncs: 12, ingress_urls: {}, events_seq: 40 };
    const connected = await runHealth(paths, { ...OFFLINE, deep: false, live: () => live, cloud: () => view });
    expect(byName(connected, "cloud link")).toMatchObject({ status: "ok", detail: expect.stringContaining("connected · https://cloud.example · machine m_1") });
    const revoked = await runHealth(paths, { ...OFFLINE, deep: false, live: () => live, cloud: () => ({ ...view, state: "disconnected", reason: "token_revoked", last_error: "token revoked" }) });
    expect(byName(revoked, "cloud link")).toMatchObject({ status: "fail", hint: "token revoked" });
    const killed = await runHealth(paths, { ...OFFLINE, env: { ...NO_NET, SKILLHOOK_NO_CLOUD: "1" }, deep: false });
    expect(byName(killed, "cloud link")).toMatchObject({ status: "skip", detail: expect.stringContaining("SKILLHOOK_NO_CLOUD") });
  });
});

describe("claude.config_dir", () => {
  it("ignores Claude profiles a shell or Codex runner never uses", async () => {
    const paths = home();
    for (const runner of ["shell", "codex"]) {
      writeSkill(paths, `${runner}-profile`, `description: unused profile\nskillhook:\n  runner: ${runner}\n  shell:\n    command: [node, --version]\n  claude:\n    config_dir: ${path.join(paths.home, `${runner}-missing`)}`);
    }
    const report = await runHealth(paths, OFFLINE);
    expect(report.checks.filter((c) => c.name.endsWith("-missing"))).toEqual([]);
    expect(byName(report, "skill shell-profile")?.data).not.toHaveProperty("claude_config_dir");
    expect(byName(report, "skill codex-profile")?.data).not.toHaveProperty("claude_config_dir");
  });

  it("uses named account profiles instead of overridden skill profiles", async () => {
    const paths = home();
    writeConfigFile(paths, { runners: { claude: { command: FAKE_CLAUDE }, codex: { command: FAKE_CODEX } }, accounts: { work: { runner: "claude" } }, defaults: { accounts: { claude: "work" } } });
    mkdirSync(path.join(paths.home, "accounts", "work"), { recursive: true });
    for (const [name, account] of [["explicit", "  account: work\n"], ["default", ""]]) {
      writeSkill(paths, name!, `description: named profile\nskillhook:\n${account}  claude:\n    config_dir: ${path.join(paths.home, `${name}-missing`)}`);
    }
    const report = await runHealth(paths, OFFLINE);
    expect(byName(report, "account work")).toMatchObject({ status: "ok" });
    expect(report.checks.filter((c) => c.name.endsWith("-missing"))).toEqual([]);
    expect(byName(report, "skill explicit")?.data).not.toHaveProperty("claude_config_dir");
    expect(byName(report, "skill default")?.data).not.toHaveProperty("claude_config_dir");
    expect(byName(report, "claude")).toBeUndefined();
    const deep = await runHealth(paths, { ...OFFLINE, deep: true });
    expect(deep.checks.some((c) => c.name.startsWith("claude mcp"))).toBe(false);
    expect(deep.checks.some((c) => c.name.startsWith("account work mcp"))).toBe(true);
  });

  it("checks the login of every Claude Code configuration directory a skill names, with the account and its skills", async () => {
    const paths = home();
    const acme = path.join(paths.home, "claude-acme");
    const gone = path.join(paths.home, "claude-gone");
    mkdirSync(acme, { recursive: true });
    mkdirSync(gone, { recursive: true });
    writeFileSync(path.join(acme, "account"), "ops@acme.example\n");
    writeFileSync(path.join(gone, "logged-out"), "");
    writeSkill(paths, "acme-one", `description: a1\nskillhook:\n  claude:\n    config_dir: ${acme}`);
    writeSkill(paths, "acme-two", `description: a2\nskillhook:\n  claude:\n    config_dir: ${acme}`);
    writeSkill(paths, "gone", `description: g\nskillhook:\n  claude:\n    config_dir: ${gone}`);
    writeSkill(paths, "missing", `description: m\nskillhook:\n  claude:\n    config_dir: ${path.join(paths.home, "nowhere")}`);
    const report = await runHealth(paths, OFFLINE);
    const ok = report.checks.find((c) => c.name.startsWith("claude ") && c.name.endsWith("claude-acme"));
    expect(ok).toMatchObject({ group: "runners", status: "ok", detail: "logged in (claude.ai) as ops@acme.example (2 skill(s): acme-one, acme-two)", data: { config_dir: acme, account: "ops@acme.example" } });
    expect(report.checks.find((c) => c.name.endsWith("claude-gone"))).toMatchObject({ status: "fail", hint: `run: CLAUDE_CONFIG_DIR=${gone} claude login` });
    expect(report.checks.find((c) => c.name.endsWith("nowhere"))).toMatchObject({ status: "fail", detail: expect.stringContaining("does not exist") });
    expect(byName(report, "skill acme-one")?.data).toMatchObject({ claude_config_dir: acme });
    expect(byName(report, "claude")?.status).toBe("ok"); // the default login is a row of its own
  });

  it("fails a directory whose stored token Claude Code refuses although `auth status` says logged in", async () => {
    const paths = home();
    const stale = path.join(paths.home, "claude-stale");
    mkdirSync(stale, { recursive: true });
    writeFileSync(path.join(stale, "token-refused"), "");
    writeSkill(paths, "stale", `description: s\nskillhook:\n  claude:\n    config_dir: ${stale}`);
    const report = await runHealth(paths, OFFLINE);
    expect(report.checks.find((c) => c.name.endsWith("claude-stale"))).toMatchObject({ status: "fail", detail: `${CLAUDE_TOKEN_REFUSED} (1 skill(s): stale)`, hint: `run: CLAUDE_CONFIG_DIR=${stale} claude login`, data: { expired: true } });
  });
});

describe("claude login", () => {
  it("fails the claude row when the job environment's login is refused", async () => {
    const paths = home();
    const stale = path.join(paths.home, "claude-stale");
    mkdirSync(stale, { recursive: true });
    writeFileSync(path.join(stale, "token-refused"), "");
    const report = await runHealth(paths, { ...OFFLINE, env: { ...NO_NET, CLAUDE_CONFIG_DIR: stale } });
    expect(byName(report, "claude")).toMatchObject({ status: "fail", detail: expect.stringContaining(CLAUDE_TOKEN_REFUSED), hint: expect.stringContaining("claude login"), data: { expired: true } });
  });
});

describe("claude fallbacks", () => {
  let n = 0;
  const job = (fields: Partial<JobRecord>): JobRecord => ({ id: `j${++n}`, skill: "triage", status: "succeeded", trigger: "webhook", runner: "claude", created_at: new Date(Date.UTC(2026, 9, 23, 0, n)).toISOString(), ...fields }) as JobRecord;
  const refused = { runner: "claude" as const, started_at: "", finished_at: "", status: "failed" as const, error: "Failed to authenticate. API Error: 401 OAuth access token has expired.", failure: { kind: "auth" as const, retryable: false, message: "401" } };

  it("tells a fallback over a failed login from other fallbacks", () => {
    expect(claudeLoginFallback(job({ runner: "codex", runner_requested: "claude", attempts: [refused] }))).toBe(true);
    expect(claudeLoginFallback(job({ runner: "codex", runner_requested: "claude", runner_reason: `fallback: claude ${CLAUDE_TOKEN_REFUSED}` }))).toBe(true);
    expect(claudeLoginFallback(job({ runner: "codex", runner_requested: "claude", attempts: [{ ...refused, failure: { kind: "usage_limit", retryable: false, message: "limit" } }], runner_reason: "fallback: claude failed (usage_limit)" }))).toBe(false);
    expect(claudeLoginFallback(job({ runner: "claude", runner_requested: "claude", attempts: [refused] }))).toBe(false); // another account took over
    expect(claudeLoginFallback(job({ runner: "codex" }))).toBe(false);
  });

  it("fails while the newest fallback is newer than claude's newest success, and clears once claude runs again", () => {
    expect(claudeFallbackCheck([job({ runner: "claude" })])).toMatchObject({ status: "ok", data: { count: 0 } });
    const older = job({ runner: "claude", status: "succeeded" });
    const first = job({ skill: "sentry", runner: "codex", runner_requested: "claude", attempts: [refused] });
    const second = job({ skill: "support", runner: "codex", runner_requested: "claude", runner_reason: `fallback: claude ${CLAUDE_TOKEN_REFUSED}` });
    const failing = claudeFallbackCheck([second, first, older]);
    expect(failing).toMatchObject({ status: "fail", hint: expect.stringContaining("claude login"), data: { count: 2, latest_job: second.id, runners: "codex", skills: ["support", "sentry"], last_claude_success: null } });
    expect(failing.detail).toContain("2 job(s) in the last 24 h ran on codex instead of claude because its login failed (support, sentry)");
    // Jobs of one second list in no particular order: the record says which came last.
    expect(claudeFallbackCheck([first, older, second])).toMatchObject({ status: "fail", data: { latest_job: second.id } });
    const recovered = job({ runner: "claude", status: "succeeded" });
    expect(claudeFallbackCheck([recovered, second, first, older])).toMatchObject({ status: "ok", data: { count: 2, last_claude_success: recovered.id } });
  });

  it("is a row of the report, read from the job store", async () => {
    const paths = home();
    const store = new JobStore(paths.jobsDir, { maxJobs: 100, dedupeWindowSeconds: 60 });
    const event: WebhookEvent = { id: "", skill: "beta", trigger: "webhook", received_at: new Date().toISOString(), method: "POST", path: "/hooks/beta", query: {}, headers: {}, source_ip: "1.1.1.1", content_type: "application/json", content_length: 2, body_kind: "json", payload: {} };
    const fell = store.create({ skill: "beta", trigger: "webhook", runner: "claude", source: { ip: "", method: "POST", path: "", content_type: null }, event });
    store.update(fell.id, { status: "succeeded", runner: "codex", runner_requested: "claude", runner_reason: "fallback: claude failed (auth)", attempts: [refused] });
    expect(byName(await runHealth(paths, OFFLINE), "claude fallbacks")).toMatchObject({ group: "runners", status: "fail", data: { latest_job: fell.id } });
  });
});

describe("runHealth: accounts", () => {
  it("lists each account's own MCP servers in deep mode, with the fix run as the account", async () => {
    const paths = home();
    writeConfigFile(paths, { runners: { claude: { command: FAKE_CLAUDE }, codex: { command: FAKE_CODEX } }, accounts: { work: { runner: "claude" }, pro: { runner: "codex" }, off: { runner: "claude", disabled: true } } });
    for (const name of ["work", "pro", "off"]) mkdirSync(path.join(paths.home, "accounts", name), { recursive: true });
    const report = await runHealth(paths, { ...OFFLINE, deep: true });
    expect(byName(report, "account work mcp claude.ai Gmail")).toMatchObject({ group: "tools", status: "ok", detail: "https://mcp-proxy.example/gmail (claudeai-proxy): connected, 5 tool(s)", data: { account: "work", source: "connector", tools: 5 } });
    expect(byName(report, "account work mcp sentry")).toMatchObject({ status: "warn", hint: "skillhook accounts exec work -- claude   then /mcp and authenticate sentry" });
    expect(byName(report, "account work mcp slack")).toMatchObject({ status: "warn", detail: "npx mcp-remote https://slack.example/mcp (stdio): Connection closed", hint: "skillhook accounts exec work -- claude mcp get slack" });
    expect(byName(report, "account pro mcp linear")).toMatchObject({ status: "warn", hint: "skillhook accounts exec pro -- codex mcp login linear" });
    expect(byName(report, "account pro mcp codex_app")).toMatchObject({ status: "skip" });
    expect(report.checks.some((c) => c.name.startsWith("account off mcp"))).toBe(false);
    // Not without deep: those probes connect to every server.
    expect((await runHealth(paths, { ...OFFLINE, deep: false })).checks.some((c) => c.name.startsWith("account work mcp"))).toBe(false);
  });
});

describe("HealthCache", () => {
  it("reuses a report within the TTL, shares one run between concurrent callers and emits health.changed on changes", async () => {
    const paths = home();
    const events = new Events(silentLogger);
    const seen: { report: HealthReport; changed: { name: string; from: string | null; to: string }[] }[] = [];
    events.on("health.changed", (event) => seen.push(event.data));
    let ttl = 60_000;
    const cache = new HealthCache(paths, { ttlMs: () => ttl, options: () => ({ ...OFFLINE }), events });
    expect(cache.last()).toBeUndefined();
    const [a, b] = await Promise.all([cache.get({ deep: false }), cache.get({ deep: false })]);
    expect(a.report).toBe(b.report);
    expect(a.cached).toBe(false);
    expect(b.cached).toBe(false);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.changed.find((c) => c.name === "claude")).toEqual({ name: "claude", from: null, to: "ok" });
    const c = await cache.get({ deep: false });
    expect(c).toEqual({ report: a.report, cached: true });
    expect(cache.last()).toBe(a.report);
    // The same checks again: no event.
    const d = await cache.get({ deep: false, refresh: true });
    expect(d.cached).toBe(false);
    expect(d.report).not.toBe(a.report);
    expect(seen).toHaveLength(1);
    // A different flavour is its own entry.
    const deep = await cache.get({ deep: true });
    expect(deep.report.deep).toBe(true);
    expect(seen).toHaveLength(2);
    expect(seen[1]?.changed.some((c) => c.name === "claude mcp stitch")).toBe(true);
    // Something changes (Claude logs out): the next refresh says which checks moved.
    const claudeDir = path.join(paths.home, "claude-config");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(path.join(claudeDir, "logged-out"), "");
    writeEnv(paths, { SKILLHOOK_ADMIN_TOKEN: "t", SKILLHOOK_SECRET_BETA: "b", SKILLHOOK_SECRET_ALPHA: "a", SKILLHOOK_SECRET_CODY: "c", SKILLHOOK_SECRET_SHELLY: "s", CLAUDE_CONFIG_DIR: claudeDir });
    ttl = 0;
    const e = await cache.get({ deep: false });
    expect(e.cached).toBe(false);
    expect(seen).toHaveLength(3);
    expect(seen[2]?.changed).toEqual([{ name: "claude", from: "ok", to: "fail" }]);
    expect(diffHealth(a.report, e.report)).toEqual([{ name: "claude", from: "ok", to: "fail" }]);
  });
});

describe("excuseTunnel", () => {
  it("drops the Tailscale warning only when a hosted URL receives webhooks", () => {
    const row = () => ({ name: "tailscale", status: "warn" as const, detail: "tailscale CLI not found", hint: "install it", group: "exposure" as const });
    const without = [row()];
    excuseTunnel(without, 0);
    expect(without[0]).toEqual(row());
    const hosted = [row()];
    excuseTunnel(hosted, 2);
    expect(hosted[0]).toMatchObject({ status: "skip", detail: expect.stringContaining("2 hosted URLs") });
    expect(hosted[0]).not.toHaveProperty("hint");
  });
});
