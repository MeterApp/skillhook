// `skillhook projects check`: a repository's skillhook.yaml checked where it is written, before it is committed or
// linked. Needs no server, no secrets and no linked machine, so it runs the same in a pre-commit hook, in CI and for an
// agent that just edited the file. Errors are what the server would refuse to load; warnings are setups that load but
// fail later (a script path with a typo, a webhook anyone can trigger, a path that exists only on the author's machine).
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseProjectFile, type LoadedProject } from "./projects.js";
import type { Skill } from "./skills.js";

export interface ProjectCheck {
  file: string;
  hooks: string[];
  errors: { name: string; error: string }[];
  warnings: { name: string; warning: string }[];
}

const SCRIPT_RE = /\.(?:mjs|cjs|js|ts|sh|bash|py|rb)$/;
const SKILL_DIR_PREFIXES = ["$SKILLHOOK_SKILL_DIR/", "${SKILLHOOK_SKILL_DIR}/", "{{skill_dir}}/"];

function commandWords(spec: unknown): string[] {
  if (Array.isArray(spec)) return spec.filter((w): w is string => typeof w === "string");
  if (typeof spec === "string") return spec.split(/\s+/);
  return [];
}

/**
 * The script files a shell hook names that should be in the repository: `$SKILLHOOK_SKILL_DIR/...` (the skill's directory,
 * the repository itself for a `run:` hook), or a relative path
 * when the hook runs inside the repository (its cwd is the repository or below). Paths are relative to the repository.
 */
export function scriptsOf(skill: Skill, projectDir: string): string[] {
  const cwd = skill.config.cwd ?? projectDir;
  const inRepo = !path.relative(projectDir, cwd).startsWith("..") && !path.isAbsolute(path.relative(projectDir, cwd));
  const out: string[] = [];
  for (const raw of commandWords(skill.config.shell?.command)) {
    const word = raw.replace(/^["']|["';]+$/g, "");
    if (!SCRIPT_RE.test(word)) continue;
    const prefix = SKILL_DIR_PREFIXES.find((p) => word.startsWith(p));
    if (prefix) out.push(path.relative(projectDir, path.join(skill.dir, word.slice(prefix.length))));
    else if (inRepo && !path.isAbsolute(word) && !word.startsWith("~") && !word.startsWith("$") && word.includes("/")) out.push(path.relative(projectDir, path.join(cwd, word)));
  }
  return out;
}

/** A home directory spelled out (`/Users/jo/…`, `/home/jo/…`) works only on the machine of the person who wrote it. */
function machineSpecific(value: string | undefined): boolean {
  return typeof value === "string" && /^\/(?:Users|home)\/[^/]+\//.test(value);
}

const TRIAL_RE = /(?:^|[^a-z])(?:pilot|trial|experiment|campaign|study|canary)(?:[^a-z]|$)/i;

/** Work that is meant to be over some day, on a schedule that never is: it keeps running, and costing, long after its answer. */
function endlessTrial(skill: Skill): boolean {
  const schedule = skill.schedule;
  const declared = skill.config.schedule;
  // Written down either way, `stop_when_done` is an answer: false says the work is ongoing.
  const answered = typeof declared === "object" && declared.stop_when_done !== undefined;
  return schedule !== undefined && skill.enabled && !schedule.until && !schedule.max_runs && !answered && TRIAL_RE.test(`${skill.name} ${skill.description}`);
}

export function checkProject(project: LoadedProject): ProjectCheck {
  const result: ProjectCheck = { file: project.file, hooks: project.hooks.map((h) => h.name), errors: [...project.errors], warnings: [] };
  if (project.error) {
    result.errors.push({ name: path.basename(project.file), error: project.error });
    return result;
  }
  const warn = (name: string, warning: string) => result.warnings.push({ name, warning });
  // The values as written: compiling resolves cwd and expands ~, which would hide a spelled-out home directory.
  let raw: Record<string, { cwd?: string }> = {};
  try {
    raw = parseProjectFile(readFileSync(project.file, "utf8"), project.file).hooks as Record<string, { cwd?: string }>;
  } catch {
    /* already reported by loadProject */
  }
  for (const skill of project.hooks) {
    // auth: none limited to this machine (allow_ips: [localhost]) is the usual way local scripts start a hook.
    const localOnly = (skill.auth.allow_ips ?? []).length > 0 && (skill.auth.allow_ips ?? []).every((ip) => ["localhost", "127.0.0.1", "::1"].includes(ip));
    if (skill.webhook && skill.auth.type === "none" && !localOnly) warn(skill.name, "auth: none on a webhook: anyone with the URL can start it. Leave auth out (a bearer token is generated at link time), name the provider's scheme, or set webhook: false for a scheduled hook.");
    if (endlessTrial(skill)) warn(skill.name, "reads like a pilot, trial or campaign, but its schedule never ends. Set schedule.until, schedule.max_runs or schedule.stop_when_done (stop_when_done: false when it really is ongoing).");
    const cwd = raw[skill.name]?.cwd;
    if (machineSpecific(cwd)) warn(skill.name, `cwd ${cwd} names one person's home directory; use ~/… or a path relative to the repository so the hook runs on any machine.`);
    for (const script of scriptsOf(skill, project.dir)) {
      if (!existsSync(path.join(project.dir, script))) warn(skill.name, `runs ${script}, which is not in the repository (a typo, or a file not committed yet).`);
    }
    for (const word of commandWords(skill.config.shell?.command)) {
      if (machineSpecific(word.replace(/^["']|["']$/g, ""))) {
        warn(skill.name, `the command names ${word.replace(/^["']|["']$/g, "")}, one person's home directory; use $SKILLHOOK_SKILL_DIR/… or ~/… instead.`);
        break;
      }
    }
  }
  return result;
}
