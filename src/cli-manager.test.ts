import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { cliCredentialEnv, CliError, CliManager } from "./cli-manager.js";
import { CLI_CATALOG, compareVersions, getCliSpec, managerOf, parseBrowserPrompt, parseVersion } from "./clis.js";
import { cliViewForUpload } from "./cloud/cli-commands.js";
import { readEnvFile } from "./env.js";
import { FAKE_CLI_SPECS, installFakeCli } from "./test-support/fake-cli.js";
import { tempHome } from "./test-support/helpers.js";

function setup() {
  const home = tempHome();
  const { bin } = installFakeCli(home);
  const clis = new CliManager({ envFile: home.envFile, jobsDir: home.jobsDir, catalog: FAKE_CLI_SPECS, baseEnv: () => ({ PATH: bin, HOME: home.home }), timeouts: { check: 5_000, install: 5_000, login: 5_000, step: 5_000 } });
  return { home, bin, clis };
}

async function waitUntil(predicate: () => boolean, ms = 4_000): Promise<void> {
  const until = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > until) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("the CLI catalogue", () => {
  it("has unique ids, install sources and token variables outside skillhook's own names", () => {
    const ids = CLI_CATALOG.map((spec) => spec.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const spec of CLI_CATALOG) {
      expect(spec.id).toMatch(/^[a-z0-9][a-z0-9-]{0,39}$/);
      expect(spec.install.length).toBeGreaterThan(0);
      for (const field of spec.token ?? []) expect(field.env).not.toMatch(/^(SKILLHOOK_|ANTHROPIC_|CLAUDE_|OPENAI_|CODEX_)/);
    }
  });

  it("takes a Superwall organization API key as a token sign-in", () => {
    expect(getCliSpec("superwall")!.token).toEqual([{ env: "SUPERWALL_API_KEY", label: "Organization API key" }]);
  });

  it("reads the link and code each browser sign-in prints (captured from the real CLIs)", () => {
    const prompt = (id: string, out: string) => parseBrowserPrompt(getCliSpec(id)!.browser!, out);
    expect(prompt("gh", "! One-time code (7D95-960C) copied to clipboard\nOpen this URL to continue in your web browser: https://github.com/login/device\n")).toEqual({ url: "https://github.com/login/device", code: "7D95-960C" });
    expect(prompt("vercel", "Vercel CLI 65.14.0\n> \n  Visit https://vercel.com/oauth/device?user_code=XSKC-GPPD\n\nWaiting for authentication...")).toEqual({ url: "https://vercel.com/oauth/device?user_code=XSKC-GPPD", code: "XSKC-GPPD" });
    expect(prompt("stripe", '{\n  "browser_url": "https://access.stripe.com/stripecli/oauth2/device?user_code=PHBZ-LKZM",\n  "verification_code": "PHBZ-LKZM",\n  "next_step": "stripe login --complete-device"\n}')).toEqual({ url: "https://access.stripe.com/stripecli/oauth2/device?user_code=PHBZ-LKZM", code: "PHBZ-LKZM" });
    expect(prompt("sentry", "[auth.login]   URL:  https://sentry.io/oauth/device/?user_code=ZZSJ-LVXF\n[auth.login]   Code: ZZSJ-LVXF\n")).toEqual({ url: "https://sentry.io/oauth/device/?user_code=ZZSJ-LVXF", code: "ZZSJ-LVXF" });
    expect(prompt("superwall", "Approve this login in your browser · code FHMZ-ZDCM\nhttps://auth.superwall.com/device?user_code=FHMZ-ZDCM\n")).toEqual({ url: "https://auth.superwall.com/device?user_code=FHMZ-ZDCM", code: "FHMZ-ZDCM" });
    expect(prompt("wabi", "Open https://getwabi.dev/activate?ref=cli and enter the code C587-9DD4\n(or go straight to https://getwabi.dev/activate?code=C587-9DD4&ref=cli)\n")).toEqual({ url: "https://getwabi.dev/activate?code=C587-9DD4&ref=cli", code: "C587-9DD4" });
    const gcloud = prompt("gcloud", "Go to the following link in your browser, and complete the sign-in prompts:\n\n    https://accounts.google.com/o/oauth2/auth?response_type=code&client_id=1.apps.googleusercontent.com&state=x\n\nOnce finished, enter the verification code provided in your browser: ");
    expect(gcloud.url).toBe("https://accounts.google.com/o/oauth2/auth?response_type=code&client_id=1.apps.googleusercontent.com&state=x");
  });

  it("reads who is signed in from each check (captured from the real CLIs)", () => {
    const check = (id: string, out: string, code = 0) => {
      const spec = getCliSpec(id)!;
      return { signedIn: spec.check.signedIn ? spec.check.signedIn(out, code) : code === 0, identity: spec.check.identity?.(out) };
    };
    expect(check("vercel", '<claude-code-hint v="1" type="plugin" value="x" />\nVercel CLI 65.14.0\njosacky\n')).toEqual({ signedIn: true, identity: "josacky" });
    expect(check("supabase", '[{"id":"a","name":"Meter","slug":"a"},{"id":"b","name":"App AI","slug":"b"}]\nA new version of Supabase CLI is available')).toEqual({ signedIn: true, identity: "Meter, App AI" });
    expect(check("stripe", "color = ''\n\n[default]\naccount_id = 'acct_123'\ndisplay_name = 'meterapp.co main'\n")).toEqual({ signedIn: true, identity: "meterapp.co main" });
    expect(check("stripe", "color = ''\n").signedIn).toBe(false);
    expect(check("firebase", "Logged in as ada@example.com\n")).toEqual({ signedIn: true, identity: "ada@example.com" });
    expect(check("firebase", "No authorized accounts, run firebase login\n").signedIn).toBe(false);
    expect(check("superwall", '{"authenticated": true, "user": {"email": "ada@example.com"}}')).toEqual({ signedIn: true, identity: "ada@example.com" });
    expect(check("superwall", '{"authenticated": false}').signedIn).toBe(false);
    expect(check("intercom", '{"type":"admin","email":"ada@example.com","app":{"name":"Meter App"}}').identity).toBe("ada@example.com (Meter App)");
    expect(check("wabi", '{"id":"a","slug":"wabi","name":"Wabi","role":"admin"}').identity).toBe("Wabi");
    expect(check("twilio", "ID                        Account SID                         Active\n[env]                     AC00000000000000000000000000000000  true  \nother  AC1  false\n")).toEqual({ signedIn: true, identity: "[env]" });
    expect(check("wrangler", "Getting User settings...\n👋 You are logged in with an Account API Token, associated with the email ada@example.com.\n")).toEqual({ signedIn: true, identity: "ada@example.com" });
    expect(check("wrangler", "You are not authenticated. Please run `wrangler login`.").signedIn).toBe(false);
    expect(check("gcloud", "ada@example.com\n")).toEqual({ signedIn: true, identity: "ada@example.com" });
    expect(check("gcloud", "").signedIn).toBe(false);
    expect(check("gcloud", "WARNING: The following filter keys were not present in any resource : status\n").signedIn).toBe(false);
    expect(check("eas", "meter-app\nada@example.com\n").identity).toBe("meter-app");
  });

  it("tells versions, managers and newer releases apart", () => {
    expect(parseVersion("gh version 2.83.0 (2025-11-04)")).toBe("2.83.0");
    expect(parseVersion("Google Cloud SDK 550.0.0\nbq 2.1.25")).toBe("550.0.0");
    expect(compareVersions("1.3.0", "1.2.9")).toBe(1);
    expect(compareVersions("1.2.0", "1.2.0")).toBe(0);
    expect(compareVersions("2.0.0-beta.1", "2.0.0")).toBe(-1);
    expect(managerOf("/opt/homebrew/Cellar/gh/2.83.0/bin/gh")).toBe("brew");
    expect(managerOf("/opt/homebrew/Caskroom/gcloud-cli/550.0.0/google-cloud-sdk/bin/gcloud")).toBe("brew");
    expect(managerOf("/opt/homebrew/lib/node_modules/vercel/dist/vc.js")).toBe("npm");
    expect(managerOf("/Users/ada/Library/pnpm/global/5/node_modules/vercel/dist/vc.js")).toBe("pnpm");
    expect(managerOf("/opt/homebrew/share/google-cloud-sdk/bin/gcloud")).toBe("brew");
    expect(managerOf("/Users/ada/Library/pnpm/bin/vercel")).toBe("pnpm");
    expect(managerOf("/usr/local/bin/tailscale")).toBe("other");
  });
});

