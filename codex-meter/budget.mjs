import { closeSync, mkdirSync, openSync, readdirSync } from "node:fs";
import { join } from "node:path";

// One exclusive reservation per invocation. This works across daemons and concurrent
// children without a read/modify/write race. Retention of job logs cannot reset it.
export function reserve(jobs, limit, now = new Date()) {
  if (!Number.isSafeInteger(limit) || limit <= 0) return false;
  const dir = join(jobs, ".codex-budget", now.toISOString().slice(0, 10));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (let slot = readdirSync(dir).length; slot < limit; slot++) {
    try {
      closeSync(openSync(join(dir, String(slot)), "wx", 0o600));
      return true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  return false;
}
