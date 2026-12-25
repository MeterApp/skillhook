import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
    setupFiles: ["src/test-support/setup.ts"],
    // Many agents share one Mac: the default (CPUs - 1) starts far more workers than there
    // is room for. `--maxWorkers` overrides it.
    maxWorkers: 4,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
