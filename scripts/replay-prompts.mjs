// Compare serial and two-slot admission using anonymous arrivals and fixed durations.
// No network, repository checkout, process execution, account or payload is needed.
import { readFileSync } from "node:fs";

function replay(jobs, slots) {
  let now = 0;
  const pending = [...jobs];
  const active = [];
  const waits = [];
  while (pending.length) {
    for (let i = active.length - 1; i >= 0; --i) if (active[i].until <= now) active.splice(i, 1);
    let index = -1;
    const preceding = new Set();
    if (active.length < slots) {
      index = pending.findIndex(({ at, root, thread }) => {
        const blocked = preceding.has(thread) || active.some((a) => a.root === root || a.thread === thread);
        preceding.add(thread);
        return at <= now && !blocked;
      });
    }
    if (index < 0) {
      const arrival = pending.find((job) => job.at > now);
      now = Math.min(arrival?.at ?? Infinity, ...active.map((job) => job.until));
      if (!Number.isFinite(now)) throw new Error("No available slot");
      continue;
    }
    const [job] = pending.splice(index, 1);
    active.push({ ...job, until: now + job.duration });
    waits.push(now - job.at);
  }
  waits.sort((a, b) => a - b);
  return { starts: waits.length, p50_ms: waits[Math.ceil(waits.length * 0.5) - 1], p95_ms: waits[Math.ceil(waits.length * 0.95) - 1] };
}

const sample = Array.from({ length: 100 }, (_, i) => ({ at: i * 1000, duration: 3000, root: i % 4, thread: i }));
const input = process.argv.includes("--stdin") ? JSON.parse(readFileSync(0, "utf8")) : sample;
if (!Array.isArray(input) || !input.length || input.length > 5000 || input.some((job) => !job ||
    ![job.at, job.duration, job.root, job.thread].every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 1e13) || !job.duration)) {
  throw new Error("Expected 1–5000 records with numeric at, duration, root and thread. Use milliseconds and anonymized integer IDs.");
}
input.sort((a, b) => a.at - b.at);
const serialized = replay(input, 1);
const parallel = replay(input, 2);
const sameRoot = replay(input.map((job) => ({ ...job, root: 0 })), 2);
if (sameRoot.p95_ms !== serialized.p95_ms || parallel.starts !== input.length) throw new Error("Admission invariant failed");
console.log(JSON.stringify({ synthetic: input === sample, serialized, parallel, sameRoot }));
