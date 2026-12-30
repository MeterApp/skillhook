import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { findRunningServer } from "./client.js";
import { resolvePaths } from "./paths.js";
import { run } from "./tailscale.js";
import { sleep } from "./util.js";

/**
 * The background service on Windows, which has neither launchd nor systemd for a user without administrator rights.
 *
 * - The per-user `Run` registry key runs `skillhook service start` at sign-in. That starts the supervisor and exits.
 * - The supervisor (`skillhook service supervise`) has no console, so no window can be closed on it. It runs `serve`
 *   and starts it again when it exits.
 * - A named pipe is the lock (one supervisor per user) and the way to ask for its state, a restart or a stop. A pid file
 *   would lie after a reboot, when another process can hold the number.
 */
const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
/** The value the cloud's start-at-sign-in command also writes, so installing replaces it and only one server starts. */
const RUN_VALUE = "skillhook";
/** Windows ignores a longer command in the Run key. */
const RUN_MAX = 260;

/** How the supervisor asks `serve` to stop: Windows has no signal a process can handle. */
export const STOP_MESSAGE = "skillhook:stop";

export interface WindowsService {
  home: string;
  log: string;
}

export function windowsServiceFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env.LOCALAPPDATA ?? path.join(homedir(), "AppData", "Local"), "skillhook", "service.json");
}

export function readWindowsService(file = windowsServiceFile()): WindowsService | undefined {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as Partial<WindowsService>;
    return typeof value.home === "string" && typeof value.log === "string" ? { home: value.home, log: value.log } : undefined;
  } catch {
    return undefined;
  }
}

/** Where the supervisor listens. A Unix socket elsewhere, so the tests run on every platform. */
export function supervisorAddress(file = windowsServiceFile(), platform = process.platform): string {
  const id = createHash("sha256").update(file.toLowerCase()).digest("hex").slice(0, 16);
  return platform === "win32" ? `\\\\.\\pipe\\skillhook-service-${id}` : path.join(tmpdir(), `skillhook-${id}.sock`);
}

export function signInCommand(node: string, cli: string): string {
  return `"${node}" "${cli}" service start`;
}

export type SupervisorRequest = "status" | "restart" | "stop";
export interface SupervisorState {
  supervisor: number;
  /** The `serve` process; absent between two starts. */
  pid?: number;
}

/** Ask the running supervisor; undefined when there is none. */
export function askSupervisor(address: string, request: SupervisorRequest, timeoutMs = 30_000): Promise<SupervisorState | undefined> {
  return new Promise((resolve) => {
    let text = "";
    const socket = connect(address);
    const finish = (value?: SupervisorState) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(), timeoutMs);
    socket.setEncoding("utf8");
    socket.on("error", () => finish());
    socket.on("connect", () => socket.write(`${request}\n`));
    socket.on("data", (chunk: string) => {
      text += chunk;
      if (!text.includes("\n")) return;
      try {
        finish(JSON.parse(text) as SupervisorState);
      } catch {
        finish();
      }
    });
    socket.on("close", () => finish());
  });
}

export interface SuperviseOptions {
  address: string;
  /** Start one server. Called again each time the last one exited. */
  start: () => ChildProcess;
  /** Wait while a server started by hand still serves this home: two servers would share its jobs. */
  ready?: (stopping: () => boolean) => Promise<void>;
  minDelayMs?: number;
  maxDelayMs?: number;
  /** A server that lived this long was healthy: the next restart waits `minDelayMs` again. */
  healthyMs?: number;
  /** How long a server may take to stop before it is killed. */
  stopMs?: number;
}

/** Run the server until asked to stop. Resolves to false at once when another supervisor already runs. */
export async function supervise(options: SuperviseOptions): Promise<boolean> {
  const { address, start, ready = async () => {}, minDelayMs = 5_000, maxDelayMs = 60_000, healthyMs = 60_000, stopMs = 15_000 } = options;
  let child: ChildProcess | undefined;
  let exited: Promise<void> = Promise.resolve();
  let stopping = false;
  let restarting = false;
  let wake = () => {};
  let closed: Promise<void> | undefined;
  const state = (): SupervisorState => ({ supervisor: process.pid, ...(child?.pid ? { pid: child.pid } : {}) });

  const stopChild = async () => {
    const current = child;
    if (!current) return;
    if (current.connected) current.send(STOP_MESSAGE, () => {});
    else current.kill();
    const timer = setTimeout(() => current.kill("SIGKILL"), stopMs);
    await exited;
    clearTimeout(timer);
  };
  const answer = async (request: string): Promise<SupervisorState> => {
    if (request === "stop") {
      stopping = true;
      wake();
      await stopChild();
      // Free the address before answering: the caller may start another supervisor at once.
      closed ??= new Promise((resolve) => server.close(() => resolve()));
    } else if (request === "restart") {
      restarting = true;
      wake();
      await stopChild();
    }
    return state();
  };

  const server: Server = createServer((socket) => {
    let text = "";
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    socket.on("data", (chunk: string) => {
      text += chunk;
      const end = text.indexOf("\n");
      if (end < 0) return;
      const request = text.slice(0, end);
      text = "";
      void answer(request).then((value) => socket.end(`${JSON.stringify(value)}\n`));
    });
  });
  const listen = () => new Promise<boolean>((resolve, reject) => {
    const failed = (error: NodeJS.ErrnoException) => (error.code === "EADDRINUSE" ? resolve(false) : reject(error));
    server.once("error", failed);
    server.listen(address, () => { server.removeListener("error", failed); resolve(true); });
  });
  // The address can stay taken for a moment after the last supervisor answered `stop`.
  for (let attempt = 0; !(await listen()); attempt++) {
    if (attempt >= 20 || (await askSupervisor(address, "status", 2_000))) return false;
    await sleep(100);
  }

  let delay = minDelayMs;
  while (!stopping) {
    await ready(() => stopping);
    if (stopping) break;
    restarting = false;
    const startedAt = Date.now();
    const current = start();
    child = current;
    exited = new Promise((resolve) => {
      current.once("exit", () => resolve());
      current.once("error", () => { if (!current.pid) resolve(); });
    });
    await exited;
    child = undefined;
    if (stopping) break;
    if (restarting) continue;
    delay = Date.now() - startedAt >= healthyMs ? minDelayMs : delay;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, delay);
      wake = () => { clearTimeout(timer); resolve(); };
    });
    delay = Math.min(delay * 2, maxDelayMs);
  }
  // Let the answer to `stop` leave before the process ends.
  while (!closed) await sleep(10);
  await closed;
  return true;
}

