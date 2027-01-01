import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { defaultConfig } from "../config.js";
import { parseSkillDocument } from "../skills.js";
import { claudeRunner, rateLimitWindows } from "./claude.js";
import { codexRunner } from "./codex.js";
import { buildRunEnv, claudeConfigDir, mergedPath, probeEnv } from "./env.js";
import { shellRunner } from "./shell.js";
import { shellQuote, type RunContext, type StreamState } from "./types.js";

function ctx(frontmatter = "", overrides: Partial<RunContext> = {}): RunContext {
  const skill = parseSkillDocument(`---\nname: demo\ndescription: d\n${frontmatter}\n---\nbody`, "/skills/demo");
  return {
    skill,
    config: defaultConfig(),
    jobId: "j1",
    jobDir: "/jobs/j1",
    prompt: "PROMPT",
    guardrails: "GUARD",
    cwd: "/work",
    env: { PATH: "/bin" },
    timeoutSeconds: 10,
    paths: { payloadPath: "/jobs/j1/payload.json", eventPath: "/jobs/j1/event.json", promptPath: "/jobs/j1/prompt.md", lastMessagePath: "/jobs/j1/last-message.md", responsePath: "/jobs/j1/response.json", responseSchemaPath: "/jobs/j1/response.schema.json" },
    ...overrides,
  };
}