describe("CliManager", () => {
  it("reports what is installed, how the rest would install, and who is signed in", async () => {
    const { clis } = setup();
    const report = await clis.report({ refresh: true });
    expect(report.managers).toEqual({ brew: false, npm: true });
    const fake = report.clis.find((c) => c.id === "fake")!;
    expect(fake).toMatchObject({ installed: true, version: "1.2.3", manager: "npm", signed_in: false, identity: null, latest: "1.3.0", update_available: true, login: { browser: true, token: [{ name: "FAKE_TOKEN", label: "Token" }] }, operation: null });
    expect(fake.detail).toBe("You are not logged in. Run fakecli login.");
    expect(report.clis.find((c) => c.id === "fake2")).toMatchObject({ installed: false, install_with: "npm", signed_in: null });
  });

  it("installs with the package manager, then checks the binary answers", async () => {
    const { clis } = setup();
    expect(clis.install("fake2")).toMatchObject({ kind: "install", state: "running" });
    expect(() => clis.install("fake2")).toThrow(CliError);
    expect(await clis.settled("fake2")).toMatchObject({ state: "succeeded", message: "Fake two 4.5.6" });
    expect((await clis.report({ only: "fake2" })).clis[0]).toMatchObject({ installed: true, version: "4.5.6" });
    expect(() => clis.install("fake2")).toThrow(/already installed/);
  });

  it("keeps a token only when the CLI accepts it, passes it to runs, and removes it on sign-out", async () => {
    const { clis, home } = setup();
    clis.login("fake", "token", { FAKE_TOKEN: "wrong" });
    expect(await clis.settled("fake")).toMatchObject({ state: "failed", method: "token" });
    expect(readEnvFile(home.envFile).FAKE_TOKEN).toBeUndefined();
    expect(cliCredentialEnv(home.jobsDir, new Set(["FAKE_TOKEN"]))).toEqual([]);

    expect(() => clis.login("fake", "token", { OTHER: "x" })).toThrow(/takes FAKE_TOKEN/);
    clis.login("fake", "token", { FAKE_TOKEN: "good" });
    expect(await clis.settled("fake")).toMatchObject({ state: "succeeded", message: "signed in as token@example.com" });
    expect(readEnvFile(home.envFile).FAKE_TOKEN).toBe("good");
    expect(cliCredentialEnv(home.jobsDir, new Set(["FAKE_TOKEN"]))).toEqual(["FAKE_TOKEN"]);
    expect((await clis.report({ only: "fake" })).clis[0]).toMatchObject({ signed_in: true, auth: "token", identity: "token@example.com" });

    clis.logout("fake");
    expect(await clis.settled("fake")).toMatchObject({ state: "succeeded", message: "removed FAKE_TOKEN from .env" });
    expect(readEnvFile(home.envFile).FAKE_TOKEN).toBeUndefined();
    expect(cliCredentialEnv(home.jobsDir, new Set(["FAKE_TOKEN"]))).toEqual([]);
  });

  it("runs a browser sign-in in the background and reports its link and code until it is approved", async () => {
    const { clis, home } = setup();
    clis.login("fake", "browser");
    await waitUntil(() => clis.operationView("fake")?.state === "waiting");
    expect(clis.operationView("fake")).toMatchObject({ kind: "login", method: "browser", url: "https://example.test/device", code: "ABCD-EFGH" });
    expect((await clis.report({ only: "fake" })).clis[0]!.operation).toMatchObject({ state: "waiting" });
    writeFileSync(path.join(home.home, "approve"), "");
    expect(await clis.settled("fake")).toMatchObject({ state: "succeeded", message: "signed in as ada@example.com" });
    const view = (await clis.report({ only: "fake" })).clis[0]!;
    expect(view).toMatchObject({ signed_in: true, auth: "login", identity: "ada@example.com" });
    expect(cliViewForUpload(view).identity).toBe("a…@example.com");
  });

  it("types the code a browser shows into a sign-in that asks for one", async () => {
    const { clis, home } = setup();
    clis.login("fake-code", "browser");
    await waitUntil(() => clis.operationView("fake-code")?.needs_input === "Verification code");
    expect(clis.operationView("fake-code")).toMatchObject({ state: "waiting", url: "https://example.test/oauth?state=abc" });
    expect(() => clis.input("fake", "123")).toThrow(/not waiting/);
    clis.input("fake-code", "123");
    expect(await clis.settled("fake-code")).toMatchObject({ state: "succeeded" });
    expect(existsSync(path.join(home.home, ".fakecli-login"))).toBe(true);
  });

  it("cancels a sign-in nobody approves", async () => {
    const { clis } = setup();
    clis.login("fake", "browser");
    await waitUntil(() => clis.operationView("fake")?.state === "waiting");
    expect(clis.cancel("fake")).toMatchObject({ state: "cancelled" });
    expect(await clis.settled("fake")).toMatchObject({ state: "cancelled" });
    expect(() => clis.cancel("fake")).toThrow(/nothing running/);
  });

  it("refuses what the catalogue does not say", () => {
    const { clis } = setup();
    expect(() => clis.install("rm")).toThrow(/no CLI "rm"/);
    expect(() => clis.login("fake2", "browser")).toThrow(/not installed/);
    expect(() => clis.update("fake2")).toThrow(/not installed/);
  });

  it("never writes a token variable another CLI's entry did not name", () => {
    const { home } = setup();
    writeFileSync(path.join(home.jobsDir, ".clis.json"), JSON.stringify({ credentials: { x: { env: ["SKILLHOOK_ADMIN_TOKEN", "GH_TOKEN"] } } }));
    expect(cliCredentialEnv(home.jobsDir)).toEqual(["GH_TOKEN"]);
    expect(readFileSync(path.join(home.jobsDir, ".clis.json"), "utf8")).toContain("SKILLHOOK_ADMIN_TOKEN");
  });
});

