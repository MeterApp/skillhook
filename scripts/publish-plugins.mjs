#!/usr/bin/env node
// Publish only the plugin folder (plugins/skillhook/), not the CLI's source, docs, tests, or package-manager configuration.
// The mirror is a single-plugin repository: the folder's contents go to its root, with marketplaces pointing at "./".
// Run from main after merging changes:
// node scripts/publish-plugins.mjs [--dry-run]. --output=<directory> stages and validates a local snapshot without publishing.
//
// The mirror is what Anthropic's plugin directory installs, and the directory refuses local MCP servers, scripts and
// package manager files from organizations that are not Verified. So the mirror carries the skills and the hosted
// Skillhook Cloud server only (mirrorServers below); this repository's own marketplace keeps the two local servers.
// Google Antigravity installs the same mirror (`agy plugin install https://github.com/MeterApp/skillhook-plugins`): it reads
// .antigravity-plugin/plugin.json and mcp_config.json and never loads .mcp.json, so both get the mirror's servers, and
// `agy plugin validate --strict` runs when agy is installed (AGY_BIN, or ~/.local/agy/bin/agy, or agy on PATH).
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repo = 'MeterApp/skillhook-plugins';
const pluginDir = join(root, 'plugins/skillhook');
const mirrorReadme = join(root, 'scripts/plugin-mirror/README.md');
const mirrorServers = { 'skillhook-cloud': { type: 'http', url: 'https://skillhook.dev/api/mcp' } };
const mirrorDescription = 'Turn this machine into a permanent, secure webhook endpoint that runs Agent Skills with Claude Code or Codex, and run your whole Skillhook Cloud organisation from the agent. Three skills teach the agent to install and expose skillhook, to write good webhook skills and to operate the fleet; the hosted Skillhook Cloud MCP server works every machine as the dashboard does (what needs a person, failures, stats, answers, replays, runs, hosted URLs).';
const run = (command, args, cwd = root) => execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// Stage the exact directory contents without invoking external validators or touching git.
export function stageMirror(checkout) {
  cpSync(pluginDir, checkout, { recursive: true });
  const marketplace = JSON.parse(readFileSync(join(root, '.claude-plugin/marketplace.json'), 'utf8'));
  for (const plugin of marketplace.plugins) {
    plugin.source = './';
    plugin.description = mirrorDescription;
  }
  writeFileSync(join(checkout, '.claude-plugin/marketplace.json'), `${JSON.stringify(marketplace, null, 2)}\n`);
  const codexMarketplace = JSON.parse(readFileSync(join(root, '.agents/plugins/marketplace.json'), 'utf8'));
  for (const plugin of codexMarketplace.plugins) plugin.source = { source: 'local', path: './' };
  mkdirSync(join(checkout, '.agents/plugins'), { recursive: true });
  writeFileSync(join(checkout, '.agents/plugins/marketplace.json'), `${JSON.stringify(codexMarketplace, null, 2)}\n`);
  writeFileSync(join(checkout, '.mcp.json'), `${JSON.stringify({ mcpServers: mirrorServers }, null, 2)}\n`);
  // Antigravity infers the transport from `url`; its schema has no `type`.
  const antigravityServers = Object.fromEntries(Object.entries(mirrorServers).map(([name, { type, ...server }]) => [name, server]));
  writeFileSync(join(checkout, 'mcp_config.json'), `${JSON.stringify({ mcpServers: antigravityServers }, null, 2)}\n`);
  for (const directory of ['.claude-plugin', '.codex-plugin', '.cursor-plugin', '.antigravity-plugin']) {
    const file = join(checkout, directory, 'plugin.json');
    const manifest = JSON.parse(readFileSync(file, 'utf8'));
    manifest.repository = `https://github.com/${repo}`;
    // Antigravity's description is its own short Marketplace line, already true of the mirror.
    if (directory !== '.antigravity-plugin') manifest.description = mirrorDescription;
    if (manifest.interface?.longDescription) manifest.interface.longDescription = mirrorDescription;
    writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
  }
  const readme = readFileSync(mirrorReadme, 'utf8');
  writeFileSync(join(checkout, 'README.md'), `${readme}\nThis repository is generated from [MeterApp/skillhook](https://github.com/MeterApp/skillhook) (\`plugins/skillhook/\`) with \`scripts/publish-plugins.mjs\`. Make changes there and republish; do not edit this mirror.\n`);
  rmSync(join(checkout, 'CHANGELOG.md'), { force: true });
  checkDirectoryPolicy(checkout);
}

