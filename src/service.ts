import { existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Paths } from "./paths.js";
import { mergedPath } from "./runners/env.js";
import { installWindowsService, restartWindowsService, uninstallWindowsService, windowsServiceFile, windowsServiceState } from "./service-windows.js";
import { run } from "./tailscale.js";
import { sleep } from "./util.js";

export const SERVICE_LABEL = "co.meterapp.skillhook";

/** Absolute path to the compiled CLI (`dist/cli.js`), which services must point at. */
export function cliEntrypoint(): { path: string; exists: boolean } {
  const here = fileURLToPath(import.meta.url); // dist/service.js or src/service.ts
  const root = path.resolve(path.dirname(here), "..");
  const candidate = path.join(root, "dist", "cli.js");
  return { path: candidate, exists: existsSync(candidate) };
}

export interface ServiceSpec {
  label: string;
  node: string;
  cli: string;
  home: string;
  logFile: string;
  pathVar: string;
  user: string;
}

export function serviceSpec(paths: Paths, label = SERVICE_LABEL): ServiceSpec {
  const cli = cliEntrypoint();
  return {
    label,
    node: stableNodePath(),
    cli: cli.path,
    home: paths.home,
    logFile: path.join(paths.logsDir, "service.log"),
    pathVar: mergedPath(process.env.PATH),
    user: userInfo().username,
  };
}

function xml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function renderLaunchdPlist(spec: ServiceSpec): string {
  const args = [spec.node, spec.cli, "serve", "--dir", spec.home];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(spec.label)}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${xml(a)}</string>`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xml(spec.pathVar)}</string>
    <key>HOME</key>
    <string>${xml(homedir())}</string>
    <key>SKILLHOOK_HOME</key>
    <string>${xml(spec.home)}</string>
    <key>LANG</key>
    <string>en_US.UTF-8</string>
  </dict>
  <key>WorkingDirectory</key>
  <string>${xml(spec.home)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>${xml(spec.logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(spec.logFile)}</string>
</dict>
</plist>
`;
}

export function renderSystemdUnit(spec: ServiceSpec): string {
  return `[Unit]
Description=skillhook - webhook-triggered agent skills
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=${spec.node} ${spec.cli} serve --dir ${spec.home}
WorkingDirectory=${spec.home}
Restart=always
RestartSec=5
Environment=PATH=${spec.pathVar}
Environment=HOME=${homedir()}
Environment=SKILLHOOK_HOME=${spec.home}
StandardOutput=append:${spec.logFile}
StandardError=append:${spec.logFile}

[Install]
WantedBy=default.target
`;
}

export function launchdPlistPath(label = SERVICE_LABEL): string {
  return path.join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
}

export function systemdUnitPath(label = SERVICE_LABEL): string {
  return path.join(process.env.XDG_CONFIG_HOME ?? path.join(homedir(), ".config"), "systemd", "user", `${label}.service`);
}

export interface ServiceStatus {
  platform: "launchd" | "systemd" | "windows" | "unsupported";
  installed: boolean;
  running: boolean;
  /** The home directory the installed service serves (a user has one skillhook service, whatever `--dir` says). */
  home?: string;
  /** The installed service serves another home than the one asked about: nothing here may replace, stop or restart it. */
  other_home?: boolean;
  pid?: number;
  file: string;
  detail?: string;
  logFile: string;
}

/** The home an installed service file serves: the SKILLHOOK_HOME both renderers write, or `home` in the Windows file. Undefined when it names none. */
export function serviceHomeOf(text: string): string | undefined {
  if (text.startsWith("{")) {
    const { home } = JSON.parse(text) as { home?: unknown };
    return typeof home === "string" && home ? home : undefined;
  }
  const lines = text.split("\n").map((line) => line.trim());
  const key = lines.indexOf("<key>SKILLHOOK_HOME</key>");
  const value = key >= 0 ? lines[key + 1] : undefined;
  if (value?.startsWith("<string>") && value.endsWith("</string>")) return value.slice("<string>".length, -"</string>".length).replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&") || undefined;
  const prefix = "Environment=SKILLHOOK_HOME=";
  return lines.find((line) => line.startsWith(prefix))?.slice(prefix.length) || undefined;
}