/** `skillhook service supervise`: stays until `service uninstall`, a sign-out or a shutdown. */
export async function superviseService(cli: string, file = windowsServiceFile()): Promise<boolean> {
  const service = readWindowsService(file);
  if (!service) return false;
  const paths = resolvePaths(service.home);
  return supervise({
    address: supervisorAddress(file),
    ready: async (stopping) => {
      while (!stopping() && await findRunningServer(paths)) await sleep(5_000);
    },
    start: () => {
      mkdirSync(path.dirname(service.log), { recursive: true });
      const log = openSync(service.log, "a");
      try {
        // windowsHide gives the server a console nobody sees, which the agents it starts share: no window appears for them.
        return spawn(process.execPath, [cli, "serve", "--dir", service.home], { cwd: service.home, windowsHide: true, stdio: ["ignore", log, log, "ipc"] });
      } finally {
        closeSync(log);
      }
    },
  });
}

/** `skillhook service start`: start the supervisor apart from this terminal and return once it answers. */
export async function startSupervisor(node: string, cli: string, file = windowsServiceFile()): Promise<SupervisorState | undefined> {
  const address = supervisorAddress(file);
  const running = await askSupervisor(address, "status");
  if (running) return running;
  // detached: no console, so closing the terminal that ran this does not reach it.
  spawn(node, [cli, "service", "supervise"], { cwd: homedir(), detached: true, windowsHide: true, stdio: "ignore" }).on("error", () => {}).unref();
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    const state = await askSupervisor(address, "status", 2_000);
    if (state) return state;
  }
  return undefined;
}

export async function installWindowsService(service: WindowsService, node: string, cli: string): Promise<{ ok: boolean; file: string; output: string }> {
  const file = windowsServiceFile();
  const command = signInCommand(node, cli);
  if (command.length > RUN_MAX) return { ok: false, file, output: `The sign-in command is ${command.length} characters and Windows allows ${RUN_MAX}. Install Node.js or skillhook in a shorter folder. Nothing was changed.` };
  const added = await run("reg", ["add", RUN_KEY, "/v", RUN_VALUE, "/t", "REG_SZ", "/d", command, "/f"]);
  if (added.code !== 0) return { ok: false, file, output: `Could not set the sign-in command: ${`${added.stdout}${added.stderr}`.trim()}` };
  mkdirSync(path.dirname(file), { recursive: true });
  // A supervisor of an earlier install may run another version or home.
  await askSupervisor(supervisorAddress(file), "stop");
  writeFileSync(file, `${JSON.stringify(service, null, 2)}\n`);
  const state = await startSupervisor(node, cli, file);
  return state ? { ok: true, file, output: "" } : { ok: false, file, output: "The background process did not start. It is set to start at the next sign-in; `skillhook service uninstall` undoes that." };
}

export async function uninstallWindowsService(): Promise<{ ok: boolean; output: string }> {
  const file = windowsServiceFile();
  const installed = existsSync(file);
  const removed = await run("reg", ["delete", RUN_KEY, "/v", RUN_VALUE, "/f"]);
  await askSupervisor(supervisorAddress(file), "stop");
  rmSync(file, { force: true });
  // `reg delete` also fails when the value is already gone, which is what was asked for.
  const left = removed.code !== 0 && (await run("reg", ["query", RUN_KEY, "/v", RUN_VALUE])).code === 0;
  return left ? { ok: false, output: `Could not remove the sign-in command: ${removed.stderr.trim()}` } : { ok: true, output: installed ? "" : "It was not installed" };
}

export async function restartWindowsService(node: string, cli: string): Promise<{ ok: boolean; output: string }> {
  const file = windowsServiceFile();
  if (!existsSync(file)) return { ok: false, output: "The service is not installed; run: skillhook service install" };
  if (await askSupervisor(supervisorAddress(file), "restart")) return { ok: true, output: "" };
  return (await startSupervisor(node, cli, file)) ? { ok: true, output: "" } : { ok: false, output: "The background process did not start" };
}

export async function windowsServiceState(): Promise<{ file: string; installed: boolean; pid?: number }> {
  const file = windowsServiceFile();
  const installed = existsSync(file);
  return { file, installed, pid: installed ? (await askSupervisor(supervisorAddress(file), "status", 2_000))?.pid : undefined };
}
