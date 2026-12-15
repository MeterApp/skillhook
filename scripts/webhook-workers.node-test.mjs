// Exercise the actual compiled worker entry points shipped by npm. No external
// network or real runner. The second thread plays Cloud and observes a receipt
// while the daemon's JS thread is deliberately blocked by a simulated job.
import assert from "node:assert/strict";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { IngressThread } from "../dist/cloud/ingress-io.js";
import { loadConfig } from "../dist/config.js";
import { JobStore } from "../dist/jobs.js";
import { silentLogger } from "../dist/logger.js";
import { SkillRegistry } from "../dist/registry.js";
import { createServer } from "../dist/server.js";
import { tempHome, writeSkill } from "../src/test-support/helpers.ts";
import { WebhookPool } from "../dist/webhook-pool.js";

const input = {
  auth: { type: "bearer", secret_env: "FAKE", header: "authorization", allow_query_token: false },
  secret: "fake-token", ip: "127.0.0.1", search: "?keep=1&wait=5", inFlight: true,
  headers: { authorization: "Bearer fake-token", "content-type": "application/json" },
  body: Buffer.from('{"action":"created"}'), when: [{ path: "action", equals: "created" }],
};

test("worker verifies before decoding, applies filters and bounds pending work", async (t) => {
  const pool = new WebhookPool(1);
  t.after(() => pool.close());
  assert.equal((await pool.prepare({ ...input, secret: "wrong" })).code, "invalid_token");
  const accepted = await pool.prepare(input);
  assert.deepEqual(accepted.payload, { action: "created" });
  assert.equal(accepted.fingerprint, (await pool.prepare({ ...input, search: "?keep=1" })).fingerprint);
  assert.ok((await pool.prepare({ ...input, body: Buffer.from("{}") })).skip);
  const pending = Array.from({ length: 65 }, () => pool.prepare(input));
  await assert.rejects(pool.prepare(input), /busy/);
  await Promise.all(pending);
});

test("a finished verification survives a main-loop pause longer than its deadline", async (t) => {
  const pool = new WebhookPool(1, 1000);
  t.after(() => pool.close());
  await pool.prepare(input); // start the worker before blocking this thread
  const result = pool.prepare(input);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1200);
  assert.equal((await result).ok, true);
});

test("hosted admission and durable receipt finish during a blocked job, duplicate runs once", { timeout: 20_000 }, async (t) => {
  const paths = tempHome("webhook-worker-");
  const control = new Int32Array(new SharedArrayBuffer(4));
  const cloud = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    const server = require("node:http").createServer((req, res) => {
      if (req.url !== "/api/agent/ingress-acks" || req.headers.authorization !== "Bearer fake-machine") throw Error("wrong receipt route");
      let text = "";
      req.on("data", b => text += b);
      req.on("end", () => {
        const [ack] = JSON.parse(text);
        if (ack.outcome !== "accepted" || !ack.job_id) throw Error("not accepted");
        Atomics.add(workerData, 0, 1);
        Atomics.notify(workerData, 0);
        res.end('{"ok":true}');
      });
    });
    server.listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port));
  `, { eval: true, env: {}, workerData: control });
  const webhooks = new WebhookPool();
  const failures = [];
  const io = new IngressThread(paths.jobsDir, () => failures.push("worker failure"));
  const store = new JobStore(paths.jobsDir, { maxJobs: 100, dedupeWindowSeconds: 60 });
  const jobs = [];
  let observed = false;
  const queue = {
    findInFlight() {},
    enqueue(job) {
      jobs.push(job);
      // Once the server has handed the HTTP response to the OS it cannot
      // run any JS here until the independent receipt reaches the mock cloud.
      setImmediate(() => {
        Atomics.wait(control, 0, 0, 5_000);
        observed = Atomics.load(control, 0) === 1;
      });
    },
  };
  writeSkill(paths, "test", "description: test");
  const server = createServer({ paths, config: loadConfig(paths), store, queue, registry: new SkillRegistry(paths.skillsDir),
    webhooks, secrets: () => ({ SKILLHOOK_SECRET_TEST: "fake-token" }), logger: silentLogger });
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    webhooks.close();
    io.close();
    await cloud.terminate();
    rmSync(paths.home, { recursive: true, force: true });
  });
  const [port] = await once(cloud, "message");
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const epoch = new Int32Array(new SharedArrayBuffer(4));
  const task = {
    type: "deliver", base: "http://127.0.0.1:" + server.address().port, enabled: true,
    receipt: { url: "http://127.0.0.1:" + port, token: "fake-machine", epoch, generation: 0 },
    item: { id: "test-one", method: "POST", skill: "test", query: {}, headers: { ...input.headers, prefer: "wait=30" },
      source_ip: "192.0.2.1", content_type: "application/json", body_base64: input.body.toString("base64") },
  };
  await io.run(task);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(observed, true);
  assert.equal(store.get(jobs[0].id).status, "queued");
  await io.run(task);
  assert.equal(jobs.length, 1);
  assert.deepEqual(failures, []);
});
