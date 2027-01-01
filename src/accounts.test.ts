import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import * as probes from "./account-probe.js";
import { describe, expect, it, vi } from "vitest";
import { AccountStateStore, billingInterval, defaultAccountSecretEnv, getAccount, isLimited, orderPool, parseLimitReset, peakUsage, poolFor, prepareAccountDir, resolveAccount, runnerOfAccounts, stateAfterRun, usageFromRun, windowUsed, withAccountEnv } from "./accounts.js";
import { createResumeJob } from "./answer.js";
import { getRunner } from "./runners/index.js";
import { AccountWatch } from "./account-watch.js";
import { ConfigSchema, loadConfig as load } from "./config.js";
import { Events } from "./events.js";
import { JobStore } from "./jobs.js";
import { silentLogger } from "./logger.js";
import { createManualJob } from "./manual.js";
import { fallbackPolicy, JobQueue } from "./queue.js";
import { ReadinessCache } from "./readiness.js";
import { SkillRegistry } from "./registry.js";
import { resolveRunSettings, prepareRun } from "./run.js";
import { baseRunEnv, buildRunEnv, mergedPath } from "./runners/env.js";
import { loadSkills } from "./skills.js";
import { FAKE_CLAUDE, FAKE_CODEX, tempHome, writeConfigFile, writeEnv, writeSkill } from "./test-support/helpers.js";

const SKILL = { config: {} } as never;

