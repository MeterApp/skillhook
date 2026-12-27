// Exercise an installed CLI against a loopback-only cloud and fake runner.
// No live accounts, API keys, npm credentials or webhook deliveries.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const cli = path.resolve(process.argv[2]);
const server = createServer();
const root = mkdtempSync(path.join(tmpdir(), "skillhook smoke "));
try {
  const prefix = path.join(root, "npm");
  const pkg = path.join(prefix, "node_modules", "@anthropic-ai", "claude-code");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ type: "module", bin: { claude: "cli.js" } }));
  const fixture = new URL("../test/fixtures/fake-claude.mjs", import.meta.url);
  copyFileSync(fixture, path.join(pkg, "cli.js"));
  if (process.platform === "win32") {
    writeFileSync(path.join(prefix, "claude.cmd"), '@node "%~dp0node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n');
    writeFileSync(path.join(prefix, "claude"), "#!/bin/sh\nexit 1\n");
  } else {
    copyFileSync(fixture, path.join(prefix, "claude"));
    writeFileSync(path.join(prefix, "package.json"), '{"type":"module"}');
    chmodSync(path.join(prefix, "claude"), 0o700);
  }

  let paired = false;
  server.on("request", async (req, res) => {
    if (req.method !== "POST" || req.url !== "/api/agent/pair") return res.writeHead(404).end();
    let data = "";
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data);
    paired = body.code === "ABCD-EFGH" && body.machine.os === process.platform;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      ok: true, machine_id: "test-machine", machine_token: "fake-machine-token-0123456789abcdef",
      mode: "observe", account: { org: "Test" }, dashboard_url: "https://example.invalid/test",
      protocol_version: body.protocol_version, min_protocol_version: 1,
    }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const env = {
    HOME: root, USERPROFILE: root, PATH: [prefix, path.dirname(process.execPath)].join(path.delimiter),
    TEMP: root, TMP: root, SKILLHOOK_HOME: path.join(root, "home"), SKILLHOOK_NO_UPDATE_CHECK: "1",
    SKILLHOOK_CLOUD_URL: "http://127.0.0.1:" + server.address().port,
    ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}),
  };
  const run = async (...args) => {
    const { stdout } = await promisify(execFile)(process.execPath, [cli, ...args, "--json"], { env, timeout: 60000 });
    return JSON.parse(stdout);
  };
  await run("init");
  const connected = await run("cloud", "connect", "--code", "ABCD-EFGH");
  assert.equal(connected.machine_id, "test-machine");
  assert.equal(paired, true);
  const { job } = await run("run", "hello", "--wait", "30");
  assert.equal(job.status, "succeeded");
  assert.match(job.result, /FAKE OK/);
  console.log("Paired locally and completed hello with the stub runner.");
} finally {
  server.close();
  rmSync(root, { recursive: true });
}
