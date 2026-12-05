// The environment variables skills ask for (`env:` and MCP `${NAME}` references) against what this machine holds.
// Names only: no function here ever returns, logs or compares a value beyond "set and not empty".
import { ENV_CHECK_TOKEN_ENV, type Secrets } from "./env.js";
import { skillEnvNames, type Skill } from "./skills.js";

/** The bearer token that `GET /env/check` accepts besides the admin token, and no other route: what CI holds. */
export { ENV_CHECK_TOKEN_ENV };

/** An environment variable name as `env:` accepts it. */
export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** At most this many names in one check (`--names`, `?names=`). */
export const MAX_CHECK_NAMES = 200;
const MAX_NAME_LENGTH = 128;

/** A name counts as set when the merged secrets (`<home>/.env` under the server's environment) hold a non-empty value. */
export function isEnvSet(secrets: Secrets, name: string): boolean {
  const value = secrets[name];
  return typeof value === "string" && value.length > 0;
}

export function missingEnvNames(names: readonly string[], secrets: Secrets): string[] {
  return names.filter((name) => !isEnvSet(secrets, name));
}

/** The exact command that fixes a missing name: the value comes from stdin, so it never lands in shell history or argv. */
export function secretSetFix(name: string): string {
  return `skillhook secret set ${name} --stdin`;
}

/** What one skill's `env:` / MCP references need and what of it is missing: `env` in skill summaries. */
export function skillEnvStatus(skill: Pick<Skill, "config">, secrets: Secrets): { names: string[]; missing: string[] } {
  const names = skillEnvNames(skill.config);
  return { names, missing: missingEnvNames(names, secrets) };
}

/** Splits `A,B C` into names; throws on anything that is not an environment variable name. */
export function parseEnvNames(raw: string | readonly string[]): string[] {
  const parts = (typeof raw === "string" ? [raw] : raw).flatMap((part) => part.split(/[\s,]+/)).filter(Boolean);
  const names = [...new Set(parts)];
  const bad = names.find((name) => name.length > MAX_NAME_LENGTH || !ENV_NAME_RE.test(name));
  if (bad !== undefined) throw new Error(`"${bad.slice(0, 40)}" is not an environment variable name`);
  if (names.length > MAX_CHECK_NAMES) throw new Error(`at most ${MAX_CHECK_NAMES} names in one check`);
  return names;
}

export interface SkillEnvCheck {
  name: string;
  source: Skill["source"]["type"];
  /** The `skillhook.yaml` (or SKILL.md) that asks for the names. */
  file: string;
  names: string[];
  missing: string[];
}

export interface EnvCheckReport {
  ok: boolean;
  /** Every missing name once, sorted. */
  missing: string[];
  /** With `names`: each name asked about and whether it is set. */
  names?: { name: string; set: boolean }[];
  /** Without `names` (or with `skill`): each enabled skill that asks for something. */
  skills?: SkillEnvCheck[];
  fixes: string[];
}

/**
 * The env check behind `skillhook env check` and `GET /env/check`: either the given names, or what every enabled skill
 * (one skill with `skill`) asks for. Disabled skills never run, so what they would need does not count.
 */
export function checkEnv(input: { skills: readonly Skill[]; secrets: Secrets; names?: readonly string[]; skill?: string }): EnvCheckReport {
  if (input.names) {
    const names = input.names.map((name) => ({ name, set: isEnvSet(input.secrets, name) }));
    const missing = [...new Set(names.filter((n) => !n.set).map((n) => n.name))].sort();
    return { ok: missing.length === 0, missing, names, fixes: missing.map(secretSetFix) };
  }
  const skills: SkillEnvCheck[] = [];
  for (const skill of input.skills) {
    if (input.skill ? skill.name !== input.skill : !skill.enabled) continue;
    const { names, missing } = skillEnvStatus(skill, input.secrets);
    if (!names.length && !input.skill) continue;
    skills.push({ name: skill.name, source: skill.source.type, file: skill.source.type === "project" ? skill.source.file : skill.file, names, missing });
  }
  const missing = [...new Set(skills.flatMap((s) => s.missing))].sort();
  return { ok: missing.length === 0, missing, skills, fixes: missing.map(secretSetFix) };
}

/**
 * Remembers which (skill, name) pairs were already missing, so a hook that a project refresh (or any edit) brings in
 * with a newly missing name is reported once, not at every reload. `prime` takes the startup inventory silently.
 */
export class MissingEnvTracker {
  private readonly seen = new Set<string>();

  prime(skills: readonly Skill[], secrets: Secrets): void {
    for (const skill of skills) if (skill.enabled) for (const name of skillEnvStatus(skill, secrets).missing) this.seen.add(`${skill.name}\0${name}`);
  }

  /** The names of `skill` that are missing now and were not reported (or primed) before. */
  newlyMissing(skill: Skill, secrets: Secrets): string[] {
    if (!skill.enabled) return [];
    const fresh: string[] = [];
    for (const name of skillEnvStatus(skill, secrets).missing) {
      const key = `${skill.name}\0${name}`;
      if (this.seen.has(key)) continue;
      this.seen.add(key);
      fresh.push(name);
    }
    return fresh;
  }
}
