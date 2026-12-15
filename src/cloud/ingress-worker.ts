import { parentPort, workerData } from "node:worker_threads";
import { createLogger } from "../logger.js";
import { IngressIO, type IngressReply, type IngressTask } from "./ingress-io.js";

const port = parentPort!;
const reply = (value: IngressReply) => port.postMessage(value);
const io = new IngressIO(workerData as string, createLogger(), () => reply({ id: 0 }));
port.on("message", ({ id, task }: { id: number; task: IngressTask }) => {
  void io.run(task).then((acks) => reply({ id, acks }), () => reply({ id }));
});
