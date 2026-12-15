import { parentPort, workerData } from "node:worker_threads";
import { ingressWindow } from "./ingress-window.js";
import { directDriver, type DriverEvent } from "./socket-driver.js";

const port = parentPort!;
const post = (event: DriverEvent) => port.postMessage(event);
const window = ingressWindow((value) => socket.send(value), (frame) => post({ type: "frame", frame }));
const socket = directDriver(new URL(workerData as string), {
  open: () => post({ type: "open" }),
  error: () => post({ type: "error" }),
  close: (code) => post({ type: "close", code }),
  frame: window.incoming,
});
port.on("message", window.outgoing);
