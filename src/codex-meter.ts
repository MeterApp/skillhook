import { accessSync, closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { reserve } from "../codex-meter/budget.mjs";
import { isPlainObject } from "./util.js";
import type { RunnerName } from "./config.js";

const meter = fileURLToPath(new URL("../codex-meter", import.meta.url));
export const budgetError = "Codex daily invocation budget exhausted or paused";

function executable(file: string): boolean {
  try { accessSync(file, constants.X_OK); return true; } catch { return false; }
}

/** The wrapper ships in the package, so it is absent while npm replaces an installed version under a running server. */
export class MeterMissingError extends Error {
  constructor() { super("Skillhook Codex meter is missing or not executable"); }
}
export function meterInstalled(): boolean {
  return executable(path.join(meter, "codex"));
}

/** Called immediately before a real spawn, never during previews or readiness probes. */
export function meterCodex(runner: RunnerName, dir: string, env: Record<string, string>, configured?: number, installed = meterInstalled): boolean {
  const limit = env.SKILLHOOK_CODEX_DISABLED === "1" || env.SKILLHOOK_CODEX_DAILY_BUDGET === "0" ? 0 : configured;
  delete env.SKILLHOOK_CODEX_DAILY_BUDGET;
  if (limit !== undefined) env.SKILLHOOK_CODEX_DAILY_BUDGET = String(limit);
  if (runner === "codex") return limit === undefined || reserve(path.dirname(dir), limit);
  if (limit === 0) {
    env.SKILLHOOK_CODEX_DISABLED = "1";
    // Also prevent an absolute CLI path from using the usual ChatGPT login.
    env.CODEX_HOME = "/dev/null/codex-paused";
  }
  const dirs = (env.PATH ?? "").split(path.delimiter).filter((p) => p && p !== meter);
  const real = dirs.filter(path.isAbsolute).map((p) => path.join(p, "codex")).find(executable);
  if (!real && limit === undefined) return true;
  if (!installed()) throw new MeterMissingError();
  env.SKILLHOOK_CODEX_EXECUTABLE = real ?? "";
  env.PATH = [meter, ...dirs].join(path.delimiter);
  return true;
}

const fields = ["calls", "measured", "turns", "blocked", "input_tokens", "cached_input_tokens", "output_tokens"] as const;
export type NestedCodex = Record<(typeof fields)[number], number>;
export function emptyCounters(): NestedCodex {
  return { calls: 0, measured: 0, turns: 0, blocked: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 };
}
export function addCounters(total: NestedCodex, row: unknown): void {
  if (!isPlainObject(row)) return;
  for (const key of fields) {
    const n = row[key];
    if (typeof n === "number" && Number.isSafeInteger(n) && n > 0) total[key] += n;
  }
}

/** Reads only numeric counters, including earlier attempts. Never ingest child prompts or log text. */
export function withNestedCodex(dir: string, usage: unknown): unknown {
  let fd;
  try {
    fd = openSync(path.join(dir, "codex-usage.jsonl"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return usage;
    return { ...(isPlainObject(usage) ? usage : {}), codex_meter_error: true };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error("Invalid Codex counters");
    const totals = emptyCounters();
    for (const line of readFileSync(fd, "utf8").split("\n")) if (line) addCounters(totals, JSON.parse(line));
    const out = { ...(isPlainObject(usage) ? usage : {}), nested_codex: totals } as Record<string, unknown>;
    for (const key of ["input_tokens", "cached_input_tokens", "output_tokens"] as const) {
      out[key] = (typeof out[key] === "number" ? out[key] : 0) + totals[key];
    }
    return out;
  } catch {
    return { ...(isPlainObject(usage) ? usage : {}), codex_meter_error: true };
  } finally {
    closeSync(fd);
  }
}
