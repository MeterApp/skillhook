import { responseSchemaFor } from "../response.js";
import { expandTilde, isPlainObject } from "../util.js";
import { runnerCommand } from "./command.js";
import { lastLines, shellQuote, uniqueDirs, type Runner, type RunnerOutcome, type StreamState } from "./types.js";

function extractText(message: unknown): string | undefined {
  if (typeof message !== "object" || message === null) return undefined;
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const parts = content
    .filter((block): block is { type: string; text: string } => typeof block === "object" && block !== null && (block as { type?: unknown }).type === "text" && typeof (block as { text?: unknown }).text === "string")
    .map((block) => block.text);
  return parts.length ? parts.join("\n") : undefined;
}

type RateLimitWindows = NonNullable<StreamState["rateLimits"]>;

function rateLimitWindow(info: Record<string, unknown>): RateLimitWindows[string] {
  return {
    ...(typeof info.utilization === "number" ? { utilization: info.utilization } : {}),
    ...(typeof info.resetsAt === "number" ? { resets_at: new Date(info.resetsAt * 1000).toISOString() } : {}),
    ...(typeof info.status === "string" ? { status: info.status } : {}),
  };
}

/**
 * The usage windows one `rate_limit_event` reports, by window type. Its `rate_limit_info` names the window that limits
 * the account (`rateLimitType`, `status`, `resetsAt`, `utilization` 0–1, the last often missing), and `unifiedWindows`
 * gives every window the response's headers carried (`five_hour`, `seven_day`, `seven_day_overage_included`), each with
 * its own `utilization`, `resetsAt` and `status`. For a `claude setup-token` login the run is the only source of
 * these figures: `get_usage` answers `rate_limits_available: false` for it.
 */
export function rateLimitWindows(info: Record<string, unknown>): RateLimitWindows {
  const windows: RateLimitWindows = {};
  if (typeof info.rateLimitType === "string") windows[info.rateLimitType] = rateLimitWindow(info);
  if (isPlainObject(info.unifiedWindows)) {
    for (const [type, value] of Object.entries(info.unifiedWindows)) {
      if (isPlainObject(value)) windows[type] = { ...windows[type], ...rateLimitWindow(value) };
    }
  }
  return windows;
}

const MODEL_USAGE_FIELDS = [
  ["inputTokens", "input_tokens"],
  ["outputTokens", "output_tokens"],
  ["cacheReadInputTokens", "cache_read_input_tokens"],
  ["cacheCreationInputTokens", "cache_creation_input_tokens"],
] as const;

/**
 * The run's token usage. The result event's `usage` covers the main agent's own messages only; `modelUsage` (per
 * model, camelCase) is the whole session, subagents included, and is what `total_cost_usd` is computed from. Use
 * the session totals when the CLI reports them, with the per-model figures kept as `by_model`; fall back to `usage`.
 */
export function sessionUsage(event: Record<string, unknown>): unknown {
  const models = event.modelUsage;
  if (!isPlainObject(models)) return event.usage;
  const totals: Record<string, number> = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const byModel: Record<string, Record<string, number>> = {};
  for (const [model, figures] of Object.entries(models)) {
    if (!isPlainObject(figures) || model === "__proto__") continue;
    const entry: Record<string, number> = {};
    for (const [from, to] of MODEL_USAGE_FIELDS) {
      const value = figures[from];
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      entry[to] = value;
      totals[to] = (totals[to] as number) + value;
    }
    if (typeof figures.costUSD === "number" && Number.isFinite(figures.costUSD)) entry.cost_usd = figures.costUSD;
    byModel[model] = entry;
  }
  if (!Object.keys(byModel).length) return event.usage;
  return { ...totals, by_model: byModel };
}

export function findLastResultEvent(stdout: string): Record<string, unknown> | undefined {
  const lines = stdout.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line || !line.startsWith("{")) continue;
    try {
      const event = JSON.parse(line) as Record<string, unknown>;
      if (event.type === "result") return event;
    } catch {
      /* not JSON */
    }
  }
  return undefined;
}

/**
 * `claude -p` stops background agents ten minutes after the main agent's last turn, and the run then "succeeds" without
 * their work. Agents go to the background by default and the main agent ends its turn to wait for them, so a job that
 * splits its work lost it. 0 waits for them; the job's own timeout still stops the run.
 */
const BACKGROUND_WAIT = { CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "0" };

/**
 * Claude Code runner: `claude -p` with stream-json output. Reads the prompt from stdin, so
 * payload size is not bounded by argv limits. Guardrails travel in `--append-system-prompt`.
 */
