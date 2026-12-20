import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { bumpRelease, bumpVersion, checkRelease, launcherSpecs, MCP_CONFIG, MCP_CONFIGS, parseChangelog, releaseNotes, runRelease, VERSIONED_MANIFESTS } from "./release.js";

const CHANGELOG = `# Changelog

Intro text.

## Unreleased

- Something new.
- Something fixed.

## 0.1.0 (2026-09-16)

Initial release.

- Everything.
`;

function fakeRepo(changelog = CHANGELOG, version = "0.1.0"): string {
  const root = mkdtempSync(path.join(tmpdir(), "skillhook-release-"));
  writeFileSync(path.join(root, "package.json"), `${JSON.stringify({ name: "skillhook", version, dependencies: { zod: "^4.0.0" } }, null, 2)}\n`);
  writeFileSync(
    path.join(root, "package-lock.json"),
    `${JSON.stringify({ name: "skillhook", version, lockfileVersion: 3, packages: { "": { name: "skillhook", version, dependencies: { zod: "^4.0.0" } }, "node_modules/zod": { version, resolved: "x" } } }, null, 2)}\n`,
  );
  for (const manifest of VERSIONED_MANIFESTS) {
    mkdirSync(path.join(root, path.dirname(manifest)), { recursive: true });
    // Antigravity's manifest is checked against the Marketplace's rules too, so it carries every field they ask for.
    const antigravity = manifest.endsWith(".antigravity-plugin/plugin.json") ? ANTIGRAVITY_FIELDS : "";
    writeFileSync(path.join(root, manifest), `{\n  "name": "skillhook",\n  "version": "${version}",${antigravity}\n  "keywords": ["a", "b"]\n}\n`);
  }
  mkdirSync(path.join(root, "plugins/skillhook/assets"), { recursive: true });
  copyFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../plugins/skillhook/assets/logo.png"), path.join(root, "plugins/skillhook/assets/logo.png"));
  for (const config of MCP_CONFIGS) writeFileSync(path.join(root, config), mcpConfig(`skillhook@${version}`));
  writeFileSync(path.join(root, "CHANGELOG.md"), changelog);
  return root;
}

const ANTIGRAVITY_FIELDS = `
  "displayName": "Skillhook",
  "description": "Run Agent Skills from webhooks on your own machine and operate every Skillhook Cloud machine from your agent.",
  "logo": "assets/logo.png",
  "suggestedPrompts": ["Set up skillhook on this machine."],
  "author": { "name": "Meter", "email": "team@example.com", "url": "https://example.com" },`;

function mcpConfig(spec: string): string {
  return `${JSON.stringify(
    {
      mcpServers: {
        local: { command: "npx", args: ["-y", spec, "mcp"] },
        cloud: { command: "npx", args: ["-y", spec, "mcp", "--cloud"] },
        other: { command: "npx", args: ["-y", "some-other-server@latest"] },
        direct: { command: "skillhook", args: ["mcp"] },
      },
    },
    null,
    2,
  )}\n`;
}

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t) }, out: () => out.join(""), err: () => err.join("") };
}

