import { describe, expect, it } from "vitest";
import { classifyFailure, outsideStopSignal, FAILURE_KINDS, FallbackSchema, RetrySchema } from "./failure.js";

describe("classifyFailure", () => {
  it("keeps provider capacity separate from incidental MCP OAuth warnings", () => {
    expect(classifyFailure({ status: "failed", error: "Selected model is at capacity. Please try a different model.", stderr: "MCP server authentication failed: OAuth login required", exitCode: 1, signal: null, reported: true })).toMatchObject({ kind: "rate_limit", retryable: true });
    expect(classifyFailure({ status: "failed", error: "Failed to authenticate: OAuth session expired (401)", stderr: "Selected model is at capacity. Please try a different model.", exitCode: 1, signal: null, reported: true })).toMatchObject({ kind: "auth", retryable: false });
  });

  it("only quarantines an explicit subscription refusal, not billing text in a skill or unrelated stderr", () => {
    const error = "Claude Code can’t use your Claude subscription, usually because your plan has ended or a payment is past due";
    const input = { status: "failed", exitCode: 1, signal: null, reported: true, error } as const;
    expect(classifyFailure({ ...input, resultEvent: { is_error: true, result: error }, stderr: "OAuth warning" })).toMatchObject({ kind: "billing", retryable: false });
    expect(classifyFailure({ ...input, resultEvent: { is_error: false, result: error } }).kind).not.toBe("billing");
    expect(classifyFailure({ ...input, error: "payment past due", stderr: error }).kind).not.toBe("billing");
    expect(classifyFailure({ ...input, resultEvent: { is_error: true, result: "Customer subscription lapsed" } }).kind).not.toBe("billing");
  });

  it("recognises the failures the CLIs print", () => {
    // Claude Code reports an auth failure as an is_error result with subtype "success".
    expect(classifyFailure({ status: "failed", error: "Failed to authenticate: OAuth session expired and could not be refreshed", exitCode: 1, signal: null, resultEvent: { subtype: "success", is_error: true } })).toEqual({ kind: "auth", retryable: false, message: "Failed to authenticate: OAuth session expired and could not be refreshed" });
    expect(classifyFailure({ status: "failed", error: "Not logged in. Run `codex login` to authenticate.", exitCode: 1, signal: null })).toMatchObject({ kind: "auth", retryable: false });
    expect(classifyFailure({ status: "failed", error: "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage or try again at Sep 19th.", exitCode: 1, signal: null })).toMatchObject({ kind: "usage_limit", retryable: false });
    expect(classifyFailure({ status: "failed", error: 'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit."}}', exitCode: 1, signal: null, resultEvent: { subtype: "error_during_execution" } })).toEqual({ kind: "rate_limit", code: "error_during_execution", retryable: true, message: expect.stringContaining("429") });
    expect(classifyFailure({ status: "failed", error: "Rate limit reached for gpt-5-codex (429). Try again in 20s.", exitCode: 1, signal: null })).toMatchObject({ kind: "rate_limit", retryable: true });
    expect(classifyFailure({ status: "failed", error: "Reached max turns (1)", exitCode: 1, signal: null, resultEvent: { subtype: "error_max_turns" } })).toEqual({ kind: "max_turns", code: "error_max_turns", retryable: false, message: "Reached max turns (1)" });
    expect(classifyFailure({ status: "failed", error: "Reached max budget ($0.01)", exitCode: 1, signal: null, resultEvent: { subtype: "error_max_budget_usd" } })).toMatchObject({ kind: "budget", code: "error_max_budget_usd" });
    expect(classifyFailure({ status: "failed", error: "failed to start claude: spawn claude ENOENT", exitCode: null, signal: null, spawnFailed: true })).toMatchObject({ kind: "not_found", retryable: false });
    expect(classifyFailure({ status: "failed", error: "spawn codex ENOENT", exitCode: null, signal: null })).toMatchObject({ kind: "not_found" });
    expect(classifyFailure({ status: "timed_out", error: "timed out after 900s", exitCode: null, signal: "SIGTERM" })).toEqual({ kind: "timeout", retryable: false, message: "timed out after 900s" });
    expect(classifyFailure({ status: "failed", error: "command exited with code 137 (SIGKILL)", exitCode: null, signal: "SIGKILL" })).toMatchObject({ kind: "crash", retryable: true });
    expect(classifyFailure({ status: "failed", error: "boom\nreal error here", exitCode: 2, signal: null })).toEqual({ kind: "crash", retryable: true, message: "boom" });
    expect(classifyFailure({ status: "failed", exitCode: 0, signal: null })).toEqual({ kind: "unknown", retryable: false });
    // An error the runner reported itself is not a crash, even with a non-zero exit.
    expect(classifyFailure({ status: "failed", error: "simulated failure", exitCode: 1, signal: null, resultEvent: { subtype: "error", is_error: true }, reported: true })).toEqual({ kind: "unknown", code: "error", retryable: false, message: "simulated failure" });
    // The last stderr lines count when the error text says nothing.
    expect(classifyFailure({ status: "failed", error: "claude exited with code 1", exitCode: 1, signal: null, stderr: "Error: Invalid API key · Please run /login" })).toMatchObject({ kind: "auth" });
    for (const error of ["You've hit your session limit · resets 6pm (America/New_York)", "You've hit your 5-hour limit · resets 6pm (America/New_York)", "You've hit your weekly limit", "Credit balance is too low", "Out of credits"]) {
      expect(classifyFailure({ status: "failed", error, exitCode: 1, signal: null, reported: true })).toMatchObject({ kind: "usage_limit", retryable: false });
    }
    expect(FAILURE_KINDS).toHaveLength(10);
  });

  it("validates fallback and retry policies", () => {
    expect(FallbackSchema.parse({ runners: ["codex"] })).toEqual({ runners: ["codex"] });
    expect(FallbackSchema.parse({ runners: ["codex", "shell"], on: ["not_ready", "rate_limit"] })).toMatchObject({ on: ["not_ready", "rate_limit"] });
    expect(FallbackSchema.safeParse({ runners: [] }).success).toBe(false);
    expect(FallbackSchema.safeParse({ runners: ["gemini"] }).success).toBe(false);
    expect(FallbackSchema.safeParse({ runners: ["codex"], on: ["timeout"] }).success).toBe(false);
    expect(RetrySchema.parse({ attempts: 2 })).toEqual({ attempts: 2 });
    expect(RetrySchema.parse({ attempts: 1, on: ["rate_limit"], backoff_seconds: 0 })).toEqual({ attempts: 1, on: ["rate_limit"], backoff_seconds: 0 });
    expect(RetrySchema.safeParse({ attempts: 4 }).success).toBe(false);
    expect(RetrySchema.safeParse({ attempts: 1, on: ["nope"] }).success).toBe(false);
  });
});

describe("outsideStopSignal", () => {
  it("names the signal that killed a run, as the process's own signal or as 128 + its number", () => {
    expect(outsideStopSignal({ runner: "claude", exitCode: 143, signal: null })).toBe("SIGTERM");
    expect(outsideStopSignal({ runner: "codex", exitCode: 137, signal: null })).toBe("SIGKILL");
    expect(outsideStopSignal({ runner: "shell", exitCode: null, signal: "SIGTERM" })).toBe("SIGTERM");
  });

  it("leaves real crashes, reported failures and exit codes a shell command passed on alone", () => {
    expect(outsideStopSignal({ runner: "claude", exitCode: 1, signal: null })).toBeUndefined();
    expect(outsideStopSignal({ runner: "claude", exitCode: null, signal: "SIGSEGV" })).toBeUndefined();
    expect(outsideStopSignal({ runner: "claude", exitCode: 143, signal: null, reported: true })).toBeUndefined();
    expect(outsideStopSignal({ runner: "shell", exitCode: 143, signal: null })).toBeUndefined();
  });
});