export const claudeRunner: Runner = {
  name: "claude",
  build(ctx) {
    const runnerConfig = ctx.config.runners.claude;
    const skillConfig = ctx.skill.config.claude ?? {};
    const { command, lead } = runnerCommand(runnerConfig.command, ctx.env.PATH);
    const args = [...lead, "-p", "--output-format", "stream-json", "--verbose", "--permission-mode", skillConfig.permission_mode ?? runnerConfig.permission_mode, "--permission-prompts", "none"];
    // A person answered the agent's question: continue that session rather than starting over.
    if (ctx.resume) args.push("--resume", ctx.resume.sessionId);
    if (ctx.model) args.push("--model", ctx.model);
    if (ctx.effort) args.push("--effort", ctx.effort);
    for (const dir of uniqueDirs([ctx.skill.dir, ctx.jobDir, ...(skillConfig.add_dirs ?? []).map(expandTilde)])) {
      if (dir !== ctx.cwd) args.push("--add-dir", dir);
    }
    // The job API's tools never need a permission prompt (there is nobody to answer one).
    // Nor do the servers the skill itself declares: naming one in the skill file is the permission.
    const declared = skillConfig.mcp_servers ?? {};
    const allowed = [...ctx.skill.allowedTools, ...(skillConfig.allowed_tools ?? []), ...Object.keys(declared).map((name) => `mcp__${name}`), ...(ctx.agentApi ? [`mcp__${ctx.agentApi.name}`] : [])];
    if (allowed.length) args.push("--allowedTools", allowed.join(","));
    if (skillConfig.disallowed_tools?.length) args.push("--disallowedTools", skillConfig.disallowed_tools.join(","));
    if (skillConfig.max_budget_usd) args.push("--max-budget-usd", String(skillConfig.max_budget_usd));
    // The final answer must match the schema; the CLI returns it as `structured_output` on the result event.
    if (ctx.skill.config.response?.mode === "structured") args.push("--json-schema", JSON.stringify(responseSchemaFor(ctx.skill)));
    // The job API (progress, asking a person, the outcome) as an MCP server the agent sees without any user setup.
    // The skill's own servers travel with it; `${NAME}` stays as written and Claude Code fills it from the run's environment, so no secret is on the command line.
    const servers = { ...declared, ...(ctx.agentApi ? { [ctx.agentApi.name]: { command: ctx.agentApi.command, args: ctx.agentApi.args, env: ctx.agentApi.env } } : {}) };
    if (Object.keys(servers).length) args.push("--mcp-config", JSON.stringify({ mcpServers: servers }));
    if (skillConfig.strict_mcp) args.push("--strict-mcp-config");
    const system = [ctx.guardrails, skillConfig.append_system_prompt].filter(Boolean).join("\n\n");
    args.push("--append-system-prompt", system);
    args.push(...runnerConfig.args, ...(skillConfig.args ?? []));
    return { command, args, cwd: ctx.cwd, env: { ...BACKGROUND_WAIT, ...ctx.env }, stdin: ctx.prompt };
  },
  onLine(line, state: StreamState) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof event.session_id === "string" && !state.sessionId) state.sessionId = event.session_id;
    if (event.type === "assistant" && event.is_api_error_message !== true) {
      state.producedOutput = true;
      const text = extractText(event.message);
      if (text) state.lastMessage = text;
    }
    if (event.type === "rate_limit_event" && isPlainObject(event.rate_limit_info)) {
      // A later notice may name a window without its figures: keep what an earlier one said.
      const merged: RateLimitWindows = { ...state.rateLimits };
      for (const [type, window] of Object.entries(rateLimitWindows(event.rate_limit_info))) merged[type] = { ...merged[type], ...window };
      state.rateLimits = merged;
    }
    if (event.type === "result") {
      state.resultEvent = event;
      if (event.structured_output !== undefined) state.structuredOutput = event.structured_output;
    }
  },
  parse(io): RunnerOutcome {
    const event = io.state.resultEvent ?? findLastResultEvent(io.stdout);
    if (event) {
      const isError = event.is_error === true;
      const ok = !isError && (io.exitCode === 0 || io.exitCode === null);
      const structured = event.structured_output !== undefined ? event.structured_output : io.state.structuredOutput;
      let result = typeof event.result === "string" && event.result ? event.result : io.state.lastMessage;
      if (!result && isPlainObject(structured) && typeof structured.summary === "string") result = structured.summary;
      const outcome: RunnerOutcome = {
        ok,
        result,
        sessionId: (typeof event.session_id === "string" ? event.session_id : undefined) ?? io.state.sessionId,
        costUsd: typeof event.total_cost_usd === "number" ? event.total_cost_usd : undefined,
        usage: sessionUsage(event),
        numTurns: typeof event.num_turns === "number" ? event.num_turns : undefined,
      };
      if (structured !== undefined) outcome.structuredOutput = structured;
      if (!ok) outcome.error = result || (typeof event.subtype === "string" ? event.subtype : undefined) || lastLines(io.stderr) || `claude exited with code ${io.exitCode}`;
      return outcome;
    }
    if (io.exitCode === 0) return { ok: true, result: io.state.lastMessage ?? io.stdout.trim(), sessionId: io.state.sessionId };
    return { ok: false, sessionId: io.state.sessionId, error: lastLines(io.stderr) || lastLines(io.stdout) || `claude exited with code ${io.exitCode}${io.signal ? ` (${io.signal})` : ""}` };
  },
  resumeCommand(sessionId, cwd, env) {
    // A named account: `accounts exec` gives the person the same directory and credential the run had.
    if (env?.SKILLHOOK_ACCOUNT) return `cd ${shellQuote(cwd)} && skillhook accounts exec ${shellQuote(env.SKILLHOOK_ACCOUNT)} -- claude --resume ${shellQuote(sessionId)}`;
    // The session lives in the configuration directory the run used: resume it with the same one.
    const configDir = env?.CLAUDE_CONFIG_DIR ? `CLAUDE_CONFIG_DIR=${shellQuote(env.CLAUDE_CONFIG_DIR)} ` : "";
    return `cd ${shellQuote(cwd)} && ${configDir}claude --resume ${shellQuote(sessionId)}`;
  },
};
