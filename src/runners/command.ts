import { existsSync } from "node:fs";
import { win32 } from "node:path";
import { childNodePath } from "../service.js";
import { commandParts } from "./types.js";

/** Windows npm writes command shims, including an extensionless POSIX
 * script. Neither that script nor a .cmd file is an executable for spawn.
 * Select only known runner entry points; never evaluate a shim or use cmd. */
export function windowsRunner(
  command: string, search: string, exists: (file: string) => boolean = existsSync,
): { command: string; lead: string[] } | undefined {
  const base = win32.basename(command).toLowerCase();
  const name = base.replace(/\.cmd$/, "");
  if (name !== "claude" && name !== "codex") return;
  const explicit = win32.isAbsolute(command);
  if (!explicit && base !== command.toLowerCase()) return;
  for (const entry of explicit ? [win32.dirname(command)] : search.split(";")) {
    const dir = entry.replace(/^"|"$/g, "");
    if (!win32.isAbsolute(dir)) continue;
    const exe = win32.join(dir, name + ".exe");
    if (!base.endsWith(".cmd") && exists(exe)) return { command: exe, lead: [] };
    if (!exists(win32.join(dir, name + ".cmd"))) continue;
    const root = win32.basename(dir).toLowerCase() === ".bin" ? win32.dirname(dir) : win32.join(dir, "node_modules");
    if (name === "claude") {
      const native = win32.join(root, "@anthropic-ai", "claude-code", "bin", "claude.exe");
      if (exists(native)) return { command: native, lead: [] };
    }
    const js = name === "claude" ? win32.join(root, "@anthropic-ai", "claude-code", "cli.js") : win32.join(root, "@openai", "codex", "bin", "codex.js");
    if (exists(js)) return { command: childNodePath(), lead: [js] };
    // Do not search past a custom shim for a different login.
    return;
  }
}

export function runnerCommand(configured: string | string[], search: string | undefined) {
  const parts = commandParts(configured);
  const resolved = process.platform === "win32" && windowsRunner(parts.command, search ?? process.env.PATH ?? "");
  return resolved ? { command: resolved.command, lead: [...resolved.lead, ...parts.lead] } : parts;
}
