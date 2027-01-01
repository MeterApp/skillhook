import { describe, expect, it } from "vitest";
import { AGENT_DISK_MINIMUM, assertJobDisk, diskStatus, hasAgentDisk } from "./disk.js";

const GIB = 1024 ** 3;
describe("disk admission", () => {
  it("alerts at 85% and 90%, while keeping an absolute headroom floor", () => {
    expect(diskStatus(151 * GIB, 1000 * GIB)).toBe("ok");
    expect(diskStatus(150 * GIB, 1000 * GIB)).toBe("warn");
    expect(diskStatus(99 * GIB, 1000 * GIB)).toBe("fail");
    expect(diskStatus(19 * GIB, 100 * GIB)).toBe("fail");
  });
  it("waits below the agent floor on either volume and admits at the exact boundary", async () => {
    const dirs = ["/home/jobs", "/workspace"];
    expect(AGENT_DISK_MINIMUM).toBe(20 * GIB);
    for (const low of dirs) {
      const measure = (dir: string) => ({ bavail: (20 * GIB) - Number(dir === low), bsize: 1 });
      expect(hasAgentDisk(dirs, measure)).toBe(false);
      await expect(assertJobDisk("/home/jobs", "/workspace", "claude", measure, () => "")).rejects.toThrow(low);
    }
    const atFloor = () => ({ bavail: 20 * GIB, bsize: 1 });
    expect(hasAgentDisk(dirs, atFloor)).toBe(true);
    await expect(assertJobDisk("/home/jobs", "/workspace", "claude", atFloor)).resolves.toBeUndefined();
  });
  it("checks both job and workspace volumes and names consumers before rejecting", async () => {
    const measure = (dir: string) => ({ bavail: dir === "/workspace" ? GIB : 100 * GIB, bsize: 1 });
    await expect(assertJobDisk("/home/jobs", "/workspace", "codex", measure, () => "workspaces=80 GiB")).rejects.toThrow(/1.0 GiB.*workspace.*20.00 GiB.*workspaces=80 GiB/);
    await expect(assertJobDisk("/home/jobs", "/workspace", "claude", measure, () => "jobs=4 GiB")).rejects.toThrow(/Disk preflight/);
  });
  it("refuses every runner on a full or unmeasurable disk", async () => {
    for (const runner of ["codex", "claude", "shell"]) {
      await expect(assertJobDisk("/home/jobs", "/workspace", runner, () => ({ bavail: 0, bsize: 1 }), () => "logs=2 GiB")).rejects.toThrow(/Disk preflight/);
      await expect(assertJobDisk("/home/jobs", "/workspace", runner, () => { throw new Error("unavailable"); })).rejects.toThrow(/cannot measure/);
    }
  });
  it("allows small shell maintenance to recover a host below the agent floor", async () => {
    await expect(assertJobDisk("/home/jobs", "/workspace", "shell", () => ({ bavail: GIB, bsize: 1 }))).resolves.toBeUndefined();
  });
});
