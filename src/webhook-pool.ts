import { Worker } from "node:worker_threads";
import type { PreparedWebhook, WebhookInput } from "./webhook-preparation.js";

interface Task {
  input: WebhookInput;
  completed: Int32Array;
  resolve: (result: PreparedWebhook) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}
interface Slot { worker: Worker; task?: Task }

/** A small, bounded pool. Workers have no process credentials and get only the
 * one skill secret used to verify this delivery. Never fall back to running a
 * timed-out filter on the server thread. */
export class WebhookPool {
  private readonly slots = new Set<Slot>();
  private readonly queue: Task[] = [];
  private bytes = 0;
  private closed = false;

  constructor(private readonly size = 2, private readonly deadlineMs = 5_000) {}

  prepare(input: WebhookInput): Promise<PreparedWebhook> {
    if (this.closed || this.queue.length >= 64 || (this.bytes > 0 && this.bytes + input.body.byteLength > 64 * 1024 * 1024)) {
      return Promise.reject(new Error("webhook workers busy"));
    }
    return new Promise((resolve, reject) => {
      const task: Task = { input, completed: new Int32Array(new SharedArrayBuffer(4)), resolve, reject, timer: setTimeout(() => this.expire(task), this.deadlineMs) };
      this.bytes += input.body.byteLength;
      this.queue.push(task);
      this.dispatch();
    });
  }

  private dispatch(): void {
    while (!this.closed && this.queue.length) {
      let slot = [...this.slots].find((s) => !s.task);
      if (!slot) {
        if (this.slots.size >= this.size) return;
        try {
          const worker = new Worker(new URL("./webhook-worker.js", import.meta.url), { env: {}, execArgv: [] });
          const created: Slot = { worker };
          this.slots.add(created);
          worker.on("message", (result: PreparedWebhook | null) => {
            if (!created.task) return;
            this.finish(created.task, result);
            created.task = undefined;
            this.dispatch();
          });
          worker.on("error", () => this.retire(created));
          worker.on("exit", () => this.retire(created));
          worker.unref();
          slot = created;
        } catch {
          this.finish(this.queue.shift()!, null);
          continue;
        }
      }
      slot.task = this.queue.shift()!;
      try { slot.worker.postMessage({ input: slot.task.input, completed: slot.task.completed }); }
      catch { this.retire(slot); }
    }
  }

  private finish(task: Task, result: PreparedWebhook | null): void {
    clearTimeout(task.timer);
    this.bytes -= task.input.body.byteLength;
    if (result) task.resolve(result);
    else task.reject(new Error("webhook worker unavailable"));
  }

  private expire(task: Task): void {
    // After a long daemon stall, a due timer may run before an already posted
    // result. Only expire unfinished work. Worker error/exit still settles it.
    if (Atomics.load(task.completed, 0)) return;
    const queued = this.queue.indexOf(task);
    if (queued !== -1) this.finish(this.queue.splice(queued, 1)[0]!, null);
    else for (const slot of this.slots) if (slot.task === task) { this.retire(slot); break; }
  }

  private retire(slot: Slot): void {
    if (!this.slots.delete(slot)) return;
    if (slot.task) this.finish(slot.task, null);
    slot.task = undefined;
    void slot.worker.terminate();
    this.dispatch();
  }

  close(): void {
    this.closed = true;
    for (const task of this.queue.splice(0)) this.finish(task, null);
    for (const slot of this.slots) this.retire(slot);
  }
}
