import { parentPort } from "node:worker_threads";
import { prepareWebhook, type WebhookInput } from "./webhook-preparation.js";

parentPort!.on("message", (input: WebhookInput) => {
  try {
    parentPort!.postMessage(prepareWebhook(input));
  } catch {
    // Never send error text containing sender data across the worker boundary.
    parentPort!.postMessage(null);
  }
});
