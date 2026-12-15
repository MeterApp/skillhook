import type { Frame } from "./socket-driver.js";

/** Immediately hand both admitted frames to the daemon's serial delivery
 * queue. A connection closing cannot strand the second frame in the retiring
 * socket worker while the first one is still being delivered. */
export function ingressWindow(send: (value: string) => void, forward: (frame: Frame) => void) {
  let independent = false;
  let outstanding = 0;
  return {
    incoming(frame: Frame) {
      if (frame === "ready+ingress") independent = true;
      if (!independent || typeof frame === "string" || !frame.ingress.length) return forward(frame);
      if (frame.commands.length || outstanding >= 2) throw new Error("unexpected ingress frame");
      outstanding++;
      forward(frame);
      if (outstanding < 2) send("ingress");
    },
    outgoing(message: string) {
      if (!independent || message !== "ingress") return send(message);
      if (!outstanding) throw new Error("unexpected delivery completion");
      // Only a full window needs a new credit. Otherwise Cloud still has one.
      if (outstanding-- === 2) send("ingress");
    },
  };
}
