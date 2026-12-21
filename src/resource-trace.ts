// Only counters and explicitly enabled worktree labels leave the sampler. Never read argv or process environments.
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { WorktreeTracker, type Usage, type WorktreeSpan } from "./worktree-trace.js";

const exec = promisify(execFile);
const options = { timeout: 1500, killSignal: "SIGKILL" as const, env: { LC_ALL: "C" }, maxBuffer: 4 * 1024 * 1024 };
const INTERVAL = 5_000;
const MAX_POINTS = 48;

export interface ResourcePoint {
  at: string;
  processes: number;
  rss_bytes: number;
  cpu_ms: number;
}

export interface JobResources {
  observations: number;
  missed: number;
  peak_processes: number;
  peak_rss_bytes: number;
  /** CPU time actually observed across process lifetimes, including earlier attempts. */
  cpu_ms: number;
  samples: ResourcePoint[];
  worktrees?: WorktreeSpan[];
  directory?: { before_bytes?: number; after_bytes?: number; checked_bytes?: number; checked_at?: string };
  /** A later observation, never a claim that cleanup is safe. CPU here is the increment since the last live sample. */
  after_exit?: ResourcePoint & { pids: number[] };
}

interface ProcessRow {
  pid: number;
  parent: number;
  group: number;
  rss: number;
  cpu: number;
  start: string;
}

/** macOS MM:SS.hh and Linux [DD-]HH:MM:SS. */
function cpuMillis(text: string): number {
  const days = text.split("-");
  const fields = days.pop()!.split(":").map(Number);
  if (days.length > 1 || fields.length < 2 || fields.length > 3) return NaN;
  return Math.round(((Number(days[0] ?? 0) * 24 + (fields.at(-3) ?? 0)) * 3600 + fields.at(-2)! * 60 + fields.at(-1)!) * 1000);
}

export function processRows(text: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields.length !== 11 || fields[10]!.startsWith("Z")) continue;
    const pid = Number(fields[0]);
    const parent = Number(fields[1]);
    const group = Number(fields[2]);
    const rss = Number(fields[3]) * 1024;
    const cpu = cpuMillis(fields[4]!);
    if (pid <= 0 || ![pid, parent, group, rss, cpu].every((n) => Number.isSafeInteger(n) && n >= 0)) continue;
    rows.push({ pid, parent, group, rss, cpu, start: fields.slice(5, 10).join(" ") });
  }
  return rows;
}

async function readTable(): Promise<ProcessRow[]> {
  const { stdout } = await exec("/bin/ps", ["-axo", "pid=,ppid=,pgid=,rss=,time=,lstart=,stat="], options);
  const rows = processRows(stdout);
  if (!rows.length) throw new Error("No process samples");
  return rows;
}

// Two scans at most across the whole queue. A busy disk or a replaced directory is a gap, never zero.
let scans = 0;
export async function measureDirectory(cwd: string): Promise<{ bytes: number; id: string } | undefined> {
  const dir = path.resolve(cwd);
  if (scans >= 2 || dir === path.parse(dir).root || dir === homedir()) return;
  scans++;
  try {
    const info = await stat(dir);
    if (!info.isDirectory()) return;
    const { stdout } = await exec("/usr/bin/du", ["-skx", dir], options);
    const bytes = Number(stdout.split(/\s+/, 1)[0]) * 1024;
    if (Number.isSafeInteger(bytes) && bytes >= 0) return { bytes, id: `${info.dev}:${info.ino}` };
  } catch {
    // Instrumentation must never block a run on a missing tool or a permission error.
  } finally {
    scans--;
  }
}

/** Track a detached runner's group and descendants. A child that changes group is tracked by pid AND start. */
export class JobTrace {
  readonly data: JobResources = { observations: 0, missed: 0, peak_processes: 0, peak_rss_bytes: 0, cpu_ms: 0, samples: [] };
  private active = new Map<number, ProcessRow>();
  private roots = new Map<number, string | undefined>();
  private directory?: { cwd: string; id: string };
  private worktrees?: WorktreeTracker;
  private pending?: Promise<void>;
  private stride = 1;
  private lastPublished = Date.now();

  async beginDirectory(cwd: string, roots?: Record<string, string>): Promise<void> {
    if (this.data.directory) return;
    const [reading, tracker] = await Promise.all([measureDirectory(cwd),
      roots ? WorktreeTracker.open(roots,cwd,measureDirectory).catch(() => undefined) : undefined]);
    if (tracker) {
      this.worktrees = tracker;
      this.data.worktrees = tracker.spans;
    }
    this.data.directory = { before_bytes: reading?.bytes };
    if (reading) this.directory = { cwd, id: reading.id };
  }

  async endDirectory(later = false): Promise<void> {
    await this.pending;
    await Promise.all([this.finishDirectory(later), this.worktrees?.finish(later).catch(() => { this.data.missed++; })]);
  }

  private async finishDirectory(later: boolean): Promise<void> {
    if (!this.directory || !this.data.directory) return;
    const reading = await measureDirectory(this.directory.cwd);
    if (reading?.id !== this.directory.id) return;
    if (later) {
      this.data.directory.checked_bytes = reading.bytes;
      this.data.directory.checked_at = new Date().toISOString();
    } else {
      this.data.directory.after_bytes = reading.bytes;
    }
  }

  start(pid: number): void {
    this.roots.set(pid, undefined);
  }

