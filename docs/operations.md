# Operations

Running skillhook day to day: the home directory, the server and its background service, logs, jobs and retention, configuration, `doctor`, and troubleshooting.

Related: [exposure.md](exposure.md) (public URL), [security.md](security.md) (secrets and limits), [api.md](api.md) (job record fields).

## Home directory

`~/.skillhook` by default; `SKILLHOOK_HOME=<path>` or `--dir <path>` (accepted by every command) selects another one. `skillhook init` creates it.

```text
~/.skillhook/
├── skillhook.json          server configuration (JSON Schema: schema/skillhook.schema.json in the package)
├── .env                    secrets, mode 600: SKILLHOOK_ADMIN_TOKEN, SKILLHOOK_SECRET_<NAME>, provider secrets, API keys, SKILLHOOK_CLOUD_* (docs/cloud.md)
├── server.json             present while a server runs: pid, host, port, started_at, version, public_url
├── update-check.json       what npm said at the last update check (checked_at, latest, current) and the last install skillhook ran (last_install)
├── skills/
│   └── <name>/SKILL.md     one directory per skill, plus any files the skill needs
├── repos/
│   └── <owner>/<repo>/     repositories `skillhook link <remote>` cloned (see projects.md)
├── cloud-skills/           skills Skillhook Cloud assigns to this machine (cloud.managed_skills, docs/cloud.md): <name>/<sha256>/<name>/SKILL.md per version kept, .state.json says which is current
├── jobs/
│   ├── .deliveries.json    delivery-id index for replay protection (also the slots the scheduler fired)
│   ├── .delivery-log/      every webhook received (deliveries.jsonl) and the bodies of refused ones (bodies/), see Delivery log
│   ├── .schedules.json     per schedule: last slot handled, last job and its status
│   ├── .cloud/             the Skillhook Cloud link's spool: outbox.jsonl + state.json (events not yet acknowledged), commands.json, ingress.json
│   ├── .removed-skills/    skills removed from the Skillhook Cloud dashboard (skill.delete), kept for restoring
│   └── <job id>/           one directory per job (see Jobs)
└── logs/
    ├── service.log         server output when run by launchd / systemd
    └── update.log          the package manager's output from the last background update
```

`init` flags: `--runner claude|codex` (default runner), `--model M` (default model), `--port N`, `--force` (rewrite `skillhook.json`). It generates `SKILLHOOK_ADMIN_TOKEN` and `SKILLHOOK_SECRET_HELLO` when missing and copies the `hello` example skill. Running it again is safe: existing files are kept unless `--force`.

## Running the server

```bash
skillhook serve [--port N] [--host H] [--pretty] [--log-level debug|info|warn|error]
```