function realPath(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

function installedHome(file: string, paths: Paths): Pick<ServiceStatus, "home" | "other_home"> {
  let home: string | undefined;
  try {
    home = serviceHomeOf(readFileSync(file, "utf8"));
  } catch {
    return {}; // not installed, or not readable: nothing to say about whose it is
  }
  return home ? { home, other_home: realPath(home) !== realPath(paths.home) } : {};
}

/**
 * Why `action` must not touch the installed service, or undefined when it may: the service (one per user) serves
 * another home, so replacing, stopping or restarting it from here would take that home's webhooks down.
 */
export function otherHomeRefusal(paths: Paths, action: "install" | "uninstall" | "restart", file: string): string | undefined {
  const { home, other_home } = installedHome(file, paths);
  if (!other_home) return undefined;
  const what = action === "install" ? "Installing here would replace it, and its webhooks would stop." : `This would ${action} that one.`;
  const instead = action === "install" ? `Run this home in the foreground instead: skillhook serve --dir ${paths.home}` : `To ${action} it on purpose: skillhook service ${action} --dir ${home}`;
  return `The skillhook service on this machine serves another home: ${home} (${file}). ${what} ${instead}${action === "install" ? "   (or replace it: --force)" : ""}`;
}

function serviceFile(label: string): string {
  return process.platform === "darwin" ? launchdPlistPath(label) : process.platform === "linux" ? systemdUnitPath(label) : process.platform === "win32" ? windowsServiceFile() : "";
}

function uid(): number {
  return typeof process.getuid === "function" ? process.getuid() : 0;
}

const NO_SYSTEMD = "This Linux has no systemd user session (a container, or a login without one), so there is no service to install. Keep `skillhook serve` running under your own supervisor, or use the container image: https://github.com/MeterApp/skillhook/blob/main/docs/docker.md";

/** Whether `systemctl --user` can be used here: installed, and with a user manager to talk to. */
export async function hasSystemdUser(probe: typeof run = run): Promise<boolean> {
  return (await probe("systemctl", ["--user", "show-environment"])).code === 0;
}

export async function installService(paths: Paths, options: { force?: boolean } = {}, label = SERVICE_LABEL): Promise<{ ok: boolean; file: string; output: string }> {
  const refusal = options.force ? undefined : otherHomeRefusal(paths, "install", serviceFile(label));
  if (refusal) return { ok: false, file: serviceFile(label), output: refusal };
  const spec = serviceSpec(paths, label);
  const cli = cliEntrypoint();
  if (!cli.exists) return { ok: false, file: cli.path, output: `Compiled CLI not found at ${cli.path}. Run \`npm run build\` (or install skillhook from npm) before installing the service.` };
  mkdirSync(paths.logsDir, { recursive: true });
  if (process.platform === "darwin") {
    const file = launchdPlistPath(label);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, renderLaunchdPlist(spec), { mode: 0o644 });
    const domain = `gui/${uid()}`;
    const target = `${domain}/${label}`;
    await run("launchctl", ["bootout", target]); // ignore failure: not loaded yet
    // launchd tears the old instance down asynchronously; bootstrap fails with "Input/output error" while it is still registered.
    for (let i = 0; i < 40 && (await run("launchctl", ["print", target])).code === 0; i++) await sleep(250);
    let bootstrap = await run("launchctl", ["bootstrap", domain, file]);
    for (let attempt = 0; bootstrap.code !== 0 && attempt < 5; attempt++) {
      await sleep(1000);
      bootstrap = await run("launchctl", ["bootstrap", domain, file]);
    }
    if (bootstrap.code !== 0) return { ok: false, file, output: `${bootstrap.stdout}${bootstrap.stderr}`.trim() || `launchctl bootstrap exited with ${bootstrap.code}` };
    const kick = await run("launchctl", ["kickstart", "-k", `${domain}/${label}`]);
    return { ok: true, file, output: `${bootstrap.stdout}${kick.stdout}${kick.stderr}`.trim() };
  }
  if (process.platform === "linux") {
    if (!(await hasSystemdUser())) return { ok: false, file: "", output: NO_SYSTEMD };
    const file = systemdUnitPath(label);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, renderSystemdUnit(spec), { mode: 0o644 });
    const reload = await run("systemctl", ["--user", "daemon-reload"]);
    const enable = await run("systemctl", ["--user", "enable", "--now", label]);
    const output = `${reload.stderr}${enable.stdout}${enable.stderr}`.trim();
    const linger = enable.code === 0 ? await lingerStatus(spec.user) : "unknown";
    const tip = linger === "yes" ? "" : `\n${linger === "no" ? "Warning: lingering is off, so this service stops when you log out." : "Tip:"} Run \`loginctl enable-linger ${spec.user}\` so the service keeps running without a login session.`;
    return { ok: enable.code === 0, file, output: enable.code === 0 ? `${output}${tip}`.trim() : output };
  }
  if (process.platform === "win32") return installWindowsService({ home: spec.home, log: spec.logFile }, spec.node, spec.cli);
  return { ok: false, file: "", output: `Unsupported platform ${process.platform}; run \`skillhook serve\` under your own supervisor.` };
}

