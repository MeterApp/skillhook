// Names the synchronous work that held the event loop, so a "server was blocked" line can say what the server was doing.
// `using _work = syncWork("job list");` at the top of a synchronous function counts its time until it returns. Never put
// it in an async function: the time across an `await` belongs to others. Names are fixed text, never ids, paths or data.

export interface WorkTime {
  name: string;
  ms: number;
}

/** Parts shorter than this are left out of a stall's `during`. */
const MIN_PART_MS = 100;
const MAX_PARTS = 3;

interface Frame {
  name: string;
  startedAt: number;
  nestedMs: number;
}

export class SyncWork {
  private readonly stack: Frame[] = [];
  private totals = new Map<string, number>();

  constructor(private readonly now: () => number = () => performance.now()) {}

  /** Starts counting; disposing stops. Time inside nested work counts for the nested name only, so parts never overlap. */
  start(name: string): Disposable {
    const frame: Frame = { name, startedAt: this.now(), nestedMs: 0 };
    this.stack.push(frame);
    return {
      [Symbol.dispose]: () => {
        this.stack.pop();
        const elapsed = this.now() - frame.startedAt;
        const parent = this.stack[this.stack.length - 1];
        if (parent) parent.nestedMs += elapsed;
        this.totals.set(name, (this.totals.get(name) ?? 0) + elapsed - frame.nestedMs);
      },
    };
  }

  /** The longest parts since the last call, longest first. */
  take(): WorkTime[] {
    if (!this.totals.size) return [];
    const parts = [...this.totals].map(([name, ms]) => ({ name, ms: Math.round(ms) }));
    this.totals = new Map();
    return parts.filter((part) => part.ms >= MIN_PART_MS).sort((a, b) => b.ms - a.ms).slice(0, MAX_PARTS);
  }
}

/** The server's one event loop. */
export const serverWork = new SyncWork();

export function syncWork(name: string): Disposable {
  return serverWork.start(name);
}
