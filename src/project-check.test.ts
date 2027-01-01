import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkProject } from "./project-check.js";
import { loadProject } from "./projects.js";

function repo(yaml: string, files: Record<string, string> = {}): string {
  const dir = mkdtempSync(path.join(tmpdir(), "skillhook-check-"));
  writeFileSync(path.join(dir, "skillhook.yaml"), yaml);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

describe("projects check", () => {
  it("passes a clean project", () => {
    const dir = repo("hooks:\n  deploy:\n    run: node \"$SKILLHOOK_SKILL_DIR/scripts/deploy.mjs\"\n", { "scripts/deploy.mjs": "" });
    expect(checkProject(loadProject(dir))).toMatchObject({ hooks: ["deploy"], errors: [], warnings: [] });
  });

  it("reports what the server would refuse as errors", () => {
    const dir = repo("hooks:\n  triage:\n    skill: \"@missing\"\n");
    const result = checkProject(loadProject(dir));
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.name).toBe("triage");
    expect(checkProject(loadProject(repo("hooks: [")))).toMatchObject({ errors: [{ name: "skillhook.yaml" }] });
  });

  it("warns about setups that load but fail later", () => {
    const dir = repo([
      "hooks:",
      "  sync:",
      "    run: node scripts/sycn.mjs",
      "  open:",
      "    run: echo hi",
      "    auth: { type: none }",
      "  pinned:",
      "    run: /Users/someone/.skillhook/relay.mjs",
      "    cwd: /Users/someone/dev/repo",
      "  local:",
      "    run: echo local",
      "    auth: { type: none, allow_ips: [localhost] }",
      "  nightly:",
      "    run: echo nightly",
      "    webhook: false",
      "    schedule: \"0 3 * * *\"",
      "    auth: { type: none }",
      "",
    ].join("\n"));
    const warnings = checkProject(loadProject(dir)).warnings.map((w) => `${w.name}: ${w.warning.split(" ").slice(0, 3).join(" ")}`);
    expect(warnings).toEqual(["sync: runs scripts/sycn.mjs, which", "open: auth: none on", "pinned: cwd /Users/someone/dev/repo names", "pinned: the command names"]);
  });
});

describe("projects check: schedules without an end", () => {
  const warned = (name: string, schedule: string) => checkProject(loadProject(repo(`hooks:\n  ${name}:\n    run: echo hi\n    webhook: false\n    schedule: ${schedule}\n`))).warnings.map((w) => w.name);

  it("warns about a pilot that never ends, and takes any limit or an explicit no as an answer", () => {
    expect(warned("invite-pilot", '"17 * * * *"')).toEqual(["invite-pilot"]);
    for (const answer of ["until: 2027-01-15", "max_runs: 5", "stop_when_done: true", "stop_when_done: false"]) expect(warned("invite-pilot", `{ cron: "17 * * * *", ${answer} }`)).toEqual([]);
    expect(warned("pilots-lounge-health", '"17 * * * *"')).toEqual([]);
    expect(warned("nightly-sweep", '"17 * * * *"')).toEqual([]);
  });
});
