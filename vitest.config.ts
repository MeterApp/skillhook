import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
    setupFiles: ["src/test-support/setup.ts"],
    // Vitest's default (CPUs - 1), but at most 4: many agents share one Mac, and 13 workers
    // each is far more than there is room for. `--maxWorkers` overrides it.
    maxWorkers: Math.max(1, Math.min(4, availableParallelism() - 1)),
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
