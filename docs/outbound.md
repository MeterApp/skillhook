# Outbound requests

Every connection skillhook makes on its own or for a person, and what each may send. Outbound requests are opt-in and
enumerated: a new one is added here in the same pull request.

## Updates

By default the CLI phones home at most once an hour, and only for updates (`src/update.ts`: the registry's `latest` dist-tag, cached 1 h, from a detached process so no command waits, never in CI or when `SKILLHOOK_NO_UPDATE_CHECK` / `update_check: false` say so); with `auto_update` (the default) that process also installs a newer version of skillhook itself, from the same registry, with the package manager that installed it, and nothing else.

## The Skillhook Cloud link

Another outbound connection is the Skillhook Cloud link (`src/cloud/link.ts`), and only after `skillhook cloud connect` wrote `cloud.enabled` and `SKILLHOOK_CLOUD_TOKEN`: it talks to `cloud.url` over HTTPS only, sends only what `docs/cloud.md` lists (redacted, scrubbed of private `.env` values), obeys `cloud.mode` and the local allow/deny lists (which the cloud cannot change), and stops on `cloud.enabled: false`, `SKILLHOOK_NO_CLOUD=1` or `cloud disconnect`. Never enable it by default, from `init` or from a job.

## Cloud commands a person runs

Besides the link, the person-invoked cloud commands send one request each, only when run, only to the machine's cloud URL (`cloud.url` or `SKILLHOOK_CLOUD_URL`, HTTPS only): `cloud connect` / `disconnect` (pairing, revocation), `cloud report` and the MCP tool `cloud_report_issue` (`src/cloud/report.ts`: the person's text plus the diagnostics `docs/cloud.md` lists, scrubbed like the link's uploads, with the machine token), and `cloud login|overview|machines|jobs|job|tools|<tool>|secret`, `feedback …`, `review` / `reviews` and the tools of `skillhook mcp --cloud` (`src/cloud/api.ts`, `tools.ts`, `bridge.ts`, `remote-secret.ts`: requests with the person's organisation API key `SKILLHOOK_CLOUD_API_KEY`, never with the machine token, only to the cloud the key was checked against at login (`SKILLHOOK_CLOUD_API_URL`), each one a command the person ran or a tool their agent called; `cloud login` without `--key`, and `skillhook_cloud_setup` without a working key, sign in with the browser instead (`src/cloud/login.ts`): `POST /api/auth/device/code` with this computer's name, then `POST /api/auth/device/token` with the device code every few seconds until a person approves it on the cloud, ten minutes at most, and the page opened with the system's opener (argv, no shell; not over SSH or without a display), the key it gets kept like a pasted one; `skillhook pricing`, `cloud upgrade` without a key, and the tools `get_pricing` / `create_checkout_link` that `skillhook mcp --cloud` offers before a sign-in send one request each with no credential at all to the public routes (`GET /api/v1/pricing`, `POST /api/v1/billing/checkout`; `src/cloud/pricing.ts`), to the key's cloud or else the machine's; `skillhook mcp --cloud` also reads the catalogue once when it starts; skillhook's own tools do not move them for an agent: the local MCP refuses `cloud.*` settings and `SKILLHOOK_CLOUD_*` secrets, and no skill's `secret_env` may name skillhook's own credentials; an agent that runs commands acts with the person's rights all the same); the last two groups refuse under `SKILLHOOK_NO_CLOUD=1`.

## Account usage

Reading an account's identity and usage (`skillhook accounts usage`, `GET /accounts?usage=1`, MCP `list_accounts {usage}`, and `serve` every `account_policy.usage_poll_minutes`, off by default; `src/account-probe.ts`) starts the account's own `claude` / `codex`, which asks its provider with that account's login as before any run; skillhook itself sends nothing and never reads a token.

## Error reports

The daemon may also report unexpected internal errors to the operator’s own Sentry project, only when `SKILLHOOK_SENTRY_DSN` explicitly opts in; `SKILLHOOK_SENTRY_ENVIRONMENT` defaults to production and `SKILLHOOK_NO_SENTRY=1` stops it (live `.env` reread). It sends only static operation names, error types, own-module relative frames, version and environment; never raw error messages, causes, payloads, prompts, headers, cwd, hostname, arbitrary fields, traces or ordinary job failures. `skillhook sentry test` requests a fixed daemon diagnostic with an explicit admin token even on loopback, once per minute; status is read-only. Sentry credentials are skillhook-owned and may not reach runners or be set via cloud control or local MCP. The transport uses built-in Node APIs, not another runtime dependency; authoritative envelope and rate-limit references and operator verification are in `docs/operations.md`.

## Cloning a linked project

`skillhook link <remote>` (`src/project-clone.ts`) runs one `git clone` of the remote the person named, only when they run it; a target that is a path never becomes a request, and the server itself never clones (it only fetches `origin/main` of checkouts listed in `project_refresh`).

## Installing CLIs

Installing, updating and signing in a CLI of the catalogue (`skillhook clis`, the cloud's `cli.*`; `src/cli-manager.ts`) runs Homebrew, npm or the CLI itself, which reach their own registries and providers, only when a person asked for it; `clis.get --refresh` asks Homebrew or npm for the newest version of each installed CLI.

## The rule

Do not add other outbound requests the user did not ask for, and never install anything automatically but skillhook's own update.
