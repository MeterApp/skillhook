import type { Frame } from "./socket-driver.js";

/** Only the socket worker reads ahead. Hand one batch to the daemon and keep
 * at most one more in the worker. A slow local admission cannot block Cloud
 * from claiming the next burst. There is still just one ledger writer. */
export function ingressWindow(send: (value: string) => void, forward: (frame: Frame) => void) {
  let independent = false;
  let busy = false;
  let buffered: Frame | undefined;
  return {
    incoming(frame: Frame) {
      if (frame === "ready+ingress") independent = true;
      if (!independent || typeof frame === "string" || !frame.ingress.length) return forward(frame);
      if (frame.commands.length || buffered) throw new Error("unexpected ingress frame");
      if (busy) {
        buffered = frame;
        return;
      }
      busy = true;
      forward(frame);
      send("ingress");
    },
    outgoing(message: string) {
      if (!independent || message !== "ingress") return send(message);
      // A credit from the daemon means its last batch is complete. If the
      // prefetched one has not arrived yet, Cloud already holds its credit.
      if (!buffered) {
        busy = false;
        return;
      }
      const next = buffered;
      buffered = undefined;
      forward(next);
      send("ingress");
    },
  };
}
