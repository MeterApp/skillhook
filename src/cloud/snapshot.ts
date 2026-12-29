// The periodic picture of a machine the cloud keeps: skills, projects, schedules, the effective configuration, the
// latest health and readiness answers, a day of stats. Everything is what the admin API would say; nothing from `.env`.
import type { Config } from "../config.js";
import type { DeliveryLog } from "../delivery-log.js";
import type { Secrets } from "../env.js";
import type { HealthCache } from "../health.js";
import type { JobStore } from "../jobs.js";
import type { ReadinessCache } from "../readiness.js";
import type { SkillRegistry } from "../registry.js";
import type { ScheduleStatus } from "../scheduler.js";
import { skillSummary, type ServerState } from "../server.js";
import { computeStats, parseSince } from "../stats.js";
import type { ManagedSkills } from "./managed.js";
import { configForUpload, scrubSecrets, scrubValues } from "./redact.js";
import { projectName } from "../follow-up.js";
import { RUNNER_NAMES, type Snapshot } from "./protocol.js";
import type { CapacitySnapshot } from "../capacity.js";

export interface SnapshotDeps {
  config: Config;
  capacity?: CapacitySnapshot;
  diagnostics?: object;
  /** The skillhook home, so a checkout under `<home>/repos` is named `owner/repo` (`projects[].name`). */
  home?: string;
  secrets: () => Secrets;
  /** The `.env` values, for scrubbing. */
  fileSecrets: () => Secrets;
  registry: SkillRegistry;
  store: JobStore;
  deliveryLog?: DeliveryLog;
  schedules?: () => ScheduleStatus[];
  health?: HealthCache;
  readiness?: ReadinessCache;
  serverState?: () => ServerState | undefined;
  /** The cloud-managed skills this machine serves (`managed` in the snapshot). */
  managed?: Pick<ManagedSkills, "status">;
}

export async function buildSnapshot(deps: SnapshotDeps): Promise<Snapshot> {
  let stats: Record<string, unknown> | undefined;
  try {
    const query = { since: parseSince("24h"), limit: 2000 };
    const jobs = await deps.store.recent(query);
    const deliveries = deps.deliveryLog?.list(query).deliveries ?? [];
    stats = { ...computeStats({ jobs, deliveries, since: query.since }), phases: phaseStats(jobs), prompt_phases: phaseStats(jobs.filter((job) => job.adhoc && job.project && job.skill === "prompt")), diagnostics: deps.diagnostics };
  } catch {
    stats = undefined;
  }
  const secrets = deps.secrets();
  const loaded = deps.registry.list();
  const state = deps.serverState?.();
  const health = deps.health?.last();
  const readiness = deps.readiness ? RUNNER_NAMES.map((runner) => deps.readiness?.last(runner)).filter((r): r is NonNullable<typeof r> => Boolean(r)) : [];
  const snapshot: Snapshot = {
    ...(state ? { server: { started_at: state.started_at, version: state.version, host: state.host, port: state.port, ...(state.public_url ? { public_url: state.public_url } : {}) } } : {}),
    skills: loaded.skills.map((skill) => skillSummary(skill, deps.config, secrets) as Snapshot["skills"][number]),
    skill_errors: loaded.errors.map((e) => ({ name: e.name, error: e.error })),
    projects: loaded.projects.map((p) => ({ dir: p.dir, name: projectName(p.dir, deps.home), file: p.file, hooks: p.hooks.map((h) => h.name), ...(p.error ? { error: p.error } : {}), ...(p.errors.length ? { errors: p.errors.map((e) => ({ name: e.name, error: e.error })) } : {}) })),
    schedules: (deps.schedules?.() ?? []) as unknown as Snapshot["schedules"],
    config: configForUpload(deps.config),
    ...(health ? { health: { ok: health.ok, summary: health.summary, generated_at: health.generated_at, deep: health.deep, groups: health.groups } } : {}),
    ...(readiness.length ? { runners: readiness as unknown as Snapshot["runners"] } : {}),
    ...(stats || deps.capacity ? { stats: { ...stats, ...(deps.capacity ? { capacity: deps.capacity } : {}) } } : {}),
    ...(deps.managed ? { managed: deps.managed.status() } : {}),
  };
  return scrubSecrets(snapshot, scrubValues(deps.fileSecrets(), deps.config.cloud));
}

/** Bounded, non-cumulative millisecond buckets. Older agents/jobs are missing, never zero. */
export function phaseStats(jobs: import("../jobs.js").JobRecord[]) {
  const bounds = [1000, 5000, 30000, 60000, 300000, 1800000, 7200000];
  const buckets = () => Array<number>(bounds.length + 1).fill(0);
  const queue = buckets(), preflight = buckets(), run = buckets();
  const add = (samples: number[], ms: number) => {
    if (!Number.isFinite(ms) || ms < 0) return;
    const i = bounds.filter((b) => ms > b).length;
    samples[i] = (samples[i] ?? 0) + 1;
  };
  let started = 0, long = 0, covered = 0, failed = 0;
  const wait_ms: Record<string, number> = {};
  for (const job of jobs) {
    if (job.status === "failed") failed++;
    if (!job.started_at) continue;
    started++;
    const start = Date.parse(job.started_at), created = Date.parse(job.created_at);
    const elapsed = start - created;
    if (elapsed > 30000) long++;
    if (job.finished_at) add(run, Date.parse(job.finished_at) - start);
    if (!job.admission) continue;
    const admitted = Date.parse(job.admission.at);
    add(queue, admitted - created);
    add(preflight, start - admitted);
    for (const [reason, ms] of Object.entries(job.admission.wait_ms)) wait_ms[reason] = (wait_ms[reason] ?? 0) + ms;
    if (elapsed > 30000 && (job.admission.wait_ms.unobserved ?? 0) <= elapsed * 0.05) covered++;
  }
  return { sampled: jobs.length, started, failed, long, covered, bounds_ms: bounds, queue, preflight, run, wait_ms };
}
