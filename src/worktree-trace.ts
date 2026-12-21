// Optional per-worktree attribution. Inspect only descendants already selected by the job sampler.
// A configured parent directory is a boundary. Only the label and one child name may leave the host.
import { execFile } from "node:child_process";
import { readlink, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expandTilde } from "./util.js";
import type { JobResources, ResourcePoint } from "./resource-trace.js";

type Root = { label: string; path: string };
type Reading = { bytes: number; id: string };
export type Usage = { pid: number; rss: number; delta: number };
export type WorktreeSpan = Omit<JobResources, "worktrees"> & { label: string; first_at: string; last_at: string };
type Entry = { span: WorktreeSpan; dir: string; identity?: string };

const exec = promisify(execFile);
const LIMIT = 64;
const MAX_SPANS = 8;

/** lsof -F0 terminates fields with NUL. Newlines can occur inside a filename, never parse them as records. */
export function parseCwds(stdout: string, wanted: ReadonlySet<number>): Map<number, string> {
  const dirs = new Map<number, string>();
  let pid = 0;
  for (const raw of stdout.split("\0")) {
    const field = raw.startsWith("\n") ? raw.slice(1) : raw;
    if (field.startsWith("p")) pid = Number(field.slice(1));
    if (field.startsWith("n/") && wanted.has(pid)) dirs.set(pid, field.slice(1));
  }
  return dirs;
}

async function processDirs(pids: number[]): Promise<Map<number, string>> {
  if (!pids.length) return new Map();
  if (process.platform === "darwin") {
    const { stdout } = await exec("/usr/sbin/lsof", ["-nP", "-w", "-a", "-p", pids.join(","), "-d", "cwd", "-F0pn"],
      { timeout: 1000, killSignal: "SIGKILL", env: { LC_ALL: "C" }, maxBuffer: 512 * 1024 });
    return parseCwds(stdout, new Set(pids));
  }
  const dirs = new Map<number, string>();
  if (process.platform === "linux") {
    await Promise.all(pids.map(async (pid) => {
      const dir = await readlink(`/proc/${pid}/cwd`).catch(() => undefined);
      if (dir && !dir.endsWith(" (deleted)")) dirs.set(pid, dir);
    }));
  }
  return dirs;
}

export class WorktreeTracker {
  readonly spans: WorktreeSpan[] = [];
  private entries = new Map<string, Entry>();
  private partial = false;

  private constructor(
    private readonly roots: Root[],
    private readonly workingDirectory: string,
    private readonly measure: (cwd: string) => Promise<Reading | undefined>,
    private readonly read: typeof processDirs,
  ) {}

  static async open(config: Record<string, string>, cwd: string, measure: WorktreeTracker["measure"], read = processDirs): Promise<WorktreeTracker | undefined> {
    const roots: Root[] = [];
    const home = await realpath(homedir()).catch(() => homedir());
    for (const [label, raw] of Object.entries(config).slice(0, 8)) {
      const dir = await realpath(expandTilde(raw)).catch(() => undefined);
      if (!dir || dir === path.parse(dir).root || dir === home || home.startsWith(dir + path.sep)) continue;
      roots.push({ label, path: dir });
    }
    if (!roots.length) return;
    roots.sort((a, b) => b.path.length - a.path.length);
    return new WorktreeTracker(roots, path.resolve(cwd), measure, read);
  }

  private async entryFor(cwd: string, at: string): Promise<Entry | undefined> {
    const root = this.roots.find((r) => cwd.startsWith(r.path + path.sep));
    if (!root) return;
    const name = cwd.slice(root.path.length + 1).split(path.sep, 1)[0]!;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(name)) return;
    const dir = path.join(root.path, name);
    // The job directory is already measured. Do not count it as an additional worktree.
    if (dir === this.workingDirectory || this.workingDirectory.startsWith(dir + path.sep)) return;
    const entry = this.entries.get(dir);
    if (entry) return entry;
    if (this.entries.size >= MAX_SPANS) {
      this.partial = true;
      return;
    }
    if (await realpath(dir).catch(() => undefined) !== dir) return;
    const span: WorktreeSpan = { label: root.label + "/" + name, first_at: at, last_at: at, observations: 0, missed: 0,
      peak_processes: 0, peak_rss_bytes: 0, cpu_ms: 0, samples: [] };
    const created: Entry = { span, dir };
    this.entries.set(dir, created);
    this.spans.push(span);
    return created;
  }

  /** Delta CPU is assigned to the directory observed at the end of the sampling interval. */
  async sample(rows: Usage[], now: number, after: boolean): Promise<void> {
    const at = new Date(now).toISOString();
    if (rows.length > LIMIT) this.partial = true;
    const selected = rows.slice(0, LIMIT);
    const dirs = await this.read(selected.map((row) => row.pid));
    const groups = new Map<Entry, Usage[]>();
    for (const row of selected) {
      const cwd = dirs.get(row.pid);
      if (!cwd) {
        this.partial = true;
        continue;
      }
      const entry = await this.entryFor(cwd, at);
      if (!entry) continue;
      const group = groups.get(entry) ?? [];
      group.push(row);
      groups.set(entry, group);
    }
    const first: Promise<void>[] = [];
    for (const entry of this.entries.values()) {
      const { span } = entry;
      const group = groups.get(entry) ?? [];
      const stats: ResourcePoint = {
        at, processes: group.length, rss_bytes: group.reduce((sum, row) => sum + row.rss, 0),
        cpu_ms: group.reduce((sum, row) => sum + row.delta, 0),
      };
      if (this.partial) span.missed++;
      if (after) {
        if (!this.partial || group.length) span.after_exit = { ...stats, pids: group.slice(0, 12).map((row) => row.pid) };
        continue;
      }
      if (!group.length) continue;
      if (!span.directory) {
        span.directory = {};
        first.push(this.scan(entry, "before_bytes"));
      }
      span.last_at = at;
      span.observations++;
      span.peak_processes = Math.max(span.peak_processes, stats.processes);
      span.peak_rss_bytes = Math.max(span.peak_rss_bytes, stats.rss_bytes);
      span.cpu_ms += stats.cpu_ms;
      // Keep the first observation and a rolling tail for each of at most eight worktrees.
      if (span.samples.length === 12) span.samples.splice(1, 1);
      span.samples.push({ ...stats, cpu_ms: span.cpu_ms });
    }
    this.partial = false;
    await Promise.all(first);
  }

  private async scan(entry: Entry, key: "before_bytes" | "after_bytes" | "checked_bytes"): Promise<void> {
    const { dir, span } = entry;
    if (await realpath(dir).catch(() => undefined) !== dir) return;
    if (entry.identity) {
      const info = await stat(dir).catch(() => undefined);
      if (!info || `${info.dev}:${info.ino}` !== entry.identity) return;
    }
    const reading = await this.measure(dir);
    if (!reading || (entry.identity && entry.identity !== reading.id)) return;
    entry.identity = reading.id;
    span.directory ??= {};
    span.directory[key] = reading.bytes;
    if (key === "checked_bytes") span.directory.checked_at = new Date().toISOString();
  }

  async finish(later: boolean): Promise<void> {
    await Promise.all([...this.entries.values()].map((e) => this.scan(e, later ? "checked_bytes" : "after_bytes")));
  }
}
