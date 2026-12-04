// What the catalogue's CLIs (src/clis.ts) are on this machine, and the operations that change that: install, update,
// sign in with the browser or a token, sign out (docs/clis.md). `skillhook clis` and the cloud commands `clis.get` /
// `cli.*` share this one implementation. An operation runs in the background, one per CLI at a time, and is reported
// with the CLI (`operation`): a browser sign-in waits for a person for up to fifteen minutes, which must not hold the
// cloud link's command queue. Every child gets an argv array from the catalogue, the job environment's PATH and
// session basics (`baseRunEnv`), and the CLI tokens this file kept; never a shell.
import { spawn, type ChildProcess } from "node:child_process";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readEnvFile, removeEnvVar, upsertEnvVar } from "./env.js";
import { randomToken } from "./ids.js";
import { CLI_CATALOG, CLI_TOKEN_ENV, compareVersions, getCliSpec, managerOf, parseBrowserPrompt, parseVersion, stripAnsi, type CliSpec, type PackageManager } from "./clis.js";
import { which } from "./tailscale.js";
import { execTool } from "./tools.js";
import { isPlainObject, nowIso, readJsonFileOr, tail, writeJsonFile } from "./util.js";

export type CliOperationKind = "install" | "update" | "login" | "logout";
export type CliOperationState = "running" | "waiting" | "succeeded" | "failed" | "cancelled" | "timed_out";

export interface CliOperationView {
  id: string;
  kind: CliOperationKind;
  method?: "browser" | "token";
  state: CliOperationState;
  started_at: string;
  finished_at?: string;
  /** A browser sign-in: the page to open, and the code to check or enter there. */
  url?: string;
  code?: string;
  /** The sign-in waits for the code the browser shows (`cli.login.input`). */
  needs_input?: string;
  message?: string;
  /** The last lines the commands printed (at most 4 KiB). */
  output_tail?: string;
}

export interface CliView {
  id: string;
  name: string;
  service: string;
  docs: string;
  installed: boolean;
  version: string | null;
  /** What installed it (`other`: neither Homebrew nor npm/pnpm, so it updates the way it was installed). */
  manager: PackageManager | null;
  /** How `install` would install it here, or null when neither Homebrew nor npm is. */
  install_with: "brew" | "npm" | null;
  /** The newest release its package manager knows, when looked up (`refresh`). */
  latest: string | null;
  update_available: boolean | null;
  /** null: the check could not tell (it timed out, or the CLI is not installed). */
  signed_in: boolean | null;
  identity: string | null;
  /** `token`: through the token(s) kept in `.env` for it; `login`: the CLI's own sign-in. */
  auth: "token" | "login" | null;
  /** The check's last line when it did not say signed in, or why the CLI could not be checked. */
  detail: string | null;
  /** `token`: the variables a token sign-in takes, by `name` (an upload drops every key called `env`). */
  login: { browser: boolean; input: string | null; token: { name: string; label: string }[]; manual: string | null };
  operation: CliOperationView | null;
  checked_at: string | null;
}

export interface CliReport {
  checked_at: string;
  managers: { brew: boolean; npm: boolean };
  clis: CliView[];
}

export class CliError extends Error {
  constructor(
    public readonly code: "not_found" | "conflict" | "unavailable" | "invalid_args",
    message: string,
  ) {
    super(message);
    this.name = "CliError";
  }
}

interface CliState {
  /** The token variables a sign-in kept in `.env` for each CLI: they reach every run. */
  credentials?: Record<string, { env: string[]; set_at: string }>;
  /** The newest version each CLI's package manager knew when last asked. */
  latest?: Record<string, { version: string; checked_at: string }>;
}

const STATE_FILE = ".clis.json";
const CHECK_TTL_MS = 5 * 60_000;
const LATEST_TTL_MS = 6 * 60 * 60_000;
const CHECK_TIMEOUT_MS = 15_000;
const INSTALL_TIMEOUT_MS = 10 * 60_000;
const LOGIN_TIMEOUT_MS = 15 * 60_000;
const STEP_TIMEOUT_MS = 60_000;
const OUTPUT_KEEP = 64 * 1024;
const OUTPUT_TAIL = 4 * 1024;
const CONCURRENCY = 6;

function readState(jobsDir: string): CliState {
  const raw = readJsonFileOr<unknown>(path.join(jobsDir, STATE_FILE), {});
  return isPlainObject(raw) ? (raw as CliState) : {};
}