describe("release script", () => {
  it("bumps versions", () => {
    expect(bumpVersion("0.1.0", "patch")).toBe("0.1.1");
    expect(bumpVersion("0.1.9", "minor")).toBe("0.2.0");
    expect(bumpVersion("0.1.0", "major")).toBe("1.0.0");
    expect(bumpVersion("0.1.0", "v0.3.0")).toBe("0.3.0");
    expect(() => bumpVersion("0.2.0", "0.1.5")).toThrow(/not higher/);
    expect(() => bumpVersion("0.2.0", "0.2")).toThrow(/X\.Y\.Z/);
  });

  it("parses the changelog and extracts release notes", () => {
    const sections = parseChangelog(CHANGELOG);
    expect(sections.unreleased?.body).toBe("- Something new.\n- Something fixed.");
    expect(sections.versions.map((s) => s.version)).toEqual(["0.1.0"]);
    const root = fakeRepo();
    expect(releaseNotes(root, "0.1.0")).toBe("Initial release.\n\n- Everything.");
    expect(() => releaseNotes(root, "0.9.0")).toThrow(/no "## 0.9.0"/);
  });

  it("passes the check when everything agrees and names each mismatch otherwise", () => {
    const root = fakeRepo();
    expect(checkRelease(root)).toEqual({ version: "0.1.0", problems: [] });
    writeFileSync(path.join(root, "plugins/skillhook/.codex-plugin/plugin.json"), JSON.stringify({ name: "skillhook", version: "0.0.9" }));
    writeFileSync(path.join(root, "CHANGELOG.md"), "# Changelog\n\n## 0.0.9 (2026-01-01)\n\n- old\n");
    const { problems } = checkRelease(root);
    expect(problems.some((p) => p.includes("plugins/skillhook/.codex-plugin/plugin.json version is 0.0.9"))).toBe(true);
    expect(problems.some((p) => p.includes('"## Unreleased"'))).toBe(true);
    expect(problems.some((p) => p.includes('no "## 0.1.0" section'))).toBe(true);
    const r = io();
    expect(runRelease(["--check", "--root", root], r.io, "/nowhere")).toBe(1);
    expect(r.err()).toContain("inconsistent");
  });

  it("moves Unreleased entries under the new version and updates every file", () => {
    const root = fakeRepo();
    const result = bumpRelease(root, "minor", { date: "2026-10-01" });
    expect(result).toMatchObject({ previous: "0.1.0", version: "0.2.0" });
    expect(result.files).toEqual(["CHANGELOG.md", "package.json", "package-lock.json", ...VERSIONED_MANIFESTS, ...MCP_CONFIGS]);
    expect(JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version).toBe("0.2.0");
    const lock = JSON.parse(readFileSync(path.join(root, "package-lock.json"), "utf8"));
    expect(lock.version).toBe("0.2.0");
    expect(lock.packages[""].version).toBe("0.2.0");
    expect(lock.packages["node_modules/zod"].version).toBe("0.1.0"); // an unrelated package with the same version string is untouched
    for (const manifest of VERSIONED_MANIFESTS) {
      const text = readFileSync(path.join(root, manifest), "utf8");
      expect(text).toContain('"version": "0.2.0"');
      expect(text).toContain('"keywords": ["a", "b"]'); // formatting preserved
    }
    expect(readFileSync(path.join(root, MCP_CONFIG), "utf8")).toBe(mcpConfig("skillhook@0.2.0")); // other servers untouched
    const changelog = readFileSync(path.join(root, "CHANGELOG.md"), "utf8");
    expect(changelog).toContain("## Unreleased\n\n## 0.2.0 (2026-10-01)\n\n- Something new.\n- Something fixed.\n\n## 0.1.0 (2026-09-16)");
    expect(checkRelease(root).problems).toEqual([]);
    expect(releaseNotes(root, "0.2.0")).toBe("- Something new.\n- Something fixed.");
    expect(() => bumpRelease(root, "patch")).toThrow(/nothing under "## Unreleased"/);
    expect(bumpRelease(root, "patch", { allowEmpty: true, date: "2026-10-02" }).version).toBe("0.2.1");
    expect(readFileSync(path.join(root, "CHANGELOG.md"), "utf8")).toContain("## 0.2.1 (2026-10-02)\n\n- Maintenance release.");
  });

  it("requires the plugin's package launchers to pin the released version", () => {
    expect(launcherSpecs(mcpConfig("skillhook"), "skillhook")).toEqual([
      { server: "local", spec: "skillhook" },
      { server: "cloud", spec: "skillhook" },
    ]);
    const root = fakeRepo();
    for (const config of MCP_CONFIGS) writeFileSync(path.join(root, config), mcpConfig("skillhook"));
    const unpinned = checkRelease(root).problems;
    expect(unpinned).toHaveLength(4);
    expect(unpinned[0]).toContain('.mcp.json server "local" launches skillhook, package.json says 0.1.0 (pin it: skillhook@0.1.0)');
    expect(unpinned[2]).toContain('mcp_config.json server "local" launches skillhook, package.json says 0.1.0 (pin it: skillhook@0.1.0)');
    expect(() => bumpRelease(root, "patch")).toThrow(/must pin every launcher at skillhook@0.1.0/);
    expect(JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version).toBe("0.1.0"); // nothing written
    for (const config of MCP_CONFIGS) writeFileSync(path.join(root, config), mcpConfig("skillhook@0.0.9"));
    expect(checkRelease(root).problems).toEqual([
      'plugins/skillhook/.mcp.json server "local" launches skillhook@0.0.9, package.json says 0.1.0 (pin it: skillhook@0.1.0)',
      'plugins/skillhook/.mcp.json server "cloud" launches skillhook@0.0.9, package.json says 0.1.0 (pin it: skillhook@0.1.0)',
      'plugins/skillhook/mcp_config.json server "local" launches skillhook@0.0.9, package.json says 0.1.0 (pin it: skillhook@0.1.0)',
      'plugins/skillhook/mcp_config.json server "cloud" launches skillhook@0.0.9, package.json says 0.1.0 (pin it: skillhook@0.1.0)',
    ]);
    // Antigravity's copy must list the same servers as .mcp.json.
    writeFileSync(path.join(root, MCP_CONFIG), mcpConfig("skillhook@0.1.0"));
    expect(checkRelease(root).problems).toContain("plugin audit: plugins/skillhook/mcp_config.json must list the same servers as .mcp.json (without \"type\")");
  });

  it("releases pnpm checkouts without changing their dependency lock", () => {
    const root = fakeRepo();
    unlinkSync(path.join(root, "package-lock.json"));
    const lock = "lockfileVersion: '9.0'\nimporters:\n  .: {}\n";
    writeFileSync(path.join(root, "pnpm-lock.yaml"), lock);
    expect(checkRelease(root).problems).toEqual([]);
    const result = bumpRelease(root, "minor", { date: "2026-10-21" });
    expect(result.files).toEqual(["CHANGELOG.md", "package.json", ...VERSIONED_MANIFESTS, ...MCP_CONFIGS]);
    expect(readFileSync(path.join(root, "pnpm-lock.yaml"), "utf8")).toBe(lock);
    expect(checkRelease(root).problems).toEqual([]);
  });

  it("drives everything from the command line", () => {
    const root = fakeRepo();
    const v = io();
    expect(runRelease(["--version", "--root", root], v.io, "/nowhere")).toBe(0);
    expect(v.out().trim()).toBe("0.1.0");
    const notes = io();
    expect(runRelease(["--notes", "v0.1.0", "--root", root], notes.io, "/nowhere")).toBe(0);
    expect(notes.out()).toContain("Initial release.");
    const bump = io();
    expect(runRelease(["0.5.0", "--root", root, "--date", "2026-11-05"], bump.io, "/nowhere")).toBe(0);
    expect(bump.out()).toContain("Bumped 0.1.0 → 0.5.0");
    expect(bump.out()).toContain("release/0.5.0");
    const check = io();
    expect(runRelease(["--check", "--root", root], check.io, "/nowhere")).toBe(0);
    expect(check.out()).toContain("release metadata ok: 0.5.0");
    const bad = io();
    expect(runRelease(["--bogus"], bad.io, root)).toBe(2);
    const none = io();
    expect(runRelease(["--root", root], none.io, "/nowhere")).toBe(2);
    const help = io();
    expect(runRelease(["--help"], help.io, root)).toBe(0);
    expect(help.out()).toContain("pnpm run release --check");
  });
});