export async function uninstallService(paths: Paths, label = SERVICE_LABEL): Promise<{ ok: boolean; output: string }> {
  const refusal = otherHomeRefusal(paths, "uninstall", serviceFile(label));
  if (refusal) return { ok: false, output: refusal };
  if (process.platform === "darwin") {
    const file = launchdPlistPath(label);
    const result = await run("launchctl", ["bootout", `gui/${uid()}/${label}`]);
    if (existsSync(file)) unlinkSync(file);
    return { ok: true, output: `${result.stdout}${result.stderr}`.trim() };
  }
  if (process.platform === "linux") {
    const file = systemdUnitPath(label);
    const result = await run("systemctl", ["--user", "disable", "--now", label]);
    if (existsSync(file)) unlinkSync(file);
    await run("systemctl", ["--user", "daemon-reload"]);
    return { ok: true, output: `${result.stdout}${result.stderr}`.trim() };
  }
  if (process.platform === "win32") return uninstallWindowsService();
  return { ok: false, output: `Unsupported platform ${process.platform}` };
}

export async function restartService(paths: Paths, label = SERVICE_LABEL): Promise<{ ok: boolean; output: string }> {
  const refusal = otherHomeRefusal(paths, "restart", serviceFile(label));
  if (refusal) return { ok: false, output: refusal };
  if (process.platform === "darwin") {
    const result = await run("launchctl", ["kickstart", "-k", `gui/${uid()}/${label}`]);
    return { ok: result.code === 0, output: `${result.stdout}${result.stderr}`.trim() };
  }
  if (process.platform === "linux") {
    const result = await run("systemctl", ["--user", "restart", label]);
    return { ok: result.code === 0, output: `${result.stdout}${result.stderr}`.trim() };
  }
  if (process.platform === "win32") return restartWindowsService(stableNodePath(), cliEntrypoint().path);
  return { ok: false, output: `Unsupported platform ${process.platform}` };
}

export async function serviceStatus(paths: Paths, label = SERVICE_LABEL): Promise<ServiceStatus> {
  const logFile = path.join(paths.logsDir, "service.log");
  if (process.platform === "darwin") {
    const file = launchdPlistPath(label);
    const installed = existsSync(file);
    const result = await run("launchctl", ["print", `gui/${uid()}/${label}`]);
    const running = result.code === 0 && /state = running/.test(result.stdout);
    const pid = Number(/pid = (\d+)/.exec(result.stdout)?.[1]) || undefined;
    return { platform: "launchd", installed, running, pid, ...installedHome(file, paths), file, logFile, detail: result.code === 0 ? undefined : "not loaded" };
  }
  if (process.platform === "linux") {
    const file = systemdUnitPath(label);
    const installed = existsSync(file);
    if (!installed && !(await hasSystemdUser())) return { platform: "unsupported", installed: false, running: false, file: "", logFile, detail: NO_SYSTEMD };
    const result = await run("systemctl", ["--user", "is-active", label]);
    const pidResult = await run("systemctl", ["--user", "show", "-p", "MainPID", "--value", label]);
    return { platform: "systemd", installed, running: result.stdout.trim() === "active", pid: Number(pidResult.stdout.trim()) || undefined, ...installedHome(file, paths), file, logFile, detail: result.stdout.trim() };
  }
  if (process.platform === "win32") {
    const { file, installed, pid } = await windowsServiceState();
    return { platform: "windows", installed, running: pid !== undefined, pid, ...installedHome(file, paths), file, logFile, detail: installed ? undefined : "not installed" };
  }
  return { platform: "unsupported", installed: false, running: false, file: "", logFile };
}