function writeState(jobsDir: string, state: CliState): void {
  writeJsonFile(path.join(jobsDir, STATE_FILE), state);
}

/** The token variables CLI sign-ins kept in `.env`: `buildRunEnv` passes them to every run (docs/clis.md). */
export function cliCredentialEnv(jobsDir: string, allowed: ReadonlySet<string> = CLI_TOKEN_ENV): string[] {
  const credentials = readState(jobsDir).credentials ?? {};
  const out = new Set<string>();
  for (const [id, entry] of Object.entries(credentials)) {
    if (id === "__proto__" || !isPlainObject(entry) || !Array.isArray(entry.env)) continue;
    for (const name of entry.env) if (typeof name === "string" && allowed.has(name)) out.add(name);
  }
  return [...out];
}

interface Operation extends CliOperationView {
  cli: string;
  output: string;
  child?: ChildProcess;
  cancelled?: boolean;
  done: Promise<void>;
}

interface CachedCheck {
  view: Omit<CliView, "operation">;
  at: number;
}

export interface CliManagerOptions {
  /** `<home>/.env`: where tokens go. */
  envFile: string;
  /** `<home>/jobs`: where `.clis.json` lives. */
  jobsDir: string;
  /** The job environment without a skill (`baseRunEnv`): PATH and the session basics. Read at each use. */
  baseEnv: () => Record<string, string>;
  catalog?: readonly CliSpec[];
  /** Tests shorten the waits. */
  timeouts?: Partial<{ check: number; install: number; login: number; step: number }>;
}

export class CliManager {
  private readonly catalog: readonly CliSpec[];
  private readonly operations = new Map<string, Operation>();
  private readonly checks = new Map<string, CachedCheck>();
  private readonly tokenEnv: ReadonlySet<string>;

  constructor(private readonly options: CliManagerOptions) {
    this.catalog = options.catalog ?? CLI_CATALOG;
    this.tokenEnv = new Set(this.catalog.flatMap((spec) => (spec.token ?? []).map((t) => t.env)));
  }

  spec(id: string): CliSpec {
    const spec = this.catalog.find((entry) => entry.id === id) ?? (this.options.catalog ? undefined : getCliSpec(id));
    if (!spec) throw new CliError("not_found", `no CLI "${id}" in the catalogue (skillhook clis lists them)`);
    return spec;
  }

  /** The environment a CLI runs with: the job basics, the CLI tokens kept for it, and no browser opened on this machine. */
  env(): Record<string, string> {
    const env = { ...this.options.baseEnv() };
    const file = readEnvFile(this.options.envFile);
    for (const name of cliCredentialEnv(this.options.jobsDir, this.tokenEnv)) if (typeof file[name] === "string") env[name] = file[name]!;
    // A sign-in is approved in the browser of whoever asked, not here; a CLI that opens one anyway finds a no-op.
    env.BROWSER = "true";
    env.HOMEBREW_NO_AUTO_UPDATE = "1";
    env.HOMEBREW_NO_ENV_HINTS = "1";
    env.NONINTERACTIVE = "1";
    return env;
  }

