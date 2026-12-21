// What `serve` does for accounts between jobs: checks every account at start and every 15 minutes (so a logged-out or expired one is
// on the event bus and in the log before a job trips over it), reads the usage windows every
// `account_policy.usage_poll_minutes` when that is set (each account's own CLI asks its provider; off by default), and
// with `account_policy.notify: desktop` shows a notification when an account stops being usable or recovers.
import type { CapacitySnapshot } from "./capacity.js";
import { claudeBillingRefusal } from "./runners/failure.js";
import { collectAccounts } from "./account-report.js";
import { checkClaudeSubscription } from "./account-probe.js";
import { AccountStateStore, billingFix, billingInterval, billingLapsed, getAccount, isLimited, usageFromRun, withAccountEnv, type AccountStates } from "./accounts.js";
import type { Config } from "./config.js";
import type { Secrets } from "./env.js";
import type { Events } from "./events.js";
import type { JobStore } from "./jobs.js";
import type { Logger } from "./logger.js";
import { notifyDesktop } from "./notify.js";
import type { Paths } from "./paths.js";
import type { ReadinessCache } from "./readiness.js";
import type { SkillRegistry } from "./registry.js";
import { errorMessage } from "./util.js";

export interface AccountWatchDeps {
  config: Config;
  paths: Paths;
  events: Events;
  logger: Logger;
  readiness: ReadinessCache;
  registry: SkillRegistry;
  store: JobStore;
  secrets: () => Secrets;
  baseEnv: () => Record<string, string>;
  /** How often the poll interval is looked at (default one minute); tests pass a short one. */
  tickMs?: number;
  /** Only the pools that queued or running work can use. */
  demand?: () => string[][];
  capacity?: () => CapacitySnapshot | undefined;
  /** Stand-in for the desktop notifier in tests. */
  notify?: (title: string, body: string) => void;
}

export class AccountWatch {
  private timer?: NodeJS.Timeout;
  private lastPoll = 0;
  private lastReadiness = 0;
  private readonly probes = new Map<string, Promise<boolean>>();
  private stopped = false;
  private polling = false;
  private readonly unsubscribe: (() => void)[] = [];

  constructor(private readonly deps: AccountWatchDeps) {}

  start(): void {
    this.stopped = false;
    const notify = (body: string) => {
      if (this.deps.config.account_policy.notify !== "desktop") return;
      (this.deps.notify ?? notifyDesktop)("skillhook", body);
    };
    this.unsubscribe.push(
      this.deps.events.on("account.changed", ({ data }) => {
        if (billingLapsed(new AccountStateStore(this.deps.paths.jobsDir).get(data.account))) return;
        if (!data.previous && data.readiness.ready) return; // the first look at a usable account is not news
        if (data.readiness.ready) notify(`Account ${data.account} works again`);
        else notify(`Account ${data.account} ${data.readiness.expired ? "login expired" : data.readiness.detail}: skillhook accounts login ${data.account}`);
      }),
      this.deps.events.on("account.updated", ({ data }) => {
        if (data.reason === "billing_lapsed") notify(`Account ${data.account} blocked for billing. ${billingFix(data.account, this.deps.config.account_policy)}`);
        else if (data.reason === "limited") notify(`Account ${data.account} hit its usage limit${data.state.limited_until ? ` until ${new Date(data.state.limited_until).toLocaleString()}` : ""}`);
        else if (data.reason === "auth_failed") notify(`Account ${data.account} failed to authenticate: skillhook accounts login ${data.account}`);
        else if (data.reason === "recovered") notify(`Account ${data.account} works again`);
      }),
    );
    this.restoreBillingHolds();
    void this.check(false).then(() => this.checkBilling());
    this.timer = setInterval(() => void this.tick(), this.deps.tickMs ?? 60_000);
    this.timer.unref();
  }

