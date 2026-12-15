// Optional outbound transport. Only the configured cloud can offer a ticket, and the
// ticket never chooses a destination. HTTPS remains the source of all upload acks.
import { randomInt } from "node:crypto";
import type { SyncResponse } from "./protocol.js";
import { directDriver, type Driver } from "./socket-driver.js";

export const INGRESS_HEADER = "x-skillhook-ingress";
export const SOCKET_HEADER = "x-skillhook-socket";

export class WorkSocket {
  constructor(private readonly connect = directDriver) {}

  readonly epoch = new Int32Array(new SharedArrayBuffer(4));
  private socket?: Driver;
  private ready = false;
  private independent = false;
  private timer?: NodeJS.Timeout;
  private pending?: (work?: SyncResponse) => void;
  private cancelling = false;
  private nextAttempt = 0;
  private failures = 0;

  get active(): boolean { return !!this.socket; }
  get connected(): boolean { return this.ready; }
  get independentIngress(): boolean { return this.independent; }
  get wanted(): boolean { return !this.socket && Date.now() >= this.nextAttempt; }

  offer(url: string, ticket: string, current: () => boolean, receive: (items: SyncResponse["ingress"]) => Promise<void>): void {
    if (!this.wanted || !ticket || ticket.length > 1024) return;
    try {
      const endpoint = new URL(`${url}/api/agent/socket`);
      if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return;
      if (endpoint.protocol === "https:") endpoint.protocol = "wss:";
      else if (endpoint.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)) endpoint.protocol = "ws:";
      else return;
      let receiving = 0;
      const socket = this.socket = this.connect(endpoint, {
        open: () => {
          if (socket !== this.socket) return;
          if (!current()) return this.close();
          socket.send(ticket);
        },
        error: () => { if (socket === this.socket) this.fail(); },
        close: (code) => {
          if (socket !== this.socket) return;
          if (code === 1000 && this.ready) this.close();
          else this.fail();
        },
        frame: (message) => {
          if (socket !== this.socket) return;
          if (!current()) return this.close();
          if (!this.ready) {
            if (message !== "ready" && message !== "ready+ingress") return this.fail();
            this.independent = message === "ready+ingress";
            this.ready = true;
            if (this.pending) socket.send("pull");
          } else if (message === "ping") {
            this.failures = 0;
          } else if (message === "cancelled" && this.cancelling && this.pending) {
            this.pending();
          } else if (typeof message === "string") {
            return this.fail();
          } else if (this.independent && message.ingress.length) {
            if (receiving >= (socket.readsAhead ? 2 : 1) || message.commands.length) return this.fail();
            receiving++;
            void receive(message.ingress).then(() => {
              if (socket !== this.socket) return;
              if (!current()) return this.close();
              receiving--;
              socket.send("ingress");
            }).catch(() => { if (socket === this.socket) this.fail(); });
          } else {
            if (!this.pending) return this.fail();
            this.pending(message);
          }
          this.watchdog(35_000);
        },
      });
      this.watchdog(5_000);
    } catch {
      this.fail();
    }
  }

  // One outstanding pull. Cancellation is a handshake: if the server has started
  // claiming, the work frame itself completes the pull and must still be consumed.
  pull(signal: AbortSignal, ms: number): Promise<SyncResponse | undefined> {
    return new Promise((resolve) => {
      if (!this.socket || signal.aborted || ms <= 0) return resolve(undefined);
      let timer: NodeJS.Timeout;
      const cancel = () => {
        if (!this.ready) return this.pending?.();
        if (this.cancelling) return;
        this.cancelling = true;
        this.socket?.send("cancel");
        clearTimeout(timer);
        timer = setTimeout(() => this.fail(), 5_000);
      };
      this.pending = (work) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        this.pending = undefined;
        this.cancelling = false;
        resolve(work);
      };
      timer = setTimeout(cancel, ms);
      signal.addEventListener("abort", cancel, { once: true });
      if (this.ready) this.socket.send("pull");
    });
  }

  private watchdog(ms: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.fail(), ms);
  }

  fail(): void {
    // Keep serving over HTTPS while a blocked or unstable network cools down.
    const delay = Math.min(300_000, 15_000 * 2 ** Math.min(this.failures++, 5));
    this.nextAttempt = Date.now() + randomInt(delay / 2, delay + 1);
    this.close();
  }

  close(): void {
    Atomics.add(this.epoch, 0, 1);
    const previous = this.socket;
    this.socket = undefined;
    this.ready = false;
    this.independent = false;
    clearTimeout(this.timer);
    this.pending?.();
    previous?.close();
  }
}