  async report(options: { refresh?: boolean; only?: string } = {}): Promise<CliReport> {
    const specs = options.only ? [this.spec(options.only)] : [...this.catalog];
    const env = this.env();
    const views: CliView[] = new Array(specs.length);
    let next = 0;
    const worker = async () => {
      while (next < specs.length) {
        const index = next++;
        const spec = specs[index]!;
        const cached = this.checks.get(spec.id);
        const fresh = cached && !options.refresh && Date.now() - cached.at < CHECK_TTL_MS && !this.isActive(spec.id);
        const view = fresh ? cached.view : await this.check(spec, env, options.refresh === true);
        views[index] = { ...view, operation: this.operationView(spec.id) };
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, specs.length) }, worker));
    return { checked_at: nowIso(), managers: { brew: Boolean(which("brew", env.PATH)), npm: Boolean(which("npm", env.PATH)) }, clis: views };
  }

  private async check(spec: CliSpec, env: Record<string, string>, lookUpLatest: boolean): Promise<Omit<CliView, "operation">> {
    const timeout = this.options.timeouts?.check ?? CHECK_TIMEOUT_MS;
    const state = readState(this.options.jobsDir);
    const tokens = (state.credentials?.[spec.id]?.env ?? []).filter((name) => typeof env[name] === "string");
    const base = {
      id: spec.id,
      name: spec.name,
      service: spec.service,
      docs: spec.docs,
      install_with: installSource(spec, env) ? installSource(spec, env)!.manager : null,
      login: { browser: Boolean(spec.browser), input: spec.browser?.input?.label ?? null, token: (spec.token ?? []).map((f) => ({ name: f.env, label: f.label })), manual: spec.manual ?? null },
      checked_at: nowIso(),
    };
    const bin = which(spec.bin, env.PATH);
    if (!bin) {
      const view = { ...base, installed: false, version: null, manager: null, latest: null, update_available: null, signed_in: null, identity: null, auth: null, detail: null };
      this.checks.set(spec.id, { view, at: Date.now() });
      return view;
    }
    let manager: PackageManager = "other";
    try {
      manager = managerOf(realpathSync(bin));
    } catch {
      /* a broken link: it still runs or it does not */
    }
    const [versionRun, checkRun] = await Promise.all([execTool(bin, ["--version"], { env, timeoutMs: timeout, cwd: tmpdir() }), execTool(bin, spec.check.args, { env, timeoutMs: timeout, cwd: tmpdir() })]);
    const version = parseVersion(`${versionRun.stdout}\n${versionRun.stderr}`) ?? null;
    const out = `${checkRun.stdout}\n${checkRun.stderr}`;
    let signedIn: boolean | null;
    if (checkRun.timedOut || checkRun.spawnError) signedIn = null;
    else signedIn = (spec.check.signedIn ? spec.check.signedIn(out, checkRun.code) : checkRun.code === 0) ?? null;
    const identity = signedIn ? (spec.check.identity?.(checkRun.stdout) ?? spec.check.identity?.(out) ?? null) : null;
    const detail = signedIn ? null : checkRun.timedOut ? `${spec.bin} ${spec.check.args.join(" ")} did not answer within ${Math.round(timeout / 1000)} s` : (lastMeaningfulLine(out) ?? null);
    const latest = await this.latest(spec, manager, env, lookUpLatest, version);
    const view = {
      ...base,
      installed: true,
      version,
      manager,
      latest,
      update_available: latest && version ? compareVersions(latest, version) > 0 : null,
      signed_in: signedIn,
      identity,
      auth: signedIn ? (tokens.length ? ("token" as const) : ("login" as const)) : null,
      detail,
    };
    this.checks.set(spec.id, { view, at: Date.now() });
    return view;
  }

  /** The newest release the CLI's package manager knows: asked when `refresh`, kept six hours. */
  private async latest(spec: CliSpec, manager: PackageManager, env: Record<string, string>, lookUp: boolean, installed: string | null): Promise<string | null> {
    const state = readState(this.options.jobsDir);
    const kept = state.latest?.[spec.id];
    const keptFresh = kept && Date.now() - Date.parse(kept.checked_at) < LATEST_TTL_MS;
    if (!lookUp && kept) return kept.version;
    if (!lookUp || keptFresh) return kept?.version ?? null;
    let version: string | undefined;
    const timeoutMs = this.options.timeouts?.check ?? CHECK_TIMEOUT_MS;
    const brew = spec.install.find((s) => s.manager === "brew");
    const npm = spec.install.find((s) => s.manager === "npm");
    if (manager === "brew" && brew?.manager === "brew" && which("brew", env.PATH)) {
      const run = await execTool(which("brew", env.PATH)!, ["info", "--json=v2", ...(brew.cask ? ["--cask"] : []), brew.formula], { env, timeoutMs, cwd: tmpdir() });
      try {
        const info = JSON.parse(run.stdout) as { formulae?: { versions?: { stable?: string } }[]; casks?: { version?: string }[] };
        version = info.formulae?.[0]?.versions?.stable ?? info.casks?.[0]?.version?.split(",")[0];
      } catch {
        /* unknown answer */
      }
    } else if ((manager === "npm" || manager === "pnpm") && npm?.manager === "npm" && which("npm", env.PATH)) {
      const run = await execTool(which("npm", env.PATH)!, ["view", npm.package, "version"], { env, timeoutMs, cwd: tmpdir() });
      if (run.code === 0) version = parseVersion(run.stdout);
    }
    if (!version) return installed && kept ? kept.version : null;
    const next = readState(this.options.jobsDir);
    next.latest = { ...next.latest, [spec.id]: { version, checked_at: nowIso() } };
    writeState(this.options.jobsDir, next);
    return version;
  }

  // -------------------------------------------------------------------------
  // Operations
  // -------------------------------------------------------------------------

  private isActive(id: string): boolean {
    const op = this.operations.get(id);
    return Boolean(op && (op.state === "running" || op.state === "waiting"));
  }

  operationView(id: string): CliOperationView | null {
    const op = this.operations.get(id);
    if (!op) return null;
    const { cli: _cli, output, child: _child, cancelled: _cancelled, done: _done, ...view } = op;
    const tailText = tail(stripAnsi(output).trim(), OUTPUT_TAIL);
    return { ...view, ...(tailText ? { output_tail: tailText } : {}) };
  }

  /** Resolves when the CLI's current operation (if any) has finished. */
  async settled(id: string): Promise<CliOperationView | null> {
    await this.operations.get(id)?.done;
    return this.operationView(id);
  }

  private begin(spec: CliSpec, kind: CliOperationKind, run: (op: Operation) => Promise<void>, method?: "browser" | "token"): CliOperationView {
    if (this.isActive(spec.id)) throw new CliError("conflict", `${spec.name} is busy (${this.operations.get(spec.id)!.kind}); wait for it or cancel it`);
    const op = { id: randomToken(10), cli: spec.id, kind, ...(method ? { method } : {}), state: "running", started_at: nowIso(), output: "" } as Operation;
    op.done = (async () => {
      try {
        await run(op);
      } catch (error) {
        if (op.state === "running" || op.state === "waiting") Object.assign(op, { state: "failed", message: error instanceof Error ? error.message : String(error) });
      } finally {
        if (op.state === "running" || op.state === "waiting") op.state = op.cancelled ? "cancelled" : "succeeded";
        op.finished_at = nowIso();
        delete op.needs_input;
        this.checks.delete(spec.id);
      }
    })();
    this.operations.set(spec.id, op);
    return this.operationView(spec.id)!;
  }

  /** Runs one step of an operation; the output is kept with the operation. */
  private step(op: Operation, command: string, args: string[], options: { env: Record<string, string>; timeoutMs: number; input?: boolean; onOutput?: () => void }): Promise<{ code: number | null; timedOut: boolean }> {
    return new Promise((resolve) => {
      let child: ChildProcess;
      try {
        child = spawn(command, args, { env: options.env, cwd: tmpdir(), stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
      } catch (error) {
        op.output += `\n${error instanceof Error ? error.message : String(error)}`;
        resolve({ code: null, timedOut: false });
        return;
      }
      op.child = child;
      if (!options.input) child.stdin?.end();
      child.stdin?.on("error", () => undefined);
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, options.timeoutMs);
      timer.unref();
      const take = (chunk: Buffer) => {
        op.output = (op.output + chunk.toString("utf8")).slice(-OUTPUT_KEEP);
        options.onOutput?.();
      };
      child.stdout?.on("data", take);
      child.stderr?.on("data", take);
      child.on("error", (error) => {
        op.output += `\n${error.message}`;
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        op.child = undefined;
        resolve({ code, timedOut });
      });
    });
  }

  private finishStep(op: Operation, spec: CliSpec, what: string, result: { code: number | null; timedOut: boolean }): boolean {
    if (op.cancelled) {
      op.state = "cancelled";
      return false;
    }
    if (result.timedOut) {
      Object.assign(op, { state: "timed_out", message: `${what} took too long and was stopped` });
      return false;
    }
    if (result.code !== 0) {
      Object.assign(op, { state: "failed", message: `${spec.bin}: ${what} failed${result.code === null ? "" : ` (exit ${result.code})`}: ${lastMeaningfulLine(op.output) ?? "no output"}` });
      return false;
    }
    return true;
  }

  install(id: string): CliOperationView {
    const spec = this.spec(id);
    const env = this.env();
    if (which(spec.bin, env.PATH)) throw new CliError("conflict", `${spec.name} is already installed; update it instead`);
    const source = installSource(spec, env);
    if (!source) throw new CliError("unavailable", `${spec.name} installs with ${spec.install.map((s) => (s.manager === "brew" ? "Homebrew" : "npm")).join(" or ")}, and this machine has neither`);
    return this.begin(spec, "install", async (op) => {
      const timeoutMs = this.options.timeouts?.install ?? INSTALL_TIMEOUT_MS;
      const argv = await installArgv(source, env);
      const result = await this.step(op, argv[0]!, argv.slice(1), { env, timeoutMs });
      if (!this.finishStep(op, spec, "install", result)) return;
      await this.verifyInstalled(op, spec);
    });
  }

  update(id: string): CliOperationView {
    const spec = this.spec(id);
    const env = this.env();
    const bin = which(spec.bin, env.PATH);
    if (!bin) throw new CliError("conflict", `${spec.name} is not installed; install it first`);
    let manager: PackageManager = "other";
    try {
      manager = managerOf(realpathSync(bin));
    } catch {
      /* treated as other */
    }
    const brew = spec.install.find((s) => s.manager === "brew");
    const npm = spec.install.find((s) => s.manager === "npm");
    let argv: string[] | undefined;
    if (manager === "brew" && brew?.manager === "brew" && which("brew", env.PATH)) argv = [which("brew", env.PATH)!, "upgrade", ...(brew.cask ? ["--cask"] : []), brew.formula];
    else if (manager === "pnpm" && npm?.manager === "npm" && which("pnpm", env.PATH)) argv = [which("pnpm", env.PATH)!, "add", "-g", `${npm.package}@latest`];
    else if (manager === "npm" && npm?.manager === "npm" && which("npm", env.PATH)) argv = [which("npm", env.PATH)!, "install", "-g", `${npm.package}@latest`];
    if (!argv) throw new CliError("unavailable", `${spec.name} was not installed with ${manager === "other" ? "Homebrew or npm" : `the ${manager} package this catalogue knows`}; update it the way it was installed`);
    return this.begin(spec, "update", async (op) => {
      const npmVersion = argv![1] === "install" ? await npmMajor(env) : 0;
      const full = npmVersion >= 12 && npm?.manager === "npm" ? [...argv!, `--allow-scripts=${npm.package}`] : argv!;
      const result = await this.step(op, full[0]!, full.slice(1), { env, timeoutMs: this.options.timeouts?.install ?? INSTALL_TIMEOUT_MS });
      if (!this.finishStep(op, spec, "update", result)) return;
      await this.verifyInstalled(op, spec);
    });
  }

  private async verifyInstalled(op: Operation, spec: CliSpec): Promise<void> {
    const env = this.env();
    const bin = which(spec.bin, env.PATH);
    const run = bin ? await execTool(bin, ["--version"], { env, timeoutMs: this.options.timeouts?.check ?? CHECK_TIMEOUT_MS, cwd: tmpdir() }) : undefined;
    const version = run ? parseVersion(`${run.stdout}\n${run.stderr}`) : undefined;
    if (!version) {
      Object.assign(op, { state: "failed", message: bin ? `${spec.bin} --version does not answer after the install (npm 12 skips install scripts it was not told to allow)` : `${spec.bin} is still not on PATH after the install` });
      return;
    }
    Object.assign(op, { state: "succeeded", message: `${spec.name} ${version}` });
  }

  /** Signs a CLI in: `browser` starts its own sign-in (link and code in `operation`); `token` keeps `values` in `.env` and checks them. */
  login(id: string, method: "browser" | "token", values?: Record<string, string>): CliOperationView {
    const spec = this.spec(id);
    const env = this.env();
    const bin = which(spec.bin, env.PATH);
    if (!bin) throw new CliError("conflict", `${spec.name} is not installed; install it first`);
    if (method === "token") return this.loginWithToken(spec, bin, values ?? {});
    const browser = spec.browser;
    if (!browser) throw new CliError("unavailable", `${spec.name} cannot be signed in with a browser from elsewhere${spec.token ? "; use a token" : spec.manual ? `; run ${spec.manual} on the machine` : ""}`);
    return this.begin(
      spec,
      "login",
      async (op) => {
        const timeoutMs = this.options.timeouts?.login ?? LOGIN_TIMEOUT_MS;
        const onOutput = () => {
          const prompt = parseBrowserPrompt(browser, op.output);
          if (prompt.url && !op.url) {
            op.url = prompt.url;
            op.state = "waiting";
            if (browser.input) op.needs_input = browser.input.label;
          }
          if (prompt.code && !op.code) op.code = prompt.code;
        };
        let result = await this.step(op, bin, browser.start, { env, timeoutMs, input: Boolean(browser.input), onOutput });
        if (!this.finishStep(op, spec, "sign-in", result)) return;
        if (browser.finish) {
          result = await this.step(op, bin, browser.finish, { env, timeoutMs, onOutput });
          if (!this.finishStep(op, spec, "sign-in", result)) return;
        }
        for (const after of browser.after ?? []) {
          const done = await this.step(op, bin, after, { env, timeoutMs: this.options.timeouts?.step ?? STEP_TIMEOUT_MS });
          if (done.code !== 0) op.output += `\n(${spec.bin} ${after.join(" ")} failed; the sign-in itself worked)`;
        }
        op.state = "running";
        await this.confirmSignedIn(op, spec);
      },
      "browser",
    );
  }

  private loginWithToken(spec: CliSpec, bin: string, values: Record<string, string>): CliOperationView {
    const fields = spec.token;
    if (!fields?.length) throw new CliError("unavailable", `${spec.name} takes no token here${spec.browser ? "; sign in with the browser" : spec.manual ? `; run ${spec.manual} on the machine` : ""}`);
    const wanted = new Set(fields.map((f) => f.env));
    for (const key of Object.keys(values)) if (!wanted.has(key)) throw new CliError("invalid_args", `${spec.name} takes ${[...wanted].join(", ")}, not ${key}`);
    for (const f of fields) {
      const value = values[f.env];
      if (typeof value !== "string" || !value.trim()) throw new CliError("invalid_args", `${f.label} (${f.env}) is missing`);
      if (value.length > 8192 || /[\r\n\0]/.test(value)) throw new CliError("invalid_args", `${f.label} (${f.env}) is not a single line of at most 8192 characters`);
    }
    return this.begin(
      spec,
      "login",
      async (op) => {
        const previous = readEnvFile(this.options.envFile);
        for (const f of fields) upsertEnvVar(this.options.envFile, f.env, values[f.env]!.trim());
        const state = readState(this.options.jobsDir);
        state.credentials = { ...state.credentials, [spec.id]: { env: fields.map((f) => f.env), set_at: nowIso() } };
        writeState(this.options.jobsDir, state);
        const env = this.env();
        const check = await execTool(bin, spec.check.args, { env, timeoutMs: this.options.timeouts?.check ?? CHECK_TIMEOUT_MS, cwd: tmpdir() });
        const out = `${check.stdout}\n${check.stderr}`;
        op.output = out;
        const signedIn = check.timedOut ? undefined : spec.check.signedIn ? spec.check.signedIn(out, check.code) : check.code === 0;
        if (signedIn === false) {
          // Put back what was there: a wrong token must not replace a working one.
          for (const f of fields) {
            if (typeof previous[f.env] === "string") upsertEnvVar(this.options.envFile, f.env, previous[f.env]!);
            else removeEnvVar(this.options.envFile, f.env);
          }
          const after = readState(this.options.jobsDir);
          const hadBefore = fields.every((f) => typeof previous[f.env] === "string");
          if (!hadBefore && after.credentials) delete after.credentials[spec.id];
          writeState(this.options.jobsDir, after);
          Object.assign(op, { state: "failed", message: `${spec.name} did not accept it: ${lastMeaningfulLine(out) ?? "no answer"}` });
          return;
        }
        const identity = signedIn ? (spec.check.identity?.(check.stdout) ?? spec.check.identity?.(out)) : undefined;
        Object.assign(op, { state: "succeeded", message: signedIn ? `signed in${identity ? ` as ${identity}` : ""}` : "kept; the CLI's check did not answer, so it is not confirmed yet" });
      },
      "token",
    );
  }

  private async confirmSignedIn(op: Operation, spec: CliSpec): Promise<void> {
    const env = this.env();
    const bin = which(spec.bin, env.PATH);
    if (!bin) return;
    const check = await execTool(bin, spec.check.args, { env, timeoutMs: this.options.timeouts?.check ?? CHECK_TIMEOUT_MS, cwd: tmpdir() });
    const out = `${check.stdout}\n${check.stderr}`;
    const signedIn = check.timedOut ? undefined : spec.check.signedIn ? spec.check.signedIn(out, check.code) : check.code === 0;
    if (signedIn === false) {
      Object.assign(op, { state: "failed", message: `the sign-in finished, but ${spec.bin} ${spec.check.args.join(" ")} says: ${lastMeaningfulLine(out) ?? "not signed in"}` });
      return;
    }
    const identity = signedIn ? (spec.check.identity?.(check.stdout) ?? spec.check.identity?.(out)) : undefined;
    Object.assign(op, { state: "succeeded", message: `signed in${identity ? ` as ${identity}` : ""}` });
  }

  /** The code a browser sign-in asked for (`needs_input`), typed into the waiting CLI. */
  input(id: string, code: string): CliOperationView {
    const spec = this.spec(id);
    const op = this.operations.get(spec.id);
    if (!op || op.state !== "waiting" || !op.needs_input || !op.child?.stdin?.writable) throw new CliError("conflict", `${spec.name} is not waiting for a code`);
    const value = code.trim();
    if (!value || value.length > 2048 || /[\r\n\0]/.test(value)) throw new CliError("invalid_args", "the code must be one line of at most 2048 characters");
    op.child.stdin.write(`${value}\n`);
    delete op.needs_input;
    op.state = "running";
    return this.operationView(spec.id)!;
  }

  /** Signs the CLI out: the tokens kept for it leave `.env`, and its own sign-out runs when it has one. */
  logout(id: string): CliOperationView {
    const spec = this.spec(id);
    return this.begin(spec, "logout", async (op) => {
      const state = readState(this.options.jobsDir);
      const kept = state.credentials?.[spec.id]?.env ?? [];
      for (const name of kept) if (this.tokenEnv.has(name)) removeEnvVar(this.options.envFile, name);
      if (state.credentials?.[spec.id]) {
        delete state.credentials[spec.id];
        writeState(this.options.jobsDir, state);
      }
      const env = this.env();
      const bin = which(spec.bin, env.PATH);
      if (bin && spec.logout) {
        const result = await this.step(op, bin, spec.logout, { env, timeoutMs: this.options.timeouts?.step ?? STEP_TIMEOUT_MS });
        // "Not logged in" is a fine answer to a sign-out.
        if (result.code !== 0 && !kept.length && !/not (?:logged|signed) in|no (?:accounts|credentials)/i.test(op.output)) {
          this.finishStep(op, spec, "sign-out", result);
          return;
        }
      }
      Object.assign(op, { state: "succeeded", message: kept.length ? `removed ${kept.join(", ")} from .env` : "signed out" });
    });
  }

  cancel(id: string): CliOperationView {
    const spec = this.spec(id);
    const op = this.operations.get(spec.id);
    if (!op || (op.state !== "running" && op.state !== "waiting")) throw new CliError("conflict", `${spec.name} has nothing running`);
    op.cancelled = true;
    op.state = "cancelled";
    if (op.child) killTree(op.child);
    return this.operationView(spec.id)!;
  }

  /** Stops every running operation (the server is shutting down). */
  stopAll(): void {
    for (const op of this.operations.values()) {
      if (op.child) {
        op.cancelled = true;
        killTree(op.child);
      }
    }
  }
}

