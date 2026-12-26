import { spawn } from "node:child_process";
import { once } from "node:events";
import { getPriority } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { JOB_NICE_STEP, lowerJobPriority } from "./job-priority.js";

describe.skipIf(process.platform === "win32")("lowerJobPriority", () => {
  it("lowers the job and what it starts, not skillhook", async () => {
    const own = getPriority();
    // Waits for a line, then starts a child that prints its own priority.
    const script = `process.stdin.once("data", () => { require("node:child_process").spawn(process.execPath, ["-p", "os.getPriority()"], { stdio: ["ignore", "inherit", "inherit"] }).on("exit", () => process.exit()); });`;
    const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    lowerJobPriority(child.pid);
    const expected = Math.min(19, own + JOB_NICE_STEP);
    expect(getPriority(child.pid)).toBe(expected);
    child.stdin.write("go\n");
    await once(child, "close");
    expect(Number(out)).toBe(expected);
    expect(getPriority()).toBe(own);
  });

  it("says nothing about a job that already ended or never started", async () => {
    const child = spawn(process.execPath, ["-e", ""]);
    await once(child, "close");
    const onError = vi.fn();
    lowerJobPriority(child.pid, onError);
    lowerJobPriority(undefined, onError);
    expect(onError).not.toHaveBeenCalled();
  });
});