  private tree(rows: ProcessRow[], later: boolean): Map<number, ProcessRow> {
    const children = new Map<number, ProcessRow[]>();
    const selected = new Map<number, ProcessRow>();
    for (const row of rows) {
      if (this.roots.has(row.pid)) {
        const start = this.roots.get(row.pid);
        if ((start && start !== row.start) || row.pid !== row.group || later) this.roots.delete(row.pid);
        else this.roots.set(row.pid, row.start);
      }
      if (this.active.get(row.pid)?.start === row.start) selected.set(row.pid, row);
      const siblings = children.get(row.parent) ?? [];
      siblings.push(row);
      children.set(row.parent, siblings);
    }
    // Once a process group disappears never adopt a new group with the same number.
    const seen = new Set<number>();
    for (const row of rows) {
      if (!this.roots.has(row.group)) continue;
      seen.add(row.group);
      selected.set(row.pid, row);
    }
    for (const [root, start] of this.roots) if (start && !seen.has(root)) this.roots.delete(root);
    // Map iterators visit newly added entries, including grandchildren in arbitrary ps order.
    for (const row of selected.values()) {
      for (const child of children.get(row.pid) ?? []) selected.set(child.pid, child);
    }
    return selected;
  }

  observe(rows: ProcessRow[], now: number, later = false, includeWorktrees = true): Promise<void> | undefined {
    const current = this.tree(rows, later);
    if (!later && !current.size) {
      this.active.clear();
      return;
    }
    let cpu = 0;
    let rss = 0;
    const usage: Usage[] = [];
    for (const row of current.values()) {
      const previous = this.active.get(row.pid);
      const delta = Math.max(0, row.cpu - (previous?.start === row.start ? previous.cpu : 0));
      cpu += delta;
      if (this.worktrees) usage.push({ pid: row.pid, rss: row.rss, delta });
      rss += row.rss;
    }
    const at = new Date(now).toISOString();
    const processes = current.size;
    this.active = current;
    if (this.worktrees && includeWorktrees) {
      if (this.pending) this.data.missed++;
      else this.pending = this.worktrees.sample(usage, now, later)
        .catch(() => { this.data.missed++; }).finally(() => { this.pending = undefined; });
    }
    if (later) {
      this.data.after_exit = { at, processes, rss_bytes: rss, cpu_ms: cpu, pids: [...current.keys()].slice(0, 12) };
      return this.pending;
    }
    const data = this.data;
    data.cpu_ms += cpu;
    data.peak_rss_bytes = Math.max(data.peak_rss_bytes, rss);
    data.peak_processes = Math.max(data.peak_processes, processes);
    // Downsample the full span rather than forgetting how a long run began. Keep exact peaks separately.
    if (data.observations++ % this.stride !== 0) return this.pending;
    if (data.samples.length >= MAX_POINTS) {
      data.samples = data.samples.filter((_, index) => index % 2 === 0);
      this.stride *= 2;
    }
    data.samples.push({ at, processes, rss_bytes: rss, cpu_ms: data.cpu_ms });
    return this.pending;
  }

  publishDue(now: number): boolean {
    if (now - this.lastPublished < 60_000) return false;
    this.lastPublished = now;
    return true;
  }
}

/** One process table per tick for all jobs. A delayed check holds no process handles or job contents. */
export class ResourceMonitor {
  private running = new Map<JobTrace, (data: JobResources) => void>();
  private checks = new Set<NodeJS.Timeout>();
  private timer?: NodeJS.Timeout;
  private reading?: Promise<ProcessRow[] | undefined>;
  private pending = new Set<JobTrace>();
  private firstTick?: NodeJS.Immediate;

  constructor(private readonly read = readTable) {}

  private table() {
    this.reading ??= this.read().catch(() => undefined).finally(() => { this.reading = undefined; });
    return this.reading;
  }

  watch(trace: JobTrace, pid: number, publish: (data: JobResources) => void): void {
    trace.start(pid);
    this.running.set(trace, publish);
    if (!this.timer) {
      this.timer = setInterval(() => { void this.tick(); }, INTERVAL);
      this.timer.unref();
    }
    this.pending.add(trace);
    this.firstTick ??= setImmediate(() => {
      this.firstTick = undefined;
      void this.tick([...this.pending]);
      this.pending.clear();
    });
  }

  private async tick(traces = [...this.running.keys()]): Promise<void> {
    const rows = await this.table();
    const now = Date.now();
    for (const trace of traces) {
      const publish = this.running.get(trace);
      if (!publish) continue;
      if (rows) trace.observe(rows, now);
      else trace.data.missed++;
      if (trace.publishDue(now)) publish(structuredClone(trace.data));
    }
  }

  unwatch(trace: JobTrace): void {
    this.pending.delete(trace);
    this.running.delete(trace);
    if (!this.running.size) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  checkLater(trace: JobTrace, mode: () => "off" | "processes" | "directory", publish: (data: JobResources) => void): void {
    // Bound retained state on machines handling many tiny shell jobs.
    if (this.checks.size >= 256) return;
    const timer = setTimeout(async () => {
      try {
        if (mode() === "off") return;
        const [rows] = await Promise.all([this.table(), mode() === "directory" ? trace.endDirectory(true) : undefined]);
        if (rows) await trace.observe(rows, Date.now(), true, mode() === "directory");
        else trace.data.missed++;
        if (this.checks.has(timer)) publish(trace.data);
      } finally {
        this.checks.delete(timer);
      }
    }, 60_000);
    timer.unref();
    this.checks.add(timer);
  }

  stop(): void {
    clearImmediate(this.firstTick);
    this.firstTick = undefined;
    this.pending.clear();
    clearInterval(this.timer);
    this.timer = undefined;
    this.running.clear();
    for (const timer of this.checks) clearTimeout(timer);
    this.checks.clear();
  }
}