function installSource(spec: CliSpec, env: Record<string, string>) {
  return spec.install.find((source) => Boolean(which(source.manager, env.PATH)));
}

async function npmMajor(env: Record<string, string>): Promise<number> {
  const npm = which("npm", env.PATH);
  if (!npm) return 0;
  const run = await execTool(npm, ["--version"], { env, timeoutMs: 15_000, cwd: tmpdir() });
  return Number(parseVersion(run.stdout)?.split(".")[0] ?? 0);
}

async function installArgv(source: NonNullable<ReturnType<typeof installSource>>, env: Record<string, string>): Promise<string[]> {
  if (source.manager === "brew") return [which("brew", env.PATH)!, "install", ...(source.cask ? ["--cask"] : []), source.formula];
  // npm 12 skips a package's install scripts unless allowed, and still exits 0: a CLI that fetches its binary then
  // does not run. The flag is new in 12, so older npm does not get it.
  const allow = (await npmMajor(env)) >= 12 ? [`--allow-scripts=${source.package}`] : [];
  return [which("npm", env.PATH)!, "install", "-g", source.package, ...allow];
}

function killTree(child: ChildProcess): void {
  try {
    if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

function lastMeaningfulLine(out: string): string | undefined {
  const all = stripAnsi(out)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /[A-Za-z]{2}/.test(line) && !/^[─━┌└│╭╰═-]+/.test(line));
  const line = all.at(-1);
  return line ? (line.length > 300 ? `${line.slice(0, 300)}…` : line) : undefined;
}
