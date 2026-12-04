// The cloud commands for the machine's CLIs (docs/clis.md): `clis.get` reads the catalogue's state, `cli.install`,
// `cli.update`, `cli.login`, `cli.login.input`, `cli.logout` and `cli.cancel` start or steer an operation of the
// `CliManager` and answer at once with it; `clis.get` reports how it goes. The cloud only names a catalogue entry. A
// token or a code arrives sealed to this machine's key and is opened here; what goes back is masked (emails) and, like
// every result, scrubbed of `.env` values, so a token kept there never leaves.
import { CliError, type CliManager, type CliOperationView, type CliView } from "../cli-manager.js";
import type { Secrets } from "../env.js";
import { CommandError, type CommandHandler } from "./commands.js";
import { CLOUD_PRIVATE_KEY_ENV } from "./config.js";
import type { CommandType } from "./protocol.js";
import { maskEmails } from "./redact.js";
import { openSealed, SealError } from "./seal.js";

type Sealed = { ciphertext: string; nonce: string; ephemeral_public_key: string };

function mask(text: string | null | undefined): string | null {
  return typeof text === "string" ? maskEmails(text) : null;
}

export function operationForUpload(op: CliOperationView | null): CliOperationView | null {
  if (!op) return null;
  return { ...op, ...(op.message ? { message: maskEmails(op.message) } : {}), ...(op.output_tail ? { output_tail: maskEmails(op.output_tail) } : {}) };
}

/** A CLI as the cloud may see it: no path, emails masked. */
export function cliViewForUpload(view: CliView): CliView {
  return { ...view, identity: mask(view.identity), detail: mask(view.detail), operation: operationForUpload(view.operation) };
}

function guard<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof CliError) throw new CommandError(error.code, error.message);
    throw error;
  }
}

async function guardAsync<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof CliError) throw new CommandError(error.code, error.message);
    throw error;
  }
}

function open(sealed: Sealed, fileSecrets: () => Secrets): string {
  const privateKey = fileSecrets()[CLOUD_PRIVATE_KEY_ENV];
  if (!privateKey) throw new CommandError("unavailable", `this machine has no ${CLOUD_PRIVATE_KEY_ENV} (pair it again to create one)`);
  try {
    return openSealed(sealed, privateKey);
  } catch (error) {
    if (error instanceof SealError) throw new CommandError("invalid_args", error.message);
    throw error;
  }
}

export function createCliHandlers(clis: CliManager, fileSecrets: () => Secrets): Partial<Record<CommandType, CommandHandler>> {
  const started = (cli: string, operation: CliOperationView) => ({ result: { cli, operation: operationForUpload(operation) } });
  return {
    "clis.get": async (args: { cli?: string; refresh?: boolean }) => {
      const report = await guardAsync(() => clis.report({ refresh: args.refresh, only: args.cli }));
      return { result: { ...report, clis: report.clis.map(cliViewForUpload) } };
    },
    "cli.install": (args: { cli: string }) => started(args.cli, guard(() => clis.install(args.cli))),
    "cli.update": (args: { cli: string }) => started(args.cli, guard(() => clis.update(args.cli))),
    "cli.login": (args: { cli: string; method: "browser" | "token"; sealed?: Sealed }) => {
      if (args.method === "browser") return started(args.cli, guard(() => clis.login(args.cli, "browser")));
      if (!args.sealed) throw new CommandError("invalid_args", "a token sign-in needs the token, sealed to this machine");
      let values: unknown;
      try {
        values = JSON.parse(open(args.sealed, fileSecrets));
      } catch (error) {
        if (error instanceof CommandError) throw error;
        throw new CommandError("invalid_args", "the sealed value is not a JSON object of token fields");
      }
      if (!values || typeof values !== "object" || Array.isArray(values) || Object.values(values).some((v) => typeof v !== "string")) throw new CommandError("invalid_args", "the sealed value is not a JSON object of token fields");
      return started(args.cli, guard(() => clis.login(args.cli, "token", values as Record<string, string>)));
    },
    "cli.login.input": (args: { cli: string; sealed: Sealed }) => started(args.cli, guard(() => clis.input(args.cli, open(args.sealed, fileSecrets)))),
    "cli.logout": (args: { cli: string }) => started(args.cli, guard(() => clis.logout(args.cli))),
    "cli.cancel": (args: { cli: string }) => started(args.cli, guard(() => clis.cancel(args.cli))),
  } as Partial<Record<CommandType, CommandHandler>>;
}