function main() {
  const dryRun = process.argv.includes('--dry-run');
  const output = process.argv.find((arg) => arg.startsWith('--output='))?.slice(9);
  const version = JSON.parse(readFileSync(join(pluginDir, '.claude-plugin/plugin.json'), 'utf8')).version;
  const checkout = output ? resolve(output) : mkdtempSync(join(tmpdir(), 'skillhook-plugins-'));

  try {
    if (!output && !dryRun) {
      if (run('git', ['branch', '--show-current']) !== 'main' || run('git', ['status', '--porcelain'])) {
        throw new Error('Publish from a clean main checkout after merging. Use --output or --dry-run for validation.');
      }
      let exists = true;
      try { run('gh', ['repo', 'view', repo, '--json', 'name']); } catch { exists = false; }
      if (exists) run('gh', ['repo', 'clone', repo, checkout, '--', '--depth', '1']);
      else {
        run('gh', ['repo', 'create', repo, '--public', '--description', 'Skillhook plugin for Claude Code, Codex, Cursor and Antigravity: webhook skills and Skillhook Cloud MCP', '--homepage', 'https://skillhook.dev/?ref=plugin']);
        run('git', ['init', '-b', 'main'], checkout);
        run('git', ['remote', 'add', 'origin', `https://github.com/${repo}.git`], checkout);
      }
      for (const entry of readdirSync(checkout)) {
        if (entry !== '.git') rmSync(join(checkout, entry), { recursive: true, force: true });
      }
    }
    if (output && existsSync(checkout) && readdirSync(checkout).length) throw new Error('--output must be an empty directory');
    stageMirror(checkout);
    console.log(run(process.env.CLAUDE_BIN || 'claude', ['plugin', 'validate', checkout, '--strict', '--profile', 'directory']));
    validateAntigravity(checkout);
    if (output || dryRun) console.log(`Validated skillhook ${version}: ${checkout}`);
    else {
      if (run('git', ['status', '--porcelain'], checkout)) {
        run('git', ['add', '-A'], checkout);
        run('git', ['commit', '-m', `Publish skillhook plugin ${version}`], checkout);
        run('git', ['push', '-u', 'origin', 'HEAD:main'], checkout);
      }
      console.log(`Published https://github.com/${repo} at ${run('git', ['rev-parse', 'HEAD'], checkout)}`);
    }
  } finally {
    if (!output) rmSync(checkout, { recursive: true, force: true });
  }
}

const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) main();

/** What the directory refuses from an organization that is not Verified: fail here, not after a rescan. */
export function checkDirectoryPolicy(dir) {
  const allowed = new Set(['.md', '.txt', '.json', '.yaml', '.yml', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico']);
  const walk = (at) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const path = join(at, entry.name);
      if (entry.isDirectory()) { walk(path); continue; }
      const dot = entry.name.lastIndexOf('.');
      const ext = dot > 0 ? entry.name.slice(dot).toLowerCase() : '';
      if (['package.json', 'package-lock.json', 'pnpm-workspace.yaml'].includes(entry.name)) throw new Error(`${path}: the directory refuses package manager files`);
      if (!allowed.has(ext) && !['LICENSE', '.gitignore'].includes(entry.name)) throw new Error(`${path}: the directory refuses this file type`);
      const data = readFileSync(path);
      if (data.subarray(0, 2).toString() === '#!') throw new Error(`${path}: the directory refuses files starting with #!`);
      // The hosted mirror needs no package runners, even in skill examples. The source marketplace keeps its pinned launchers.
      if (['.md', '.txt', '.json', '.yaml', '.yml'].includes(ext) || entry.name === 'LICENSE') {
        const lines = data.toString('utf8').split('\n');
        const line = lines.findIndex((text) => /\b(?:npx|uvx)\b/i.test(text));
        if (line !== -1) throw new Error(`${path}:${line + 1}: keep npx and uvx out of the directory mirror, including examples`);
      }
    }
  };
  walk(dir);
  for (const file of ['.mcp.json', 'mcp_config.json']) {
    for (const [name, server] of Object.entries(JSON.parse(readFileSync(join(dir, file), 'utf8')).mcpServers)) {
      if (server.command || !server.url) throw new Error(`${file} server "${name}": the directory refuses local MCP servers`);
    }
  }
}

/**
 * `agy plugin validate --strict`, when agy is installed. The one warning accepted is ".mcp.json: never loaded": Claude Code,
 * Codex and Cursor need that file, and Antigravity leaves it out of Marketplace bundles. Anything else fails the publish.
 */
function validateAntigravity(dir) {
  const candidates = [process.env.AGY_BIN, join(homedir(), '.local/agy/bin/agy'), 'agy'].filter(Boolean);
  const agy = candidates.find((bin) => { try { execFileSync(bin, ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } });
  if (!agy) {
    console.log('agy is not installed: skipped `agy plugin validate --strict` (scripts/plugin-audit.ts checks the manifest rules)');
    return;
  }
  let output;
  try {
    output = execFileSync(agy, ['plugin', 'validate', '--strict', dir], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    output = `${error.stdout ?? ''}${error.stderr ?? ''}`;
  }
  console.log(output.trim());
  const findings = output.split('\n').map((line) => line.trim()).filter((line) => /^[✗⚠]/.test(line));
  const unexpected = findings.filter((line) => !/^⚠ \.mcp\.json: never loaded\b/.test(line));
  if (unexpected.length) throw new Error(`agy plugin validate --strict: ${unexpected.join('; ')}`);
  if (!/mcpServers [1-9]/.test(output) || !/skills [1-9]/.test(output)) throw new Error('agy plugin validate found no skills or MCP servers');
}