describe("claude runner", () => {
  it("builds the headless command line", () => {
    const c = ctx(`allowed-tools: Read Bash(git:*)\nskillhook:\n  claude:\n    permission_mode: acceptEdits\n    allowed_tools: [Edit]\n    max_budget_usd: 2.5\n    add_dirs: [/extra]`, { model: "opus", effort: "high" });
    const inv = claudeRunner.build(c);
    expect(inv.command).toBe("claude");
    expect(inv.args.slice(0, 5)).toEqual(["-p", "--output-format", "stream-json", "--verbose", "--permission-mode"]);
    expect(inv.args).toContain("acceptEdits");
    expect(inv.args.join(" ")).toContain("--permission-prompts none");
    expect(inv.args.join(" ")).toContain("--model opus");
    expect(inv.args.join(" ")).toContain("--effort high");
    expect(inv.args.join(" ")).toContain("--add-dir /skills/demo --add-dir /jobs/j1 --add-dir /extra");
    expect(inv.args.join(" ")).toContain("--allowedTools Read,Bash(git:*),Edit");
    expect(inv.args.join(" ")).toContain("--max-budget-usd 2.5");
    // Without this, background agents are stopped ten minutes after the main agent's last turn.
    expect(inv.env).toEqual({ PATH: "/bin", CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "0" });
    expect(inv.args[inv.args.indexOf("--append-system-prompt") + 1]).toBe("GUARD");
    expect(inv.stdin).toBe("PROMPT");
    expect(inv.cwd).toBe("/work");
  });

  it("injects the job API as an MCP server and resumes a session when asked", () => {
    const agentApi = { name: "skillhook-job", command: "/usr/bin/node", args: ["/opt/skillhook/dist/cli.js", "mcp", "--job", "--dir", "/home/me/.skillhook"], env: { SKILLHOOK_JOB_ID: "j1", SKILLHOOK_JOB_DIR: "/jobs/j1" } };
    const inv = claudeRunner.build(ctx("allowed-tools: Read", { agentApi }));
    const config = JSON.parse(inv.args[inv.args.indexOf("--mcp-config") + 1] as string) as { mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }> };
    expect(config.mcpServers["skillhook-job"]).toEqual({ command: "/usr/bin/node", args: ["/opt/skillhook/dist/cli.js", "mcp", "--job", "--dir", "/home/me/.skillhook"], env: { SKILLHOOK_JOB_ID: "j1", SKILLHOOK_JOB_DIR: "/jobs/j1" } });
    expect(inv.args[inv.args.indexOf("--allowedTools") + 1]).toBe("Read,mcp__skillhook-job");
    expect(inv.args).not.toContain("--resume");
    const resumed = claudeRunner.build(ctx("", { resume: { sessionId: "sess-123" } }));
    expect(resumed.args[resumed.args.indexOf("--resume") + 1]).toBe("sess-123");
    expect(resumed.args).not.toContain("--mcp-config");
    expect(resumed.args).not.toContain("--allowedTools");
  });

  it("passes the skill's own MCP servers with ${NAME} left for Claude Code to fill, and forwards those names to the run", () => {
    const frontmatter = [
      "skillhook:",
      "  env: [OTHER]",
      "  claude:",
      "    strict_mcp: true",
      "    mcp_servers:",
      "      linear:",
      "        url: https://mcp.linear.app/mcp",
      "        headers:",
      '          Authorization: "Bearer ${LINEAR_API_KEY}"',
      "      db:",
      "        command: npx",
      '        args: ["-y", "some-server", "--schema", "${DB_SCHEMA:-public}"]',
      "        env:",
      '          DATABASE_URL: "${DATABASE_URL}"',
    ].join("\n");
    const agentApi = { name: "skillhook-job", command: "/usr/bin/node", args: ["cli.js", "mcp", "--job"], env: { SKILLHOOK_JOB_ID: "j1" } };
    const c = ctx(frontmatter, { agentApi });
    const inv = claudeRunner.build(c);
    const config = JSON.parse(inv.args[inv.args.indexOf("--mcp-config") + 1] as string) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(config.mcpServers)).toEqual(["linear", "db", "skillhook-job"]);
    expect(config.mcpServers.linear).toEqual({ url: "https://mcp.linear.app/mcp", headers: { Authorization: "Bearer ${LINEAR_API_KEY}" } });
    expect(config.mcpServers.db).toEqual({ command: "npx", args: ["-y", "some-server", "--schema", "${DB_SCHEMA:-public}"], env: { DATABASE_URL: "${DATABASE_URL}" } });
    expect(inv.args).toContain("--strict-mcp-config");
    expect(inv.args[inv.args.indexOf("--allowedTools") + 1]).toBe("mcp__linear,mcp__db,mcp__skillhook-job");
    // The values stay out of argv; they reach the process through its environment, like `env:` names.
    const secrets = { LINEAR_API_KEY: "fake-linear-value", DATABASE_URL: "fake-db-value", OTHER: "o", UNRELATED: "never" };
    const env = buildRunEnv({ secrets, fileSecrets: secrets, skill: c.skill, config: defaultConfig(), jobVars: {}, processEnv: {} });
    expect(env).toMatchObject({ LINEAR_API_KEY: "fake-linear-value", DATABASE_URL: "fake-db-value", OTHER: "o" });
    expect(env.UNRELATED).toBeUndefined();
    expect(inv.args.join(" ")).not.toContain("fake-");
    expect(claudeRunner.build(ctx()).args).not.toContain("--strict-mcp-config");
  });

  it("refuses an MCP server it cannot run or that would put a credential in the skill file", () => {
    const bad = (server: string[]) => () => ctx(["skillhook:", "  claude:", "    mcp_servers:", ...server].join("\n"));
    expect(bad(["      x:", "        command: npx", "        url: https://example.com/mcp"])).toThrow(/exactly one of command/);
    expect(bad(["      x: {}"])).toThrow(/exactly one of command/);
    expect(bad(["      x:", "        url: https://example.com/mcp", "        headers:", "          Authorization: Bearer fake-pasted-token"])).toThrow(/\$\{NAME\}/);
    expect(bad(["      x:", "        url: https://example.com/mcp", "        env:", "          A: b"])).toThrow(/command server/);
    expect(bad(["      x:", "        command: npx", "        type: http"])).toThrow(/type does not match/);
    expect(bad(["      skillhook-job:", "        command: npx"])).toThrow(/reserved/);
    expect(bad(["      'bad name':", "        command: npx"])).toThrow(/letters, digits/);
  });

  it("supports array commands and skips --add-dir for the cwd", () => {
    const c = ctx();
    c.config.runners.claude.command = ["/usr/bin/env", "claude"];
    c.cwd = "/skills/demo";
    const inv = claudeRunner.build(c);
    expect(inv.command).toBe("/usr/bin/env");
    expect(inv.args[0]).toBe("claude");
    expect(inv.args.join(" ")).not.toContain("--add-dir /skills/demo");
  });

  it("parses a successful stream-json run", () => {
    const state: StreamState = {};
    const lines = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "sess-1" }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "working" }] } }),
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Done: scheduled 3 invites", session_id: "sess-1", total_cost_usd: 0.42, num_turns: 7, usage: { input_tokens: 1 } }),
    ];
    for (const line of lines) claudeRunner.onLine?.(line, state);
    expect(state.sessionId).toBe("sess-1");
    const outcome = claudeRunner.parse({ stdout: lines.join("\n"), stderr: "", exitCode: 0, signal: null, state }, ctx());
    expect(outcome).toMatchObject({ ok: true, result: "Done: scheduled 3 invites", sessionId: "sess-1", costUsd: 0.42, numTurns: 7 });
    expect(claudeRunner.resumeCommand?.("sess-1", "/work dir")).toBe("cd '/work dir' && claude --resume sess-1");
  });

  it("records the session's usage from modelUsage, subagents included, not the main agent's last turn", () => {
    const state: StreamState = {};
    const line = JSON.stringify({
      type: "result", subtype: "success", is_error: false, result: "done", session_id: "sess-2", total_cost_usd: 87.5, num_turns: 11,
      usage: { input_tokens: 20, output_tokens: 4692, cache_read_input_tokens: 540951, cache_creation_input_tokens: 58696 },
      modelUsage: {
        "claude-opus-5-5": { inputTokens: 1844, outputTokens: 396643, cacheReadInputTokens: 295922901, cacheCreationInputTokens: 4048499, costUSD: 87.4, contextWindow: 1000000 },
        "claude-haiku-5-5": { inputTokens: 10, outputTokens: 7, cacheReadInputTokens: 0, cacheCreationInputTokens: 1, costUSD: 0.1 },
      },
    });
    claudeRunner.onLine?.(line, state);
    const outcome = claudeRunner.parse({ stdout: line, stderr: "", exitCode: 0, signal: null, state }, ctx());
    expect(outcome.usage).toEqual({
      input_tokens: 1854, output_tokens: 396650, cache_read_input_tokens: 295922901, cache_creation_input_tokens: 4048500,
      by_model: {
        "claude-opus-5-5": { input_tokens: 1844, output_tokens: 396643, cache_read_input_tokens: 295922901, cache_creation_input_tokens: 4048499, cost_usd: 87.4 },
        "claude-haiku-5-5": { input_tokens: 10, output_tokens: 7, cache_read_input_tokens: 0, cache_creation_input_tokens: 1, cost_usd: 0.1 },
      },
    });
    // Without modelUsage (older CLIs) the result event's usage is kept as it was.
    const old = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done", usage: { input_tokens: 3 } });
    expect(claudeRunner.parse({ stdout: old, stderr: "", exitCode: 0, signal: null, state: {} }, ctx()).usage).toEqual({ input_tokens: 3 });
  });

  it("reads every usage window of a rate_limit_event, as a setup-token login's rejected run reports them", () => {
    // Captured from Claude Code 2.1.330 with a `claude setup-token` login that had used up its weekly window.
    const line = '{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":1796756400,"rateLimitType":"seven_day","overageStatus":"rejected","overageDisabledReason":"org_level_disabled","isUsingOverage":false,"unifiedWindows":{"five_hour":{"utilization":0,"resetsAt":1796421000,"status":"allowed"},"seven_day":{"utilization":1,"resetsAt":1796756400,"status":"rejected","surpassedThreshold":1}}},"uuid":"62debace","session_id":"3b373a62"}';
    const state: StreamState = {};
    claudeRunner.onLine?.(line, state);
    expect(state.rateLimits).toEqual({
      five_hour: { utilization: 0, resets_at: "2026-12-04T21:50:00.000Z", status: "allowed" },
      seven_day: { utilization: 1, resets_at: "2026-12-08T19:00:00.000Z", status: "rejected" },
    });
    // A later notice that names a window without figures keeps the figures already read.
    claudeRunner.onLine?.(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "five_hour", resetsAt: 1796421000 } }), state);
    expect(state.rateLimits?.five_hour).toEqual({ utilization: 0, resets_at: "2026-12-04T21:50:00.000Z", status: "allowed" });
    // Older CLIs put one window's figures on the notice itself.
    expect(rateLimitWindows({ status: "allowed", rateLimitType: "five_hour", utilization: 0.31, resetsAt: 1796421000 })).toEqual({ five_hour: { utilization: 0.31, resets_at: "2026-12-04T21:50:00.000Z", status: "allowed" } });
  });

  it("parses the auth failure Claude Code prints as an is_error result", () => {
    const line = '{"duration_api_ms":0,"stop_reason":"stop_sequence","session_id":"4e58fcad","total_cost_usd":0,"is_error":true,"num_turns":1,"subtype":"success","result":"Failed to authenticate: OAuth session expired and could not be refreshed","type":"result"}';
    const state: StreamState = {};
    claudeRunner.onLine?.(line, state);
    const outcome = claudeRunner.parse({ stdout: line, stderr: "", exitCode: 1, signal: null, state }, ctx());
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain("Failed to authenticate");
    expect(outcome.sessionId).toBe("4e58fcad");
  });

  it("falls back to stderr when there is no result event", () => {
    const outcome = claudeRunner.parse({ stdout: "", stderr: "boom\nreal error here", exitCode: 2, signal: null, state: {} }, ctx());
    expect(outcome).toMatchObject({ ok: false, error: "boom\nreal error here" });
  });

  it("asks for structured output only when the skill wants it, and reads it back", () => {
    expect(claudeRunner.build(ctx()).args).not.toContain("--json-schema");
    const c = ctx("skillhook:\n  response:\n    mode: structured");
    const inv = claudeRunner.build(c);
    const schema = JSON.parse(inv.args[inv.args.indexOf("--json-schema") + 1] as string) as { required: string[]; properties: Record<string, unknown> };
    expect(schema.required).toEqual(["outcome", "summary"]);
    expect(Object.keys(schema.properties)).toEqual(["outcome", "title", "headline", "summary", "links", "options", "recommended", "multiple", "schedule_done", "data"]);
    const state: StreamState = {};
    const line = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "", session_id: "s", structured_output: { outcome: "needs_human", summary: "Ask Bob", links: ["https://x"] } });
    claudeRunner.onLine?.(line, state);
    expect(state.structuredOutput).toMatchObject({ outcome: "needs_human" });
    const outcome = claudeRunner.parse({ stdout: line, stderr: "", exitCode: 0, signal: null, state }, c);
    expect(outcome.ok).toBe(true);
    expect(outcome.structuredOutput).toEqual({ outcome: "needs_human", summary: "Ask Bob", links: ["https://x"] });
    expect(outcome.result).toBe("Ask Bob");
    const custom = ctx("skillhook:\n  response:\n    mode: structured\n    schema:\n      type: object\n      properties:\n        ticket: { type: string }");
    const customInv = claudeRunner.build(custom);
    expect(JSON.parse(customInv.args[customInv.args.indexOf("--json-schema") + 1] as string)).toEqual({ type: "object", properties: { ticket: { type: "string" } } });
  });
});

