import { cliEntrypoint, installService, readServiceLog, restartService, serviceStatus, uninstallService } from "../service.js";
import { startSupervisor, superviseService } from "../service-windows.js";
import { sleep } from "../util.js";
import { bool, num, UsageError, type Ctx } from "./shared.js";

export const SERVICE_USAGE = `Usage:
  skillhook service install [--force]   run \`skillhook serve\` at login and keep it alive (launchd on macOS, systemd --user on Linux,
                                        a hidden background process on Windows);
                                        --force replaces a service that serves another home (one service per user)
  skillhook service uninstall
  skillhook service status
  skillhook service restart
  skillhook service logs [--lines N] [--follow]`;

export async function serviceCommand(ctx: Ctx): Promise<number> {
  const [sub = "status"] = ctx.args;
  switch (sub) {
    case "install": {
      const result = await installService(ctx.paths, { force: bool(ctx.flags, "force") });
      if (!result.ok) {
        ctx.print(`Could not install the service:\n${result.output}`, { ok: false, file: result.file, output: result.output });
        return 1;
      }
      await sleep(1500);
      const status = await serviceStatus(ctx.paths);
      const lines = [`✓ Installed ${status.platform} service (${result.file})`, `  ${status.running ? `running (pid ${status.pid})` : "not running yet"}`, `  logs: ${status.logFile}`, "", "Check with: skillhook doctor   |   stop with: skillhook service uninstall"];
      ctx.print(lines.join("\n"), { ok: true, file: result.file, status, output: result.output });
      return 0;
    }
    case "uninstall":
    case "remove": {
      const result = await uninstallService(ctx.paths);
      ctx.print(result.ok ? "Service removed" : `Could not remove service: ${result.output}`, { ok: result.ok, output: result.output });
      return result.ok ? 0 : 1;
    }
    case "restart": {
      const result = await restartService(ctx.paths);
      ctx.print(result.ok ? "Service restarted" : `Could not restart service: ${result.output}`, { ok: result.ok, output: result.output });
      return result.ok ? 0 : 1;
    }
    case "status": {
      const status = await serviceStatus(ctx.paths);
      const text = status.platform === "unsupported" ? (status.detail ?? "No background service on this platform") : `${status.platform}: ${status.installed ? "installed" : "not installed"}${status.running ? `, running (pid ${status.pid})` : status.installed ? ", not running" : ""}${status.home ? `\n  home: ${status.home}${status.other_home ? `   (not this one: ${ctx.paths.home} has no service)` : ""}` : ""}\n  file: ${status.file}\n  logs: ${status.logFile}`;
      ctx.print(text, status);
      return status.installed ? 0 : 1;
    }
    case "logs":
    case "log": {
      const lines = num(ctx.flags, "lines", "n") ?? 100;
      ctx.io.stdout(`${readServiceLog(ctx.paths, lines)}\n`);
      if (bool(ctx.flags, "follow", "f")) {
        let last = readServiceLog(ctx.paths, 100000).length;
        while (true) {
          await sleep(1000);
          const all = readServiceLog(ctx.paths, 100000);
          if (all.length > last) {
            ctx.io.stdout(all.slice(last));
            last = all.length;
          } else if (all.length < last) last = all.length;
        }
      }
      return 0;
    }
    // Windows only, not in the usage: the sign-in command, and the process it starts.
    case "start": {
      if (process.platform !== "win32") throw new UsageError("service start is for Windows; use skillhook service restart", SERVICE_USAGE);
      const state = await startSupervisor(process.execPath, cliEntrypoint().path);
      ctx.print(state ? "Service started" : "Could not start the service; run: skillhook service install", { ok: Boolean(state) });
      return state ? 0 : 1;
    }
    case "supervise": {
      if (process.platform !== "win32") throw new UsageError("service supervise is for Windows; use skillhook serve", SERVICE_USAGE);
      return (await superviseService(cliEntrypoint().path)) ? 0 : 1;
    }
    default:
      throw new UsageError(`Unknown service subcommand "${sub}"`, SERVICE_USAGE);
  }
}
