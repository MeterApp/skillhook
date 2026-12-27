import { describe, expect, it } from "vitest";
import { windowsRunner } from "./command.js";

describe("Windows agent executables", () => {
  const bin = "C:\\User Files\\npm";
  const search = 'C:\\other;"' + bin + '";C:\\last';
  const files = (...paths: string[]) => (path: string) => paths.includes(path);

  it("uses the global Claude executable or JS entry without executing either npm shim", () => {
    const shim = bin + "\\claude.cmd";
    const native = bin + "\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
    const js = bin + "\\node_modules\\@anthropic-ai\\claude-code\\cli.js";
    expect(windowsRunner("claude", search, files(shim, js, native))).toEqual({ command: native, lead: [] });
    expect(windowsRunner(shim, "", files(shim, js))).toEqual({ command: process.execPath, lead: [js] });
  });

  it("resolves a local Codex package and respects the first native executable on PATH", () => {
    const local = bin + "\\node_modules";
    const js = local + "\\@openai\\codex\\bin\\codex.js";
    const dir = local + "\\.bin";
    expect(windowsRunner("codex", dir, files(dir + "\\codex.cmd", js))).toEqual({ command: process.execPath, lead: [js] });
    expect(windowsRunner("codex", search, files(bin + "\\codex.exe"))).toEqual({ command: bin + "\\codex.exe", lead: [] });
  });

  it("does not interpret arbitrary batch files, relative search paths or other tools", () => {
    expect(windowsRunner("claude", search, files(bin + "\\claude.cmd", "C:\\last\\claude.exe"))).toBeUndefined();
    expect(windowsRunner("claude", ".;local", () => true)).toBeUndefined();
    expect(windowsRunner("custom.cmd", search, () => true)).toBeUndefined();
  });
});
