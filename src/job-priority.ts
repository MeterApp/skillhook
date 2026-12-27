// Jobs give way to the server. A job and everything it starts (builds, tests, browsers) would otherwise compete with
// `serve` as equals, and on a full machine the server then waits for the processor while webhooks time out.
import { getPriority, setPriority } from "node:os";
import { errorMessage } from "./util.js";

/** How much lower than skillhook's own priority a job runs (a Unix nice step). Children inherit it. */
export const JOB_NICE_STEP = 5;
const LOWEST_NICE = 19;

/** Lowers a job just started. Never throws: a job that already ended, or a host that refuses, runs as before. */
export function lowerJobPriority(pid: number | undefined, onError?: (message: string) => void): void {
  if (pid === undefined || process.platform === "win32") return;
  try {
    setPriority(pid, Math.min(LOWEST_NICE, getPriority() + JOB_NICE_STEP));
  } catch (error) {
    if ((error as { info?: { code?: string } }).info?.code !== "ESRCH") onError?.(errorMessage(error));
  }
}