describe("codex runner", () => {
  it("builds codex exec with sandbox, approvals, model and reasoning effort", () => {
    const c = ctx(`skillhook:\n  codex:\n    sandbox: workspace-write\n    add_dirs: [/extra]`, { model: "gpt-5-codex", effort: "high" });
    const inv = codexRunner.build(c);
    expect(inv.command).toBe("codex");
    expect(inv.args.slice(0, 3)).toEqual(["exec", "--json", "--skip-git-repo-check"]);
    const joined = inv.args.join(" ");
    expect(joined).toContain("-C /work");
    expect(joined).toContain("-s workspace-write");
    expect(joined).toContain('-c approval_policy="never"');
    expect(joined).toContain("-c sandbox_workspace_write.network_access=true");
    expect(joined).toContain("-m gpt-5-codex");
    expect(joined).toContain('-c model_reasoning_effort="high"');
    expect(joined).toContain("-o /jobs/j1/last-message.md");
    expect(joined).toContain("--add-dir /skills/demo --add-dir /jobs/j1 --add-dir /extra");
    expect(inv.args[inv.args.length - 1]).toBe("-");
    expect(inv.stdin).toBe("GUARD\n\nPROMPT");
  });

  it("configures the job API through -c and continues a thread with exec resume", () => {
    const agentApi = { name: "skillhook-job", command: "/usr/bin/node", args: ["/opt/cli.js", "mcp", "--job"], env: { SKILLHOOK_JOB_ID: "j1", SKILLHOOK_JOB_DIR: "/jobs/j1" } };
    const inv = codexRunner.build(ctx("", { agentApi }));
    const joined = inv.args.join(" ");
    expect(joined).toContain('-c mcp_servers.skillhook_job.command="/usr/bin/node"');
    expect(joined).toContain('-c mcp_servers.skillhook_job.args=["/opt/cli.js", "mcp", "--job"]');
    expect(joined).toContain('-c mcp_servers.skillhook_job.env={ SKILLHOOK_JOB_ID = "j1", SKILLHOOK_JOB_DIR = "/jobs/j1" }');
    // `codex exec resume` takes neither -C, -s nor --add-dir: the sandbox travels as -c sandbox_mode, cwd is the spawn cwd.
    const resumed = codexRunner.build(ctx("skillhook:\n  codex:\n    sandbox: workspace-write\n    add_dirs: [/extra]", { resume: { sessionId: "thread-9" } }));
    expect(resumed.args.slice(0, 5)).toEqual(["exec", "resume", "thread-9", "--json", "--skip-git-repo-check"]);
    const joinedResume = resumed.args.join(" ");
    expect(joinedResume).toContain('-c sandbox_mode="workspace-write"');
    expect(joinedResume).toContain("-c sandbox_workspace_write.network_access=true");
    expect(joinedResume).not.toContain("-C ");
    expect(joinedResume).not.toContain("-s ");
    expect(joinedResume).not.toContain("--add-dir");
    expect(resumed.args[resumed.args.length - 1]).toBe("-");
    expect(resumed.cwd).toBe("/work");
  });

  it("makes the checkout's git metadata writable and pre-approves the job API's tools", () => {
    const repo = mkdtempSync(path.join(tmpdir(), "skillhook-codex-git-"));
    execFileSync("git", ["init", "-q", repo]);
    const gitDir = realpathSync(path.join(repo, ".git"));
    const agentApi = { name: "skillhook-job", command: "/usr/bin/node", args: ["/opt/cli.js"], env: { SKILLHOOK_JOB_ID: "j1" } };
    const joined = codexRunner.build({ ...ctx("", { agentApi }), cwd: repo }).args.join(" ");
    expect(joined).toContain(`--add-dir ${gitDir}`);
    expect(joined).toContain('-c mcp_servers.skillhook_job.default_tools_approval_mode="approve"');
    const off = codexRunner.build({ ...ctx("skillhook:\n  codex:\n    git_write: false"), cwd: repo }).args.join(" ");
    expect(off).not.toContain(gitDir);
    const fullAccess = codexRunner.build({ ...ctx("skillhook:\n  codex:\n    sandbox: danger-full-access"), cwd: repo }).args.join(" ");
    expect(fullAccess).not.toContain(gitDir);
    expect(codexRunner.build(ctx()).args.join(" ")).not.toContain(".git");
  });

  it("omits network override outside workspace-write", () => {
    const c = ctx(`skillhook:\n  codex:\n    sandbox: danger-full-access`);
    expect(codexRunner.build(c).args.join(" ")).not.toContain("network_access");
  });

  it("parses the usage-limit failure Codex prints", () => {
    const lines = [
      '{"type":"thread.started","thread_id":"01a0a7fb"}',
      '{"type":"turn.started"}',
      '{"type":"error","message":"You\'ve hit your usage limit. Visit https://chatgpt.com/codex/settings/usage or try again at Sep 19th."}',
      '{"type":"turn.failed","error":{"message":"You\'ve hit your usage limit. Visit https://chatgpt.com/codex/settings/usage or try again at Sep 19th."}}',
    ];
    const state: StreamState = {};
    for (const line of lines) codexRunner.onLine?.(line, state);
    const outcome = codexRunner.parse({ stdout: lines.join("\n"), stderr: "", exitCode: 1, signal: null, state }, ctx());
    expect(outcome.ok).toBe(false);
    expect(outcome.sessionId).toBe("01a0a7fb");
    expect(outcome.error).toContain("usage limit");
  });

  it("parses a successful run", () => {
    const lines = [
      '{"type":"thread.started","thread_id":"t1"}',
      '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"pong"}}',
      '{"type":"turn.completed","usage":{"input_tokens":5,"output_tokens":1}}',
    ];
    const state: StreamState = {};
    for (const line of lines) codexRunner.onLine?.(line, state);
    const outcome = codexRunner.parse({ stdout: lines.join("\n"), stderr: "", exitCode: 0, signal: null, state }, ctx());
    expect(outcome).toMatchObject({ ok: true, result: "pong", sessionId: "t1", usage: { input_tokens: 5, output_tokens: 1 } });
  });

  it("accepts a completed turn after a recovered transport error, while retaining terminal failures", () => {
    const reconnect = { type: "error", message: "Reconnecting... 2/5 (workspace routing discovery timed out)" };
    const completed = { type: "turn.completed", usage: { input_tokens: 5, output_tokens: 1 } };
    const message = { type: "item.completed", item: { type: "agent_message", text: "checkpoint saved" } };
    const parse = (events: unknown[], exitCode = 0) => {
      const state: StreamState = {};
      for (const event of events) codexRunner.onLine?.(JSON.stringify(event), state);
      return codexRunner.parse({ stdout: "", stderr: "OAuth token missing from an unrelated MCP server", exitCode, signal: null, state }, ctx());
    };
    expect(parse([reconnect, message, completed])).toMatchObject({ ok: true, result: "checkpoint saved", usage: completed.usage });
    expect(parse([reconnect, message])).toMatchObject({ ok: false, error: reconnect.message });
    expect(parse([reconnect, message, completed], 1).ok).toBe(false);
    expect(parse([completed, reconnect])).toMatchObject({ ok: false, error: reconnect.message });
    expect(parse([reconnect, { type: "turn.failed", error: { message: "retries exhausted" } }])).toMatchObject({ ok: false, error: "retries exhausted" });
  });

  it("passes a schema file when the skill wants structured output and parses the JSON answer", () => {
    expect(codexRunner.build(ctx()).args).not.toContain("--output-schema");
    const c = ctx("skillhook:\n  runner: codex\n  response:\n    mode: structured");
    const inv = codexRunner.build(c);
    expect(inv.args.join(" ")).toContain("--output-schema /jobs/j1/response.schema.json");
    expect(inv.args[inv.args.length - 1]).toBe("-");
    const lines = [
      JSON.stringify({ type: "thread.started", thread_id: "t2" }),
      JSON.stringify({ type: "item.completed", item: { id: "i", type: "agent_message", text: JSON.stringify({ outcome: "nothing_to_do", summary: "Nothing changed" }) } }),
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }),
    ];
    const state: StreamState = {};
    for (const line of lines) codexRunner.onLine?.(line, state);
    const outcome = codexRunner.parse({ stdout: lines.join("\n"), stderr: "", exitCode: 0, signal: null, state }, c);
    expect(outcome).toMatchObject({ ok: true, result: "Nothing changed", structuredOutput: { outcome: "nothing_to_do", summary: "Nothing changed" } });
    const prose = codexRunner.parse({ stdout: "", stderr: "", exitCode: 0, signal: null, state: { lastMessage: "just prose" } }, c);
    expect(prose).toMatchObject({ ok: true, result: "just prose" });
    expect(prose.structuredOutput).toBeUndefined();
  });
});