On start the server logs invalid skills, warns about skills with `auth: none` or a missing secret (`deliveries will get 503`; schedule-only skills are exempt) and about a missing admin token, marks jobs left `running` by a previous process as `interrupted`, re-queues jobs that were still `queued`, starts the scheduler (one `schedule registered` line per `schedule:` with its next due time; afterwards `schedule fired` and `schedule slots skipped` lines, see [schedules.md](schedules.md)), listens, writes `server.json`, and logs `skillhook listening` plus one `webhook url` line per skill when `public_url` is set. Once a day it also logs `update available` when npm has a newer skillhook (see [Upgrading](#upgrading-and-removing)).

Logs go to stderr as one JSON object per line (`{"ts":…,"level":…,"msg":…}`) unless stdin is a TTY or `--pretty` is given. `SIGINT`, `SIGTERM` and `SIGHUP` (closing the terminal a server was started in) stop accepting requests, SIGTERM running jobs (they end as `interrupted`; SIGKILL follows after 10 s), send Skillhook Cloud a last `link.stopped` with the signal as its `reason`, and remove `server.json`.

Other commands find the running server through `server.json` and `GET /health`. `skillhook send`, `skillhook jobs cancel` and the MCP tools `run_skill` (server mode) and `cancel_job` need it; `skillhook run` does not.

### Sentry daemon error reporting

Sentry reporting is **off by default**. To opt in for this machine, put your own Sentry project's DSN in `<home>/.env` (mode 600), rather than a CLI argument or a repository:

```text
SKILLHOOK_SENTRY_DSN=https://<public-key>@<ingest-host>/<project-id>
SKILLHOOK_SENTRY_ENVIRONMENT=production
```

The environment label defaults to `production`. `SKILLHOOK_NO_SENTRY=1` is the kill switch. The instrumented daemon re-reads these values live, so changing its `.env` needs no restart. A daemon installed before Sentry support needs an upgrade and restart first. Removing the DSN also disables reporting. These are skillhook's own credentials: runners, the cloud control API and local MCP tools cannot receive or set them.

Only unexpected daemon errors are reported. Events contain static operation names, error types, module-relative frames from skillhook itself, package version and environment. They omit raw error messages, nested causes, webhook payloads, prompts, headers, secrets, arbitrary diagnostic fields, absolute working directories, hostnames, tracing and normal job failures. No Sentry SDK dependency is added; the built-in HTTPS transport follows Sentry's [envelope protocol](https://develop.sentry.dev/sdk/foundations/envelopes/) and [rate limiting protocol](https://develop.sentry.dev/sdk/foundations/transport/rate-limiting/).

Verify the running daemon:

```bash
skillhook sentry status
skillhook sentry test --json
```

`status` shows `{enabled, configured, pending, rate_limited, last_error}` without exposing the DSN. Disabled status is informational and exits 0. `test` sends the fixed `Sentry daemon verification` error through the actual daemon; it never sends an event from the CLI as a fallback. The daemon must be running, and an explicitly configured `SKILLHOOK_ADMIN_TOKEN` is required even over loopback (`skillhook secret generate admin` if missing). The test accepts no event data and is limited to once per minute. It exits non-zero when reporting is disabled, unavailable or delivery fails.

A successful response is `{enabled: true, event_id: "…", delivered: true}`. That means Sentry accepted the envelope. Search that exact event ID in your Sentry project and confirm the resulting issue to verify ingestion independently. A request sent, or a locally generated event ID alone, does not establish delivery.

In a container, the image's entrypoint runs `skillhook serve --host 0.0.0.0` and Docker's restart policy is the supervisor: see [docker.md](docker.md).

### As a background service

```bash
skillhook service install
```

macOS, a launchd LaunchAgent:

- File: `~/Library/LaunchAgents/co.meterapp.skillhook.plist`.
- `ProgramArguments`: `<node> <install>/dist/cli.js serve --dir <home>`. `<node>` is the Node binary that ran the install; a Homebrew `Cellar/node/<version>/bin/node` path is replaced by the stable `/opt/homebrew/bin/node` (or `/usr/local/bin/node`) symlink when it resolves to the same binary, so `brew upgrade node` does not strand the service.
- `EnvironmentVariables`: `PATH` (the installing shell's `PATH` plus the standard tool directories), `HOME`, `SKILLHOOK_HOME`, `LANG=en_US.UTF-8`.
- `RunAtLoad` and `KeepAlive` (restart on exit), `ThrottleInterval` 5 s, `WorkingDirectory` `<home>`, stdout and stderr appended to `<home>/logs/service.log`.
- Install runs `launchctl bootout gui/<uid>/co.meterapp.skillhook` (failure ignored), waits for the old instance to disappear, `launchctl bootstrap gui/<uid> <plist>` (retried up to five times), then `launchctl kickstart -k`.

Linux, a systemd user unit:

- File: `~/.config/systemd/user/co.meterapp.skillhook.service` (`$XDG_CONFIG_HOME` respected).
- `ExecStart=<node> <install>/dist/cli.js serve --dir <home>`, `Restart=always`, `RestartSec=5`, the same environment, output appended to `service.log`.
- Install runs `systemctl --user daemon-reload` and `systemctl --user enable --now co.meterapp.skillhook`. Run `loginctl enable-linger $USER` once so the unit starts at boot without an interactive login.

Windows, a background process of your user (no administrator rights):

- The sign-in command `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, value `skillhook`, runs `skillhook service start`. A window can flash at sign-in.
- That starts a supervisor without a window. It runs `serve --dir <home>` and starts it again 5 s after it exits, or later (up to 60 s) when it keeps failing. Output is appended to `service.log`.
- `%LOCALAPPDATA%\skillhook\service.json` names the home it serves.
- While a `skillhook serve` you started by hand serves the same home, the service waits and takes over when that one stops.
- It runs only while you are signed in, and not while the computer sleeps. `PATH` is the one of your Windows session, not one fixed at install.

Requirements and caveats:

- A user has one skillhook service. When the installed one serves another home, `install`, `restart` and `uninstall` (and the MCP `service` tool) change nothing, exit 1 and name that home; `skillhook service status` shows it as `home`. `skillhook service install --force` replaces it. Run a second home with `skillhook serve --dir <home>` on its own port.
- The service points at the compiled `dist/cli.js` of the installation that ran `service install`. An npm install ships it; a git checkout needs `npm run build` first, otherwise install fails with `Compiled CLI not found`.
- Re-run `skillhook service install` after moving or reinstalling skillhook, switching Node installations, or changing `SKILLHOOK_HOME` (add `--force` then: the installed service still names the old home). Run `skillhook service restart` after editing `skillhook.json`; skills and secrets reload without a restart.
- The service runs as your user, with your Claude and Codex logins. `claude login` / `codex login` must have been done by that same user.

```bash
skillhook service status       # platform, installed, running (pid), plist/unit path, log path; exit 1 when not installed
```

```bash
skillhook service restart
```

```bash
skillhook service logs --lines 200 --follow
```

```bash
skillhook service uninstall
```

## Logs

| What | Where |
|---|---|
| Server log, service | `<home>/logs/service.log`; `skillhook service logs [--lines N] [-f]` |
| Server log, foreground | stderr |
| Agent output per job | `<home>/jobs/<id>/stdout.log` and `stderr.log`; `skillhook jobs logs <id> [--stderr] [-f]` |
| Unexpected CLI errors with stack traces | run with `SKILLHOOK_DEBUG=1` |

Log lines carry skill names, job ids, client IPs, delivery ids, statuses, durations, cost and error messages; never secret values or payload bodies. `log_level` in `skillhook.json` (or `serve --log-level`) controls verbosity. skillhook does not rotate `service.log`; use `newsyslog`, `logrotate`, or truncate it.

## Jobs

Lifecycle: `queued` → `running` → one of `succeeded`, `failed`, `timed_out`, `cancelled`, `interrupted`. A job is written to disk before it is queued, so a crash loses at most the processes that were running; those become `interrupted` at the next start and queued ones run.

| File in `jobs/<id>/` | Content |
|---|---|
| `job.json` | The job record ([fields](api.md#job-record)) including the exact `command` argv. Rewritten atomically at every state change. |
| `payload.json` | The parsed payload, pretty-printed (the raw text for non-JSON bodies). |
| `event.json` | Everything known about the delivery: method, path, query, redacted headers, source IP, content type and length, body kind, delivery id, payload. |
| `prompt.md` | The exact prompt sent to the runner (not written by `--dry-run`). |
| `stdout.log`, `stderr.log` | Raw runner output (`stream-json` / JSONL for the agent runners). |
| `result.md` | The final agent message, complete. |
| `response.json` | The outcome the agent reported (`{outcome, summary, links, data}`), written by the agent, or by skillhook from a structured answer. See [skills.md](skills.md#reporting-the-outcome). |
| `response.schema.json` | The JSON Schema handed to the runner for `response: { mode: structured }`. |
| `last-message.md` | Codex only, written by `codex exec -o`. |
| `body.bin` | The raw request body when it was binary. |
| `skill/<name>/SKILL.md` | Ad-hoc runs only (`skillhook run --file`, `POST /skills/test`, MCP `test_skill`): the document that was run, kept with the job. |
| `progress.jsonl`, `progress.json` | What the agent reported through the job API: the timeline (progress, notes, questions, answers, outcome) and the current state. See [skills.md](skills.md#reporting-progress-and-asking-a-person). |
| `question.json`, `answer.json` | The question the agent asked a person, and the answer (`skillhook jobs answer`, `POST /jobs/<id>/answer`, MCP `answer_job`). |

All files are mode 600. Job ids are `YYYYMMDDTHHMMSSZ-<6 random chars>` (UTC), so `ls jobs/` sorts chronologically.

Installed servers use up to two dedicated workers for webhook verification, parsing, filters and fingerprints.
They receive the individual verification secret and no process environment. At most 64 requests can wait.
The pool budgets 64 MiB of request bodies, allowing a larger configured body alone. A full pool or a five-second
worker deadline returns a retryable 503. The server rechecks the policy and secret before committing a job.
Deduplication and enqueueing remain together on the server thread. Source runs under tsx use the same logic inline.

Retention: the daemon coalesces cleanup after admission. It tracks active resume parents from startup so a webhook
does not read every retained job. The store deletes the oldest finished jobs beyond `jobs.max_jobs` (1000); `skillhook jobs prune [--keep N]` does the same on demand. Running and queued jobs, unanswered questions, and unresolved `needs_human` jobs are never pruned. These protected jobs may keep the directory above the limit. Answered parents of queued or running resumes remain protected until those resumes finish; other answered jobs become eligible for pruning again. Delivery ids expire after `jobs.dedupe_window_seconds` (86400). On a machine paired with [Skillhook Cloud](https://skillhook.dev/?ref=skillhook-docs) every job and delivery record has already gone to the cloud, where it outlives this machine's retention (webhook bodies for as long as the organisation's plan keeps them, https://skillhook.dev/pricing?ref=skillhook-docs; the history and its replay: https://skillhook.dev/docs/deliveries?ref=skillhook-docs).

```bash
skillhook jobs list [--skill NAME] [--status queued|running|succeeded|failed|timed_out|cancelled|interrupted] [--limit N]
```

```bash
skillhook jobs show <id> [--result] [--prompt] [--stdout] [--stderr]
```

```bash
skillhook jobs logs <id> [--follow] [--stderr]
```

```bash
skillhook jobs answer <id> "<answer>" [--option X] [--by NAME] [--no-resume] [--wait S]   # answer a job that asked, or ended needs_human
skillhook jobs close <id> [--reason TEXT] [--by NAME]   # stop a finished job waiting without answering it (stale question, finding cleared by itself)
```

```bash
skillhook jobs cancel <id>           # via the running server's admin API
```

```bash
skillhook jobs replay <id> [--skip-filters] [--runner R] [--model M] [--effort E] [--wait S]   # the same request again, as a new job
```

```bash
skillhook jobs resume <id> [--exec]  # prints (or runs) `cd <cwd> && claude --resume <session>` / `codex resume <thread>`
```

```bash
skillhook jobs path <id>
```

```bash
skillhook jobs prune [--keep N]
```

`jobs cancel` needs the server that owns the job; a job started by `skillhook run` belongs to that CLI process (stop it with Ctrl-C).

`jobs list` also takes `--outcome completed|partial|needs_human|nothing_to_do|failed|unknown` (whether the task was done, as the agent reported), `--waiting` (only jobs waiting for a person: an open question, or outcome `needs_human` not yet answered or resumed), `--trigger webhook|api|cli|mcp|schedule|replay|test|resume`, `--since <ISO-8601>` and `--after <id>` (the `next_after` printed under a full page). `jobs show <id>` prints the agent's progress timeline, its pending question and the answer; `--response` prints the reported `response.json`.

`jobs answer` goes through the running server when there is one (a live answer reaches the waiting agent; otherwise a new job with `trigger: resume` continues the session there) and otherwise runs the resume job in the CLI process, like `skillhook run`.

### Delivery log

Jobs only exist for deliveries that were accepted. Everything else the server answered on `/hooks/<skill>` (a wrong secret, an unknown skill, a `when` filter that did not match, a duplicate, an oversized body, a rate limit) used to be a log line; now every request is a record in `jobs/.delivery-log/deliveries.jsonl` with its outcome (`accepted`, `duplicate`, `in_flight`, `skipped`, `rejected`, `challenge`, `error`), the HTTP status and error code the sender got, the reason, the redacted headers, the client IP and, for accepted deliveries, the job id. Refused deliveries (`rejected`, `skipped`, `error`) keep their body in `jobs/.delivery-log/bodies/<id>.bin` so you can see what arrived and replay it later (`deliveries.store_bodies: false` turns that off; `deliveries.body_max_bytes`, 64 KiB, caps it). The log keeps the newest `deliveries.max` (2000) records; older ones and their bodies are dropped. All files are mode 600.

```bash
skillhook deliveries list [--skill NAME] [--outcome accepted|duplicate|in_flight|skipped|rejected|challenge|error] [--since ISO] [--after ID] [--limit N]
```

```bash
skillhook deliveries show <id> [--body]
```

```bash
skillhook deliveries replay <id> [--force] [--skip-filters] [--runner R] [--model M] [--effort E] [--wait S]
```

When a sender reports failures, `skillhook deliveries list --outcome rejected` shows what arrived and why it was refused; `--json` gives the records, `GET /deliveries` the same over the admin API ([api.md](api.md#get-deliveries)), and the MCP tools `list_deliveries` / `get_delivery` the same to an agent. The running server also publishes each record as a `delivery.received` event.

Once the cause is fixed (a secret pasted, a filter corrected, a skill installed), `deliveries replay <id>` runs the recorded request again through the skill as it is now: a new job with `trigger: replay` and `replay_of`, the original payload, headers and query, no signature check (`--force` for a delivery that was rejected, since its body was never verified), `when` filters applied unless `--skip-filters`, folded into an identical queued/running job when in-flight deduplication is enabled. Runner overrides and force do not bypass that check. Once that job finishes, another replay may run; this is not a side-effect receipt. `jobs replay <id>` does the same for any earlier job. Both go through the running server when there is one (`POST /deliveries/<id>/replay`, `POST /jobs/<id>/replay`; MCP `replay_delivery`, `replay_job`) and run in the CLI process otherwise. The agent is told it is replaying, so a well-written skill checks what earlier runs already did before repeating side effects. On a machine paired with [Skillhook Cloud](https://skillhook.dev/?ref=skillhook-docs) the records go to the cloud as they are written (`cloud.upload_payloads` decides whether the bodies do), where the deliveries of every machine are kept on record together and replayed from the dashboard, the cloud's API, its MCP server or `skillhook cloud replay_delivery <id>`, on the machine they arrived at, on another machine or through another skill: https://skillhook.dev/docs/deliveries?ref=skillhook-docs.

## Configuration

`skillhook.json` is validated strictly: unknown keys and wrong types are errors, and `config set` refuses to write an invalid file. `skillhook config show` prints the effective configuration with defaults applied; `config get <dotted.key>`; `config set <dotted.key> <value>` (values that look like JSON, such as `4`, `true`, `["a","b"]`, `{"k":1}`, are parsed, everything else is a string); `config unset <dotted.key>`; `config path`. Restart the server after changing it, except for `projects`, which the server re-reads on its own.

| Key | Default | Meaning |
|---|---|---|
| `$schema` | set by `init` | JSON Schema URL for editor validation. |
| `port` | `8787` | Listen port. |
| `host` | `"127.0.0.1"` | Bind address. Keep it on loopback and let a tunnel expose it. |
| `public_url` | unset | Public base URL, set by `expose`; informational. |
| `trust_proxy` | `true` | Use forwarded client addresses from loopback proxies. |
| `defaults.runner` | `"claude"` | Runner for skills that do not set one (`claude`, `codex`, `shell`). |
| `defaults.model` | unset | Model for skills that do not set one. |
| `defaults.effort` | unset | Effort for skills that do not set one. |
| `defaults.timeout_seconds` | `900` | Timeout for skills that do not set one. |
| `defaults.cwd` | unset | Working directory for skills that do not set one (else the skill directory). |
| `concurrency` | `2` | Maximum jobs running at once across all skills, apart from three short lanes. See [host capacity](#host-capacity). |
| `concurrency_mode` | `"adaptive"` | While serving, reduce new job starts when the host is busy. Use `"fixed"` for a constant limit. See [host capacity](#host-capacity). |
| `resource_tracing` | `"processes"` | Sample each job on macOS and Linux. Use `"directory"` to measure disk changes too or `"off"` to disable for new jobs. Set locally. |
| `resource_worktrees` | unset | Optional map from a short, public label to a local directory containing worktrees. Requires directory tracing. |
| `max_body_bytes` | `26214400` | Request body limit (25 MiB, GitHub's largest webhook; 1 MiB before 0.20.0, which refused large GitHub and Sentry events). |
| `max_wait_seconds` | `120` | Upper bound for `?wait=`. |
| `rate_limit.requests_per_minute` | `120` | Per client IP. |
| `rate_limit.auth_failures_per_minute` | `10` | Per client IP. |
| `runners.claude.command` | `"claude"` | Executable, or an array whose head is the executable (`["node", "/path/cli.js"]`). Use an absolute path for services. |
| `runners.claude.permission_mode` | `"bypassPermissions"` | Default `--permission-mode`. |
| `runners.claude.args` | `[]` | Extra argv for every Claude run. |
| `runners.claude.auth` | `"auto"` | Which credential Claude Code runs and readiness checks use. `auto`: whatever the environment holds (an `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or `CLAUDE_CODE_OAUTH_TOKEN` wins over the login, as Claude Code decides). `login`: those variables are removed, so the subscription login in `CLAUDE_CONFIG_DIR` / `~/.claude` is used and readiness reflects it. `api_key`: the key is used (kept even for a skill's own `claude.config_dir`) and the runner is ready only when one is set. Named accounts bring their own credential and ignore it. See [runners.md](runners.md#choosing-the-credential). |
| `runners.codex.command` | `"codex"` | Executable or array. |
| `runners.codex.sandbox` | `"workspace-write"` | Default `-s`. |
| `runners.codex.network_access` | `true` | Allow network in the `workspace-write` sandbox. |
| `runners.codex.git_write` | `true` | Let the `workspace-write` sandbox write the git metadata of the working directory and `add_dirs` (fetch, commit, worktrees). |
| `runners.codex.approval_policy` | `"never"` | `-c approval_policy=…`. |
| `runners.codex.args` | `[]` | Extra argv for every Codex run. |
| `jobs.max_jobs` | `1000` | Retention. |
| `jobs.dedupe_window_seconds` | `86400` | Replay window. |
| `jobs.dedupe_in_flight` | `true` | Fold a delivery identical to a queued or running job of the same skill into that job; skills override with `dedupe.in_flight`. |
| `jobs.inline_payload_max_bytes` | `200000` | Payload size inlined in prompts. |
| `defaults.fallback` | none | `{ "runners": ["codex"], "on": ["not_ready"] }`: fallback runners for every skill that sets no `fallback:` of its own and names no `task:` the machine defines; add `near_limit` to `on` to move jobs to the next runner before the run when every account is close to a usage limit ([runners.md](runners.md#fallback-and-retry)). |
| `tasks.<name>` | none | `{ "runners": ["codex", "claude"], "on": […] }`: the runners a kind of work prefers, in order, for skills that say `task: <name>`. The first runs the job (entries may be `{ "runner", "model", "effort", "account" }`); the next take over as a fallback would, by default whenever `defaults.fallback.on` says plus `near_limit` ([accounts.md](accounts.md#which-runner-for-which-work)). |
| `accounts.<name>` | `{}` | A Claude Code or Codex login skills run as: `{ "runner": "claude"\|"codex", "kind": "login"\|"token"\|"api_key", "dir", "share_from", "secret_env", "label", "disabled" }`. Managed with `skillhook accounts`; see [accounts.md](accounts.md). |
| `defaults.accounts.claude` / `.codex` | unset | The account, or pool of accounts, a runner uses when a skill names none (`skillhook accounts default …`). |
| `account_policy.strategy` | `"balanced"` | How a pool picks among its accounts with usage left. `balanced`: the one running the fewest jobs, then the least used (in 25-point bands), then the one picked longest ago, which makes it a round robin. `ordered`: the first one, in the order listed ([accounts.md](accounts.md#how-a-pool-picks)). |
| `account_policy.usage_avoid_percent` | `90` | A usage window at or above this puts the account behind every account with more left, so a run does not start on an account about to hit its limit (`100`: only an actual limit does). |
| `account_policy.failover` | `true` | Run the job again as the pool's next account when it failed with `auth`, `billing` or `usage_limit` before the agent produced anything. |
| `account_policy.limited_cooldown_minutes` | `60` | How long a limited account is skipped when the CLI did not say when its limit resets. |
| `account_policy.billing_recheck_mode` | `"adaptive"` | Recheck lapsed subscriptions based on eligible work and available accounts. Idle pools wait at least 60 minutes. With one usable account, check within 5 minutes. With none, dispatch can trigger a check once per minute per account. Use `"fixed"` for a constant interval. |
| `account_policy.billing_recheck_minutes` | `15` | Normal interval in minutes. Check lapsed Claude subscriptions with a short, tool-free model request and restore them on success. Set to 0 to disable these checks. See [subscription recovery](accounts.md#subscription-recovery). |
| `account_policy.usage_poll_minutes` | `0` | While `serve` runs, read every account's usage windows this often through its own CLI (0: only on `skillhook accounts usage`). |
| `account_policy.usage_warn_percent` | `85` | A usage window at or above this needs attention. |
| `account_policy.notify` | `"none"` | `desktop`: `serve` shows a desktop notification when an account stops working, hits a limit or recovers. |
| `health.readiness_cache_seconds` | `60` | How long a runner's readiness (installed, logged in) is trusted before a job re-checks it. |
| `health.cache_seconds` | `60` | How long the running server reuses a health report (`GET /health/checks`, `skillhook health`, MCP `get_health`) before probing again; `refresh` bypasses it. |
| `health.probe_timeout_seconds` | `20` | How long one slow probe may take (`claude mcp list` connects to every server; `codex doctor`). |
| `deliveries.max` | `2000` | Records kept in the delivery log (`jobs/.delivery-log`). |
| `deliveries.store_bodies` | `true` | Keep the body of refused deliveries (rejected, filtered) for inspection and replay. |
| `deliveries.body_max_bytes` | `65536` | How much of such a body is kept. |
| `env_passthrough` | `[]` | Extra env var names copied into every run. |
| `projects` | `[]` | Linked repositories (absolute paths, `~` allowed; a directory holding `skillhook.yaml`, or the file itself). Written by `skillhook link` / `unlink`; re-read without a restart. See [projects.md](projects.md). |
| `project_refresh` | `[]` | Local opt-in list of linked checkout roots that fetch and fast-forward `origin/main` before a job runs. See [projects.md](projects.md#fetch-main-before-a-project-job-runs). |
| `cloud.public_env` | `[]` | Locally declared public `.env` variable names excluded from upload value scrubbing; credentials are refused and the cloud cannot change this policy. [cloud.md](cloud.md#public-environment-configuration). |
| `cloud.scrub_env_files` | `[]` | More dotenv files (a shell profile's `~/.env`, an operations file) whose values are scrubbed from every upload like `.env`'s. [cloud.md](cloud.md) |
| `cloud.research` | `false` | Automatically fetch numeric research pointers before Claude and Codex runs with a paired, signed-in machine. See [research before a run](cloud.md#research-before-a-run). |
| `cloud.*` | `enabled: false`, `mode: observe`, … | The opt-in link to Skillhook Cloud, written by `skillhook cloud connect`: [cloud.md](cloud.md). Nothing leaves the machine while `cloud.enabled` is false. |
| `log_level` | `"info"` | `debug`, `info`, `warn`, `error`. |
| `update_check` | `true` | Hourly background check of the npm registry for a newer skillhook (`SKILLHOOK_NO_UPDATE_CHECK=1` and `CI` disable it as well, and with it `auto_update`). |
| `auto_update` | `true` | Install a newer skillhook in the background with the package manager that installed it; the service restarts itself onto it once no job is running. `false`: only report it. |

### Changing it while the server runs

The running server holds one live configuration. `skillhook config set` / `unset` (and the MCP tool `update_config`, and `PATCH /config`) write the file and tell the server, which re-reads it at once; a file edited by hand is noticed within five seconds, or right away with `skillhook config reload` (`POST /config/reload`). Every key but `host` and `port` applies live: concurrency, defaults, limits, rate limits, retention, health and delivery settings, `log_level`, `env_passthrough`, `projects`, the runner commands. `host` and `port` are the bind address and wait for a restart; the server reports them as `pending_restart` (`GET /config`, `skillhook config set` prints `restart required for: port`). A file that does not validate is refused: `config set` refuses to write it, and a hand-edited invalid file is logged and ignored until it parses again. Each reload that changed something is a `config.changed` event on `GET /events`.

### Restarting the server

`skillhook service restart` restarts the service now. `POST /control/restart` (MCP `restart_server`) is the gentle version for a server run as the service: it pauses dispatch while HTTP intake, cloud sync, questions and schedules stay available. It lets running jobs finish (up to `wait_seconds`, default 30, maximum 600) and exits only when idle; launchd / systemd starts it again and queued jobs survive in their original directories, with dispatch order checkpointed atomically in `jobs/.queue-order.json`. If the wait expires, dispatch resumes and the restart is deferred without terminating jobs. `force: true` terminates running jobs. A 202 response accepts the asynchronous attempt; check live `/health` version and server PID to confirm activation. Versions through 0.10.4 terminate remaining jobs after the wait even with `force: false`; never request their restart while an active job could outlast the wait. A `skillhook serve` in a terminal answers `409 not_a_service` (nothing would bring it back): stop it with Ctrl-C instead.

Examples:

```bash
skillhook config set runners.claude.command '["/Users/me/.local/bin/claude"]'
```

```bash
skillhook config set concurrency 4
```

```bash
skillhook config set defaults.model sonnet
```

On a connected machine, [fleet routing](accounts.md#fleet-routing) accepts pooled project prompts only for
the local accounts and exact linked projects listed in `cloud.pool_seats`. The default is no grants.

## Host capacity

`skillhook serve` uses `concurrency` as a ceiling. In adaptive mode it samples the host's one-minute
load per logical CPU and recent CPU use every 5 seconds. Every 15 seconds it checks available memory
through macOS `kern.memorystatus_level` or Linux `MemAvailable`. It also responds immediately to a
late event-loop timer. Missing readings are ignored. The strongest constraint sets the target.

| Target | Load per CPU | CPU busy | Memory available | Event-loop delay in the last 30 seconds |
|---|---|---|---|---|
| Half the ceiling | ≥ 1.5 | ≥ 95% | < 15% | |
| Quarter of the ceiling | | | < 10% | ≥ 2 seconds |
| One job | | | < 5% | ≥ 10 seconds |

Load and CPU use never take more than half the ceiling. They count every process on the host, so CI and
builds raise them while agents mostly wait on the network. Fractions round up. A reduction never interrupts a running job. New work stays queued until there
is room. The daemon adds back at most one slot every 15 seconds and wakes queued work as slots
return. When every slot is taken, three short lanes stay open beyond the limit and beyond
`concurrency`, one job in each. One takes a `shell` job, so relays and host guards keep running
behind long agent jobs; if that job falls back to an agent runner, it waits until the agent fits.
One takes an agent job of a skill with [`priority: high`](skills.md#the-skillhook-block).
The last takes a job whose caller holds its request open (`?wait=`), because a late answer is of
no use to that caller. So up to `concurrency` + 3 jobs can run. Per-skill concurrency, workspace locks and restart drains still apply. Background account
and health sweeps also limit their parallel CLI probes while the job limit is reduced.

Check `skillhook health --json` for the **job capacity** row, or read `queue.capacity` on the local
`GET /health` endpoint. The daemon logs limit changes. To return to fixed concurrency without a
restart, run `skillhook config set concurrency_mode fixed`. To restore adaptive behavior, run
`skillhook config set concurrency_mode adaptive`. Other processes and CI workers keep their own limits.

On macOS and Linux a job, with everything it starts, runs five nice steps below the server, so the server gets the
processor first. CI runners on the same machine do not: give their service `Nice` 10 (launchd) or `Nice=10` (systemd).

## Doctor

`skillhook doctor` prints one line per check with a hint for anything that is not ok, and exits 1 when a check fails. `--json` returns `{checks, ok, summary, public_url, server}`.

| Check | ok | warn | fail |
|---|---|---|---|
| `node` | Node >= 22 | | older Node |
| `disk` | under 85% used and at least 20 GiB free | at least 85% used | at least 90% used or under 20 GiB free (`skip` when it cannot be read) |
| `memory` (macOS, Linux) | the swap in use, beside the RAM, and the three processes holding the most memory | swap of 20 % of the RAM or more (and over 2 GiB); on Linux half the swap; on macOS less than 20 % free (`kern.memorystatus_level`) | swap of 40 % of the RAM or more; on Linux 90 % of the swap or less than 5 % of memory available; on macOS less than 10 % free. The host pages, which stalls the server and every job; the hint names the usual fix (restart the process holding the most, such as a system daemon that grew for days). macOS adds swap as it needs it, so only Linux is judged by how full the swap is |
| `job capacity` (inside `serve`) | configured concurrency available | temporary reduction under host pressure or gradual recovery | — |
| `responsiveness` (inside `serve`) | the server's event loop never waited 2 s or more in the last hour | stalls shorter than 10 s | a stall of 10 s or more: webhooks waited longer than senders such as GitHub wait, and schedules fired late. Each stall is also a `server was blocked` line in the log. Its `cpu_ms` is the CPU time skillhook used meanwhile: far below `ms`, skillhook was waiting for the machine; near it, skillhook was computing. `during` names up to three things it was doing, with their milliseconds; it is absent when none of the named work took 100 ms. Skillhook Cloud raises a `health_failing` alert on it |
| `version` | this is the latest skillhook | a newer version is on npm (hint: `skillhook update --install`) | (`skip` when the check is disabled or the registry does not answer) |
| `home` / `config` | home exists and `skillhook.json` parses (or defaults apply) | | home missing; invalid config |
| `secrets` | `.env` has mode 600 | `.env` missing or another mode | |
| `admin token` | `SKILLHOOK_ADMIN_TOKEN` set | unset (admin API localhost-only) | |
| `skills` | all `SKILL.md` files parse | no skills yet | one or more invalid |
| `skill <name>` | runner, model, auth type, schedule and cwd (and the `skillhook.yaml` it comes from); a `webhook: false` skill needs no secret | `auth: none` (reports its IP allowlist when present); a name in `env:` (or an MCP `${NAME}`) that is not set, hint `skillhook secret set NAME --stdin` | secret missing (`webhooks will get 503`); cwd does not exist; a shell command whose binary is not on PATH |
| `env` | every name the enabled skills and hooks ask for is set | names missing on this machine, each with the skill or hook that asks for it; the hint is the `skillhook secret set NAME --stdin` for each | |
| `schedules` | every enabled `schedule:` with its next run | | (`skip` when there is none) |
| `sleep` (macOS, when schedules exist) | `pmset` reports `sleep 0` | the Mac may sleep; schedules only fire while it is awake | (`skip` when `pmset` is unavailable) |
| `project <dir>` | the linked repository's `skillhook.yaml` parses; hooks listed | | file missing or invalid; a hook that does not compile (`skip` when nothing is linked) |
| `claude` / `codex` | CLI found (version shown) and logged in, or `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` present | | not on PATH; not logged in; a Claude Code login whose stored token Claude Code refuses although `auth status` says logged in (tried through its control protocol) (checked only for runners a skill or the default uses; probed with the same environment the jobs get, so `CLAUDE_CONFIG_DIR` / `CODEX_HOME` in `.env` apply) |
| `claude fallbacks` | no job fell back from Claude Code because of its login in the last 24 h, or Claude Code has run a job since | | a job that asked for `claude` ran on its `fallback:` runner because the login failed (a run refused with `auth`, or the pre-flight), and Claude Code has not run a job since. Such jobs succeed, so this row is what says so; Skillhook Cloud raises a `health_failing` alert on it, and a paired machine sends that report at its next sync rather than at `cloud.health_interval_seconds` |
| `claude <dir>` | the Claude Code configuration directory that skills name in `claude.config_dir` is logged in (the account and the skills are shown) | | the directory does not exist; not logged in (hint: `CLAUDE_CONFIG_DIR=<dir> claude login`) |
| `account <name>` | the account ([accounts.md](accounts.md)) is logged in, or has its token or key (who it is and the skills using it are shown) | usage limit reached (skipped until the reset); a usage window above `account_policy.usage_warn_percent`; a duplicate login | subscription lapsed (restore payment and the next successful check clears the hold), not logged in, login expired, token or key missing, a run failed to authenticate (hint: `skillhook accounts login <name>`) |
| `skill <name> account` (skills group) | | | the skill names an account that is not defined or belongs to another runner |
| `tailscale` | the configured port is exposed via Funnel or Serve (URL shown) | CLI missing; not running; port not exposed | |
| `public url` | `<public_url>/health` answers | did not answer (certificate still provisioning, or the server is down) | |
| `server` | running (version, queue) | not running | |
| `service` | running (pid) | installed but not running; systemd running with lingering off (`loginctl enable-linger $USER`) | (`skip` when not installed or unsupported platform). Details carry `run_mode` (`service`: the server is the service's own process; `foreground`: started by hand, stops with its terminal; `unknown`: no running server) and, on systemd, `linger` (`yes`, `no`, `unknown`, read-only from `loginctl show-user`). Both reach Skillhook Cloud in the health report. |
| `cloud link` | connected (URL, machine, mode, last sync) | no running server keeps it; degraded; events dropped | enabled without `SKILLHOOK_CLOUD_TOKEN`; not https; token revoked or machine disabled (`skip` when not connected or `SKILLHOOK_NO_CLOUD` is set) |

Every check carries a `group` (`system`, `skillhook`, `runners`, `tools`, `skills`, `exposure`) and, where useful, `data` with the facts behind the line (versions, paths, the last job).

## Health

`skillhook health` is the doctor plus the slow probes, grouped: it is what answers "is everything this machine's agents depend on working". Through the running server when there is one (its cached report; `--refresh` probes again), otherwise in-process; `--quick` leaves the deep checks out (the doctor's set), `--no-network` skips the npm registry and the public URL, `--local` never asks the server. `--json` returns `{checks, ok, summary, groups, generated_at, duration_ms, deep, network, public_url, server}`. The same report is `GET /health/checks` ([api.md](api.md#get-healthchecks)) and the MCP tool `get_health`.

The deep checks, in the `tools` and `skills` groups:

| Check | ok | warn | fail |
|---|---|---|---|
| `claude mcp <name>` (one per server `claude mcp list` knows) | connected | needs authentication (hint: authenticate in an interactive session; unattended runs cannot) | failed to connect, with the CLI's reason |
| `claude mcp config` | | the CLI's own diagnostics: missing environment variables, conflicting scopes | |
| `claude plugins` | installed plugins with versions; disabled ones marked | `claude plugin list` failed | (`skip` when none) |
| `account <name> mcp <server>` (deep; one per MCP server, connector and plugin server of each usable account with a directory of its own, from its CLI with the account's environment) | connected (tool count shown) | needs authentication as the account (hint: `skillhook accounts exec <name> -- claude` then `/mcp`, or `… -- codex mcp login <server>`); fails to connect (the account still runs, without its tools) | (`skip` when disabled or still connecting) |
| `codex mcp <name>` (from `codex mcp list --json`) | configured (Codex does not connect at list time; `auth_status` shown) | not logged in (hint: `codex mcp login <name>`) | (`skip` when disabled) |
| `codex doctor` | every check of `codex doctor --json` ok | it reports warnings (each listed, first remediation as the hint) | it reports errors |
| `skill <name>` | as in the doctor, plus the last run (`status (outcome) finished_at`) | | |

Probes run with the job environment (`baseRunEnv`) cut down to PATH, the session basics and the runner's own variables (`ANTHROPIC_*`, `CLAUDE_*`, `OPENAI_*`, `CODEX_*`, proxies and certificates): a `CLAUDE_CONFIG_DIR`, `CODEX_HOME` or API key in `.env` applies exactly as it does to runs, and nothing else from `.env` reaches a version or login check. `claude mcp list` connects to every server and is the slow one; `health.probe_timeout_seconds` (20) bounds it, the quick calls get 15 s (or that setting when it is shorter), and a listing that timed out is reported as incomplete rather than wrong. A probe that outlives its timeout is killed with SIGKILL (Claude Code's binary ignores SIGTERM, and a `claude auth status` stuck behind a macOS keychain dialog once held every job for hours), and a login check that got no answer is reported as unknown, never as logged out.

The server keeps one report per flavour for `health.cache_seconds` (60) and publishes `health.changed` on the event stream when a check changes status (or on the first report), so a dashboard can watch logins expire and MCP servers fail without polling.

Per-skill Claude profile checks apply only to enabled Claude skills that actually use `claude.config_dir`. Shell and Codex runners do not use that profile, and a named account or default account pool supplies its own profile and is checked through the account rows instead. When all enabled Claude skills use named accounts or explicit profiles, the unused unnamed Claude login and its MCP servers are not probed; account/profile checks still run. A credential-free webhook remains a warning even with `allow_ips`, but its detail states that restriction rather than claiming every caller can trigger it.

## Stats

`skillhook stats [--since 24h|7d|2w|ISO] [--until ISO] [--skill NAME]` sums up the job directories and the delivery log: jobs by status, outcome, trigger, runner and failure kind, success and completion rates, duration and queue-wait percentiles, cost and tokens, deliveries by outcome and HTTP status, and the same per skill. It reads the files directly (no server needed); the same report is `GET /stats` ([api.md](api.md#get-stats)) and the MCP tool `get_stats`. Without `--since` the newest 5000 jobs and deliveries are counted.

### Codex usage and daily budget

Skillhook counts Codex CLI calls inside shell and Claude jobs on macOS and Linux.
The job keeps its original runner. Its usage includes nested tokens once, with a
separate `usage.nested_codex` breakdown. Run `skillhook stats --since 24h --json`
for `jobs.nested_codex` and per-skill totals. Compare `calls` with `measured`.
A call can consume budget even if the CLI stops before it reports token usage.
`blocked` counts nested requests refused before launch. The job file
`codex-usage.jsonl` contains numeric counters only. A damaged or unreadable file
sets `usage.codex_meter_error`.

Use `skillhook config set runners.codex.daily_budget 0` to pause Codex for new
jobs. A positive integer allows that many CLI invocations per Skillhook home per
UTC day. Direct Codex attempts, retries and nested invocations share the limit.
Each launch reserves one slot under `jobs/.codex-budget/YYYY-MM-DD/` before
starting, even if it fails. Keep today's slots until UTC midnight. Older dates
can be removed when no jobs from those days are running. Removing the setting
with `skillhook config unset runners.codex.daily_budget` restores unlimited
launches by default. Changes take effect on new attempts. Already-running shells
retain their starting limit. A zero limit exports `SKILLHOOK_CODEX_DISABLED=1`
and `SKILLHOOK_CODEX_DAILY_BUDGET=0` to help scripts skip optional checks.

The wrapper that enforces this ships in the skillhook package. While an update
replaces the package, new jobs wait for it for up to ten minutes before failing.

Use `codex exec` through the inherited PATH for nested work. Skillhook reads
turn usage via JSON events, passes through JSON output for `--json`, and returns
the final assistant message on stdout for plain calls. Other subcommands can
count as calls without token data. Version and login status probes are exempt.
This is an operational control for trusted jobs. Absolute paths, replaced PATHs,
other SDKs or commands on another host can bypass the wrapper. To limit those
separately, restrict which tools and credentials jobs can access.

## Keeping a Mac awake

Jobs run only while the machine is awake. On a desktop Mac disable sleep (`sudo pmset -a sleep 0`, or System Settings → Energy → Prevent automatic sleeping when the display is off). A laptop that stays on power can run `caffeinate -s` in a terminal, or use the same `pmset` setting. Tailscale reconnects after wake and providers such as Granola retry failed deliveries for days, so a short sleep loses nothing, but a long one delays every job until wake. Schedules are caught up at wake according to each hook's `catch_up` ([schedules.md](schedules.md)); `skillhook doctor` warns when a machine with schedules is allowed to sleep. A hosted webhook URL on [Skillhook Cloud](https://skillhook.dev/?ref=skillhook-docs) takes the delivery while the machine sleeps and hands it over at wake, so the sender never sees a sleeping machine ([cloud.md](cloud.md#hosted-urls), https://skillhook.dev/docs/hosted-urls?ref=skillhook-docs).

## Upgrading and removing

skillhook keeps itself current. At most once an hour it asks the npm registry whether a newer version exists, in a detached process that a command starts (any command, from a person, a script, an agent or an MCP host; none of them waits) or that `skillhook serve` starts on its hourly check, and caches the answer in `<home>/update-check.json`. With `auto_update` on (the default), the same process installs the newer version with the package manager that installed skillhook (npm into the same global prefix, pnpm, bun, yarn or Volta), one install at a time, the output in `<home>/logs/update.log`; a version that fails is tried again after a day. The next command runs the new version, and the background service restarts on the next idle update check. On a busy machine it pauses dispatch for at most 30 seconds once every 15 minutes to let short jobs finish. If active jobs outlast that bound it resumes dispatch and keeps checking for idle every minute. After an hour of this, and every two hours from then on, one attempt pauses dispatch for up to ten minutes, so a machine that is never idle updates too. A machine whose jobs all run longer than that may still need a planned graceful restart (`POST /control/restart`). Automatic updating it never terminates them for an automatic update (it is started again by launchd or systemd; a `skillhook serve` run by hand only logs that a restart would pick it up). At a terminal skillhook says once that it updated itself.

When a newer version is installed, even with automatic updates off, the server checks whether it can read this home's configuration. If the check fails, look for `restart compatibility` in health and the error in the local server log. Fix the configuration before restarting. After a Homebrew upgrade removes a running server's Node executable, new job helpers and version checks can use the same formula's `opt` link.

With `"auto_update": false`, or for a copy skillhook cannot replace itself (a source checkout, an `npx` cache, a project's dependency, a global directory your user cannot write), a newer version is mentioned on stderr after the next interactive command (never with `--json`, never in CI), as a `version` warning in `doctor`, as an `update available` line in the server log, and in the MCP `skillhook_status` tool.

```bash
skillhook update             # ask the registry now and print the upgrade command
```

```bash
skillhook update --install   # upgrade now with npm, pnpm, bun, yarn or Volta (whichever installed skillhook), restart the service when it is idle, update the plugin
```

`--install` also brings the skillhook plugin up to date wherever it is installed: in Claude Code it refreshes that marketplace and runs `claude plugin update` (restart Claude Code or run `/reload-plugins` to load it), in Codex it runs `codex plugin marketplace upgrade`; `--no-plugins` leaves them alone. Claude Code can keep the plugin current by itself once auto-update is on for its marketplace (`/plugin` → Marketplaces → `meterapp-skillhook` → Enable auto-update), which Claude Code leaves off for marketplaces outside Anthropic's.

`--install` refuses to touch a source checkout (`git pull && npm ci && npm run build` there), an `npx` cache (`npx @meterapp/skillhook@latest`) or a project's `node_modules`. The background service keeps running the old version until it restarts; `update --install` restarts it unless a job is queued or running, and says so either way (with `auto_update` on it then restarts itself once they finish; otherwise `skillhook service restart` later). A global install that moved to another Node (`nvm`, Homebrew major upgrade) needs `skillhook service install` again so launchd/systemd point at the new `dist/cli.js`. Configuration, skills, secrets and jobs in `~/.skillhook` are untouched by upgrades.

skillhook 0.1.0 was published as the unscoped `skillhook` package; 0.1.1 and later are `@meterapp/skillhook`, which the old package's update check never sees. Move with `npm uninstall -g skillhook && npm install -g @meterapp/skillhook` (npm refuses the new package while the old one owns the `skillhook` command), then run `skillhook service install` again if the service ran from the old global install. `~/.skillhook` stays as it is.

Keep the check but install by hand with `"auto_update": false` in `skillhook.json`. Opt out of the check, and so of automatic updates, with `SKILLHOOK_NO_UPDATE_CHECK=1` (the conventional `NO_UPDATE_NOTIFIER=1` works too), `CI=1`, or `"update_check": false`; `SKILLHOOK_NPM_REGISTRY=https://…` points it at a mirror. Release notes: https://github.com/MeterApp/skillhook/releases.

To stop everything:

```bash
skillhook service uninstall
```

```bash
skillhook expose off
```

Then delete `~/.skillhook` if you no longer want the configuration, secrets and job history.

## Troubleshooting

### `Funnel needs a one-time approval in the Tailscale admin console`

Funnel (and HTTPS certificates) must be enabled for the node once. Open the printed `https://login.tailscale.com/…` link, approve, and run `skillhook expose tailscale` again. See [exposure.md](exposure.md#troubleshooting).

### Webhook answers `503 skill_not_configured`

The env var named by the skill's `secret_env` (default `SKILLHOOK_SECRET_<NAME>`) is not in `.env` or the server environment; the server log says `skill secret missing`. `skillhook doctor` names the variable. Fix with `skillhook secret generate <skill>` (bearer, basic, generic hmac) or `skillhook secret set <ENV_NAME>` (provider secret). No restart is needed.

### Missing environment variables

A skill or hook that lists a name in `env:` (or refers to `${NAME}` in an MCP server) still runs when the name is not set on the machine: tools are written to degrade without their key, so skillhook does not refuse the run. It says so everywhere instead:

- `skillhook env check` lists every enabled skill and hook that asks for a name this machine does not hold, and exits 1 (`--skill S` for one, `--names A,B` for given names, `--json` for scripts). It asks the running server, so the server's own environment counts; `--local` checks in the CLI's process.
- `skillhook projects list` adds `(env missing: NAME)` to the hook's line, `skillhook skills list` has an `env` column and `skills show` an `env:` line; skill summaries (`GET /skills`, MCP `list_skills`) carry `env: {names, missing}`.
- `skillhook health` / `doctor` warn on the `skill <name>` row and on one `env` row that names every hook and gives the exact fix.
- `serve` logs `skill env missing` (warn) for each at startup, and `skill secret missing` (error, reported to Sentry by that static name when it is enabled) once when a project refresh or an edit brings in a hook with a name that is not set.

Fix each with `skillhook secret set NAME --stdin` and pipe the value in (`pbpaste | skillhook secret set NAME --stdin`), so it never lands in shell history; no restart is needed. To stop such a hook from merging before its key is on the machine, let CI ask the machine: `skillhook secret generate env-check` makes `SKILLHOOK_ENV_CHECK_TOKEN`, a token only `GET /env/check?names=…` accepts ([api.md](api.md#get-envcheck)); store it as a CI secret and fail the pull request when a name it adds to `env:` is missing.

### Provider deliveries answer `401`

`invalid_signature` / `invalid_token`: the secret in `.env` differs from the one configured at the sender, or the sender is configured for a different scheme than `auth.type`. Compare with `skillhook skills show <name>` (it prints what the sender must send) and re-paste the secret. `stale_timestamp`: the machine's clock is off by more than `tolerance_seconds` (300); fix the clock. `missing_signature`: a proxy or test client is stripping headers.

### `404 unknown_skill`

The directory name and `name:` differ, the name has uppercase letters or underscores, the directory starts with `.` or `_`, the skill has `enabled: false`, or `SKILL.md` is invalid (then the server also logs `skill failed to load` and answers `500 invalid_skill`). For a repository hook: the repository is not linked on this machine, the hook was removed from `skillhook.yaml`, or its name is shadowed by an earlier definition. `skillhook skills validate` and `skillhook projects` show the reason.

### Job ends as `interrupted` after a restart

The server (or the machine) stopped while the agent was running; the process was terminated and the job marked `interrupted` with `server restarted while the job was running` or `server shut down while the job was running`. If a session id was captured, `skillhook jobs resume <id>` reopens the agent session; otherwise re-send the delivery (`skillhook send <skill> --payload @<home>/jobs/<id>/payload.json`).

### Job fails at once with `no usable claude account` (or `codex`)

Every account of the skill's pool was skipped, and the error gives each one's reason: not logged in, login expired, subscription lapsed, usage limit until a given time, disabled, or not defined. `skillhook accounts` shows the same with the fix for each (`skillhook accounts login <name>`, `accounts enable <name>`, `accounts reset <name>` once a limit is over). A `fallback:` with `on: [not_ready]` sends such jobs to another runner instead. See [accounts.md](accounts.md#how-a-pool-picks).

### Job fails at once with `<runner> is not ready`

The readiness check found the runner not installed or not logged in (`failure.kind: auth` or `not_found`, no process was started). `skillhook runners` shows what it saw and the hint; `claude login` / `codex login` as the user that runs the server, or an API key in `.env`, fixes it, and a `fallback:` runner in the skill (or `defaults.fallback`) keeps such jobs running meanwhile.

### Job fails at once with `Working directory does not exist`

The skill's `cwd` (or `defaults.cwd`) points at a missing directory on this machine. `skillhook doctor` flags it per skill.

### `failed to start claude: spawn claude ENOENT` (or `codex`) under the service

The service `PATH` is fixed at install time; the runner binary is not in it. Set an absolute path (`skillhook config set runners.claude.command /Users/me/.local/bin/claude`) or re-run `skillhook service install` from a shell whose `PATH` contains the binary, then `skillhook service restart`.

### `claude` or `codex` is `not logged in` under the service but works in a terminal

Log in as the same user that runs the service (`claude login`, `codex login`), then check with `skillhook doctor`. As an alternative, put `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` in `~/.skillhook/.env`; they pass through to the runner automatically.

### Service installed but not running

`skillhook service logs`. Typical causes: `Compiled CLI not found` (build or reinstall, then `service install` again); the Node binary moved (re-run `service install`); `EADDRINUSE` because a foreground `skillhook serve` or an old process holds the port (`lsof -i :8787`); an invalid `skillhook.json` (run `skillhook config show`).

### `429`

`rate_limited`: more than `rate_limit.requests_per_minute` requests from one IP in a minute. `too_many_failures`: more than `rate_limit.auth_failures_per_minute` failed authentications from one IP; usually a misconfigured secret at a retrying sender. Both reset after a minute.

### `413 payload_too_large`

Raise `max_body_bytes` (default 25 MiB) or have the sender post a reference instead of the full document.

### Delivery answered `duplicate: true` or `skipped: true`

`duplicate`: the same provider delivery id (or `dedupe` value) was seen within the last `jobs.dedupe_window_seconds`; the original `job_id` is in the response. `duplicate` with `in_flight: true`: a job of the same skill with the same payload and query string was still queued or running; the response names it, and the payload runs again once that job has finished (set `dedupe.in_flight: false` on the skill if every identical delivery must run). `skipped`: a `when` condition did not match; the `reason` names it. All three are logged at `info`.

### Jobs end as `timed_out`

The agent exceeded `timeout_seconds` (skill, else `defaults.timeout_seconds`, default 900). Raise it for long tasks, tighten the instructions, or pick a faster model. The captured session can be resumed with `skillhook jobs resume <id>`.

### Public URL does not answer

Right after `expose`, Tailscale may still be issuing the certificate: wait a minute and run `skillhook expose status` or `skillhook doctor` (the `public url` check). Otherwise confirm the server is running and the mapping targets the right port.

### `cloud link` is `disconnected (token_revoked)` or `(machine_disabled)`

The cloud refused the machine token: it was revoked on the dashboard, or the machine was disabled there. The link waits for the configuration or the token to change; pair again with a new code (`skillhook cloud connect --code … --force`) or stop it (`skillhook cloud disconnect`). `upgrade_required` means the cloud needs a newer skillhook (`skillhook update --install`). `skillhook cloud status` shows the last error.

A `403` that Skillhook Cloud did not write itself (a firewall or proxy in front of it) is reported as `network` instead, and the link keeps retrying: the machine is not disabled and needs no new pairing.

### A job says `WAITING FOR A PERSON`

The agent asked a question (`skillhook jobs show <id>` prints it) or finished with outcome `needs_human`. `skillhook jobs answer <id> "<answer>"` delivers the answer: to the running agent when it is still waiting, otherwise as a new job that continues the session. `skillhook jobs list --waiting` lists everything waiting.

### A schedule did not fire

`skillhook schedules list` shows the next due time and the last run per schedule. No server running, or a server that predates the scheduler: nothing fires until `skillhook serve` / `skillhook service restart`. The machine slept through the slot: it is caught up at wake per `catch_up` (`none` skips anything older than five minutes). A previous run was still queued or running: `overlap: skip` skipped the slot, the log says `schedule slot skipped; previous run still in flight`, and `skipped` in the list grows. The hook is disabled, or its SKILL.md is invalid: `skillhook skills validate`. A newly added schedule waits for its next slot rather than running at once. Wall-clock minutes that do not exist on a spring-forward day are skipped like a wall clock would.

### The MCP server sees a different home than the CLI

The MCP process reads `SKILLHOOK_HOME` or `--dir` from its own configuration. `skillhook mcp --print-config` adds `--dir` when either is set; make the MCP client and your shell agree.

Fallback runners also accept targets such as `{ runner: codex, model: gpt-6.1-sol, effort: medium }` (JSON uses quoted keys and values). A target overrides the original model and effort when selected; plain runner names keep the original settings.

### Recovery queue fairness and shared working directories

Skills with `priority: high` go first. Within each priority, the server alternates eligible fresh work and replays when both are waiting,
keeping FIFO within each class. One replay may precede a fresh arrival, but a
recovery batch cannot monopolize subsequent slots; a continuous fresh stream
cannot starve replays. Running jobs are never preempted. Skill concurrency,
exclusive cwd ownership and the global cap determine eligibility first.

Git worktrees are serialized by default, including jobs in subdirectories of the same worktree; independent worktrees still run concurrently. `serialize_cwd: false` opts out for jobs that coordinate their edits. Set `serialize_cwd: true` for shared mutable directories outside Git.
The server reserves the canonical worktree root (or resolved cwd outside Git) before asynchronous runner
preparation and holds it through retries, cancellation and terminal completion.
An exclusive job waits for any job in the same cwd, and blocks other jobs there,
including other skills; unrelated directories still run concurrently. The guard
covers one server queue, not direct local processes, multiple servers or external cleanup. Outside Git, nested
working directories are separate keys. It does not recover previously lost edits.

### Reading a job's resource trace

On macOS and Linux the queue takes a numeric process sample at launch and every five seconds while a job runs.
It follows the runner's process group and observed descendants across reparenting, checks PID and start time,
and ignores zombies. `resources` in the job record includes up to 48 points across attempts, sampled peaks
for the simultaneous process count and summed resident bytes, and cumulative observed CPU milliseconds.
RSS can count shared pages twice. CPU time is a lower bound. Short processes and children that detach before
their first observation may be missed. No observations means unknown usage. A failed measurement cannot fail a job.

Run `skillhook config set resource_tracing directory` to measure the working directory before and after
execution with `du -skx`. The daemon skips the filesystem root and home directory, runs at most two scans at once,
and gives each 1.5 seconds. A missing value means there was no measurement. A changed directory identity also breaks
the comparison. Net change includes concurrent writers and omits caches or worktrees outside that directory.
Run tests in a dedicated worktree for better attribution.

About a minute after exit the daemon checks for processes still present and, in directory mode, retained disk use.
The check is best effort, with at most 256 pending checks, and ends on shutdown. `after_exit` lists up to 12 PIDs
and the group's observed size and additional CPU since the last sample. Check ownership and current state locally
before acting. An intentionally persistent server can appear here. Skillhook never stops a process or deletes files
based on a trace. Use `skillhook config set resource_tracing off` to disable sampling on subsequent jobs.

### Following tests into another worktree

If your agent creates sibling worktrees under a dedicated directory, opt into per-worktree sampling on the machine.

```sh
skillhook config set resource_tracing directory
skillhook config set resource_worktrees.codex '~/.codex/worktrees'
```

Choose a non-sensitive label and only a parent whose child names are safe to report. Never choose a shared
system directory. The sampler rejects the home directory, its ancestors and the filesystem root. It inspects
the current directories of up to 64 sampled descendants at a time, using macOS `lsof` or Linux `/proc`. Each
immediate child is one worktree. A process in `~/.codex/worktrees/ab12/repo/test` contributes to `codex/ab12`.
Only simple child names starting with a letter or digit and containing letters, digits, periods, hyphens or
underscores qualify. A maximum of eight configured parents and eight worktrees per job keeps this bounded.

Worktree figures describe portions of the same job, so do not add them to its total. CPU deltas are assigned to
the working directory observed at the end of the interval. Disk growth starts at first observation. A task
can create files before it is seen or remove the whole worktree before the next scan. Busy or unavailable
sensors leave gaps. Use `skillhook config unset resource_worktrees.codex` to disable this mapping for new runs.

### Disk admission before a runner starts

Every runner attempt (including fallbacks and replays) checks free space on both
the job store and workspace volumes. Claude/Codex require 20 GiB; small shell
relays and cleanup commands require 256 MiB so they can recover headroom.

An agent job that finds less than 20 GiB free stays `queued`. It holds no slot and other
jobs pass it. The disk is read again every 15 seconds. The job starts when space returns
and is refused after 60 minutes. The log says when a wait starts and ends. A server
restart keeps the job and starts the 60 minutes again. Shell jobs never wait. A job that
already left the queue (a fallback or a retry) is refused at once.

If the disk fills while saving the running state, the job fails before its command starts.
If the final write runs out of space, the server keeps the slot and retries saving the
outcome every 15 seconds. It does not run the command again. Until the write succeeds
the final result exists only in memory. Let the server keep running while freeing space.

A failed or unavailable measurement fails the job before spawning, with a replay hint.
Low-space failures name bounded size measurements of Skillhook workspaces, jobs
and logs; a scan that exceeds its deadline is explicitly unmeasured. The health
report warns at 85% usage and fails at 90% or below the agent headroom floor.
Skillhook never deletes data as part of admission; the operator owns cleanup.