  /** Older daemons stored this denial as unknown. Inspect just the latest job per account before dispatch. */
  private restoreBillingHolds(): void {
    const { config, paths, store, events, logger } = this.deps;
    const states = new AccountStateStore(paths.jobsDir);
    const previous = states.all();
    for (const [account, spec] of Object.entries(config.accounts)) {
      const prior = previous[account];
      if (spec.runner !== "claude" || !prior?.last_job || prior.reset_job === prior.last_job || billingLapsed(prior)) continue;
      if (!prior.last_used_at || !(Date.parse(prior.last_used_at) > Date.now() - 86_400_000)) continue;
      const job = store.get(prior.last_job);
      if (job?.runner !== "claude" || job.account !== account || job.status !== "failed" || job.failure?.kind !== "unknown" || !claudeBillingRefusal(job.failure.message)) continue;
      try {
        const state = states.update(account, { last_failure: { kind: "billing", at: prior.last_used_at, job: job.id, message: job.failure.message } });
        logger.warn("account billing lapsed", { account, job: job.id });
        events.emit("account.updated", { account, reason: "billing_lapsed", state });
      } catch (error) {
        logger.warn("could not record the account's state", { account, error: errorMessage(error) });
      }
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const off of this.unsubscribe.splice(0)) off();
  }

  private async tick(): Promise<void> {
    const minutes = this.deps.config.account_policy.usage_poll_minutes;
    const usage = minutes > 0 && Date.now() - this.lastPoll >= minutes * 60_000;
    if (usage || Date.now() - this.lastReadiness >= 15 * 60_000) await this.check(usage);
    await this.checkBilling();
  }

  /** Read the last known readiness without running a new CLI for every potential backup. */
  private usable(pool: string[], states: AccountStates): number {
    const { config, paths, readiness } = this.deps;
    let count = 0;
    for (const name of new Set(pool)) {
      const account = getAccount(config, paths.home, name);
      if (!account || account.disabled || billingLapsed(states[name]) || isLimited(states[name])) continue;
      if (readiness.last(account.runner, { account })?.ready) count++;
    }
    return count;
  }

  /** A real pick is stronger evidence than cached readiness. No job can recruit an account outside its pool. */
  onDemand(pool: string[], selected: string | undefined, states: AccountStates): Promise<boolean> | undefined {
    const policy = this.deps.config.account_policy;
    if (this.stopped || !policy.billing_recheck_minutes || policy.billing_recheck_mode !== "adaptive") return;
    const usable = selected ? Math.max(1, this.usable(pool, states)) : 0;
    const checks = [...new Set(pool)].flatMap((name) => {
      const probe = this.recheck(name, states, billingInterval(policy, usable));
      return probe ? [probe] : [];
    });
    if (!checks.length || selected) return;
    // A slow second account must not hold up a job the first one can now take.
    return new Promise<boolean>((resolve) => {
      let remaining = checks.length;
      for (const check of checks) void check.then((ready) => {
        remaining--;
        if (ready || remaining === 0) resolve(ready);
      });
    });
  }

  /** Timer fallback. The most constrained active pool sets the cadence for a shared account. */
  async checkBilling(): Promise<void> {
    const { config, paths, demand, logger } = this.deps;
    const policy = config.account_policy;
    if (this.stopped || !policy.billing_recheck_minutes) return;
    try {
      const states = new AccountStateStore(paths.jobsDir).all();
      const intervals = new Map<string, number>();
      for (const name of Object.keys(config.accounts)) {
        if (billingLapsed(states[name])) intervals.set(name, billingInterval(policy, undefined));
      }
      if (!intervals.size) return;
      if (policy.billing_recheck_mode === "adaptive") {
        for (const pool of demand?.() ?? []) {
          const minutes = billingInterval(policy, this.usable(pool, states));
          for (const name of pool) {
            const current = intervals.get(name);
            if (current !== undefined && minutes < current) intervals.set(name, minutes);
          }
        }
      }
      for (const [name, minutes] of intervals) {
        const pending = this.recheck(name, states, minutes);
        if (pending) await pending;
      }
    } catch {
      logger.warn("could not check subscription availability");
    }
  }