describe("CLI tokens in runs", () => {
  it("passes the tokens a CLI sign-in kept to every run, and nothing else .env holds", async () => {
    const { loadConfig } = await import("./config.js");
    const { JobStore } = await import("./jobs.js");
    const { createManualJob } = await import("./manual.js");
    const { SkillRegistry } = await import("./registry.js");
    const { prepareRun } = await import("./run.js");
    const { writeConfigFile, writeEnv, writeSkill } = await import("./test-support/helpers.js");
    const paths = tempHome("skillhook-cli-run-");
    writeConfigFile(paths, { runners: { claude: { command: "/bin/true" } } });
    writeEnv(paths, { GH_TOKEN: "placeholder-gh-token", STRIPE_API_KEY: "placeholder-stripe-key", OTHER_SECRET: "placeholder-other" });
    writeSkill(paths, "plain", "description: Plain.");
    const config = loadConfig(paths);
    const store = new JobStore(paths.jobsDir, { maxJobs: 10, dedupeWindowSeconds: 60 });
    const skill = new SkillRegistry(paths.skillsDir).get("plain")!;
    const envOf = () => {
      const job = createManualJob({ config, store }, { skill, payload: {}, trigger: "cli" });
      const secrets = readEnvFile(paths.envFile);
      return prepareRun({ skill, config, secrets, fileSecrets: secrets, store, job, event: store.readEvent(job.id), writePrompt: false, processEnv: { PATH: "/usr/bin", HOME: paths.home } }).invocation.env;
    };
    expect(envOf().GH_TOKEN).toBeUndefined();
    writeFileSync(path.join(paths.jobsDir, ".clis.json"), JSON.stringify({ credentials: { gh: { env: ["GH_TOKEN"], set_at: "2026-12-04T00:00:00.000Z" } } }));
    const env = envOf();
    expect(env.GH_TOKEN).toBe("placeholder-gh-token");
    expect(env.STRIPE_API_KEY).toBeUndefined();
    expect(env.OTHER_SECRET).toBeUndefined();
  });
});
