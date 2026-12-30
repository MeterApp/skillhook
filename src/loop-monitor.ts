// Notices when the server's event loop could not run for a while: everything it does (accepting webhooks, firing
// schedules, answering the cloud) waits behind such a stall, and a sender that times out first sees its delivery lost.
// Most stalls come from the host, not skillhook: a machine deep in swap pauses every process. The health report's
// "responsiveness" check says how long and how often, so the cloud alerts before deliveries go missing.

import { serverWork, type SyncWork, type WorkTime } from "./sync-work.js";

/** A timer that fires this much later than asked means the loop was blocked (or the process was not scheduled). */
export const STALL_THRESHOLD_MS = 2_000;
/** What `responsiveness` looks back over. */
export const STALL_WINDOW_MS = 60 * 60 * 1000;
/** A sender like GitHub gives up after 10 s; a stall this long loses deliveries. */
export const STALL_FAIL_MS = 10_000;
const TICK_MS = 500;
const KEEP = 500;

export interface Stall {
  at: string;
  ms: number;
  /**
   * CPU time the whole process (every thread) used between the two timer callbacks around the stall. Far below `ms`: the
   * server was waiting (host paging, no CPU left, a blocking file call). Near or above it: skillhook itself was computing.
   */
  cpu_ms: number;
  /** The named work that ran in that time, longest first (src/sync-work.ts). Absent when none of it took 100 ms. */
  during?: WorkTime[];
}

export interface StallSummary {
  window_ms: number;
  count: number;
  max_ms: number;
  total_ms: number;
  last?: Stall;
}

export class LoopMonitor {
  private readonly stalls: Stall[] = [];
  private timer: NodeJS.Timeout | undefined;
  private last = 0;
  private lastCpu = 0;

  constructor(private readonly options: { onStall?: (stall: Stall) => void; now?: () => number; cpuMs?: () => number; thresholdMs?: number; work?: SyncWork } = {}) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private cpu(): number {
    if (this.options.cpuMs) return this.options.cpuMs();
    const { user, system } = process.cpuUsage();
    return (user + system) / 1000;
  }

  start(): void {
    if (this.timer) return;
    this.last = this.now();
    this.lastCpu = this.cpu();
    (this.options.work ?? serverWork).take(); // work before the first interval belongs to no stall
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One timer callback: how much later than TICK_MS after the previous one it ran. Public for tests. */
  tick(): void {
    const now = this.now();
    const late = now - this.last - TICK_MS;
    this.last = now;
    const cpu = this.cpu();
    const cpuMs = cpu - this.lastCpu;
    this.lastCpu = cpu;
    const during = (this.options.work ?? serverWork).take();
    if (late < (this.options.thresholdMs ?? STALL_THRESHOLD_MS)) return;
    const stall = { at: new Date(now - late).toISOString(), ms: Math.round(late), cpu_ms: Math.round(cpuMs), ...(during.length ? { during } : {}) };
    this.stalls.push(stall);
    if (this.stalls.length > KEEP) this.stalls.splice(0, this.stalls.length - KEEP);
    this.options.onStall?.(stall);
  }

  summary(windowMs = STALL_WINDOW_MS): StallSummary {
    const since = this.now() - windowMs;
    const recent = this.stalls.filter((s) => Date.parse(s.at) >= since);
    return {
      window_ms: windowMs,
      count: recent.length,
      max_ms: recent.reduce((max, s) => Math.max(max, s.ms), 0),
      total_ms: recent.reduce((sum, s) => sum + s.ms, 0),
      ...(recent.length ? { last: recent[recent.length - 1] } : {}),
    };
  }
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
}

/** The health row for a summary: ok, warn (stalls a sender might survive) or fail (long enough to lose deliveries). */
export function responsivenessCheck(summary: StallSummary): { status: "ok" | "warn" | "fail"; detail: string; hint?: string } {
  const minutes = Math.round(summary.window_ms / 60_000);
  if (!summary.count) return { status: "ok", detail: `no stalls over ${seconds(STALL_THRESHOLD_MS)} in the last ${minutes} min` };
  const status = summary.max_ms >= STALL_FAIL_MS ? "fail" : "warn";
  return {
    status,
    detail: `the server could not run ${summary.count} time(s) in the last ${minutes} min, for ${seconds(summary.total_ms)} in all, the longest ${seconds(summary.max_ms)}: webhooks waited (senders such as GitHub give up after 10 s) and schedules fired late`,
    hint: "Usually the machine itself: look at the memory check (swap) and the busiest processes (Activity Monitor, top -o mem). The log has a \"server was blocked\" line for each stall; cpu_ms far below ms means skillhook was waiting, not computing, and `during` names what it was doing.",
  };
}
