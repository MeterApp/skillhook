import { Worker } from "node:worker_threads";
import type { Logger } from "../logger.js";
import { cloudRequest } from "./http.js";
import { processIngressItem } from "./ingress.js";
import { IngressLedger } from "./outbox.js";
import { LIMITS, type IngressAck, type IngressItem } from "./protocol.js";

// Invalidate an outstanding grant on disconnect without blocking the IO
// thread on a round trip to a busy daemon for each receipt.
export type ReceiptGrant = { url: string; token: string; epoch: Int32Array; generation: number };
export type IngressTask =
  | { type: "pending" }
  | { type: "sent"; ids: string[] }
  | { type: "deliver"; item: IngressItem; base?: string; enabled: boolean; receipt?: ReceiptGrant };

export type IngressReply = { id: number; acks?: IngressAck[] };

/** One owner of ingress.json for both transports. Persist before sending the
 * receipt and leave it pending if the server cannot confirm it. */
export class IngressIO {
  private readonly ledger: IngressLedger;
  private writing = false;
  private grant?: ReceiptGrant;

  constructor(jobsDir: string, private readonly logger: Logger, private readonly failed: () => void, private readonly fetchImpl?: typeof fetch) {
    this.ledger = new IngressLedger(jobsDir);
  }

  async run(task: IngressTask): Promise<IngressAck[]> {
    if (task.type === "pending") return this.ledger.pendingAcks(LIMITS.max_ingress_items * 5);
    if (task.type === "sent") {
      this.ledger.acksSent(task.ids);
      return [];
    }
    await processIngressItem(task.item, {
      baseUrl: () => task.base, enabled: () => task.enabled, ledger: this.ledger,
      logger: this.logger, fetchImpl: this.fetchImpl,
    });
    if (task.receipt) {
      this.grant = task.receipt;
      void this.flush();
    }
    return [];
  }

  private async flush(): Promise<void> {
    if (this.writing) return;
    this.writing = true;
    try {
      while (this.grant) {
        const { url, token, epoch, generation } = this.grant;
        if (Atomics.load(epoch, 0) !== generation) return;
        const batch = this.ledger.pendingAcks(LIMITS.max_ingress_items);
        if (!batch.length) return;
        const answer = await cloudRequest<{ ok: boolean }>(url, "/api/agent/ingress-acks", {
          token, body: batch, timeoutMs: 10_000, maxResponseBytes: 1024, fetchImpl: this.fetchImpl,
        });
        if (answer.body?.ok !== true) throw new Error("missing receipt confirmation");
        this.ledger.acksSent(batch.map((ack) => ack.id));
      }
    } catch {
      this.failed();
    } finally {
      this.grant = undefined;
      this.writing = false;
    }
  }
}

/** Worker crashes discard only in-flight calls. Reopen the durable ledger
 * after the worker exits, before trying any other writer. */
export class IngressThread {
  private worker?: Worker;
  private seq = 0;
  private calls = new Map<number, { resolve: (acks: IngressAck[]) => void; reject: (err: Error) => void }>();

  constructor(private readonly jobsDir: string, private readonly failed: () => void) {}

  private start(): Worker {
    const worker = new Worker(new URL("./ingress-worker.js", import.meta.url), { workerData: this.jobsDir, env: {}, execArgv: [] });
    worker.on("message", (reply: IngressReply) => {
      if (worker !== this.worker) return;
      if (!reply.id) return this.failed();
      const call = this.calls.get(reply.id);
      this.calls.delete(reply.id);
      if (reply.acks) call?.resolve(reply.acks);
      else call?.reject(new Error("hosted delivery unavailable"));
    });
    worker.on("error", () => { /* exit settles every outstanding call, without logging worker data */ });
    worker.on("exit", () => {
      if (worker !== this.worker) return;
      this.worker = undefined;
      this.rejectAll();
      this.failed();
    });
    worker.unref();
    this.worker = worker;
    return worker;
  }

  run(task: IngressTask): Promise<IngressAck[]> {
    const worker = this.worker ?? this.start();
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve, reject });
      try { worker.postMessage({ id, task }); }
      catch {
        this.calls.delete(id);
        reject(new Error("could not submit hosted delivery"));
      }
    });
  }

  private rejectAll(): void {
    for (const call of this.calls.values()) call.reject(new Error("hosted delivery worker stopped"));
    this.calls.clear();
  }

  close(): void {
    const worker = this.worker;
    this.worker = undefined;
    this.rejectAll();
    void worker?.terminate();
  }
}
