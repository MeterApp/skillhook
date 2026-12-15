import { parentPort, workerData } from "node:worker_threads";
import { directDriver, type DriverEvent } from "./socket-driver.js";

const port = parentPort!;
const post = (event: DriverEvent) => port.postMessage(event);
const socket = directDriver(new URL(workerData as string), {
  open: () => post({ type: "open" }),
  error: () => post({ type: "error" }),
  close: (code) => post({ type: "close", code }),
  frame: (frame) => post({ type: "frame", frame }),
});
port.on("message", (frame: string) => socket.send(frame));