  /** Dispatch and the timer join the same request, even when a burst arrives during a slow probe. */
  private recheck(name: string, states: AccountStates, minutes: number): Promise<boolean> | undefined {
    if (this.stopped || !minutes || !billingLapsed(states[name])) return;
    const account = this.deps.config.accounts[name];
    if (!account || account.disabled || account.runner !== "claude" || account.kind === "api_key" || isLimited(states[name])) return;
    const pending = this.probes.get(name);
    if (pending) return pending;
    const last = states[name]?.billing_checked_at ?? states[name]?.last_failure?.at;
    if (last && Date.now() - Date.parse(last) < minutes * 60_000) return;
    const probe = this.probe(name, minutes).catch(() => {
      this.deps.logger.warn("could not check subscription availability", { account: name });
      return false;
    }).finally(() => this.probes.delete(name));
    this.probes.set(name, probe);
    return probe;
  }

  private async probe(name: string, minutes: number): Promise<boolean> {
    const { config, paths, readiness, events, logger } = this.deps;
    if (!config.account_policy.billing_recheck_minutes) return false;
    const states = new AccountStateStore(paths.jobsDir);
    const account = getAccount(config, paths.home, name);
    if (!account || account.disabled || account.runner !== "claude" || account.kind === "api_key") return false;
    const before = states.get(name);
    const failure = before.last_failure;
    if (failure?.kind !== "billing" || isLimited(before)) return false;
    // Re-read the persisted throttle in case another check completed since the pool snapshot.
    if (Date.now() - Date.parse(before.billing_checked_at ?? failure.at) < minutes * 60_000) return false;
    const secrets = this.deps.secrets();
    if (account.secretEnv && !secrets[account.secretEnv]) return false;
    const env = withAccountEnv(this.deps.baseEnv(), account, secrets);
    const checked = new Date().toISOString();
    states.update(name, { billing_checked_at: checked, billing_check_result: undefined });
    const outcome = await checkClaudeSubscription({ command: config.runners.claude.command, env, timeoutMs: config.health.probe_timeout_seconds * 1000 });
    if (this.stopped || !config.account_policy.billing_recheck_minutes) return false;

    // A config reload, token rotation, reset or newer failure during the request invalidates this answer.
    const current = getAccount(config, paths.home, name);
    if (!current || current.disabled || current.runner !== account.runner || current.kind !== account.kind || current.dir !== account.dir || current.secretEnv !== account.secretEnv) return false;
    if (account.secretEnv && this.deps.secrets()[account.secretEnv] !== secrets[account.secretEnv]) return false;
    const latest = states.get(name);
    if (latest.billing_checked_at !== checked || latest.last_failure?.kind !== "billing" || latest.last_failure.at !== failure.at || latest.last_failure.job !== failure.job) return false;
    if (!outcome || outcome === "billing") {
      states.update(name, { billing_check_result: outcome ?? "inconclusive" });
      return false;
    }
    const state = states.update(name, { ...usageFromRun(latest, outcome), last_failure: undefined, billing_checked_at: undefined, billing_check_result: undefined, reset_job: latest.last_job });
    readiness.invalidate("claude", { account });
    logger.info("subscription available again", { account: name });
    events.emit("account.updated", { account: name, reason: "recovered", state });
    // Refresh for the dashboard. The next pick shares this readiness check.
    void readiness.get("claude", { account, refresh: true }).catch(() => undefined);
    return true;
  }

  /** One look at every account (with `usage`: their usage windows too); readiness changes become `account.changed`. */
  async check(usage: boolean): Promise<void> {
    if (this.polling || !Object.keys(this.deps.config.accounts).length) return;
    this.polling = true;
    this.lastReadiness = Date.now();
    if (usage) this.lastPoll = this.lastReadiness;
    try {
      const secrets = this.deps.secrets();
      const report = await collectAccounts({ capacity: this.deps.capacity?.(), config: this.deps.config, home: this.deps.paths.home, secrets, baseEnv: this.deps.baseEnv(), skills: this.deps.registry.list().skills, store: this.deps.store, states: new AccountStateStore(this.deps.paths.jobsDir), readiness: this.deps.readiness, refresh: true, usage, events: this.deps.events });
      for (const view of report.accounts) {
        const serious = view.attention.filter((a) => a.level === "fail");
        if (serious.length) this.deps.logger.warn("account needs attention", { account: view.name, status: view.status, problems: serious.map((a) => a.message), fix: serious[0]?.fix });
      }
    } catch (error) {
      this.deps.logger.warn("account check failed", { error: errorMessage(error) });
    } finally {
      this.polling = false;
    }
  }
}
