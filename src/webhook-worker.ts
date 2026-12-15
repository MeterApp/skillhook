import { parentPort } from "node:worker_threads";
import { prepareWebhook, type WebhookInput } from "./webhook-preparation.js";

parentPort!.on("message", ({ input, completed }: { input: WebhookInput; completed: Int32Array }) => {
  try {
    const result = prepareWebhook(input);
    Atomics.store(completed, 0, 1);
    parentPort!.postMessage(result);
  } catch {
    // Never send error text containing sender data across the worker boundary.
    parentPort!.postMessage(null);
  }
});
