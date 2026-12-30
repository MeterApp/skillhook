import { spawn, type ChildProcess } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { serviceHomeOf } from "./service.js";
import { askSupervisor, readWindowsService, signInCommand, STOP_MESSAGE, supervise, supervisorAddress, windowsServiceFile } from "./service-windows.js";
import { tempHome } from "./test-support/helpers.js";

const GRACEFUL = `process.on("message", (m) => { if (m === ${JSON.stringify(STOP_MESSAGE)}) process.exit(0); });`;
const addresses: string[] = [];

function setup(script = GRACEFUL) {
  const address = supervisorAddress(path.join(tempHome().home, "service.json"));
  addresses.push(address);
  const children: ChildProcess[] = [];
  const start = () => {
    const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
    children.push(child);
    return child;
  };
  return { address, children, start };
}

async function until<T>(read: () => Promise<T | undefined> | T | undefined): Promise<T> {
  for (let i = 0; i < 400; i++) {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("timed out");
}

const serverPid = (address: string, not?: number) => until(async () => {
  const pid = (await askSupervisor(address, "status"))?.pid;
  return pid === not ? undefined : pid;
});

afterEach(async () => {
  for (const address of addresses.splice(0)) await askSupervisor(address, "stop");
});

describe("Windows service supervisor", () => {
  it("starts the server again after it is killed, restarts it on request and stops it for good", async () => {
    const { address, children, start } = setup();
    const done = supervise({ address, start, minDelayMs: 10 });
    const first = await serverPid(address);
    process.kill(first, "SIGKILL");
    const second = await serverPid(address, first);
    await askSupervisor(address, "restart");
    const third = await serverPid(address, second);
    expect(new Set([first, second, third]).size).toBe(3);
    await askSupervisor(address, "stop");
    expect(await done).toBe(true);
    expect(await askSupervisor(address, "status")).toBeUndefined();
    expect(children).toHaveLength(3);
    expect(children.every((c) => c.exitCode !== null || c.signalCode !== null)).toBe(true);
  });

  it("leaves a second supervisor out, and lets a new one start right after a stop", async () => {
    const { address, start } = setup();
    const first = supervise({ address, start, minDelayMs: 10 });
    await serverPid(address);
    expect(await supervise({ address, start, minDelayMs: 10 })).toBe(false);
    await askSupervisor(address, "stop");
    const next = supervise({ address, start, minDelayMs: 10 });
    await serverPid(address);
    await askSupervisor(address, "stop");
    expect(await Promise.all([first, next])).toEqual([true, true]);
  });

  it("kills a server that does not stop when asked", async () => {
    const { address, children, start } = setup("setInterval(() => {}, 1000); process.on('message', () => {});");
    const done = supervise({ address, start, stopMs: 50 });
    await serverPid(address);
    await askSupervisor(address, "stop");
    expect(await done).toBe(true);
    expect(children[0]?.signalCode).toBe("SIGKILL");
  });

  it("waits while another server serves the home, and can be stopped then", async () => {
    const { address, children, start } = setup();
    const done = supervise({ address, start, ready: async (stopping) => { while (!stopping()) await new Promise((r) => setTimeout(r, 5)); } });
    expect((await until(() => askSupervisor(address, "status"))).pid).toBeUndefined();
    await askSupervisor(address, "stop");
    expect(await done).toBe(true);
    expect(children).toHaveLength(0);
  });
});

describe("Windows service files", () => {
  it("quotes the sign-in command for paths with spaces", () => {
    expect(signInCommand("C:\\Program Files\\nodejs\\node.exe", "C:\\Users\\A B\\dist\\cli.js")).toBe('"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\A B\\dist\\cli.js" service start');
  });

  it("reads which home the service serves, and nothing from a broken file", () => {
    const file = path.join(tempHome().home, "service.json");
    expect(readWindowsService(file)).toBeUndefined();
    writeFileSync(file, JSON.stringify({ home: "C:\\Users\\a\\.skillhook", log: "x" }));
    expect(readWindowsService(file)?.home).toBe("C:\\Users\\a\\.skillhook");
    expect(serviceHomeOf('{"home":"C:\\\\Users\\\\a\\\\.skillhook"}')).toBe("C:\\Users\\a\\.skillhook");
    writeFileSync(file, "{");
    expect(readWindowsService(file)).toBeUndefined();
    rmSync(file);
  });

  it("uses one pipe per user", () => {
    expect(windowsServiceFile({ LOCALAPPDATA: path.join("x", "Local") })).toBe(path.join("x", "Local", "skillhook", "service.json"));
    expect(supervisorAddress("a", "win32")).toMatch(/^\\\\\.\\pipe\\skillhook-service-[0-9a-f]{16}$/);
    expect(supervisorAddress("a", "win32")).not.toBe(supervisorAddress("b", "win32"));
  });
});
