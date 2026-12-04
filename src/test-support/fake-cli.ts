// A CLI and an npm that behave like the real ones, for the CLI catalogue's tests (src/cli-manager.test.ts, the cloud
// link's): written into a temporary home, never touching the machine's own tools.
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { CliSpec } from "../clis.js";
import type { Paths } from "../paths.js";

const node = process.execPath;

/** A CLI that behaves like the real ones: a version, a check that says who is signed in, and the three sign-ins. */
export const FAKE_CLI = `#!${node}
const fs = require("node:fs");
const path = require("node:path");
const login = path.join(process.env.HOME, ".fakecli-login");
const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "--version") { console.log("fakecli version 1.2.3 (2026-01-01)"); process.exit(0); }
if (cmd === "whoami") {
  if (process.env.FAKE_TOKEN === "good") { console.log("token@example.com"); process.exit(0); }
  if (fs.existsSync(login)) { console.log(fs.readFileSync(login, "utf8")); process.exit(0); }
  console.error("You are not logged in. Run fakecli login."); process.exit(1);
}
if (cmd === "login" && rest[0] === "--code") {
  console.log("Go to https://example.test/oauth?state=abc and paste the code:");
  let input = "";
  process.stdin.on("data", (d) => { input += d; if (input.includes("\\n")) { if (input.trim() === "123") { fs.writeFileSync(login, "ada@example.com"); process.exit(0); } console.error("bad code"); process.exit(1); } });
  return;
}
if (cmd === "login") {
  console.log("! One-time code: ABCD-EFGH");
  console.log("Open https://example.test/device to continue");
  const approve = path.join(process.env.HOME, "approve");
  const timer = setInterval(() => { if (fs.existsSync(approve)) { fs.writeFileSync(login, "ada@example.com"); clearInterval(timer); process.exit(0); } }, 50);
  return;
}
if (cmd === "logout") { try { fs.unlinkSync(login); } catch {} console.log("logged out"); process.exit(0); }
process.exit(2);
`;

/** npm that installs fakecli2 into the same directory, and knows a newer fakecli. */
export const FAKE_NPM = (bin: string) => `#!${node}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("10.9.0"); process.exit(0); }
if (args[0] === "view") { console.log("1.3.0"); process.exit(0); }
if (args[0] === "install" && args.includes("fakecli2")) {
  fs.writeFileSync(${JSON.stringify(path.join(bin, "fakecli2"))}, "#!${node}\\nconsole.log('fakecli2 4.5.6')\\n", { mode: 0o755 });
  console.log("added 1 package"); process.exit(0);
}
console.error("npm ERR! 404"); process.exit(1);
`;

export const FAKE_CLI_SPECS: CliSpec[] = [
  {
    id: "fake",
    name: "Fake CLI",
    service: "Fake",
    bin: "fakecli",
    docs: "https://example.test",
    install: [{ manager: "npm", package: "fakecli" }],
    check: { args: ["whoami"], identity: (out) => out.trim().split("\n").at(-1) },
    browser: { start: ["login"], url: /https:\/\/example\.test\/device\b[^\s]*/, code: /\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/ },
    token: [{ env: "FAKE_TOKEN", label: "Token" }],
    logout: ["logout"],
  },
  {
    id: "fake-code",
    name: "Fake code CLI",
    service: "Fake",
    bin: "fakecli",
    docs: "https://example.test",
    install: [{ manager: "npm", package: "fakecli" }],
    check: { args: ["whoami"] },
    browser: { start: ["login", "--code"], url: /https:\/\/example\.test\/oauth[^\s]*/, input: { label: "Verification code" } },
  },
  { id: "fake2", name: "Fake two", service: "Fake", bin: "fakecli2", docs: "https://example.test", install: [{ manager: "npm", package: "fakecli2" }], check: { args: ["--version"] } },
];

/** Puts `fakecli` (as npm would: a link into a global node_modules) and a fake `npm` into `<home>/bin`. */
export function installFakeCli(home: Paths): { bin: string } {
  const bin = path.join(home.home, "bin");
  mkdirSync(bin, { recursive: true });
  const pkg = path.join(home.home, "lib", "node_modules", "fakecli");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(path.join(pkg, "cli.js"), FAKE_CLI);
  chmodSync(path.join(pkg, "cli.js"), 0o755);
  symlinkSync(path.join(pkg, "cli.js"), path.join(bin, "fakecli"));
  writeFileSync(path.join(bin, "npm"), FAKE_NPM(bin));
  chmodSync(path.join(bin, "npm"), 0o755);
  return { bin };
}