describe("accounts: configuration and environment", () => {
  it("resolves names to directories, secrets and the machine's own login", () => {
    const home = "/tmp/sh-home";
    expect(resolveAccount("work", { runner: "claude", kind: "login", disabled: false }, home)).toMatchObject({ name: "work", runner: "claude", kind: "login", dir: "/tmp/sh-home/accounts/work", defaultDir: false, managed: true });
    expect(resolveAccount("own", { runner: "claude", kind: "login", dir: "~/.claude", disabled: false }, home)).toMatchObject({ dir: path.join(homedir(), ".claude"), defaultDir: true, managed: false });
    expect(resolveAccount("ci", { runner: "claude", kind: "token", disabled: false }, home)).toMatchObject({ kind: "token", secretEnv: "SKILLHOOK_ACCOUNT_CI_TOKEN" });
    expect(defaultAccountSecretEnv("open-ai", "api_key")).toBe("SKILLHOOK_ACCOUNT_OPEN_AI_API_KEY");
    expect(ConfigSchema.safeParse({ accounts: { x: { runner: "codex", kind: "token" } } }).success).toBe(false);
    expect(ConfigSchema.safeParse({ accounts: { "Bad Name": { runner: "claude" } } }).success).toBe(false);
    expect(ConfigSchema.safeParse({ accounts: { a: { runner: "claude" } }, defaults: { accounts: { claude: ["a", "b"] } } }).success).toBe(true);
  });

  it("points a run at the account and removes every other way to authenticate", () => {
    const env = { PATH: "/bin", ANTHROPIC_API_KEY: "sk-ant", ANTHROPIC_AUTH_TOKEN: "t", CLAUDE_CODE_OAUTH_TOKEN: "o", CLAUDE_CONFIG_DIR: "/elsewhere", OPENAI_API_KEY: "sk-oai", CODEX_API_KEY: "c", CODEX_HOME: "/codex-elsewhere" };
    const home = "/tmp/sh-home";
    const login = withAccountEnv(env, resolveAccount("work", { runner: "claude", kind: "login", disabled: false }, home), {});
    expect(login).toEqual({ PATH: "/bin", CLAUDE_CONFIG_DIR: "/tmp/sh-home/accounts/work", OPENAI_API_KEY: "sk-oai", CODEX_API_KEY: "c", CODEX_HOME: "/codex-elsewhere" });
    // ~/.claude is the default: no variable at all (a non-default CLAUDE_CONFIG_DIR changes Claude Code's keychain entry on macOS).
    const own = withAccountEnv(env, resolveAccount("own", { runner: "claude", kind: "login", dir: "~/.claude", disabled: false }, home), {});
    expect(own.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(own.ANTHROPIC_API_KEY).toBeUndefined();
    const token = withAccountEnv(env, resolveAccount("ci", { runner: "claude", kind: "token", disabled: false }, home), { SKILLHOOK_ACCOUNT_CI_TOKEN: "sk-ant-oat01-abc" });
    expect(token).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-abc", CLAUDE_CONFIG_DIR: "/tmp/sh-home/accounts/ci" });
    expect(token.ANTHROPIC_API_KEY).toBeUndefined();
    const key = withAccountEnv(env, resolveAccount("api", { runner: "claude", kind: "api_key", secret_env: "ACME_KEY", disabled: false }, home), { ACME_KEY: "sk-acme" });
    expect(key).toMatchObject({ ANTHROPIC_API_KEY: "sk-acme" });
    expect(key.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    const codex = withAccountEnv(env, resolveAccount("pro", { runner: "codex", kind: "login", disabled: false }, home), {});
    expect(codex).toMatchObject({ CODEX_HOME: "/tmp/sh-home/accounts/pro", ANTHROPIC_API_KEY: "sk-ant" });
    expect(codex.OPENAI_API_KEY).toBeUndefined();
    expect(codex.CODEX_API_KEY).toBeUndefined();
  });

  it("never forwards an account's token to a run except through the account, even when a skill lists it", () => {
    const skill = { name: "s", dir: "/tmp", config: { env: ["SKILLHOOK_ACCOUNT_CI_TOKEN"] } } as never;
    const secrets = { SKILLHOOK_ACCOUNT_CI_TOKEN: "sk-ant-oat01-secret" };
    const env = buildRunEnv({ secrets, fileSecrets: secrets, skill, config: ConfigSchema.parse({ env_passthrough: ["SKILLHOOK_ACCOUNT_CI_TOKEN"] }), jobVars: {}, processEnv: { PATH: "/bin" } });
    expect(env.SKILLHOOK_ACCOUNT_CI_TOKEN).toBeUndefined();
  });

  it("finds the pool of a run: explicit, the skill's own (for its runner), else the runner's default", () => {
    const config = ConfigSchema.parse({ accounts: { a: { runner: "claude" }, b: { runner: "claude" }, x: { runner: "codex" } }, defaults: { accounts: { claude: ["b"], codex: "x" } } });
    const own = { config: { account: ["a", "b"] } } as never;
    expect(poolFor(own, config, "claude")).toEqual(["a", "b"]);
    expect(poolFor(own, config, "claude", "b")).toEqual(["b"]);
    // A fallback to codex does not inherit the claude accounts.
    expect(poolFor(own, config, "codex")).toEqual(["x"]);
    expect(poolFor(SKILL, config, "claude")).toEqual(["b"]);
    expect(poolFor({ config: { account: "a" } } as never, config, "shell")).toEqual(["a"]);
    expect(poolFor(SKILL, config, "shell")).toEqual([]);
    expect(runnerOfAccounts(config, ["x"])).toBe("codex");
    const skill = { name: "s", dir: "/tmp", config: { account: "x" } } as never;
    expect(resolveRunSettings(skill, config).runner).toBe("codex");
    expect(resolveRunSettings({ name: "s", dir: "/tmp", config: {} } as never, config, { account: "x" }).runner).toBe("codex");
  });

  it("orders a pool: limited accounts last; balanced prefers the most usage left, then the least recently used", () => {
    const now = Date.parse("2026-10-23T12:00:00Z");
    const states = {
      a: { usage: { fetched_at: "", windows: [{ id: "five_hour", label: "5h", used_percent: 80 }] }, last_used_at: "2026-10-23T11:00:00Z" },
      b: { usage: { fetched_at: "", windows: [{ id: "five_hour", label: "5h", used_percent: 10 }] }, last_used_at: "2026-10-23T11:59:00Z" },
      c: { limited_until: "2026-10-23T14:00:00Z" },
      d: { last_used_at: "2026-10-23T09:00:00Z" },
    };
    expect(orderPool(["c", "a", "b", "d"], states, "ordered", { now })).toEqual(["a", "b", "d", "c"]);
    expect(orderPool(["c", "a", "b", "d"], states, "balanced", { now })).toEqual(["d", "b", "a", "c"]);
    expect(isLimited(states.c, now)).toBe(true);
    expect(isLimited(states.c, Date.parse("2026-10-23T15:00:00Z"))).toBe(false);
  });

  it("balanced is a round robin by when each account was last picked, and spreads concurrent jobs", () => {
    const now = Date.parse("2026-10-23T12:00:00Z");
    const names = ["a", "b", "c"];
    const states: Record<string, { last_picked_at?: string; last_used_at?: string }> = {};
    const picks: string[] = [];
    for (let i = 0; i < 6; i++) {
      const first = orderPool(names, states, "balanced", { now })[0] as string;
      picks.push(first);
      states[first] = { last_picked_at: new Date(now + i * 1000).toISOString() };
    }
    expect(picks).toEqual(["a", "b", "c", "a", "b", "c"]);
    // `last_picked_at` (set when a job is handed out) wins over `last_used_at` (set when a run ends).
    expect(orderPool(["a", "b"], { a: { last_used_at: "2026-10-23T09:00:00Z", last_picked_at: "2026-10-23T11:00:00Z" }, b: { last_used_at: "2026-10-23T10:00:00Z" } }, "balanced", { now })).toEqual(["b", "a"]);
    // An account already running a job goes behind idle ones, even if it was picked longest ago.
    expect(orderPool(["a", "b", "c"], { a: { last_picked_at: "2026-10-23T08:00:00Z" }, b: { last_picked_at: "2026-10-23T11:00:00Z" }, c: { last_picked_at: "2026-10-23T10:00:00Z" } }, "balanced", { now, inFlight: { a: 1 } })).toEqual(["c", "b", "a"]);
  });

  it("puts accounts about to hit a limit behind those with usage left, and forgets windows that have reset", () => {
    const now = Date.parse("2026-10-23T12:00:00Z");
    const usage = (used_percent: number, resets_at?: string, id = "five_hour") => ({ usage: { fetched_at: "2026-10-23T11:00:00Z", windows: [{ id, label: id, used_percent, ...(resets_at ? { resets_at } : {}) }] } });
    const states = {
      full5h: { ...usage(95, "2026-10-23T13:00:00Z"), last_picked_at: "2026-10-23T01:00:00Z" },
      fullWeek: { ...usage(92, "2026-10-27T00:00:00Z", "seven_day"), last_picked_at: "2026-10-23T02:00:00Z" },
      reset: { ...usage(99, "2026-10-23T11:30:00Z"), last_picked_at: "2026-10-23T11:00:00Z" },
      half: { ...usage(60), last_picked_at: "2026-10-23T03:00:00Z" },
      fresh: { last_picked_at: "2026-10-23T11:50:00Z" },
      limited: { limited_until: "2026-10-23T14:00:00Z" },
    };
    // Usage left first (less used band first, then least recently picked), then the near-full ones (most left first), then limited.
    expect(orderPool(Object.keys(states), states, "balanced", { now, avoidPercent: 90 })).toEqual(["reset", "fresh", "half", "fullWeek", "full5h", "limited"]);
    // Near a limit, `balanced` spreads too: the account running nothing goes before the one with more left that already runs jobs.
    expect(orderPool(["fullWeek", "full5h", "half"], states, "balanced", { now, avoidPercent: 90, inFlight: { fullWeek: 2, half: 1 } })).toEqual(["half", "full5h", "fullWeek"]);
    expect(orderPool(["fullWeek", "full5h"], states, "ordered", { now, avoidPercent: 90, inFlight: { fullWeek: 2 } })).toEqual(["fullWeek", "full5h"]);
    // `ordered` keeps the listed order among accounts with usage left, but still moves near-full ones back.
    expect(orderPool(Object.keys(states), states, "ordered", { now, avoidPercent: 90 })).toEqual(["reset", "half", "fresh", "fullWeek", "full5h", "limited"]);
    // Without a threshold only an actual limit moves an account back.
    expect(orderPool(["full5h", "limited", "half"], states, "ordered", { now })).toEqual(["full5h", "half", "limited"]);
    expect(peakUsage(states.reset, now)).toBe(0);
    expect(peakUsage(states.full5h, now)).toBe(95);
    expect(peakUsage(states.full5h, Date.parse("2026-10-23T13:00:00Z"))).toBe(0);
    // A window with no reset time is empty once its length has gone by since it was read.
    expect(windowUsed({ id: "primary", label: "5h", used_percent: 70, window_minutes: 300 }, "2026-10-23T06:00:00Z", now)).toBe(0);
    expect(windowUsed({ id: "primary", label: "5h", used_percent: 70, window_minutes: 300 }, "2026-10-23T08:00:00Z", now)).toBe(70);
    expect(peakUsage({}, now)).toBeUndefined();
  });

  it("reads when a usage limit ends from what the CLIs print", () => {
    const now = new Date("2026-10-23T12:00:00Z");
    expect(parseLimitReset("Claude AI usage limit reached|1792771200", now)).toBe("2026-10-23T16:00:00.000Z");
    expect(parseLimitReset("You've hit your session limit · resets 6pm (UTC)", now)).toBe("2026-10-23T18:00:00.000Z");
    expect(parseLimitReset("You've hit your session limit · resets 6pm (America/New_York)", now)).toBe("2026-10-23T22:00:00.000Z");
    expect(parseLimitReset("You've hit your usage limit. Your limit will reset at 3pm (UTC).", now)).toBe("2026-10-23T15:00:00.000Z");
    expect(parseLimitReset("Your limit will reset at 9am (UTC).", now)).toBe("2026-10-24T09:00:00.000Z");
    expect(parseLimitReset("You've hit your usage limit. Try again in 2 days 3 hours.", now)).toBe("2026-10-25T15:00:00.000Z");
    expect(parseLimitReset("Rate limit reached. Try again in 20s.", now)).toBe("2026-10-23T12:00:20.000Z");
    expect(parseLimitReset("something else", now)).toBeUndefined();
    expect(parseLimitReset(`${"try again in ".repeat(500)}x`, now)).toBeUndefined();
  });

  it("turns a run's end into the account's state", () => {
    const at = "2026-10-23T12:00:00.000Z";
    expect(stateAfterRun({ jobId: "j1", ok: true, at, cooldownMinutes: 60 })).toEqual({ last_used_at: at, last_job: "j1", last_success_at: at, limited_until: undefined, limited_reason: undefined });
    expect(stateAfterRun({ jobId: "j2", ok: false, failure: { kind: "usage_limit", message: "You've hit your usage limit" }, at, cooldownMinutes: 60 })).toMatchObject({ limited_until: "2026-10-23T13:00:00.000Z", last_failure: { kind: "usage_limit", job: "j2" } });
    // The rejected window's own reset wins over the message and the cooldown.
    expect(stateAfterRun({ jobId: "j3", ok: false, failure: { kind: "usage_limit", message: "resets 6pm (UTC)" }, at, cooldownMinutes: 60, rateLimits: { five_hour: { status: "rejected", resets_at: "2026-10-23T14:30:00.000Z", utilization: 1 } } })).toMatchObject({ limited_until: "2026-10-23T14:30:00.000Z" });
    expect(stateAfterRun({ jobId: "j4", ok: false, failure: { kind: "auth", message: "Failed to authenticate" }, at, cooldownMinutes: 60 })).toMatchObject({ last_failure: { kind: "auth" } });
    expect(stateAfterRun({ jobId: "j5", ok: false, failure: { kind: "crash" }, at, cooldownMinutes: 60 })).toEqual({ last_used_at: at, last_job: "j5" });
    expect(usageFromRun({ usage: { fetched_at: "x", windows: [{ id: "seven_day", label: "weekly", used_percent: 20 }] } }, { five_hour: { utilization: 0.314, resets_at: "2026-10-23T14:00:00Z" } }, at)).toEqual({ usage: { fetched_at: at, windows: [{ id: "seven_day", label: "weekly", used_percent: 20 }, { id: "five_hour", label: "5h", used_percent: 31.4, resets_at: "2026-10-23T14:00:00Z", window_minutes: 300 }] } });
    // Both windows of a rejected run replace what an earlier reading said (a setup-token login has no other source).
    const stale = { usage: { fetched_at: "x", windows: [{ id: "five_hour", label: "5h", used_percent: 99, resets_at: "2026-10-23T08:00:00Z", window_minutes: 300 }, { id: "seven_day", label: "weekly", used_percent: 95, window_minutes: 10_080 }] } };
    const rejected = { five_hour: { utilization: 1, resets_at: "2026-10-23T14:00:00.000Z", status: "rejected" }, seven_day: { utilization: 0.1, resets_at: "2026-10-28T12:00:00.000Z", status: "allowed" } };
    expect(usageFromRun(stale, rejected, at)).toEqual({ usage: { fetched_at: at, windows: [{ id: "five_hour", label: "5h", used_percent: 100, resets_at: "2026-10-23T14:00:00.000Z", window_minutes: 300 }, { id: "seven_day", label: "weekly", used_percent: 10, resets_at: "2026-10-28T12:00:00.000Z", window_minutes: 10_080 }] } });
    expect(stateAfterRun({ jobId: "j6", ok: false, failure: { kind: "usage_limit", message: "You've hit your 5-hour limit" }, at, cooldownMinutes: 60, rateLimits: rejected })).toMatchObject({ limited_until: "2026-10-23T14:00:00.000Z" });
    expect(usageFromRun({}, undefined)).toEqual({});
  });

  it("keeps the state per account in jobs/.accounts.json", () => {
    const paths = tempHome("skillhook-accounts-");
    const store = new AccountStateStore(paths.jobsDir);
    expect(store.get("a")).toEqual({});
    store.update("a", { last_used_at: "t", limited_until: "u" });
    store.update("a", { limited_until: undefined });
    store.update("b", { last_job: "j" });
    expect(store.all()).toEqual({ a: { last_used_at: "t" }, b: { last_job: "j" } });
    store.remove("b");
    expect(Object.keys(store.all())).toEqual(["a"]);
    expect(statSync(store.file).mode & 0o777).toBe(0o600);
    expect(() => store.update("__proto__", {})).toThrow();
  });

  it("makes the account's directory and links the shared settings, never the login", () => {
    const paths = tempHome("skillhook-accounts-");
    const shared = path.join(paths.home, "codex-home");
    mkdirSync(path.join(shared, "skills"), { recursive: true });
    writeFileSync(path.join(shared, "config.toml"), 'model = "gpt-5"\n');
    writeFileSync(path.join(shared, "auth.json"), "{}");
    writeFileSync(path.join(shared, "models_cache.json"), "{}");
    const account = resolveAccount("pro", { runner: "codex", kind: "login", share_from: shared, disabled: false }, paths.home);
    const first = prepareAccountDir(account);
    expect(first.created).toBe(true);
    expect(statSync(account.dir).mode & 0o777).toBe(0o700);
    expect(first.linked.sort()).toEqual(["archived_sessions", "config.toml", "sessions", "skills"]);
    expect(readlinkSync(path.join(account.dir, "config.toml"))).toBe(path.join(shared, "config.toml"));
    expect(existsSync(path.join(account.dir, "auth.json"))).toBe(false);
    expect(existsSync(path.join(account.dir, "models_cache.json"))).toBe(false);
    // Idempotent; a file of the account's own is kept; what the shared home gains is linked next time.
    writeFileSync(path.join(shared, "AGENTS.md"), "hi");
    writeFileSync(path.join(shared, "hooks.json"), "{}");
    writeFileSync(path.join(account.dir, "hooks.json"), "{}");
    const second = prepareAccountDir(account);
    expect(second).toMatchObject({ created: false, linked: ["AGENTS.md"], kept: ["hooks.json"] });
    expect(lstatSync(path.join(account.dir, "hooks.json")).isSymbolicLink()).toBe(false);

    const claudeShared = path.join(paths.home, "claude-home");
    mkdirSync(path.join(claudeShared, "agents"), { recursive: true });
    writeFileSync(path.join(claudeShared, "settings.json"), "{}");
    writeFileSync(path.join(claudeShared, ".credentials.json"), "{}");
    writeFileSync(path.join(claudeShared, ".claude.json"), "{}");
    const claude = resolveAccount("work", { runner: "claude", kind: "login", share_from: claudeShared, disabled: false }, paths.home);
    expect(prepareAccountDir(claude).linked.sort()).toEqual(["agents", "settings.json"]);
    expect(existsSync(path.join(claude.dir, ".credentials.json"))).toBe(false);
    // The machine's own login directory is never made or changed.
    expect(prepareAccountDir(resolveAccount("own", { runner: "claude", kind: "login", dir: "~/.claude", disabled: false }, paths.home))).toMatchObject({ created: false, linked: [] });
  });
});

const ENV = { PATH: mergedPath(process.env.PATH), HOME: process.env.HOME ?? "/" };

function setup(accounts: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const paths = tempHome("skillhook-accounts-queue-");
  writeConfigFile(paths, { runners: { claude: { command: FAKE_CLAUDE }, codex: { command: FAKE_CODEX } }, accounts, ...extra });
  const config = load(paths);
  for (const name of Object.keys(accounts)) {
    const account = getAccount(config, paths.home, name)!;
    if (account.kind === "login") prepareAccountDir(account);
  }
  const store = new JobStore(paths.jobsDir, { maxJobs: 100, dedupeWindowSeconds: 60 });
  const registry = new SkillRegistry(paths.skillsDir);
  const secrets = () => ({ ...ENV, ...Object.fromEntries(Object.entries(readEnv(paths.envFile))) });
  const readiness = new ReadinessCache({ config: () => config, env: () => baseRunEnv({ secrets: secrets(), processEnv: ENV }), secrets, ttlMs: () => 0 });
  const events = new Events(silentLogger);
  const accountWatch: AccountWatch = new AccountWatch({ config, paths, events, logger: silentLogger, readiness, registry, store, secrets, baseEnv: () => ENV, demand: () => queue.accountDemand() });
  const queue = new JobQueue({ store, config, registry, secrets, fileSecrets: secrets, logger: silentLogger, readiness, processEnv: ENV, events, accountWatch });
  return { paths, config, store, registry, queue, events, readiness, secrets, accountWatch, dir: (name: string) => getAccount(config, paths.home, name)!.dir };
}

function readEnv(file: string): Record<string, string> {
  if (!existsSync(file)) return {};
  return Object.fromEntries(
    readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
}

describe("accounts: session affinity", () => {
  it.each((["claude", "codex"] as const).flatMap((runner) => ["named", "legacy"].map((kind) => ({ runner, kind }))))("resumes a $kind $runner session in its original profile after the ordered pool changes", async ({ runner, kind }) => {
    const { paths, config, store, registry, queue, dir } = setup({ a: { runner }, b: { runner } }, { defaults: { accounts: { [runner]: ["a", "b"] } } });
    writeSkill(paths, "pooled", "description: Pooled.\nskillhook:\n  env: [FAKE_CLAUDE_RECORD, FAKE_CODEX_RECORD]\n  auth: {type: none}");
    const skill = registry.get("pooled")!;
    const record = path.join(paths.home, "resume.json");
    writeEnv(paths, { [runner === "claude" ? "FAKE_CLAUDE_RECORD" : "FAKE_CODEX_RECORD"]: record });
    const first = createManualJob({ config, store }, { skill, payload: { event: "original" }, trigger: "cli", overrides: { runner } });
    const original = store.update(first.id, { status: "succeeded", cwd: skill.dir, session_id: "old-session", ...(kind === "named" ? { account: "b" } : {}), resume_command: getRunner(runner).resumeCommand!("old-session", skill.dir, { [runner === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"]: dir("b") }) });
    if (kind === "legacy") {
      // A disabled alias of the same directory must not shadow its usable registered login.
      config.accounts.a!.dir = dir("b");
      config.accounts.a!.disabled = true;
    }
    const resumed = createResumeJob({ config, store }, { original, skill, answer: { text: "Proceed", at: new Date().toISOString() } });
    if (kind === "named") expect(resumed.account_requested).toBe("b");
    queue.enqueue(resumed);
    expect(await queue.waitFor(resumed.id, 20_000)).toMatchObject({ status: "succeeded", account: "b", result: expect.stringContaining("resumed=old-session") });
    if (runner === "claude") expect(JSON.parse(readFileSync(record, "utf8")).env.CLAUDE_CONFIG_DIR).toBe(dir("b"));
    expect(store.require(first.id)).toEqual(original);
    await queue.shutdown();
  });

  it.each(["expired", "limited", "billing"])("never switches account or runner when the session profile is %s", async (state) => {
    const { paths, config, store, registry, queue, dir } = setup({ a: { runner: "claude" }, b: { runner: "claude" } }, { defaults: { accounts: { claude: ["a", "b"] }, fallback: { runners: ["codex"], on: ["not_ready", "auth", "usage_limit"] } } });
    writeSkill(paths, "pooled", "description: Pooled.\nskillhook:\n  auth: {type: none}");
    const skill = registry.get("pooled")!;
    const first = createManualJob({ config, store }, { skill, payload: {}, trigger: "cli" });
    const original = store.update(first.id, { status: "succeeded", cwd: skill.dir, account: "b", session_id: "old-session" });
    writeFileSync(path.join(dir("b"), state), "");
    const resumed = createResumeJob({ config, store }, { original, skill, answer: { text: "Proceed", at: new Date().toISOString() } });
    queue.enqueue(resumed);
    const done = await queue.waitFor(resumed.id, 20_000);
    expect(done).toMatchObject({ status: "failed", runner: "claude", failure: { kind: state === "billing" ? "billing" : state === "expired" ? "auth" : "usage_limit" } });
    expect(done?.attempts).toBeUndefined();
    expect(done?.account === undefined || done.account === "b").toBe(true);
    // The unused answer waits for a person, and answering again stays with the session and its profile.
    expect(done).toMatchObject({ unused_answer: { text: "Proceed" } });
    expect(done?.answer).toBeUndefined();
    const again = createResumeJob({ config, store }, { original: done!, skill, answer: { text: "Proceed", at: new Date().toISOString() } });
    // Refused before the start: the session it was to continue. Refused by the CLI: the session id that CLI reported (the fake makes a new one).
    expect(done?.session_id === undefined).toBe(state === "expired");
    expect(again).toMatchObject({ account_requested: "b", resume: { session_id: done?.session_id ?? "old-session", runner: "claude" } });
    await queue.shutdown();
  });

  it.each(["unrecognized", "removed"])("fails closed for an %s original session profile, keeping its answer", async (state) => {
    const { paths, config, store, registry, queue } = setup({ a: { runner: "claude" } }, { defaults: { accounts: { claude: ["a"] } } });
    writeSkill(paths, "pooled", "description: Pooled.\nskillhook:\n  auth: {type: none}");
    const skill = registry.get("pooled")!;
    const first = createManualJob({ config, store }, { skill, payload: {}, trigger: "cli" });
    const original = store.update(first.id, { status: "succeeded", cwd: skill.dir, session_id: "old-session", ...(state === "removed" ? { account: "removed" } : { resume_command: "unrecognized shell text; never execute" }) });
    const resumed = createResumeJob({ config, store }, { original, skill, answer: { text: "Proceed", at: new Date().toISOString() } });
    queue.enqueue(resumed);
    expect(await queue.waitFor(resumed.id, 20_000)).toMatchObject({ status: "failed", error: expect.stringContaining("Cannot safely resume"), unused_answer: { text: "Proceed" } });
    expect(store.require(first.id)).toEqual(original);
    await queue.shutdown();
  });
});

describe("accounts: the queue picks, fails over and remembers", () => {
  it("runs as the pool's first usable account, skipping a logged-out one before the run", async () => {
    const { paths, config, store, registry, queue, events, dir } = setup({ a: { runner: "claude" }, b: { runner: "claude" } });
    const updates: { account: string; reason: string }[] = [];
    events.on("account.updated", ({ data }) => updates.push({ account: data.account, reason: data.reason }));
    writeFileSync(path.join(dir("a"), "logged-out"), "");
    const record = path.join(paths.home, "record.json");
    writeSkill(paths, "pooled", `description: Pooled.\nskillhook:\n  account: [a, b]\n  env: [FAKE_CLAUDE_RECORD]\n  auth:\n    type: none`);
    writeEnv(paths, { FAKE_CLAUDE_RECORD: record, ANTHROPIC_API_KEY: "sk-should-not-reach" });
    const job = createManualJob({ config, store }, { skill: registry.get("pooled")!, payload: {}, trigger: "cli" });
    expect(job.runner).toBe("claude");
    queue.enqueue(job);
    const done = await queue.waitFor(job.id, 20_000);
    expect(done).toMatchObject({ status: "succeeded", account: "b" });
    expect(done?.runner_reason).toContain("a: not logged in");
    expect(done?.attempts).toBeUndefined();
    const recorded = JSON.parse(readFileSync(record, "utf8")) as { env: Record<string, string> };
    expect(recorded.env.CLAUDE_CONFIG_DIR).toBe(dir("b"));
    expect(recorded.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(recorded.env.SKILLHOOK_ACCOUNT).toBe("b");
    expect(done?.resume_command).toContain("skillhook accounts exec b -- claude --resume");
    // What the run taught: used, succeeded, and both windows from its rate-limit notice.
    const state = new AccountStateStore(paths.jobsDir).get("b");
    expect(state).toMatchObject({ last_job: job.id, last_success_at: expect.any(String), usage: { windows: [{ id: "five_hour", used_percent: 31 }, { id: "seven_day", used_percent: 17 }] } });
    // ...and says so, so the cloud gets the run's windows without waiting for a usage poll.
    expect(updates).toEqual([{ account: "b", reason: "usage" }]);
    expect(store.list({ account: "b" }).map((j) => j.id)).toEqual([job.id]);
    await queue.shutdown();
  });

  it("holds a lapsed account until reset, tries only eligible alternatives, and reports one incident", async () => {
    const { paths, config, store, registry, queue, events, dir } = setup({ a: { runner: "claude" }, b: { runner: "claude" } }, { account_policy: { strategy: "ordered" } });
    writeSkill(paths, "pooled", "description: Pooled.\nskillhook:\n  account: [a, b]\n  retry: {attempts: 1, on: [billing], backoff_seconds: 0}");
    const run = (account?: string) => {
      const job = createManualJob({ config, store }, { skill: registry.get("pooled")!, payload: {}, trigger: "cli", overrides: { account } });
      queue.enqueue(job);
      return queue.waitFor(job.id, 20_000);
    };
    const reasons: string[] = [];
    events.on("account.updated", ({ data }) => { if (data.account === "a") reasons.push(data.reason); });
    const marker = path.join(dir("a"), "billing");
    writeFileSync(marker, "");
    try {
      expect(await run()).toMatchObject({ status: "succeeded", account: "b", attempts: [{ account: "a", failure: { kind: "billing", retryable: false } }] });
      // The provider would accept a new job and the login is ready. The durable hold still wins.
      rmSync(marker);
      const states = new AccountStateStore(paths.jobsDir);
      expect(states.get("a").last_failure?.kind).toBe("billing");
      const next = await run();
      expect(next).toMatchObject({ status: "succeeded", account: "b" });
      expect(next?.attempts).toBeUndefined();
      expect(await run("a")).toMatchObject({ status: "failed", failure: { kind: "billing", code: "billing_lapsed" } });
      expect(reasons.filter((reason) => reason === "billing_lapsed")).toHaveLength(1);
      states.reset("a");
      expect(await run("a")).toMatchObject({ status: "succeeded", account: "a" });
    } finally {
      await queue.shutdown();
    }
  });

  it("does not repeat a billing refusal on the same account or replay work after tool use", async () => {
    const { paths, config, store, registry, queue, dir } = setup({ a: { runner: "claude" }, b: { runner: "claude" } }, { account_policy: { strategy: "ordered" } });
    writeFileSync(path.join(dir("a"), "billing"), "");
    writeSkill(paths, "pooled", "description: Pooled.\nskillhook:\n  account: [a, b]\n  retry: {attempts: 1, on: [billing], backoff_seconds: 0}");
    try {
      for (const acted of [false, true]) {
        new AccountStateStore(paths.jobsDir).reset("a");
        const job = createManualJob({ config, store }, { skill: registry.get("pooled")!, payload: acted ? "already acting" : {}, trigger: "cli", overrides: acted ? {} : { account: "a" } });
        queue.enqueue(job);
        const done = await queue.waitFor(job.id, 20_000);
        expect(done).toMatchObject({ status: "failed", account: "a", failure: { kind: "billing" } });
        expect(done?.attempts).toBeUndefined();
      }
    } finally {
      await queue.shutdown();
    }
  });

  it("fails over to the next account when a run hits a usage limit, and skips the limited one until it resets", async () => {
    const { paths, config, store, registry, queue, dir } = setup({ a: { runner: "claude" }, b: { runner: "claude" } });
    writeFileSync(path.join(dir("a"), "limited"), "");
    writeSkill(paths, "pooled", `description: Pooled.\nskillhook:\n  account: [a, b]\n  auth:\n    type: none`);
    const first = createManualJob({ config, store }, { skill: registry.get("pooled")!, payload: {}, trigger: "cli" });
    queue.enqueue(first);
    const done = await queue.waitFor(first.id, 20_000);
    expect(done).toMatchObject({ status: "succeeded", account: "b", attempts: [{ runner: "claude", account: "a", status: "failed", failure: { kind: "usage_limit" } }] });
    expect(done?.runner_reason).toBe("account a failed (usage_limit); now b");
    const a = new AccountStateStore(paths.jobsDir).get("a");
    expect(isLimited(a)).toBe(true);
    // From the rejected five_hour window: about two hours from now.
    expect(Date.parse(a.limited_until!) - Date.now()).toBeGreaterThan(7_000_000);
    // The next job does not even try a.
    const second = createManualJob({ config, store }, { skill: registry.get("pooled")!, payload: {}, trigger: "cli" });
    queue.enqueue(second);
    const next = await queue.waitFor(second.id, 20_000);
    expect(next).toMatchObject({ status: "succeeded", account: "b" });
    // A limited account sorts last, so b is tried first and nothing was skipped on the way.
    expect(next?.attempts).toBeUndefined();
    expect(next?.runner_reason).toBeUndefined();
    await queue.shutdown();
  });

  it("spreads jobs over the pool: concurrent jobs get different accounts, later ones rotate, near-full accounts go last", async () => {
    const { paths, config, store, registry, queue } = setup({ a: { runner: "claude" }, b: { runner: "claude" }, c: { runner: "claude" } }, { concurrency: 3 });
    writeSkill(paths, "pooled", `description: Pooled.\nskillhook:\n  account: [a, b, c]\n  concurrency: 3\n  env: [FAKE_CLAUDE_SLEEP_MS]\n  auth:\n    type: none`);
    writeEnv(paths, { FAKE_CLAUDE_SLEEP_MS: "300" });
    const run = async (count: number) => {
      const jobs = Array.from({ length: count }, () => createManualJob({ config, store }, { skill: registry.get("pooled")!, payload: {}, trigger: "cli" }));
      for (const job of jobs) queue.enqueue(job);
      return Promise.all(jobs.map(async (job) => (await queue.waitFor(job.id, 20_000))?.account));
    };
    expect((await run(3)).sort()).toEqual(["a", "b", "c"]);
    // Nobody has picked c since a and b; one job at a time now goes round in pick order.
    const states = new AccountStateStore(paths.jobsDir);
    const order = ["a", "b", "c"].sort((x, y) => Date.parse(states.get(x).last_picked_at!) - Date.parse(states.get(y).last_picked_at!));
    expect(await run(1)).toEqual([order[0]]);
    expect(await run(1)).toEqual([order[1]]);
    // A weekly window at 95% (resetting in days) puts that account behind the others whatever its turn.
    const next = order[2] as string;
    states.update(next, { usage: { fetched_at: new Date().toISOString(), windows: [{ id: "seven_day", label: "weekly", used_percent: 95, resets_at: new Date(Date.now() + 3 * 86_400_000).toISOString() }] } });
    expect(await run(1)).not.toEqual([next]);
    await queue.shutdown();
  });

  it("sees a window fill while a run is still going, so the next job starts elsewhere", async () => {
    // `ordered` always takes a, unless a is known to be near a limit: only the notice of the run still going says so.
    const { paths, config, store, registry, queue, events, dir } = setup({ a: { runner: "claude" }, b: { runner: "claude" } }, { concurrency: 2, account_policy: { strategy: "ordered" } });
    writeFileSync(path.join(dir("a"), "windows.json"), JSON.stringify({ five_hour: 0.93, seven_day: 0.4 }));
    writeSkill(paths, "pooled", `description: Pooled.\nskillhook:\n  account: [a, b]\n  concurrency: 2\n  env: [FAKE_CLAUDE_SLEEP_MS]\n  auth:\n    type: none`);
    writeEnv(paths, { FAKE_CLAUDE_SLEEP_MS: "1500" });
    const updates: string[] = [];
    const noticed = new Promise<void>((resolve) =>
      events.on("account.updated", ({ data }) => {
        updates.push(`${data.account}:${data.reason}`);
        if (data.account === "a") resolve();
      }),
    );
    const first = createManualJob({ config, store }, { skill: registry.get("pooled")!, payload: {}, trigger: "cli" });
    queue.enqueue(first);
    await noticed;
    expect(store.require(first.id)).toMatchObject({ status: "running", account: "a" });
    const states = new AccountStateStore(paths.jobsDir);
    expect(states.get("a").usage?.windows).toEqual([expect.objectContaining({ id: "five_hour", label: "5h", used_percent: 93 }), expect.objectContaining({ id: "seven_day", used_percent: 40 })]);
    const second = createManualJob({ config, store }, { skill: registry.get("pooled")!, payload: {}, trigger: "cli" });
    queue.enqueue(second);
    expect(await queue.waitFor(second.id, 20_000)).toMatchObject({ status: "succeeded", account: "b" });
    expect(await queue.waitFor(first.id, 20_000)).toMatchObject({ status: "succeeded", account: "a" });
    // The run's last notice said the same figures a moment later: one event for a, not two.
    expect(updates.filter((u) => u === "a:usage")).toHaveLength(1);
    await queue.shutdown();
  });

  it("hands a job to the next runner when every account of its own is near a limit (near_limit), 5-hour or weekly", async () => {
    const near = (id: string, label: string) => ({ usage: { fetched_at: new Date().toISOString(), windows: [{ id, label, used_percent: 94, resets_at: new Date(Date.now() + 3_600_000).toISOString() }] } });
    const { paths, config, store, registry, queue } = setup({ a: { runner: "claude" }, b: { runner: "claude" }, pro: { runner: "codex" } }, { defaults: { accounts: { claude: ["a", "b"], codex: "pro" } } });
    writeSkill(paths, "spills", `description: Spills.\nskillhook:\n  fallback: {runners: [{runner: codex, model: gpt-test}], on: [near_limit]}\n  auth: {type: none}`);
    writeSkill(paths, "stays", `description: Stays.\nskillhook:\n  fallback: {runners: [codex]}\n  auth: {type: none}`);
    const states = new AccountStateStore(paths.jobsDir);
    const run = async (name: string, overrides = {}) => {
      const job = createManualJob({ config, store }, { skill: registry.get(name)!, payload: {}, trigger: "cli", ...overrides });
      queue.enqueue(job);
      return queue.waitFor(job.id, 20_000);
    };
    // One account still has usage left: nothing moves.
    states.update("a", near("five_hour", "5h"));
    expect(await run("spills")).toMatchObject({ status: "succeeded", runner: "claude", account: "b" });
    // Both near a limit (one by its 5-hour window, one by its weekly one): Codex has usage left and takes the job.
    states.update("b", near("seven_day", "weekly"));
    states.update("a", near("five_hour", "5h"));
    const moved = await run("spills");
    expect(moved).toMatchObject({ status: "succeeded", runner: "codex", account: "pro", model: "gpt-test", runner_requested: "claude" });
    expect(moved?.runner_reason).toMatch(/^fallback: claude is near its usage limits \((a: 5h|b: weekly) 94%\)$/);
    expect(moved?.attempts).toBeUndefined();
    // Without the trigger the job runs on the account with the most left, as before.
    expect(await run("stays")).toMatchObject({ status: "succeeded", runner: "claude" });
    // An account a person named for the run stays.
    expect(await run("spills", { overrides: { account: "a" } })).toMatchObject({ status: "succeeded", runner: "claude", account: "a" });
    // A runner that is near its limits too is no better: the job stays where it was asked.
    states.update("pro", near("secondary", "weekly"));
    expect(await run("spills")).toMatchObject({ status: "succeeded", runner: "claude" });
    await queue.shutdown();
  });

  it("runs each kind of work on the runner its task prefers, and on the next one when that is near its limits", async () => {
    const { paths, config, store, registry, queue } = setup(
      { a: { runner: "claude" }, pro: { runner: "codex" }, audit: { runner: "codex" } },
      { defaults: { model: "opus", accounts: { claude: "a", codex: "pro" } }, tasks: { coding: { runners: ["claude", "codex"] }, audit: { runners: [{ runner: "codex", model: "gpt-audit", effort: "high", account: "audit" }, "claude"] }, strict: { runners: ["claude", "codex"], on: ["not_ready"] } } },
    );
    const record = path.join(paths.home, "codex.json");
    writeEnv(paths, { FAKE_CODEX_RECORD: record });
    for (const [name, block] of Object.entries({ code: "task: coding", check: "task: audit", pinned: "task: audit\n  runner: claude", other: "task: research", firm: "task: strict", own: "task: coding\n  fallback: {runners: [codex]}" })) {
      writeSkill(paths, name, `description: ${name}.\nskillhook:\n  ${block}\n  env: [FAKE_CODEX_RECORD]\n  auth: {type: none}`);
    }
    const skill = (name: string) => registry.get(name)!;
    // The task's first runner, with that entry's model, effort and account; the skill's own runner wins; an unknown task changes nothing.
    expect(resolveRunSettings(skill("code"), config)).toMatchObject({ runner: "claude", model: "opus" });
    expect(resolveRunSettings(skill("check"), config)).toMatchObject({ runner: "codex", model: "gpt-audit", effort: "high" });
    expect(resolveRunSettings(skill("pinned"), config)).toMatchObject({ runner: "claude", model: "opus" });
    expect(resolveRunSettings(skill("other"), config)).toMatchObject({ runner: "claude", model: "opus" });
    // `defaults.model` is the default runner's: a task's other runner without a model of its own uses its own default.
    expect(resolveRunSettings(skill("code"), config, { runner: "codex" }).model).toBeUndefined();
    expect(poolFor(skill("check"), config, "codex")).toEqual(["audit"]);
    expect(poolFor(skill("check"), config, "claude")).toEqual(["a"]);
    // The rest of the list takes over like a fallback, also when the runner before is near its limits; `on` and the skill's own `fallback:` narrow that.
    expect(fallbackPolicy(skill("code"), config)).toMatchObject({ runners: [{ runner: "claude" }, { runner: "codex" }], on: ["not_ready", "near_limit"] });
    expect(fallbackPolicy(skill("firm"), config).on).toEqual(["not_ready"]);
    expect(fallbackPolicy(skill("own"), config)).toEqual({ runners: [{ runner: "codex" }], on: ["not_ready"] });
    expect(fallbackPolicy(skill("other"), config)).toEqual({ runners: [], on: ["not_ready"] });

    const run = async (name: string) => {
      const job = createManualJob({ config, store }, { skill: skill(name), payload: {}, trigger: "cli" });
      queue.enqueue(job);
      return queue.waitFor(job.id, 20_000);
    };
    expect(await run("check")).toMatchObject({ status: "succeeded", runner: "codex", account: "audit", model: "gpt-audit" });
    expect(await run("code")).toMatchObject({ status: "succeeded", runner: "claude", account: "a", model: "opus" });
    // Claude's only account is at 96% of its 5-hour window: coding goes to Codex, without Claude's model name.
    new AccountStateStore(paths.jobsDir).update("a", { usage: { fetched_at: new Date().toISOString(), windows: [{ id: "five_hour", label: "5h", used_percent: 96, resets_at: new Date(Date.now() + 3_600_000).toISOString() }] } });
    const moved = await run("code");
    expect(moved).toMatchObject({ status: "succeeded", runner: "codex", account: "pro", runner_requested: "claude", runner_reason: "fallback: claude is near its usage limits (a: 5h 96%)" });
    expect(moved?.model).toBeUndefined();
    expect((JSON.parse(readFileSync(record, "utf8")) as { args: string[] }).args).not.toContain("-m");
    // A task that only moves when the runner cannot run at all stays on Claude.
    expect(await run("firm")).toMatchObject({ status: "succeeded", runner: "claude", account: "a" });
    await queue.shutdown();
  });

  it("fails fast with every account's reason when none is usable, as usage_limit when all are limited", async () => {
    const { paths, config, store, registry, queue, dir } = setup({ a: { runner: "claude" }, b: { runner: "claude", disabled: true }, c: { runner: "claude", kind: "token" } });
    writeFileSync(path.join(dir("a"), "expired"), "");
    writeSkill(paths, "pooled", `description: Pooled.\nskillhook:\n  account: [a, b, c, ghost]\n  auth:\n    type: none`);
    const job = createManualJob({ config, store }, { skill: registry.get("pooled")!, payload: {}, trigger: "cli" });
    queue.enqueue(job);
    const done = await queue.waitFor(job.id, 20_000);
    expect(done).toMatchObject({ status: "failed", failure: { kind: "auth" } });
    expect(done?.error).toContain("no usable claude account");
    expect(done?.error).toContain("a: login expired (skillhook accounts login a)");
    expect(done?.error).toContain("b: disabled");
    expect(done?.error).toContain("c: SKILLHOOK_ACCOUNT_C_TOKEN is not set");
    expect(done?.error).toContain("ghost: not defined");
    await queue.shutdown();
  });

  it("runs a token account with its token and a Codex account with its own CODEX_HOME", async () => {
    const { paths, config, store, registry, queue } = setup({ ci: { runner: "claude", kind: "token" }, pro: { runner: "codex" } });
    writeEnv(paths, { SKILLHOOK_ACCOUNT_CI_TOKEN: `sk-ant-oat01-${"y".repeat(60)}`, FAKE_CLAUDE_RECORD: path.join(paths.home, "c.json"), FAKE_CODEX_RECORD: path.join(paths.home, "x.json") });
    writeSkill(paths, "tok", `description: Token.\nskillhook:\n  account: ci\n  env: [FAKE_CLAUDE_RECORD]\n  auth:\n    type: none`);
    writeSkill(paths, "cdx", `description: Codex.\nskillhook:\n  account: pro\n  env: [FAKE_CODEX_RECORD]\n  auth:\n    type: none`);
    const tok = createManualJob({ config, store }, { skill: registry.get("tok")!, payload: {}, trigger: "cli" });
    const cdx = createManualJob({ config, store }, { skill: registry.get("cdx")!, payload: {}, trigger: "cli" });
    expect(cdx.runner).toBe("codex");
    queue.enqueue(tok);
    queue.enqueue(cdx);
    expect(await queue.waitFor(tok.id, 20_000)).toMatchObject({ status: "succeeded", account: "ci" });
    expect(await queue.waitFor(cdx.id, 20_000)).toMatchObject({ status: "succeeded", account: "pro", resume_command: expect.stringContaining("skillhook accounts exec pro -- codex resume") });
    const recorded = JSON.parse(readFileSync(path.join(paths.home, "c.json"), "utf8")) as { env: Record<string, string> };
    expect(recorded.env.CLAUDE_CODE_OAUTH_TOKEN).toMatch(/^sk-ant-oat01-/);
    expect(recorded.env.SKILLHOOK_ACCOUNT_CI_TOKEN).toBeUndefined();
    // The dry run shows the same environment.
    const prepared = prepareRun({ skill: registry.get("cdx")!, config, secrets: {}, store, job: { ...cdx, account: "pro" }, event: store.readEvent(cdx.id), writePrompt: false, processEnv: ENV });
    expect(prepared.invocation.env.CODEX_HOME).toBe(path.join(paths.home, "accounts", "pro"));
    await queue.shutdown();
  });

  it("re-exports the account's own credential for a nested claude only when the skill asks (claude.nested_login)", () => {
    const { paths, config, store, registry } = setup({ ci: { runner: "claude", kind: "token" } });
    writeEnv(paths, { SKILLHOOK_ACCOUNT_CI_TOKEN: `sk-ant-oat01-${"n".repeat(60)}`, SKILLHOOK_NESTED_CLAUDE_CODE_OAUTH_TOKEN: "stale-from-env" });
    writeSkill(paths, "nested", `description: Nested.\nskillhook:\n  account: ci\n  claude:\n    nested_login: true\n  auth:\n    type: none`);
    writeSkill(paths, "plain", `description: Plain.\nskillhook:\n  account: ci\n  auth:\n    type: none`);
    const envOf = (name: string) => {
      const job = createManualJob({ config, store }, { skill: registry.get(name)!, payload: {}, trigger: "cli" });
      const secrets = { SKILLHOOK_ACCOUNT_CI_TOKEN: `sk-ant-oat01-${"n".repeat(60)}`, SKILLHOOK_NESTED_CLAUDE_CODE_OAUTH_TOKEN: "stale-from-env" };
      return prepareRun({ skill: registry.get(name)!, config, secrets, fileSecrets: secrets, store, job: { ...job, account: "ci" }, event: store.readEvent(job.id), writePrompt: false, processEnv: ENV }).invocation.env;
    };
    const nested = envOf("nested");
    expect(nested.SKILLHOOK_NESTED_CLAUDE_CODE_OAUTH_TOKEN).toBe(nested.CLAUDE_CODE_OAUTH_TOKEN);
    expect(nested.SKILLHOOK_NESTED_CLAUDE_CONFIG_DIR).toBe(path.join(paths.home, "accounts", "ci"));
    expect(nested.SKILLHOOK_NESTED_ANTHROPIC_API_KEY).toBeUndefined();
    const plain = envOf("plain");
    expect(Object.keys(plain).filter((key) => key.startsWith("SKILLHOOK_NESTED_"))).toEqual([]);
  });

  it("validates account references in skills", () => {
    const paths = tempHome("skillhook-accounts-");
    writeSkill(paths, "named", "description: Named.\nskillhook:\n  account: [work, home]");
    const loaded = loadSkills(paths.skillsDir);
    expect(loaded.errors).toEqual([]);
    expect(loaded.skills[0]?.config.account).toEqual(["work", "home"]);
    writeSkill(paths, "bad", "description: Bad.\nskillhook:\n  account: Not A Name");
    expect(loadSkills(paths.skillsDir).errors.map((e) => e.name)).toEqual(["bad"]);
  });
});

describe("adaptive subscription checks", () => {
  const held = (minutes: number) => ({ last_failure: { kind: "billing", at: new Date(Date.now() - minutes * 60_000).toISOString() } });

  it("adapts to capacity, keeps custom settings, and honors fixed and disabled modes", () => {
    const policy = ConfigSchema.parse({}).account_policy;
    const intervals = () => [undefined, 3, 2, 1, 0].map((n) => billingInterval(policy, n));
    expect(intervals()).toEqual([60, 15, 15, 5, 1]);
    policy.billing_recheck_minutes = 3;
    expect(intervals()).toEqual([60, 3, 3, 3, 1]);
    policy.billing_recheck_mode = "fixed";
    expect(intervals()).toEqual([3, 3, 3, 3, 3]);
    policy.billing_recheck_minutes = 0;
    expect(intervals()).toEqual([0, 0, 0, 0, 0]);
  });

  it("counts only relevant work, deduplicates queued pools and uses the tightest eligible pool", async () => {
    const ctx = setup({ a: { runner: "claude" }, b: { runner: "claude" }, c: { runner: "claude" }, other: { runner: "claude" } });
    const { config, paths, store, queue, registry, accountWatch } = ctx;
    writeSkill(paths, "pool", "description: Pool.\nskillhook:\n  account: [a, b, c]");
    const add = (account?: string) => queue.enqueue(createManualJob({ config, store }, { skill: registry.get("pool")!, payload: {}, trigger: "cli", overrides: { account } }));
    const states = new AccountStateStore(paths.jobsDir);
    const check = vi.spyOn(probes, "checkClaudeSubscription").mockResolvedValue("billing");
    try {
      await queue.drain(0);
      states.update("a", held(20));
      states.update("other", held(55));
      await accountWatch.check(false);
      await accountWatch.checkBilling();
      expect(check).not.toHaveBeenCalled();
      add();
      add();
      expect(queue.accountDemand()).toEqual([["a", "b", "c"]]);
      await accountWatch.checkBilling();
      expect(check).toHaveBeenCalledTimes(1);
      states.update("a", { billing_checked_at: held(6).last_failure.at });
      await accountWatch.checkBilling();
      expect(check).toHaveBeenCalledTimes(1);
      states.update("b", { limited_until: new Date(Date.now() + 60_000).toISOString() });
      await accountWatch.checkBilling();
      expect(check).toHaveBeenCalledTimes(2);
      states.update("a", { billing_checked_at: held(2).last_failure.at });
      add("a");
      await accountWatch.checkBilling();
      expect(check).toHaveBeenCalledTimes(3);
      expect(states.get("other").billing_checked_at).toBeUndefined();
    } finally {
      check.mockRestore();
      await queue.shutdown();
    }
  });

  it("shares one in-flight probe across an empty pool burst and dispatches healthy jobs immediately", async () => {
    const { config, paths, store, queue, registry, accountWatch } = setup({ a: { runner: "claude" }, b: { runner: "claude" } }, { concurrency: 5 });
    writeSkill(paths, "pool", "description: Pool.\nskillhook:\n  account: [a, b]\n  concurrency: 5");
    const states = new AccountStateStore(paths.jobsDir);
    states.update("a", held(6));
    const run = (account?: string) => {
      const job = createManualJob({ config, store }, { skill: registry.get("pool")!, payload: {}, trigger: "cli", overrides: { account } });
      queue.enqueue(job);
      return queue.waitFor(job.id, 12_000);
    };
    let release!: () => void;
    const check = vi.spyOn(probes, "checkClaudeSubscription").mockImplementation(() => new Promise((resolve) => { release = () => resolve({}); }));
    try {
      const waiting = [run("a"), run("a")];
      expect(await run()).toMatchObject({ status: "succeeded", account: "b" });
      expect(await run("b")).toMatchObject({ status: "succeeded", account: "b" });
      expect(check).toHaveBeenCalledTimes(1);
      const tick = accountWatch.checkBilling();
      release();
      await tick;
      for (const job of await Promise.all(waiting)) expect(job).toMatchObject({ status: "succeeded", account: "a" });
      expect(check).toHaveBeenCalledTimes(1);
      expect(states.get("a").last_failure).toBeUndefined();
    } finally {
      release?.();
      check.mockRestore();
      await queue.shutdown();
    }
  });

  it("uses a ready fallback without waiting on a lapsed account and respects fixed cadence", async () => {
    const { config, paths, store, registry, queue, accountWatch } = setup({ a: { runner: "claude" }, backup: { runner: "codex" } });
    writeSkill(paths, "fallback", "description: Pool.\nskillhook:\n  account: a\n  fallback:\n    runners: [{runner: codex, account: backup}]");
    const states = new AccountStateStore(paths.jobsDir);
    states.update("a", held(2));
    let release!: () => void;
    const check = vi.spyOn(probes, "checkClaudeSubscription").mockImplementation(() => new Promise((resolve) => { release = () => resolve("billing"); }));
    const run = () => {
      const job = createManualJob({ config, store }, { skill: registry.get("fallback")!, payload: {}, trigger: "cli" });
      queue.enqueue(job);
      return queue.waitFor(job.id, 10_000);
    };
    try {
      config.account_policy.billing_recheck_mode = "fixed";
      await accountWatch.checkBilling();
      expect(await run()).toMatchObject({ status: "succeeded", account: "backup" });
      expect(check).not.toHaveBeenCalled();
      config.account_policy.billing_recheck_mode = "adaptive";
      expect(await run()).toMatchObject({ status: "succeeded", account: "backup" });
      expect(check).toHaveBeenCalledTimes(1);
      release();
      await accountWatch.checkBilling();
    } finally {
      release?.();
      check.mockRestore();
      await queue.shutdown();
    }
  });

  it("rechecks a backup in the background with one healthy account and throttles even when the pool runs dry", async () => {
    const { config, paths, store, registry, queue } = setup({ a: { runner: "claude" }, b: { runner: "claude" } });
    const states = new AccountStateStore(paths.jobsDir);
    states.update("a", held(6));
    writeSkill(paths, "pool", "description: Pool.\nskillhook:\n  account: [a, b]");
    const run = async () => {
      const job = createManualJob({ config, store }, { skill: registry.get("pool")!, payload: {}, trigger: "cli" });
      queue.enqueue(job);
      return queue.waitFor(job.id, 12_000);
    };
    const check = vi.spyOn(probes, "checkClaudeSubscription").mockResolvedValue("billing");
    try {
      expect(await run()).toMatchObject({ status: "succeeded", account: "b" });
      expect(check).toHaveBeenCalledTimes(1);
      config.accounts.b!.disabled = true;
      expect(await run()).toMatchObject({ status: "failed" });
      expect(check).toHaveBeenCalledTimes(1);
      states.update("a", { billing_checked_at: held(2).last_failure.at });
      check.mockResolvedValue({});
      expect(await run()).toMatchObject({ status: "succeeded", account: "a" });
      expect(check).toHaveBeenCalledTimes(2);
    } finally {
      check.mockRestore();
      await queue.shutdown();
    }
  });
});

describe("accounts: what serve does between jobs", () => {
  it("keeps billing failures quarantined across rechecks and automatically routes back after payment", async () => {
    const ctx = setup({ a: { runner: "claude", kind: "token" }, b: { runner: "claude" } }, { account_policy: { strategy: "ordered", usage_poll_minutes: 0 } });
    const { paths, config, store, events, registry, queue, dir } = ctx;
    mkdirSync(dir("a"), { recursive: true });
    writeEnv(paths, { SKILLHOOK_ACCOUNT_A_TOKEN: "test-only" });
    writeSkill(paths, "pooled", "description: Pool.\nskillhook:\n  account: [a, b]");
    const run = async () => {
      const job = createManualJob({ config, store }, { skill: registry.get("pooled")!, payload: {}, trigger: "cli" });
      queue.enqueue(job);
      return queue.waitFor(job.id, 20_000);
    };
    const watch = () => new AccountWatch({ ...ctx, logger: silentLogger, baseEnv: () => ({ ...ENV, ANTHROPIC_API_KEY: "unrelated-key" }) });
    const states = new AccountStateStore(paths.jobsDir);
    const marker = path.join(dir("a"), "billing");
    const updates: string[] = [];
    events.on("account.updated", ({ data }) => { if (data.account === "a") updates.push(data.reason); });
    writeFileSync(marker, "");
    const due = () => states.update("a", { billing_checked_at: new Date(Date.now() - 61 * 60_000).toISOString() });
    try {
      expect(await run()).toMatchObject({ account: "b", status: "succeeded", attempts: [{ account: "a", failure: { kind: "billing" } }] });
      const original = states.get("a");
      await watch().checkBilling();
      expect(states.get("a").billing_checked_at).toBeUndefined();
      due();
      const watcher = watch();
      await Promise.all([watcher.checkBilling(), watcher.checkBilling()]);
      expect(states.get("a").last_failure).toEqual(original.last_failure);
      expect(states.get("a").billing_check_result).toBe("billing");
      rmSync(marker);
      await watch().checkBilling(); // A daemon restart also respects the persisted interval.
      expect(await run()).toMatchObject({ account: "b", status: "succeeded" });
      due();
      await watch().checkBilling();
      expect(states.get("a")).toMatchObject({ last_job: original.last_job, usage: { windows: [{ id: "five_hour", used_percent: 22 }] } });
      expect(states.get("a").last_failure).toBeUndefined();
      expect(states.get("a").last_success_at).toBeUndefined();
      expect(updates).toEqual(["billing_lapsed", "recovered"]);
      expect(await run()).toMatchObject({ account: "a", status: "succeeded" });
      expect(store.list({ limit: 10 })).toHaveLength(3);
    } finally {
      await queue.shutdown();
    }
  });

  it("never probes disabled accounts, API keys, missing tokens, ordinary limits or an opted-out machine", async () => {
    const ctx = setup({ disabled: { runner: "claude", disabled: true }, key: { runner: "claude", kind: "api_key" }, missing: { runner: "claude", kind: "token" }, limited: { runner: "claude" }, codex: { runner: "codex" }, healthy: { runner: "claude" }, paid: { runner: "claude" } });
    const states = new AccountStateStore(ctx.paths.jobsDir);
    const hold = { last_failure: { kind: "billing", at: new Date(0).toISOString() } };
    for (const name of ["disabled", "key", "missing", "codex", "paid"]) states.update(name, hold);
    states.update("limited", { limited_until: new Date(Date.now() + 60_000).toISOString() });
    const watch = new AccountWatch({ ...ctx, logger: silentLogger, baseEnv: () => ENV });
    ctx.config.account_policy.billing_recheck_minutes = 0;
    const before = states.all();
    await watch.checkBilling();
    expect(states.all()).toEqual(before);
    ctx.config.account_policy.billing_recheck_minutes = 15;
    // Simulate the operator disabling this account once its request has actually started.
    const inFlight = vi.spyOn(probes, "checkClaudeSubscription").mockImplementationOnce(async () => {
      ctx.config.accounts.paid!.disabled = true;
      return {};
    });
    try {
      await watch.checkBilling();
      expect(inFlight).toHaveBeenCalledTimes(1);
    } finally {
      inFlight.mockRestore();
    }
    expect(states.get("paid").last_failure).toEqual(hold.last_failure);
    expect(states.get("paid").billing_checked_at).toBeDefined();
    for (const name of ["disabled", "key", "missing", "limited", "healthy", "codex"]) expect(states.get(name)).toEqual(before[name] ?? {});
  });

  it("recognises a recent pre-upgrade refusal once and respects an explicit reset across restarts", async () => {
    const { paths, config, store, registry, events } = setup({ a: { runner: "claude" } });
    writeSkill(paths, "old", "description: Old.\nskillhook:\n  account: a");
    const job = createManualJob({ config, store }, { skill: registry.get("old")!, payload: {}, trigger: "cli" });
    const states = new AccountStateStore(paths.jobsDir);
    const message = "Claude Code can't use your Claude subscription, usually because your plan has ended or a payment is past due";
    store.update(job.id, { status: "failed", account: "a", failure: { kind: "unknown", retryable: false, message } });
    states.update("a", { last_job: job.id, last_used_at: new Date().toISOString() });
    const readiness = new ReadinessCache({ config: () => config, env: () => ENV, ttlMs: () => 60_000 });
    const updates: string[] = [];
    events.on("account.updated", ({ data }) => { updates.push(data.reason); });
    const watch = new AccountWatch({ config, paths, events, logger: silentLogger, readiness, registry, store, secrets: () => ({}), baseEnv: () => ENV });
    for (const reset of [false, false, true]) {
      if (reset) states.reset("a");
      watch.start();
      try {
        expect(states.get("a").last_failure?.kind).toBe(reset ? undefined : "billing");
        await readiness.get("claude", { account: getAccount(config, paths.home, "a")! });
      } finally {
        watch.stop();
      }
    }
    expect(updates).toEqual(["billing_lapsed"]);
  });

  it("checks every account at start and notifies on the desktop when one stops working (opt-in)", async () => {
    const { paths, config, store, registry, dir } = setup({ a: { runner: "claude" } }, { account_policy: { notify: "desktop" } });
    writeFileSync(path.join(dir("a"), "expired"), "");
    const events = new Events(silentLogger);
    const secrets = () => ({});
    const readiness = new ReadinessCache({ config: () => config, env: () => baseRunEnv({ secrets: {}, processEnv: ENV }), secrets, ttlMs: () => 60_000, events });
    const notes: string[] = [];
    const watch = new AccountWatch({ config, paths, events, logger: silentLogger, readiness, registry, store, secrets, baseEnv: () => baseRunEnv({ secrets: {}, processEnv: ENV }), notify: (_title, body) => notes.push(body), tickMs: 60_000 });
    const changed = new Promise((resolve) => events.on("account.changed", resolve));
    watch.start();
    await changed;
    expect(notes).toEqual(["Account a login expired: skillhook accounts login a"]);
    events.emit("account.updated", { account: "a", reason: "limited", state: {} });
    events.emit("account.updated", { account: "a", reason: "usage", state: {} });
    expect(notes).toHaveLength(2);
    expect(notes[1]).toBe("Account a hit its usage limit");
    watch.stop();
    // Off by default: nothing is shown.
    config.account_policy.notify = "none";
    events.emit("account.updated", { account: "a", reason: "auth_failed", state: {} });
    expect(notes).toHaveLength(2);
  });
});
