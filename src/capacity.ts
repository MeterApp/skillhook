// Machine-wide feedback for the daemon queue. Never launch a diagnostic process on the dispatch path.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { cpus, loadavg, type CpuInfo } from "node:os";
import { promisify } from "node:util";
import type { Config } from "./config.js";
import { STALL_FAIL_MS, STALL_THRESHOLD_MS } from "./loop-monitor.js";
import { parseMeminfo } from "./memory.js";

type Policy = Pick<Config, "concurrency" | "concurrency_mode">;
export interface CapacitySignals {
  load_per_cpu?: number;
  cpu_busy_percent?: number;
  memory_available_percent?: number;
  recent_stall_ms?: number;
}

export interface CapacitySnapshot extends CapacitySignals {
  mode: Policy["concurrency_mode"];
  ceiling: number;
  limit: number;
  reason: "configured" | "load" | "cpu" | "memory" | "stall" | "recovering";
}

const SAMPLE_MS = 5_000;
const MEMORY_MS = 15_000;
const STALL_HOLD_MS = 30_000;
const RECOVERY_MS = 15_000;

/**
 * The strongest signal wins. One slot remains so a long busy period never stops all work.
 * Load alone stops at half the ceiling: it counts every runnable process on the host, so builds and CI
 * raise it while agents mostly wait on the network, and holding agents back does not lower it. A host
 * that is really in trouble shows it as event-loop stalls or low memory, which still cut to one slot.
 */
export function capacityTarget(policy: Policy, signals: CapacitySignals): CapacitySnapshot {
  const ceiling = policy.concurrency;
  const target: CapacitySnapshot = { mode: policy.concurrency_mode, ceiling, limit: ceiling, reason: "configured" };
  if (target.mode === "fixed") return target;
  const cap = (limit: number, reason: CapacitySnapshot["reason"]) => {
    if (limit < target.limit) {
      target.limit = limit;
      target.reason = reason;
    }
  };
  const half = Math.ceil(ceiling / 2);
  const quarter = Math.ceil(ceiling / 4);
  const { load_per_cpu: load, cpu_busy_percent: cpu, memory_available_percent: free, recent_stall_ms: stall } = signals;
  if (stall !== undefined && stall >= STALL_THRESHOLD_MS) cap(stall >= STALL_FAIL_MS ? 1 : quarter, "stall");
  if (free !== undefined && Number.isFinite(free) && free >= 0 && free < 15) cap(free < 5 ? 1 : free < 10 ? quarter : half, "memory");
  if (load !== undefined && Number.isFinite(load) && load >= 1.5) cap(half, "load");
  if (cpu !== undefined && cpu >= 95 && cpu <= 100) cap(half, "cpu");
  return { ...signals, ...target };
}

/** Reduce immediately. A long pause in the event loop never earns multiple recovery steps. */
export class CapacityController {
  private limit?: number;
  private nextIncrease = 0;

  update(policy: Policy, signals: CapacitySignals, now: number): CapacitySnapshot {
    const target = capacityTarget(policy, signals);
    if (policy.concurrency_mode === "fixed" || this.limit === undefined || target.limit <= this.limit) {
      this.limit = target.limit;
      this.nextIncrease = now + RECOVERY_MS;
    } else if (now >= this.nextIncrease) {
      this.limit++;
      this.nextIncrease = now + RECOVERY_MS;
    }
    if (this.limit === target.limit) return target;
    return { ...target, limit: this.limit, reason: "recovering" };
  }
}

type CpuTimes = { total: number; idle: number; count: number };

export function cpuTimes(rows: Pick<CpuInfo, "times">[]): CpuTimes {
  let total = 0;
  let idle = 0;
  for (const { times } of rows) {
    total += times.user + times.nice + times.sys + times.irq + times.idle;
    idle += times.idle;
  }
  return { total, idle, count: rows.length };
}

export function cpuSignals(load: number, current: CpuTimes, previous?: CpuTimes): CapacitySignals {
  const signals: CapacitySignals = {};
  if (current.count && Number.isFinite(load) && load >= 0) signals.load_per_cpu = Math.round(100 * load / current.count) / 100;
  if (previous && current.count === previous.count) {
    const total = current.total - previous.total;
    const idle = current.idle - previous.idle;
    if (total > 0 && idle >= 0 && idle <= total) signals.cpu_busy_percent = Math.round(1000 * (1 - idle / total)) / 10;
  }
  return signals;
}

// macOS reclaimable memory is not represented by os.freemem(). Use the same kernel readings
// as the memory health check, without a process listing or treating old swap as current pressure.
const exec = promisify(execFile);
async function memoryAvailable(): Promise<number | undefined> {
  if (process.platform === "darwin") {
    const { stdout } = await exec("/usr/sbin/sysctl", ["-n", "kern.memorystatus_level"], { timeout: 2_000, killSignal: "SIGKILL", env: {} });
    const value = Number(stdout.trim());
    if (stdout.trim() && value >= 0 && value <= 100) return value;
  } else if (process.platform === "linux") {
    const info = parseMeminfo(await readFile("/proc/meminfo", "utf8"));
    if (info?.total && info.available !== undefined && info.available <= info.total) return Math.round(1000 * info.available / info.total) / 10;
  }
  return undefined;
}

/** Avoid a second burst of CLI processes when a daemon health or account sweep runs on a busy host. */
export async function mapProbes<T, R>(items: T[], capacity: CapacitySnapshot | undefined, probe: (item: T) => Promise<R>): Promise<R[]> {
  if (!capacity || capacity.limit >= capacity.ceiling) return Promise.all(items.map(probe));
  const results: R[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await probe(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(capacity.limit, items.length) }, worker));
  return results;
}

export class CapacityMonitor {
  private readonly controller = new CapacityController();
  private previous?: CpuTimes;
  private cpu: CapacitySignals = {};
  private memory?: number;
  private memoryPending = false;
  private nextMemory = 0;
  private stalls: { at: number; ms: number }[] = [];
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly policy: Policy,
    private readonly publish: (snapshot: CapacitySnapshot) => void,
    private readonly sensors = { cpus, loadavg, memoryAvailable },
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.sample(), SAMPLE_MS);
    this.timer.unref();
    this.sample();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  stall(ms: number): void {
    if (!this.timer) return;
    this.stalls.push({ at: performance.now(), ms });
    this.report();
  }

  private report(): void {
    if (!this.timer) return;
    const now = performance.now();
    const signals = { ...this.cpu };
    if (this.memory !== undefined) signals.memory_available_percent = this.memory;
    this.stalls = this.stalls.filter((stall) => now - stall.at < STALL_HOLD_MS);
    if (this.stalls.length) signals.recent_stall_ms = Math.max(...this.stalls.map((stall) => stall.ms));
    this.publish(this.controller.update(this.policy, signals, now));
  }

  sample(): void {
    if (!this.timer) return;
    const now = performance.now();
    if (this.policy.concurrency_mode === "adaptive") {
      try {
        const current = cpuTimes(this.sensors.cpus());
        this.cpu = cpuSignals(this.sensors.loadavg()[0]!, current, this.previous);
        this.previous = current;
      } catch {
        this.cpu = {};
        this.previous = undefined;
      }
      if (!this.memoryPending && now >= this.nextMemory) {
        this.nextMemory = now + MEMORY_MS;
        this.memoryPending = true;
        void this.sensors.memoryAvailable().catch(() => undefined).then((free) => {
          this.memoryPending = false;
          this.memory = free;
          this.report();
        });
      }
    }
    this.report();
  }
}
