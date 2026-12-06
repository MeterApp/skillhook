// How close the machine is to running out of memory. A host deep in swap pauses every process, the server included:
// webhooks wait until their senders give up, schedules fire minutes late and runner checks time out. The "memory" health
// check names the swap in use and the processes holding the most memory, which is usually where the fix is.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const GIB = 1024 ** 3;

export interface MemoryFacts {
  swap_total_bytes: number;
  swap_used_bytes: number;
  /** macOS adds swap files as it needs them, so its swap is nearly always "full": judge it against the RAM instead. */
  swap_grows?: boolean;
  /** Physical memory. */
  total_bytes?: number;
  /** Linux: MemAvailable. */
  available_bytes?: number;
  /** macOS: `kern.memorystatus_level`, the share of memory the kernel counts as free (what `memory_pressure` prints). */
  free_percent?: number;
  top: { name: string; rss_bytes: number }[];
}

const UNIT: Record<string, number> = { K: 1024, M: 1024 ** 2, G: GIB, T: 1024 ** 4 };

/** `sysctl -n vm.swapusage`: `total = 28672.00M  used = 27225.12M  free = 1446.88M  (encrypted)`. */
export function parseDarwinSwap(text: string): { total: number; used: number } | undefined {
  const field = (name: string) => {
    const m = new RegExp(`${name} = ([\\d.]+)([KMGT])`).exec(text);
    return m ? Number(m[1]) * (UNIT[m[2] as string] ?? 1) : undefined;
  };
  const total = field("total");
  const used = field("used");
  return total === undefined || used === undefined ? undefined : { total, used };
}

/** `/proc/meminfo` (values in kB). */
export function parseMeminfo(text: string): { total: number; available?: number; swapTotal: number; swapFree: number } | undefined {
  const kb = (name: string) => {
    const m = new RegExp(`^${name}:\\s+(\\d+) kB`, "m").exec(text);
    return m ? Number(m[1]) * 1024 : undefined;
  };
  const total = kb("MemTotal");
  if (total === undefined) return undefined;
  return { total, available: kb("MemAvailable"), swapTotal: kb("SwapTotal") ?? 0, swapFree: kb("SwapFree") ?? 0 };
}

/** `ps -axo rss=,comm=`: resident kB and the command; the busiest few by memory, names without their directories. */
export function parsePsTop(text: string, count = 3): { name: string; rss_bytes: number }[] {
  const rows: { name: string; rss_bytes: number }[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const name = (m[2] as string).split("/").pop() || (m[2] as string);
    rows.push({ name, rss_bytes: Number(m[1]) * 1024 });
  }
  return rows.sort((a, b) => b.rss_bytes - a.rss_bytes).slice(0, count);
}

export async function readMemory(platform = process.platform): Promise<MemoryFacts | undefined> {
  const top = await exec("ps", ["-axo", "rss=,comm="], { timeout: 3_000, maxBuffer: 4 * 1024 * 1024 }).then(({ stdout }) => parsePsTop(stdout), () => []);
  if (platform === "darwin") {
    const sysctl = (name: string) => exec("sysctl", ["-n", name], { timeout: 3_000 }).then(({ stdout }) => stdout.trim(), () => "");
    const [swapText, memsize, level] = await Promise.all([sysctl("vm.swapusage"), sysctl("hw.memsize"), sysctl("kern.memorystatus_level")]);
    const swap = parseDarwinSwap(swapText);
    if (!swap) return undefined;
    const total = Number(memsize);
    const free = Number(level);
    return { swap_total_bytes: swap.total, swap_used_bytes: swap.used, swap_grows: true, ...(total > 0 ? { total_bytes: total } : {}), ...(level && Number.isFinite(free) ? { free_percent: free } : {}), top };
  }
  if (platform === "linux") {
    const info = await readFile("/proc/meminfo", "utf8").then(parseMeminfo, () => undefined);
    return info ? { swap_total_bytes: info.swapTotal, swap_used_bytes: info.swapTotal - info.swapFree, total_bytes: info.total, ...(info.available !== undefined ? { available_bytes: info.available } : {}), top } : undefined;
  }
  return undefined;
}

function gib(bytes: number): string {
  return `${(bytes / GIB).toFixed(1)} GiB`;
}

/**
 * Swap that is a large share of the RAM means the machine pages constantly; with a fixed swap (Linux), swap nearly full
 * means it is about to freeze or kill processes. On the Mac mini that stalled for minutes, 27 GiB of swap sat beside
 * 64 GiB of RAM (42 %); a busy laptop with 8 GiB of swap beside 48 GiB (17 %) did not stall.
 */
export function memoryCheck(facts: MemoryFacts): { status: "ok" | "warn" | "fail"; detail: string; hint?: string } {
  const ofRam = facts.total_bytes ? facts.swap_used_bytes / facts.total_bytes : undefined;
  const ofSwap = facts.swap_total_bytes > 0 ? facts.swap_used_bytes / facts.swap_total_bytes : 0;
  const lowAvailable = facts.available_bytes !== undefined && facts.total_bytes ? facts.available_bytes / facts.total_bytes < 0.05 : false;
  const fail = (ofRam !== undefined && ofRam >= 0.4) || (!facts.swap_grows && ofSwap >= 0.9 && facts.swap_used_bytes >= GIB) || lowAvailable || (facts.free_percent !== undefined && facts.free_percent < 10);
  const warn = (ofRam !== undefined && ofRam >= 0.2 && facts.swap_used_bytes >= 2 * GIB) || (!facts.swap_grows && ofSwap >= 0.5 && facts.swap_used_bytes >= 2 * GIB) || (facts.free_percent !== undefined && facts.free_percent < 20);
  const status = fail ? "fail" : warn ? "warn" : "ok";
  const swap = facts.swap_used_bytes > 0 ? `swap ${gib(facts.swap_used_bytes)} used${facts.total_bytes ? ` beside ${gib(facts.total_bytes)} of RAM` : ` of ${gib(facts.swap_total_bytes)}`}` : "no swap in use";
  const available = facts.available_bytes !== undefined ? `, ${gib(facts.available_bytes)} available` : "";
  const top = facts.top.length ? `; most memory: ${facts.top.map((p) => `${p.name} ${gib(p.rss_bytes)}`).join(", ")}` : "";
  if (status === "ok") return { status, detail: `${swap}${available}${top}` };
  return {
    status,
    detail: `${swap}${available}${top}: the machine is paging, which stalls the server (late webhooks and schedules) and every job`,
    hint: "Free memory: quit or restart the process holding the most (a system daemon such as fseventsd that grew for days comes back small after a restart: sudo killall fseventsd), lower skillhook's concurrency, or restart the machine when it is idle.",
  };
}
