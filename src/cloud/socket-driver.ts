// Only parsed work and control frames cross into the daemon. The worker owns
// the connection, can answer heartbeat frames during main-thread stalls and
// gets a short-lived ticket, never the machine bearer or a copy of process.env.
import { Worker } from "node:worker_threads";
import { LIMITS, PROTOCOL_VERSION, SyncResponseSchema, type SyncResponse } from "./protocol.js";

export type Frame = "ping" | "ready" | "ready+ingress" | "cancelled" | SyncResponse;
export interface Driver {
  readonly readsAhead?: boolean;
  send(frame: string): void;
  close(): void;
}
export interface Handlers {
  open(): void;
  frame(message: Frame): void;
  close(code: number): void;
  error(): void;
}

export function parseFrame(data: unknown): Frame {
  if (typeof data !== "string" || Buffer.byteLength(data) > LIMITS.max_sync_bytes) throw new Error("invalid frame");
  if (data === "ping" || data === "ready" || data === "ready+ingress" || data === "cancelled") return data;
  const work = SyncResponseSchema.parse(JSON.parse(data));
  if (work.protocol_version !== PROTOCOL_VERSION || work.min_protocol_version > PROTOCOL_VERSION ||
      work.ack.events_through || work.ack.command_results.length || work.rotate || work.notice || work.hints || work.next_poll_ms) {
    throw new Error("invalid socket work");
  }
  return work;
}

export function directDriver(endpoint: URL, handlers: Handlers): Driver {
  const socket = new WebSocket(endpoint);
  socket.onopen = () => handlers.open();
  socket.onerror = () => handlers.error();
  socket.onclose = ({ code }) => handlers.close(code);
  socket.onmessage = ({ data }) => {
    try {
      const frame = parseFrame(data);
      if (frame === "ping") socket.send("pong");
      handlers.frame(frame);
    } catch { handlers.error(); }
  };
  return socket;
}

export type DriverEvent = { type: "open" | "error" } | { type: "close"; code: number } | { type: "frame"; frame: Frame };

export function threadedDriver(endpoint: URL, handlers: Handlers): Driver {
  const worker = new Worker(new URL("./socket-worker.js", import.meta.url), {
    workerData: endpoint.href, env: {}, execArgv: [],
  });
  let closed = false;
  worker.on("message", (event: DriverEvent) => {
    if (closed) return;
    switch (event.type) {
      case "open": handlers.open(); break;
      case "error": handlers.error(); break;
      case "close": handlers.close(event.code); break;
      case "frame": handlers.frame(event.frame); break;
    }
  });
  worker.on("error", () => { if (!closed) handlers.error(); });
  worker.on("exit", () => { if (!closed) handlers.error(); });
  worker.unref();
  return {
    readsAhead: true,
    send(frame) { if (!closed) worker.postMessage(frame); },
    close() {
      closed = true;
      void worker.terminate();
    },
  };
}
