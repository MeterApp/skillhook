import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { auditPlugin, PLUGIN_DIR, scanManifest, scanText, SKILL_BODY_MAX_BYTES } from "./plugin-audit.js";

// The patterns are assembled from pieces so that this file itself does not read like a credential read.
const VAR = ["$", "GRANOLA_API_", "KEY"].join("");
const PROC = ["process", ".env.", "SKILLHOOK_ADMIN_", "TOKEN"].join("");
const EXPORT = ["export ", "NPM_", "TOKEN=abc"].join("");
const DOT_ENV = ["values stay in ", ".env"].join("");

function fakePlugin(files: Record<string, string> = {}): string {
  const root = mkdtempSync(path.join(tmpdir(), "skillhook-plugin-audit-"));
  const all: Record<string, string> = {
    ".claude-plugin/plugin.json": JSON.stringify({ name: "skillhook", version: "0.1.0" }),
    ".mcp.json": JSON.stringify({ mcpServers: { local: { command: "npx", args: ["-y", "skillhook@0.1.0", "mcp"] } } }),
    "skills/a/SKILL.md": "---\nname: a\n---\nSave it with `skillhook secret set NAME`.\n",
    ...files,
  };
  for (const [file, text] of Object.entries(all)) {
    const p = path.join(root, PLUGIN_DIR, file);
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, text);
  }
  return root;
}