/**
 * Whether launchd starts this process again when it exits, under a label of its own (a second home, a hand-written
 * plist): `serviceStatus` only knows skillhook's label. launchd names the job in XPC_SERVICE_NAME, but children inherit
 * that, so the job's pid must be this process. Only an unconditional KeepAlive counts, because a restart exits with 0.
 */
export async function keptAliveByLaunchd(env: NodeJS.ProcessEnv = process.env, pid = process.pid, probe: typeof run = run, platform = process.platform): Promise<boolean> {
  const label = env.XPC_SERVICE_NAME;
  if (platform !== "darwin" || !label || !/^[A-Za-z0-9][\w.-]+$/.test(label)) return false;
  const result = await probe("launchctl", ["print", `gui/${uid()}/${label}`]);
  return result.code === 0
    && Number(/^\s*pid = (\d+)$/m.exec(result.stdout)?.[1]) === pid
    && /^\s*properties = (?:.*\| )?keepalive(?: \||$)/m.test(result.stdout);
}

export type Linger = "yes" | "no" | "unknown";

/** Parse `loginctl show-user <user> --property=Linger --value`: anything but a clean yes/no is "unknown". */
export function parseLinger(code: number, stdout: string): Linger {
  if (code !== 0) return "unknown";
  const value = stdout.trim().toLowerCase();
  return value === "yes" || value === "no" ? value : "unknown";
}

/**
 * Whether systemd keeps this user's services running without a login session (read-only, never sudo).
 * With Linger=no a `systemctl --user` service stops at logout, which the cloud only sees as link.stopped.
 */
export async function lingerStatus(user = userInfo().username): Promise<Linger> {
  if (process.platform !== "linux") return "unknown";
  const result = await run("loginctl", ["show-user", user, "--property=Linger", "--value"]).catch(() => ({ code: 1, stdout: "", stderr: "" }));
  return parseLinger(result.code, result.stdout);
}

/** How this server process runs: under the launchd/systemd service, or started by hand (a terminal, another supervisor). */
export type RunMode = "service" | "foreground" | "unknown";

export function runModeOf(service: { running: boolean; pid?: number }, serverPid: number | undefined): RunMode {
  if (!serverPid) return "unknown";
  return service.running && service.pid === serverPid ? "service" : "foreground";
}

export function readServiceLog(paths: Paths, lines = 100): string {
  const file = path.join(paths.logsDir, "service.log");
  if (!existsSync(file)) return "";
  const text = readFileSync(file, "utf8");
  return text.split("\n").slice(-lines).join("\n");
}

/**
 * The node binary the service should run. Homebrew's `Cellar/node/<version>/bin/node` breaks on
 * every `brew upgrade node`, so prefer the stable `/opt/homebrew/bin/node` (or `/usr/local/bin/node`)
 * symlink when it resolves to the same binary.
 */
export function stableNodePath(execPath = process.execPath): string {
  if (!/\/Cellar\/node(@\d+)?\//.test(execPath)) return execPath;
  for (const candidate of ["/opt/homebrew/bin/node", "/usr/local/bin/node"]) {
    try {
      if (realpathSync(candidate) === realpathSync(execPath)) return candidate;
    } catch {
      /* candidate absent */
    }
  }
  return execPath;
}

/** A running daemon can outlive Homebrew's removal of the Cellar directory.
 * Keep a working executable pinned. Only recover through the same prefix and
 * formula, never a job's PATH or an unrelated globally linked Node version. */
export function childNodePath(execPath = process.execPath, resolve: (file: string) => string = realpathSync): string {
  const match = /^(\/opt\/homebrew|\/usr\/local)\/Cellar\/(node(?:@\d+)?)\/[^/]+\/bin\/node$/.exec(execPath);
  if (!match) return execPath;
  try {
    resolve(execPath);
    return execPath;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return execPath;
  }
  const [, prefix, formula] = match;
  const stable = `${prefix}/opt/${formula}/bin/node`;
  try {
    const target = resolve(stable);
    const cellar = `${prefix}/Cellar/${formula}/`;
    if (target.startsWith(cellar) && /^[^/]+\/bin\/node$/.test(target.slice(cellar.length))) return stable;
  } catch {
    // A missing or broken opt link cannot help. Preserve the original error.
  }
  return execPath;
}
