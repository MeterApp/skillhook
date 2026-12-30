import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { childNodePath, hasSystemdUser, keptAliveByLaunchd, otherHomeRefusal, parseLinger, renderLaunchdPlist, renderSystemdUnit, runModeOf, serviceHomeOf, serviceSpec } from "./service.js";
import { tempHome } from "./test-support/helpers.js";

describe("service files", () => {
  it("renders a launchd plist pointing at node, the CLI and the home dir", () => {
    const paths = tempHome();
    const spec = serviceSpec(paths);
    const plist = renderLaunchdPlist(spec);
    expect(plist).toContain("<string>co.meterapp.skillhook</string>");
    expect(plist).toContain(`<string>${spec.node}</string>`);
    expect(plist).toContain("<string>serve</string>");
    expect(plist).toContain(`<string>${paths.home}</string>`);
    expect(plist).toContain("<key>KeepAlive</key>");
    expect(plist).toContain("/opt/homebrew/bin");
    expect(plist).toContain("service.log");
  });

  it("renders a systemd unit", () => {
    const paths = tempHome();
    const spec = serviceSpec(paths);
    const unit = renderSystemdUnit(spec);
    expect(unit).toContain(`ExecStart=${spec.node}`);
    expect(unit).toContain(`serve --dir ${paths.home}`);
    expect(unit).toContain("Restart=always");
  });
});

describe("childNodePath", () => {
  it.each([["/opt/homebrew", "node"], ["/usr/local", "node@22"]])("survives an upgrade of %s %s", (prefix, formula) => {
    const cellar = `${prefix}/Cellar/${formula}`;
    const old = cellar + "/22.0.0/bin/node";
    const stable = `${prefix}/opt/${formula}/bin/node`;
    const current = cellar + "/22.1.0/bin/node";
    const missing = () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); };
    const upgraded = (file: string) => file === stable ? current : missing();
    expect(childNodePath(old, upgraded)).toBe(stable);
    expect(childNodePath(old, (file) => file)).toBe(old);
    expect(childNodePath(old, missing)).toBe(old);
    expect(childNodePath(old, (file) => file === stable ? "/other/bin/node" : missing())).toBe(old);
    expect(childNodePath("/tmp/Cellar/node/1/bin/node", upgraded)).toBe("/tmp/Cellar/node/1/bin/node");
  });
});

describe("stableNodePath", () => {
  it("keeps non-Homebrew paths and only swaps Cellar paths for a matching symlink", async () => {
    const { stableNodePath } = await import("./service.js");
    expect(stableNodePath("/usr/local/bin/node")).toBe("/usr/local/bin/node");
    expect(stableNodePath("/Users/x/.nvm/versions/node/v24.0.0/bin/node")).toBe("/Users/x/.nvm/versions/node/v24.0.0/bin/node");
    const cellar = "/opt/homebrew/Cellar/node/99.0.0/bin/node";
    expect(["/opt/homebrew/bin/node", "/usr/local/bin/node", cellar]).toContain(stableNodePath(cellar));
  });
});

describe("parseLinger", () => {
  it("reads loginctl's yes/no and calls anything else unknown", () => {
    expect(parseLinger(0, "yes\n")).toBe("yes");
    expect(parseLinger(0, "no\n")).toBe("no");
    expect(parseLinger(0, "")).toBe("unknown");
    expect(parseLinger(1, "no")).toBe("unknown");
    expect(parseLinger(0, "Failed to get user: No such user")).toBe("unknown");
  });
});

describe("runModeOf", () => {
  it("is service only when the service's own process is the server", () => {
    expect(runModeOf({ running: true, pid: 42 }, 42)).toBe("service");
    expect(runModeOf({ running: true, pid: 42 }, 43)).toBe("foreground");
    expect(runModeOf({ running: false }, 43)).toBe("foreground");
    expect(runModeOf({ running: true, pid: 42 }, undefined)).toBe("unknown");
  });
});

describe("a service of another home", () => {
  it("reads the home back from both service files, escapes included", () => {
    const paths = { ...tempHome(), home: "/Users/a/R&D <hooks>" };
    expect(serviceHomeOf(renderLaunchdPlist(serviceSpec(paths)))).toBe(paths.home);
    expect(serviceHomeOf(renderSystemdUnit(serviceSpec(paths)))).toBe(paths.home);
    expect(serviceHomeOf("<plist></plist>")).toBeUndefined();
  });

  it("refuses to replace, stop or restart it, and allows its own home (also through a symlink) and no service", () => {
    const mine = tempHome();
    const other = tempHome();
    const file = path.join(mine.home, "installed.plist");
    expect(otherHomeRefusal(mine, "install", file)).toBeUndefined();
    writeFileSync(file, renderLaunchdPlist(serviceSpec(other)));
    for (const action of ["install", "uninstall", "restart"] as const) expect(otherHomeRefusal(mine, action, file)).toContain(other.home);
    expect(otherHomeRefusal(mine, "install", file)).toContain("--force");
    expect(otherHomeRefusal(other, "restart", file)).toBeUndefined();
    mkdirSync(path.join(mine.home, "links"));
    const link = path.join(mine.home, "links", "home");
    symlinkSync(other.home, link);
    expect(otherHomeRefusal({ ...other, home: link }, "install", file)).toBeUndefined();
  });
});

describe("hasSystemdUser", () => {
  it("needs a user manager that answers", async () => {
    expect(await hasSystemdUser(async () => ({ code: 0, stdout: "PATH=/usr/bin", stderr: "" }))).toBe(true);
    expect(await hasSystemdUser(async () => ({ code: 1, stdout: "", stderr: "spawn systemctl ENOENT" }))).toBe(false);
  });
});

describe("keptAliveByLaunchd", () => {
  const env = { XPC_SERVICE_NAME: "com.example.second-home" };
  const printed = (pid: number, properties: string) => async (_command: string, args: string[]) => {
    expect(args[0]).toBe("print");
    expect(args[1]).toMatch(/\/com\.example\.second-home$/);
    return { code: 0, stdout: `gui/501/com.example.second-home = {\n\tstate = running\n\tpid = ${pid}\n\tproperties = ${properties}\n}\n`, stderr: "" };
  };

  it("accepts a job under another label that launchd always starts again", async () => {
    expect(await keptAliveByLaunchd(env, 42, printed(42, "keepalive | runatload | inferred program"), "darwin")).toBe(true);
    expect(await keptAliveByLaunchd(env, 42, printed(42, "runatload | keepalive"), "darwin")).toBe(true);
  });

  it("refuses a child of the job, a job without KeepAlive, an unknown job and another platform", async () => {
    expect(await keptAliveByLaunchd(env, 43, printed(42, "keepalive | runatload"), "darwin")).toBe(false);
    expect(await keptAliveByLaunchd(env, 42, printed(42, "runatload | inferred program"), "darwin")).toBe(false);
    expect(await keptAliveByLaunchd(env, 42, async () => ({ code: 113, stdout: "", stderr: "Could not find service" }), "darwin")).toBe(false);
    expect(await keptAliveByLaunchd(env, 42, printed(42, "keepalive"), "linux")).toBe(false);
  });

  it("does not ask launchd for a process it did not start (a terminal has the name 0)", async () => {
    const never = async () => { throw new Error("asked launchd"); };
    expect(await keptAliveByLaunchd({}, 42, never, "darwin")).toBe(false);
    expect(await keptAliveByLaunchd({ XPC_SERVICE_NAME: "0" }, 42, never, "darwin")).toBe(false);
  });
});
