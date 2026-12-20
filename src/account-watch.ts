// What `serve` does for accounts between jobs: checks every account at start and every 15 minutes (so a logged-out or expired one is
// on the event bus and in the log before a job trips over it), reads the usage windows every
// `account_policy.usage_poll_minutes` when that is set (each account's own CLI asks its provider; off by default), and
// with `account_policy.notify: desktop` shows a notification when an account stops being usable or recovers.
import { claudeBillingRefusal } from "./runners/failure.js";
import { collectAccounts } from "./account-report.js";
import { checkClaudeSubscription } from "./account-probe.js";
import { AccountStateStore, billingFix, billingLapsed, getAccount, isLimited, usageFromRun, withAccountEnv } from "./accounts.js";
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
  /** Stand-in for the desktop notifier in tests. */
  notify?: (title: string, body: string) => void;
}

export class AccountWatch {
  private timer?: NodeJS.Timeout;
  private lastPoll = 0;
  private lastReadiness = 0;
  private checkingBilling = false;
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
        if (data.reason === "billing_lapsed") notify(`Account ${data.account} blocked for billing. ${billingFix(data.account, this.deps.config.account_policy.billing_recheck_minutes)}`);
        else if (data.reason === "limited") notify(`Account ${data.account} hit its usage limit${data.state.limited_until ? ` until ${new Date(data.state.limited_until).toLocaleString()}` : ""}`);
        else if (data.reason === "auth_failed") notify(`Account ${data.account} failed to authenticate: skillhook accounts login ${data.account}`);
        else if (data.reason === "recovered") notify(`Account ${data.account} works again`);
      }),
    );
    this.restoreBillingHolds();
    void this.check(false);
    void this.checkBilling();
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

  /** Recheck only due holds, independently of optional usage polling. One bounded request at a time. */
  async checkBilling(): Promise<void> {
    const { config, paths, readiness, events, logger } = this.deps;
    if (this.stopped || this.checkingBilling || !config.account_policy.billing_recheck_minutes) return;
    this.checkingBilling = true;
    try {
      const states = new AccountStateStore(paths.jobsDir);
      const all = states.all();
      for (const name of Object.keys(config.accounts)) {
        if (this.stopped || !config.account_policy.billing_recheck_minutes) return;
        if (!billingLapsed(all[name])) continue;
        const account = getAccount(config, paths.home, name);
        if (!account || account.disabled || account.runner !== "claude" || account.kind === "api_key") continue;
        const before = states.get(name);
        const failure = before.last_failure;
        if (failure?.kind !== "billing" || isLimited(before)) continue;
        const last = Date.parse(before.billing_checked_at ?? failure.at);
        if (Date.now() - last < config.account_policy.billing_recheck_minutes * 60_000) continue;
        const secrets = this.deps.secrets();
        if (account.secretEnv && !secrets[account.secretEnv]) continue;
        const env = withAccountEnv(this.deps.baseEnv(), account, secrets);
        const checked = new Date().toISOString();
        states.update(name, { billing_checked_at: checked, billing_check_result: undefined });
        const outcome = await checkClaudeSubscription({ command: config.runners.claude.command, env, timeoutMs: config.health.probe_timeout_seconds * 1000 });
        if (this.stopped || !config.account_policy.billing_recheck_minutes) continue;

        // A config reload, token rotation, reset or newer failure during the request invalidates this answer.
        const current = getAccount(config, paths.home, name);
        if (!current || current.disabled || current.runner !== account.runner || current.kind !== account.kind || current.dir !== account.dir || current.secretEnv !== account.secretEnv) continue;
        if (account.secretEnv && this.deps.secrets()[account.secretEnv] !== secrets[account.secretEnv]) continue;
        const latest = states.get(name);
        if (latest.billing_checked_at !== checked || latest.last_failure?.kind !== "billing" || latest.last_failure.at !== failure.at || latest.last_failure.job !== failure.job) continue;
        if (!outcome || outcome === "billing") {
          states.update(name, { billing_check_result: outcome ?? "inconclusive" });
          continue;
        }
        const state = states.update(name, { ...usageFromRun(latest, outcome), last_failure: undefined, billing_checked_at: undefined, billing_check_result: undefined, reset_job: latest.last_job });
        readiness.invalidate("claude", { account });
        logger.info("subscription available again", { account: name });
        events.emit("account.updated", { account: name, reason: "recovered", state });
        // Publish fresh readiness too, even if there is no job waiting for this account.
        await readiness.get("claude", { account, refresh: true }).catch(() => undefined);
      }
    } catch {
      logger.warn("could not check subscription availability");
    } finally {
      this.checkingBilling = false;
    }
  }

  /** One look at every account (with `usage`: their usage windows too); readiness changes become `account.changed`. */
  async check(usage: boolean): Promise<void> {
    if (this.polling || !Object.keys(this.deps.config.accounts).length) return;
    this.polling = true;
    this.lastReadiness = Date.now();
    if (usage) this.lastPoll = this.lastReadiness;
    try {
      const secrets = this.deps.secrets();
      const report = await collectAccounts({ config: this.deps.config, home: this.deps.paths.home, secrets, baseEnv: this.deps.baseEnv(), skills: this.deps.registry.list().skills, store: this.deps.store, states: new AccountStateStore(this.deps.paths.jobsDir), readiness: this.deps.readiness, refresh: true, usage, events: this.deps.events });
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
