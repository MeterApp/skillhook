import { vi } from "vitest";

// Runs before every test file (vitest `setupFiles`). The runners' environment copies credentials from the server's own
// environment (`PROCESS_CREDENTIAL_KEYS` in src/runners/env.ts), so a developer's ANTHROPIC_API_KEY, or a Claude Code
// session's CLAUDE_CONFIG_DIR, would decide readiness and what the fake CLIs see. Tests set what they need themselves.
const RUNNER_CREDENTIALS = /^(ANTHROPIC_|OPENAI_|CODEX_)|^(CLAUDE_CONFIG_DIR|CLAUDE_CODE_OAUTH_TOKEN)$/;

for (const key of Object.keys(process.env)) if (RUNNER_CREDENTIALS.test(key)) delete process.env[key];

// Fake runners use temporary homes and never start an agent. A real host with less than 20 GiB
// free would otherwise leave these jobs queued for an hour. Supply a stable volume to the real
// disk checks. The queue and disk tests still inject low, failing and recovering measurements.
vi.mock("../disk.js", async (importOriginal) => {
  const disk = await importOriginal<typeof import("../disk.js")>();
  const testVolume = () => ({ bavail: 64 * 1024 ** 3, bsize: 1 });
  return {
    ...disk,
    hasAgentDisk: (dirs, measure = testVolume) => disk.hasAgentDisk(dirs, measure),
    assertJobDisk: (jobs, cwd, runner, measure = testVolume, consumers) => disk.assertJobDisk(jobs, cwd, runner, measure, consumers),
  } satisfies typeof disk;
});