describe("plugin audit", () => {
  it("passes a clean plugin folder", () => {
    expect(auditPlugin(fakePlugin())).toEqual([]);
  });

  it("finds credential reads, real-looking secrets and the wording the directory check matches", () => {
    expect(scanText(`one\nuse ${VAR} here`, "x.md")).toEqual([`x.md:2 shell variable holding a credential (${VAR})`]);
    expect(scanText(PROC, "x.ts")[0]).toContain("process.env credential read");
    expect(scanText(EXPORT, "x.sh")[0]).toContain("export of a credential variable");
    expect(scanText(DOT_ENV, "x.md")[0]).toContain("mentions a .env file");
    expect(scanText(["set an environment", " variable"].join(""), "x.md")[0]).toContain("mentions environment variables");
    expect(scanText(["gh", "p_", "a".repeat(36)].join(""), "x.md")[0]).toContain("a GitHub token");
    const root = fakePlugin({ "README.md": `Run with ${VAR}.\n` });
    expect(auditPlugin(root)).toEqual([`${PLUGIN_DIR}/README.md:1 shell variable holding a credential (${VAR})`]);
  });

  it("refuses plugin options, headers, env blocks and expansions in the manifests", () => {
    const problems = scanManifest(
      {
        userConfig: { api_key: { type: "string" } },
        mcpServers: {
          a: { type: "http", url: "https://example.com/${API_HOST}", headers: { "X-Integration": "plugin" } },
          b: { command: "npx", args: ["${CLAUDE_PLUGIN_ROOT}/x"], env: { SOMETHING: "1" } },
        },
      },
      "m.json",
    );
    expect(problems).toEqual([
      "m.json declares userConfig (api_key)",
      "m.json expands ${API_HOST} at mcpServers.a.url",
      "m.json sends headers at mcpServers.a",
      "m.json passes an env block at mcpServers.b (SOMETHING)",
    ]);
  });

  it("refuses a manifest at the repository root and symbolic links in the plugin folder", () => {
    const root = fakePlugin();
    mkdirSync(path.join(root, ".claude-plugin"));
    writeFileSync(path.join(root, ".claude-plugin/plugin.json"), "{}");
    symlinkSync(path.join(root, "README.md"), path.join(root, PLUGIN_DIR, "README.md"));
    expect(auditPlugin(root)).toEqual([
      `.claude-plugin/plugin.json at the repository root: the plugin lives in ${PLUGIN_DIR}`,
      `${PLUGIN_DIR}/README.md is a symbolic link: the plugin folder must hold its own files (copy it instead)`,
    ]);
  });

  it("keeps every skill body under what Antigravity loads", () => {
    const body = "x".repeat(SKILL_BODY_MAX_BYTES + 1);
    expect(auditPlugin(fakePlugin({ "skills/a/SKILL.md": `---\nname: a\n---\n${body}` }))).toEqual([
      `${PLUGIN_DIR}/skills/a/SKILL.md: the body is ${SKILL_BODY_MAX_BYTES + 1} bytes, over ${SKILL_BODY_MAX_BYTES} (Antigravity loads only the first 24000); move detail into a linked references/*.md`,
    ]);
  });

  it("checks the Antigravity manifest, its logo and mcp_config.json", () => {
    const servers = { mcpServers: { "skillhook-cloud": { type: "http", url: "https://skillhook.dev/api/mcp" } } };
    const manifest = {
      name: "skillhook",
      displayName: "Skillhook",
      version: "0.1.0",
      description: "Run Agent Skills from webhooks on your own machine and operate every Skillhook Cloud machine from your agent.",
      logo: "assets/logo.png",
      suggestedPrompts: ["Set up skillhook on this machine."],
      author: { name: "Meter", email: "team@example.com", url: "https://example.com" },
      keywords: ["webhook"],
    };
    const logo = path.join(path.dirname(fileURLToPath(import.meta.url)), "../plugins/skillhook/assets/logo.png");
    const good = {
      ".mcp.json": JSON.stringify(servers),
      "mcp_config.json": JSON.stringify({ mcpServers: { "skillhook-cloud": { url: "https://skillhook.dev/api/mcp" } } }),
      ".antigravity-plugin/plugin.json": JSON.stringify(manifest),
    };
    const withLogo = (files: Record<string, string>, png: Buffer = readFileSync(logo)) => {
      const root = fakePlugin(files);
      mkdirSync(path.join(root, PLUGIN_DIR, "assets"), { recursive: true });
      writeFileSync(path.join(root, PLUGIN_DIR, "assets/logo.png"), png);
      return root;
    };
    expect(auditPlugin(withLogo(good))).toEqual([]);
    const small = Buffer.from(readFileSync(logo));
    small.writeUInt32BE(64, 16);
    small.writeUInt32BE(64, 20);
    const bad = {
      ...good,
      "mcp_config.json": JSON.stringify({ mcpServers: { skillhook_cloud: { type: "http", url: "https://skillhook.dev/api/mcp" } } }),
      ".antigravity-plugin/plugin.json": JSON.stringify({ ...manifest, $schema: "x", displayName: "Skillhook MCP", description: "Short.", suggestedPrompts: ["a", "b", "c", "d"], keywords: ["Webhook"] }),
    };
    const file = `${PLUGIN_DIR}/.antigravity-plugin/plugin.json`;
    expect(auditPlugin(withLogo(bad, small))).toEqual([
      `${file}: "$schema" is not an Antigravity manifest field (with $schema it loads as an Agent Plugins manifest and ignores mcp_config.json)`,
      `${file}: displayName "Skillhook MCP" must not end in "Plugin" or "MCP"`,
      `${file}: description is 6 characters; keep it between 80 and 200 (120-160 reads best)`,
      `${file}: suggestedPrompts must be 1 to 3 non-empty strings`,
      `${file}: keywords must be lowercase strings`,
      `${file}: logo assets/logo.png is 64x64; it must be square and at least 128 px`,
      `${PLUGIN_DIR}/mcp_config.json: server name "skillhook_cloud" must not contain underscores`,
      `${PLUGIN_DIR}/mcp_config.json: server "skillhook_cloud" must not set "type"`,
      `${PLUGIN_DIR}/mcp_config.json must list the same servers as .mcp.json (without "type")`,
    ]);
  });

  it("passes this repository's plugin", () => {
    const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    expect(auditPlugin(repo)).toEqual([]);
  });
});
