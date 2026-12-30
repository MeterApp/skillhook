import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { checkDirectoryPolicy, stageMirror } from "./publish-plugins.mjs";

it("stages the Claude directory plugin with Skillhook as its author and only the hosted server", () => {
  const dir = mkdtempSync(join(tmpdir(), "skillhook-mirror-"));
  try {
    stageMirror(dir);
    const read = (file: string) => JSON.parse(readFileSync(join(dir, file), "utf8"));
    const plugin = read(".claude-plugin/plugin.json");
    expect(plugin).toMatchObject({ name: "skillhook", displayName: "skillhook", author: { name: "Skillhook" } });
    expect(read(".claude-plugin/marketplace.json")).toMatchObject({
      owner: plugin.author,
      plugins: [{ name: plugin.name, source: "./", description: plugin.description }],
    });
    for (const host of [".codex-plugin", ".cursor-plugin", ".antigravity-plugin"]) {
      expect(read(`${host}/plugin.json`).author).toEqual(plugin.author);
    }
    expect(read(".codex-plugin/plugin.json").interface).toMatchObject({
      developerName: "Meter App Inc.",
      longDescription: plugin.description,
    });
    // The author is the product brand, so the README has to say which company is behind it.
    expect(readFileSync(join(dir, "README.md"), "utf8")).toContain("by Meter App Inc.");
    const url = "https://skillhook.dev/api/mcp";
    expect(read(".mcp.json").mcpServers).toEqual({ "skillhook-cloud": { type: "http", url } });
    expect(read("mcp_config.json").mcpServers).toEqual({ "skillhook-cloud": { url } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each(["npx -y @meterapp/skillhook <command>", "uvx example"])("rejects a skill example running %s in the mirror", (command) => {
  const dir = mkdtempSync(join(tmpdir(), "skillhook-mirror-"));
  try {
    stageMirror(dir);
    const setup = join(dir, "skills/skillhook-setup/SKILL.md");
    writeFileSync(setup, `# Setup\nRun \`${command}\`.\n`);
    expect(() => checkDirectoryPolicy(dir)).toThrow("SKILL.md:2: keep npx and uvx out of the directory mirror");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
