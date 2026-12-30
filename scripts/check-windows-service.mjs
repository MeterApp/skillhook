// Exercise `skillhook service` for real on a Windows runner: node scripts/check-windows-service.mjs <dist/cli.js>
// It writes the current user's sign-in command, so it refuses to run anywhere else.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

if (process.platform !== "win32" || !process.env.CI) throw new Error("For a Windows CI runner only");
const exec = promisify(execFile);
const cli = path.resolve(process.argv[2]);
const home = path.join(mkdtempSync(path.join(tmpdir(), "skillhook service ")), "home");
const env = { ...process.env, SKILLHOOK_NO_UPDATE_CHECK: "1" };
const KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const cliJson = async (...args) => {
  try {
    return JSON.parse((await exec(process.execPath, [cli, ...args, "--dir", home, "--json"], { env, timeout: 60_000 })).stdout);
  } catch (error) {
    if (error.stdout) return JSON.parse(error.stdout);
    throw error;
  }
};
const healthy = async () => fetch("http://127.0.0.1:8787/health").then((r) => r.ok, () => false);
const until = async (what, check, seconds = 40) => {
  for (let i = 0; i < seconds * 4; i++) {
    const value = await check();
    if (value) return value;
    await sleep(250);
  }
  const log = path.join(home, "logs", "service.log");
  throw new Error(`Timed out: ${what}\n${existsSync(log) ? readFileSync(log, "utf8").slice(-3000) : "no service.log"}`);
};
const newPid = (not) => until(`a server other than ${not}`, async () => {
  const { pid } = await cliJson("service", "status");
  return pid && pid !== not && (await healthy()) ? pid : undefined;
});
const signInValue = async () => exec("reg", ["query", KEY, "/v", "skillhook"]).then((r) => r.stdout, () => "");

try {
  await cliJson("init");
  // The command people were given before must be replaced, or two servers would start.
  await exec("reg", ["add", KEY, "/v", "skillhook", "/d", "cmd /c skillhook serve", "/f"]);

  // Install from a console of its own, which is gone when the command returns: the closed terminal.
  // Not `Start-Process -Wait`: that also waits for the supervisor, which stays.
  await exec("powershell", ["-NoProfile", "-Command", `$p = Start-Process -PassThru -FilePath '${process.execPath}' -ArgumentList '"${cli}" service install --dir "${home}"'; $null = $p.Handle; $p.WaitForExit(); exit $p.ExitCode`], { env, timeout: 90_000 });
  let pid = await newPid();
  console.log("ok: runs after its terminal closed");
  const { stdout: windows } = await exec("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).MainWindowHandle`]);
  assert.equal(windows.trim(), "0");
  console.log("ok: no window");

  const command = /REG_SZ\s+(.+?)\s*$/m.exec(await signInValue())?.[1] ?? "";
  assert.match(command, /service start$/);

  process.kill(pid);
  pid = await newPid(pid);
  console.log("ok: started again after a kill");

  assert.equal((await cliJson("service", "restart")).ok, true);
  pid = await newPid(pid);
  assert.match(readFileSync(path.join(home, "logs", "service.log"), "utf8"), /service stop/);
  console.log("ok: restart asks the server to stop first");

  // The next sign-in: nothing runs, and Windows runs the registered command.
  const { stdout } = await exec("powershell", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').ParentProcessId`]);
  process.kill(Number(stdout.trim()));
  await until("the server to end with its supervisor", async () => !(await healthy()));
  console.log("ok: no server is left without its supervisor");
  await exec("cmd", ["/d", "/s", "/c", `"${command}"`], { env, windowsVerbatimArguments: true, timeout: 60_000 });
  pid = await newPid(pid);
  console.log("ok: the sign-in command starts it");
} finally {
  const removed = await cliJson("service", "uninstall");
  assert.equal(removed.ok, true, removed.output);
}
await until("the server to stop", async () => !(await healthy()));
assert.equal(await signInValue(), "");
assert.equal(existsSync(path.join(process.env.LOCALAPPDATA, "skillhook", "service.json")), false);
await sleep(7_000);
assert.equal(await healthy(), false);
console.log("ok: uninstall leaves nothing behind");