describe("shell runner", () => {
  it("wraps string commands in sh -c and passes arrays through", () => {
    const str = shellRunner.build(ctx(`skillhook:\n  runner: shell\n  shell:\n    command: ./run.sh --flag`));
    expect(str.command).toBe("/bin/sh");
    expect(str.args).toEqual(["-c", "./run.sh --flag"]);
    const arr = shellRunner.build(ctx(`skillhook:\n  runner: shell\n  shell:\n    command: [python3, handler.py]`));
    expect(arr.command).toBe("python3");
    expect(arr.args).toEqual(["handler.py"]);
    expect(() => shellRunner.build(ctx(`skillhook:\n  runner: shell`))).toThrow(/shell.command/);
  });
});

describe("buildRunEnv", () => {
  it("forwards credentials from .env, only well-known credential names from the process env, and never a parent Claude Code session", () => {
    const skill = parseSkillDocument(`---\nname: demo\ndescription: d\n---\nb`, "/skills/demo");
    const fileSecrets = { ANTHROPIC_API_KEY: "file", CLAUDE_CONFIG_DIR: "/cfg", OPENAI_BASE_URL: "https://proxy" };
    const processEnv = { HOME: "/h", PATH: "/bin", CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "parent", CLAUDE_CODE_ENTRYPOINT: "cli", ANTHROPIC_API_KEY: "proc", OPENAI_API_KEY: "proc-openai" };
    const env = buildRunEnv({ secrets: { ...fileSecrets, ...processEnv }, fileSecrets, skill, config: defaultConfig(), jobVars: {}, processEnv });
    expect(env.ANTHROPIC_API_KEY).toBe("file");
    expect(env.OPENAI_API_KEY).toBe("proc-openai");
    expect(env.CLAUDE_CONFIG_DIR).toBe("/cfg");
    expect(env.OPENAI_BASE_URL).toBe("https://proxy");
    expect(env.CLAUDECODE).toBeUndefined();
    expect(env.CLAUDE_CODE_SESSION_ID).toBeUndefined();
    expect(env.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
  });

  it("points Claude Code at the skill's config_dir and drops credentials that would log in as someone else", () => {
    const skill = parseSkillDocument(`---\nname: demo\ndescription: d\nskillhook:\n  claude:\n    config_dir: ~/.claude-acme\n---\nb`, "/skills/demo");
    const fileSecrets = { ANTHROPIC_API_KEY: "file", ANTHROPIC_AUTH_TOKEN: "tok", CLAUDE_CONFIG_DIR: "/global", ANTHROPIC_BASE_URL: "https://gateway" };
    const env = buildRunEnv({ secrets: fileSecrets, fileSecrets, skill, config: defaultConfig(), jobVars: {}, processEnv: { HOME: "/h", PATH: "/bin", CLAUDE_CODE_OAUTH_TOKEN: "proc" } });
    expect(env.CLAUDE_CONFIG_DIR).toBe(path.join(homedir(), ".claude-acme"));
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_BASE_URL).toBe("https://gateway");
    // Listed in env: the skill wants the key after all; a relative config_dir is the skill's.
    const keeps = parseSkillDocument(`---\nname: demo\ndescription: d\nskillhook:\n  env: [ANTHROPIC_API_KEY]\n  claude:\n    config_dir: profile\n---\nb`, "/skills/demo");
    const kept = buildRunEnv({ secrets: fileSecrets, fileSecrets, skill: keeps, config: defaultConfig(), jobVars: {}, processEnv: {} });
    expect(kept).toMatchObject({ CLAUDE_CONFIG_DIR: "/skills/demo/profile", ANTHROPIC_API_KEY: "file" });
    expect(claudeConfigDir(parseSkillDocument(`---\nname: demo\ndescription: d\n---\nb`, "/skills/demo"))).toBeUndefined();
    expect(claudeRunner.resumeCommand?.("s1", "/w", env)).toBe(`cd /w && CLAUDE_CONFIG_DIR=${shellQuote(path.join(homedir(), ".claude-acme"))} claude --resume s1`);
  });

  it("follows runners.claude.auth for Claude Code runs only: auto keeps the keys, login drops them, api_key keeps them even with a config_dir", () => {
    const plain = parseSkillDocument(`---\nname: demo\ndescription: d\n---\nb`, "/skills/demo");
    const profiled = parseSkillDocument(`---\nname: demo\ndescription: d\nskillhook:\n  claude:\n    config_dir: /acme\n---\nb`, "/skills/demo");
    const fileSecrets = { ANTHROPIC_API_KEY: "file", ANTHROPIC_AUTH_TOKEN: "tok", ANTHROPIC_BASE_URL: "https://gateway", CLAUDE_CONFIG_DIR: "/global", CLAUDE_CODE_OAUTH_TOKEN: "oauth" };
    const processEnv = { HOME: "/h", PATH: "/bin" };
    const run = (auth: "auto" | "api_key" | "login", skill = plain, runner: "claude" | "codex" | "shell" = "claude") => {
      const config = defaultConfig();
      config.runners.claude.auth = auth;
      return buildRunEnv({ secrets: fileSecrets, fileSecrets, skill, config, jobVars: {}, processEnv, runner });
    };
    expect(defaultConfig().runners.claude.auth).toBe("auto");
    expect(run("auto")).toMatchObject({ ANTHROPIC_API_KEY: "file", ANTHROPIC_AUTH_TOKEN: "tok", CLAUDE_CODE_OAUTH_TOKEN: "oauth", CLAUDE_CONFIG_DIR: "/global" });
    const login = run("login");
    expect(login).toMatchObject({ CLAUDE_CONFIG_DIR: "/global", ANTHROPIC_BASE_URL: "https://gateway" });
    expect([login.ANTHROPIC_API_KEY, login.ANTHROPIC_AUTH_TOKEN, login.CLAUDE_CODE_OAUTH_TOKEN]).toEqual([undefined, undefined, undefined]);
    // Only Claude Code runs: a shell or Codex skill keeps what it was given.
    expect(run("login", plain, "shell").ANTHROPIC_API_KEY).toBe("file");
    expect(run("login", plain, "codex").ANTHROPIC_API_KEY).toBe("file");
    // A skill that lists the key in env: still gets it.
    const listed = parseSkillDocument(`---\nname: demo\ndescription: d\nskillhook:\n  env: [ANTHROPIC_API_KEY]\n---\nb`, "/skills/demo");
    expect(run("login", listed).ANTHROPIC_API_KEY).toBe("file");
    expect(run("api_key")).toMatchObject({ ANTHROPIC_API_KEY: "file", ANTHROPIC_AUTH_TOKEN: "tok" });
    // With a config_dir, auto drops every credential (the directory's login runs); api_key keeps the keys, not the OAuth token.
    expect(run("auto", profiled).ANTHROPIC_API_KEY).toBeUndefined();
    const keyed = run("api_key", profiled);
    expect(keyed).toMatchObject({ CLAUDE_CONFIG_DIR: "/acme", ANTHROPIC_API_KEY: "file", ANTHROPIC_AUTH_TOKEN: "tok" });
    expect(keyed.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });

  it("passes runner credentials and explicit names only", () => {
    const skill = parseSkillDocument(`---\nname: demo\ndescription: d\nskillhook:\n  env: [GITHUB_TOKEN]\n---\nb`, "/skills/demo");
    const config = defaultConfig();
    config.env_passthrough = ["SHARED_KEY"];
    const env = buildRunEnv({
      secrets: { ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "o", GITHUB_TOKEN: "g", SHARED_KEY: "s", SKILLHOOK_SECRET_DEMO: "no", SKILLHOOK_ADMIN_TOKEN: "no", RANDOM_SECRET: "no" },
      skill,
      config,
      jobVars: { SKILLHOOK_JOB_ID: "j1" },
      processEnv: { HOME: "/Users/x", PATH: "/custom/bin", RANDOM_SECRET: "leak" },
    });
    expect(env).toMatchObject({ HOME: "/Users/x", ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "o", GITHUB_TOKEN: "g", SHARED_KEY: "s", SKILLHOOK_JOB_ID: "j1" });
    expect(env.SKILLHOOK_SECRET_DEMO).toBeUndefined();
    expect(env.SKILLHOOK_ADMIN_TOKEN).toBeUndefined();
    expect(env.RANDOM_SECRET).toBeUndefined();
    expect(env.PATH?.startsWith("/custom/bin:")).toBe(true);
    expect(env.PATH).toContain("/opt/homebrew/bin");
    expect(mergedPath(undefined, "/h")).toContain("/h/.local/bin");
  });
});

describe("probeEnv", () => {
  it("keeps PATH, the session basics and the runner variables of a run environment, and drops everything else", () => {
    const env = { PATH: "/bin", HOME: "/h", USER: "me", TMPDIR: "/tmp", LANG: "C", CLAUDE_CONFIG_DIR: "/cfg", CLAUDE_CODE_OAUTH_TOKEN: "tok", ANTHROPIC_API_KEY: "key", ANTHROPIC_BASE_URL: "https://p", OPENAI_API_KEY: "o", CODEX_HOME: "/codex", NODE_EXTRA_CA_CERTS: "/ca.pem", https_proxy: "http://proxy", SKILLHOOK_ADMIN_TOKEN: "admin", SKILLHOOK_SECRET_DEMO: "s", GITHUB_TOKEN: "g", SKILLHOOK_JOB_ID: "j1", MY_SECRET: "x" };
    expect(probeEnv(env)).toEqual({ PATH: "/bin", HOME: "/h", USER: "me", TMPDIR: "/tmp", LANG: "C", CLAUDE_CONFIG_DIR: "/cfg", CLAUDE_CODE_OAUTH_TOKEN: "tok", ANTHROPIC_API_KEY: "key", ANTHROPIC_BASE_URL: "https://p", OPENAI_API_KEY: "o", CODEX_HOME: "/codex", NODE_EXTRA_CA_CERTS: "/ca.pem", https_proxy: "http://proxy" });
    expect(probeEnv({})).toEqual({});
  });
});
