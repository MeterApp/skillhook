import { adminRequest, findRunningServer } from "../client.js";
import { RunnerNameSchema, type RunnerName } from "../config.js";
import { createPromptJob, PromptError } from "../follow-up.js";
import { createOps, publicJob, runJobLocally } from "../ops.js";
import { resolveRunSettings } from "../run.js";
import { CommandError, num, str, UsageError, type Ctx } from "./shared.js";

export const PROMPT_USAGE = `Usage: skillhook prompt <project> "<prompt>" [--title T] [--runner claude|codex] [--model M] [--effort E] [--by NAME] [--wait S] [--json]

Sends instructions to an agent working in a linked repository, without writing a skill. <project> is a linked
project's name (skillhook projects), a trailing part of its path, or its directory. The job runs in the project's
directory with the default runner; its id is the task's thread: \`skillhook jobs follow-up <id> "<message>"\` continues
the same session. With a running server the job is queued there (--wait S waits for it); otherwise it runs here.`;

export async function promptCommand(ctx: Ctx): Promise<number> {
  const [project, prompt] = ctx.args;
  if (!project) throw new UsageError("Missing the project", PROMPT_USAGE);
  if (!prompt?.trim()) throw new UsageError("Missing the prompt", PROMPT_USAGE);
  const runner = str(ctx.flags, "runner");
  if (runner && !RunnerNameSchema.safeParse(runner).success) throw new UsageError("--runner must be claude, codex or shell", PROMPT_USAGE);
  const input = { project, prompt, title: str(ctx.flags, "title"), runner: runner as RunnerName | undefined, model: str(ctx.flags, "model"), effort: str(ctx.flags, "effort"), by: str(ctx.flags, "by") ?? ctx.io.env.USER };
  const wait = num(ctx.flags, "wait");
  const running = await findRunningServer(ctx.paths);
  if (running) {
    const response = await adminRequest<Record<string, unknown>>(running.baseUrl, ctx.secrets(), "/prompt", { method: "POST", body: { ...input, wait: wait ?? 0 } });
    if (response.status >= 400) throw new CommandError(`Could not prompt ${project}: ${String(response.body.error)}: ${String(response.body.message)}`);
    const body = response.body;
    ctx.print(`Job ${String(body.job_id)} in ${String(body.project)}: ${String(body.status ?? "queued")}${typeof body.result === "string" ? `\n\n${body.result}` : ""}`, { ...body, via: "server", base_url: running.baseUrl });
    return body.ok === false ? 1 : 0;
  }
  const ops = createOps(ctx.paths, { env: ctx.io.env, config: ctx.config() });
  let created: ReturnType<typeof createPromptJob>;
  try {
    created = createPromptJob({ ...ops, home: ctx.paths.home }, { ...input, trigger: "cli" });
  } catch (error) {
    if (error instanceof PromptError) throw new CommandError(error.message);
    throw error;
  }
  if (!ctx.json) ctx.warn(`▶ job ${created.job.id} in ${created.project.name} — ${ops.store.pathsFor(created.job.id).dir}`);
  const finished = await runJobLocally(ops, created.job, { waitMs: wait ? wait * 1000 : undefined, timeoutSeconds: resolveRunSettings(created.skill, ops.config).timeoutSeconds });
  const human = [`Job ${finished.id} in ${created.project.name}: ${finished.status}${finished.outcome ? ` (${finished.outcome})` : ""}`, ...(finished.response ? [`outcome: ${finished.response.outcome}: ${finished.response.summary}`] : []), ...(finished.result ? ["", finished.result] : [])].join("\n");
  ctx.print(human, { ok: finished.status === "succeeded", job_id: finished.id, thread_id: finished.id, project: created.project.name, job: publicJob(finished), via: "local" });
  return finished.status === "succeeded" ? 0 : 1;
}
