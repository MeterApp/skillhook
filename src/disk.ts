import { execFile } from "node:child_process";
import { statfsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
const exec = promisify(execFile);

const GIB = 1024 ** 3;
export const AGENT_DISK_MINIMUM = 20 * GIB;
// Tiny shell relays and maintenance retain room to recover the host.
export const SHELL_DISK_MINIMUM = 256 * 1024 ** 2;

export function diskStatus(free: number, total: number): "ok" | "warn" | "fail" {
  const used = 1 - free / total;
  return free < AGENT_DISK_MINIMUM || used >= 0.90 ? "fail" : used >= 0.85 ? "warn" : "ok";
}

/** Bounded diagnostics on rejection, confined to Skillhook-owned roots. */
export async function diskConsumers(home: string): Promise<string> {
  const sizes = await Promise.all(["workspaces", "jobs", "logs"].map(async (name) => {
    try {
      const { stdout: out } = await exec("du", ["-sk", path.join(home, name)], { encoding: "utf8", timeout: 1500 });
      return { name, kib: Number(out.trim().split(/\s+/)[0]) };
    } catch { return { name, kib: null }; }
  }));
  return sizes.sort((a, b) => (b.kib ?? -1) - (a.kib ?? -1))
    .map(({ name, kib }) => `${name}=${kib === null ? "unmeasured (bounded scan)" : `${(kib / 1024 ** 2).toFixed(1)} GiB`}`).join(", ");
}

/** Room for an agent run in every directory? A directory that cannot be measured counts as room: `assertJobDisk` reports it. */
export function hasAgentDisk(dirs: string[], measure: (dir: string) => { bavail: number | bigint; bsize: number | bigint } = (dir) => statfsSync(dir)): boolean {
  return dirs.every((dir) => {
    try {
      const { bavail, bsize } = measure(dir);
      return !(Number(bavail) * Number(bsize) < AGENT_DISK_MINIMUM);
    } catch { return true; }
  });
}

/** Every attempt, including fallbacks, is checked before preparing/spawning a runner. */
export async function assertJobDisk(jobsDir: string, cwd: string, runner: string, measure: (dir: string) => { bavail: number | bigint; bsize: number | bigint } = (dir) => statfsSync(dir), consumers: (home: string) => string | Promise<string> = diskConsumers): Promise<void> {
  const minimum = runner === "shell" ? SHELL_DISK_MINIMUM : AGENT_DISK_MINIMUM;
  for (const dir of new Set([jobsDir, cwd])) {
    let free: number;
    try {
      const stat = measure(dir);
      free = Number(stat.bavail) * Number(stat.bsize);
      if (!Number.isFinite(free) || free < 0) throw new Error("invalid measurement");
    } catch {
      throw new Error(`Disk preflight: cannot measure free space at ${dir}; refusing to start ${runner}`);
    }
    if (free < minimum) {
      throw new Error(`Disk preflight: ${(free / GIB).toFixed(1)} GiB free at ${dir}; ${runner} needs ${(minimum / GIB).toFixed(2)} GiB. Skillhook consumers: ${await consumers(path.dirname(jobsDir))}. Free regenerable data and replay this job.`);
    }
  }
}
