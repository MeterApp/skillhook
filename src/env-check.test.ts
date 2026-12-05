import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkEnv, MissingEnvTracker, parseEnvNames, secretSetFix } from "./env-check.js";
import { main } from "./commands/main.js";
import { SkillRegistry } from "./registry.js";
import { tempHome, writeEnv, writeSkill } from "./test-support/helpers.js";
import { mkdirSync, writeFileSync } from "node:fs";
import type { Skill } from "./skills.js";

function io(env: Record<string, string> = {}) {
  let out = "";
  let err = "";
  return {
    cli: { stdout: (t: string) => void (out += t), stderr: (t: string) => void (err += t), env: { SKILLHOOK_NO_UPDATE_CHECK: "1", ...env }, isTTY: false },
    out: () => out,
    err: () => err,
    json: () => JSON.parse(out) as Record<string, unknown>,
  };
}

function skills(home: ReturnType<typeof tempHome>): Skill[] {
  return new SkillRegistry(home.skillsDir, { projects: () => [path.join(home.home, "repo")] }).list().skills;
}

describe("env check", () => {
  it("parses names and refuses anything that is not one", () => {
    expect(parseEnvNames("A, B C,A")).toEqual(["A", "B", "C"]);
    expect(parseEnvNames(["A", "B,C"])).toEqual(["A", "B", "C"]);
    expect(() => parseEnvNames("A,$(rm -rf)")).toThrow(/not an environment variable name/);
    expect(() => parseEnvNames(Array.from({ length: 201 }, (_, i) => `N${i}`).join(","))).toThrow(/at most 200/);
    expect(secretSetFix("STRIPE_KEY")).toBe("skillhook secret set STRIPE_KEY --stdin");
  });

  it("reports what enabled skills and hooks ask for that this machine does not hold, names only", () => {
    const home = tempHome("skillhook-env-check-");
    writeEnv(home, { PRESENT: "value-that-must-not-leak", EMPTY: "" });
    writeSkill(home, "alpha", "description: a\nskillhook:\n  env: [PRESENT, ABSENT]");
    writeSkill(home, "beta", "description: b\nskillhook:\n  enabled: false\n  env: [ALSO_ABSENT]");
    writeSkill(home, "gamma", "description: g\nskillhook:\n  claude:\n    mcp_servers:\n      api:\n        url: https://example.com/mcp\n        headers:\n          Authorization: Bearer ${MCP_TOKEN}");
    const repo = path.join(home.home, "repo");
    mkdirSync(repo, { recursive: true });
    writeFileSync(path.join(repo, "skillhook.yaml"), "hooks:\n  refund:\n    run: ./refund.sh\n    env: [EMPTY, PRESENT]\n");
    const report = checkEnv({ skills: skills(home), secrets: { PRESENT: "value-that-must-not-leak", EMPTY: "" } });
    expect(JSON.stringify(report)).not.toContain("value-that-must-not-leak");
    expect(report.ok).toBe(false);
    expect(report.missing).toEqual(["ABSENT", "EMPTY", "MCP_TOKEN"]);
    expect(report.skills?.map((s) => [s.name, s.missing])).toEqual([["alpha", ["ABSENT"]], ["gamma", ["MCP_TOKEN"]], ["refund", ["EMPTY"]]]);
    expect(report.skills?.find((s) => s.name === "refund")?.file).toBe(path.join(repo, "skillhook.yaml"));
    expect(report.fixes).toEqual(["skillhook secret set ABSENT --stdin", "skillhook secret set EMPTY --stdin", "skillhook secret set MCP_TOKEN --stdin"]);
    expect(checkEnv({ skills: [], secrets: { PRESENT: "x" }, names: ["PRESENT", "NOPE"] })).toEqual({ ok: false, missing: ["NOPE"], names: [{ name: "PRESENT", set: true }, { name: "NOPE", set: false }], fixes: ["skillhook secret set NOPE --stdin"] });
  });

  it("reports a newly missing name once, and nothing the startup inventory already had", () => {
    const home = tempHome("skillhook-env-tracker-");
    writeSkill(home, "alpha", "description: a\nskillhook:\n  env: [OLD_GAP]");
    const tracker = new MissingEnvTracker();
    tracker.prime(skills(home), {});
    const [alpha] = skills(home);
    expect(tracker.newlyMissing(alpha!, {})).toEqual([]);
    writeSkill(home, "alpha", "description: a\nskillhook:\n  env: [OLD_GAP, NEW_GAP, SET_ONE]");
    const [changed] = skills(home);
    expect(tracker.newlyMissing(changed!, { SET_ONE: "x" })).toEqual(["NEW_GAP"]);
    expect(tracker.newlyMissing(changed!, { SET_ONE: "x" })).toEqual([]);
  });

  it("skillhook env check exits 1 with the fix when a name is missing, 0 when all are set", async () => {
    const home = tempHome("skillhook-env-cli-");
    const at = ["--dir", home.home, "--local"];
    writeEnv(home, { STRIPE_SUPPORT_REFUND_KEY: "rk_value_never_printed" });
    writeSkill(home, "refund", "description: r\nskillhook:\n  env: [STRIPE_SUPPORT_REFUND_KEY, INTERCOM_TOKEN]");
    const all = io();
    expect(await main(["env", "check", ...at], all.cli)).toBe(1);
    expect(all.out()).toContain("refund");
    expect(all.out()).toContain("skillhook secret set INTERCOM_TOKEN --stdin");
    expect(all.out()).not.toContain("rk_value_never_printed");
    const json = io();
    expect(await main(["env", "check", "--skill", "refund", ...at, "--json"], json.cli)).toBe(1);
    expect(json.json()).toMatchObject({ ok: false, missing: ["INTERCOM_TOKEN"], via: "local", skills: [{ name: "refund", names: ["STRIPE_SUPPORT_REFUND_KEY", "INTERCOM_TOKEN"], missing: ["INTERCOM_TOKEN"] }] });
    const names = io();
    expect(await main(["env", "check", "--names", "STRIPE_SUPPORT_REFUND_KEY", ...at, "--json"], names.cli)).toBe(0);
    expect(names.json()).toMatchObject({ ok: true, names: [{ name: "STRIPE_SUPPORT_REFUND_KEY", set: true }] });
    expect(await main(["env", "check", "--names", "bad-name", ...at], io().cli)).toBe(2);
    expect(await main(["env", "check", "--skill", "nope", ...at], io().cli)).toBe(1);
    // Store it, and the check passes.
    writeEnv(home, { STRIPE_SUPPORT_REFUND_KEY: "rk", INTERCOM_TOKEN: "it" });
    expect(await main(["env", "check", ...at], io().cli)).toBe(0);
  });

  it("generates the narrow env-check token by its short name", async () => {
    const home = tempHome("skillhook-env-token-");
    const h = io();
    expect(await main(["secret", "generate", "env-check", "--dir", home.home, "--json"], h.cli)).toBe(0);
    expect(h.json()).toMatchObject({ ok: true, env: "SKILLHOOK_ENV_CHECK_TOKEN" });
  });
});
