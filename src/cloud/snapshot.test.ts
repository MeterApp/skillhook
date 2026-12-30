import { expect, it } from "vitest";

import { phaseStats } from "./snapshot.js";
it("keeps missing and unknown pre-admission time distinct from measured queue time", () => {
  const created_at = new Date(0).toISOString(), started_at = new Date(42000).toISOString();
  const job = { status: "succeeded", started_at, created_at };
  const sample = phaseStats([job, { ...job, admission: { at: new Date(41000).toISOString(), wait_ms: { capacity: 40000, unobserved: 1000 } } },
    { status: "queued", created_at }, { ...job, status: "failed", admission: { at: started_at, wait_ms: { unobserved: 42000 } } }] as import("../jobs.js").JobRecord[]);
  expect(sample).toMatchObject({ sampled: 4, started: 3, failed: 1, long: 3, covered: 1, wait_ms: { capacity: 40000 }, queue: [0, 0, 0, 2, 0, 0, 0, 0] });
});
