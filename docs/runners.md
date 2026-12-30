# Runners

On Windows, `skillhook service install` keeps the server running without an open terminal ([operations](operations.md)). For Claude and Codex, Skillhook looks for a native executable or the package entry point next to an npm shim. It passes arguments directly, without a command shell. For a custom wrapper, configure an executable and its arguments as an array, such as `["node", "C:/tools/runner.js"]`.

A runner is the program skillhook starts for a job. Three exist: `claude` (Claude Code, `claude -p`), `codex` (OpenAI Codex CLI, `codex exec`) and `shell` (any command). The runner, model, effort and working directory are resolved per job:

1. explicit overrides (`skillhook run --runner/--model/--effort/--cwd`, the `POST /skills/<name>/run` body, the MCP `run_skill` tool), then
2. the skill's `skillhook:` block, then
3. `defaults` in `skillhook.json` (`runner: claude`, `timeout_seconds: 900`, optional `model`, `effort`, `cwd`), then
4. for `cwd` only, the skill directory.

`skillhook run <name> --dry-run` prints the resolved command line, environment variable names, guardrails and prompt for any skill without starting the agent.

Related: [skills.md](skills.md) (per-skill fields), [security.md](security.md) (what the agent may do), [operations.md](operations.md) (config keys).

## Subscription or API key

Both agent runners use whatever login the CLI already has on the machine:

| Runner | Subscription login | API key |
|---|---|---|
| `claude` | `claude login` (Claude Pro/Max OAuth). `doctor` runs `claude auth status`. | `ANTHROPIC_API_KEY` in `~/.skillhook/.env` or the server environment (passes through automatically). |
| `codex` | `codex login` (ChatGPT account). `doctor` runs `codex login status`. | `OPENAI_API_KEY` in `.env` or the environment. |

Log in as the same user that runs the server (the launchd LaunchAgent / systemd user unit runs as you). Any variable in `~/.skillhook/.env` starting with `ANTHROPIC_`, `CLAUDE_`, `OPENAI_` or `CODEX_` (for example `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_BEDROCK`, `OPENAI_BASE_URL`) is forwarded, so gateway and enterprise setups work unchanged. From the server's own environment only `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR` and the proxy/CA variables are copied.

### Choosing the credential

When both a login and a key are present, Claude Code uses the key or token from its environment (`ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`) rather than the login in its configuration directory. A key in the server's environment, from a shell profile or a parent Claude Code session, then decides silently that jobs are billed per use. `runners.claude.auth` makes the choice explicit:

| Value | Runs | Readiness (`skillhook runners`, the pre-flight, `skillhook health`) |
|---|---|---|
| `auto` (default) | the environment as it is: a key or token wins over the login | ready with a login or a key |
| `login` | `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and `CLAUDE_CODE_OAUTH_TOKEN` are removed, so the login in `CLAUDE_CONFIG_DIR` / `~/.claude` runs | ready only when that directory is logged in; the probe never sees a key |
| `api_key` | the key is used; a skill's own `claude.config_dir` still sets the directory (settings, plugins) but keeps `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` | ready only when `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` is set, whatever the login says |

```bash
skillhook config set runners.claude.auth login
```

It applies to Claude Code runs only (a shell or Codex skill keeps what it is given), and a skill that lists a variable in its `env:` still gets it. It is server-wide on purpose: a skill that should run as another login names its own `claude.config_dir` or an account. Named accounts ([accounts.md](accounts.md)) are not affected: an account always runs with its own credential and nothing else.

### Several Claude accounts on one machine

Named accounts ([accounts.md](accounts.md)) are the managed way to do this, for Codex too: `skillhook accounts add work --runner claude --login`, then `account: work` (or a pool, `account: [work, personal]`) in a skill. skillhook picks a usable account per job, fails over on a usage limit, reads each account's plan and usage windows, and says which one needs a person. `claude.config_dir`, below, keeps working for a single directory.

Claude Code keeps its login in its configuration directory (`~/.claude` unless `CLAUDE_CONFIG_DIR` says otherwise), so a machine can hold several logins side by side: `CLAUDE_CONFIG_DIR=~/.claude-acme claude login`, `CLAUDE_CONFIG_DIR=~/.claude-globex claude login`, … A skill picks one with `claude.config_dir`, and a repository picks one for all its hooks with a top-level `claude:` block in its [`skillhook.yaml`](projects.md#the-file):

```yaml
claude:
  config_dir: ~/.claude-acme
hooks:
  # …
```

For such a skill:

- the run gets `CLAUDE_CONFIG_DIR=<config_dir>` (whatever the runner: a shell command that starts `claude` uses it too), and `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and `CLAUDE_CODE_OAUTH_TOKEN` are dropped from its environment, because Claude Code would use them instead of the login; list one in the skill's `env:` to keep it;
- the readiness check before the job probes that directory, so a logged-out account sends its skills to their `fallback:` while the other accounts keep running;
- `skillhook health` shows one `claude <dir>` row per directory, with the account it is logged in to and the skills that use it;
- the job's `resume_command` sets the same `CLAUDE_CONFIG_DIR`, since the session is stored there.

Skills without `config_dir` keep using `CLAUDE_CONFIG_DIR` from `.env` or the server environment, as before.

### Nested claude

A skill whose agent runs a tool that starts `claude` itself (`claude -p`, the Agent SDK) sets `claude.nested_login: true`. Without it, the nested run has no login. Claude Code removes `CLAUDE_CODE_OAUTH_TOKEN` and the API keys from the environment of the commands it runs, and a login shell's profile may point `CLAUDE_CONFIG_DIR` at another directory. A token account, which keeps no login in its directory, therefore leaves the nested `claude` logged out.

With it, the run also carries `SKILLHOOK_NESTED_CLAUDE_CODE_OAUTH_TOKEN`, `SKILLHOOK_NESTED_ANTHROPIC_API_KEY`, `SKILLHOOK_NESTED_ANTHROPIC_AUTH_TOKEN` and `SKILLHOOK_NESTED_CLAUDE_CONFIG_DIR`: a copy of each of those variables the run itself authenticates with, after the account was applied. The tool copies them back to the unprefixed names for the `claude` it starts. Nothing else gets them, and uploads scrub them like any other token. A run of the agent could already read its parent's environment, so the option exposes no new credential to it.

## Claude runner

Command built for every job (`runners.claude.command` defaults to `claude`; set an absolute path or `["node", "/path/to/cli.js"]` when needed):

```text
claude -p --output-format stream-json --verbose \
  --permission-mode <claude.permission_mode | runners.claude.permission_mode> \
  --permission-prompts none \
  [--model <model>] [--effort <effort>] \
  --add-dir <skill dir> --add-dir <job dir> [--add-dir <claude.add_dirs…>] \
  [--allowedTools <allowed-tools + claude.allowed_tools, comma-joined>] \
  [--disallowedTools <claude.disallowed_tools>] \
  [--max-budget-usd <claude.max_budget_usd>] \
  [--json-schema <response schema>]                # response.mode: structured
  [--mcp-config '{"mcpServers":{<claude.mcp_servers…>,"skillhook-job":{"command":"<node>","args":["<cli.js>","mcp","--job","--dir","<home>"],"env":{…}}}}']   # claude.mcp_servers, agent_api: mcp
  [--strict-mcp-config]                            # claude.strict_mcp
  [--resume <session id>]                          # trigger: resume
  --append-system-prompt "<guardrails>\n\n<claude.append_system_prompt>" \
  <runners.claude.args…> <claude.args…>
```

- The prompt (`# Skill: <name>` + rendered body [+ event block]) is written to the process's stdin, so payload size is not limited by argv.
- `response: { mode: structured }` adds `--json-schema` with the skill's schema (default `{outcome, summary, links, data}`); the result event's `structured_output` becomes `job.response` and `response.json` ([skills.md](skills.md#reporting-the-outcome)).
- `agent_api: mcp` (the default) adds `--mcp-config` with the per-run job API server (`skillhook mcp --job`, started as `<node> <cli.js>` of this installation, or `SKILLHOOK_BIN` from the server's environment) and `mcp__skillhook-job` to `--allowedTools`, so `job_progress`, `job_ask_human`, `job_set_outcome`, `job_note` and `job_context` work under every permission mode ([skills.md](skills.md#reporting-progress-and-asking-a-person)). The user's own MCP servers stay available.
- A job with `trigger: resume` (a person answered an earlier job) adds `--resume <session id>` and sends only the `<human_answer>` block as the prompt; the session files under `~/.claude/projects` must still exist, so runs never use `--no-session-persistence`.
- `claude.mcp_servers` are added to the same `--mcp-config` as written, `${NAME}` included: Claude Code fills those from the run's environment, which gets the names the servers refer to from `.env`. Their tools join `--allowedTools` as `mcp__<name>`. `claude.strict_mcp` adds `--strict-mcp-config`, so nothing but these servers and the job API is loaded ([skills.md](skills.md#mcp-servers-of-a-skill)).
- `--add-dir` is skipped for a directory that is already the cwd.
- Default permission mode is `bypassPermissions` so unattended runs never stall. `--permission-prompts none` is always set; with `acceptEdits`, `dontAsk` or `plan` a tool that would have prompted is denied instead, which is how `allowed_tools` becomes an allow-list.
- Model: aliases (`opus`, `sonnet`, `haiku`) or full ids. Effort: passed verbatim to `--effort`.

Output handling: skillhook parses the `stream-json` lines as they arrive. The `session_id` is captured from the first event and stored on the job immediately (so a cancelled or timed-out run is still resumable); the last `assistant` text and the final `result` event provide `result`, `cost_usd`, `usage` and `num_turns`. A result event with `is_error: true` or a non-zero exit marks the job `failed` with the error text (or the last stderr lines). Raw output is kept in `stdout.log` / `stderr.log`.

Resume a session interactively:

```bash
skillhook jobs resume <job id>
```

prints `cd <cwd> && claude --resume <session_id>`; add `--exec` to run it.

Server-wide settings (`skillhook.json`):

```json
{
  "runners": {
    "claude": {
      "command": "claude",
      "permission_mode": "bypassPermissions",
      "args": []
    }
  }
}
```

## Codex runner

Command built for every job (`runners.codex.command` defaults to `codex`):

```text
codex exec --json --skip-git-repo-check \
  -C <cwd> \
  -s <codex.sandbox | runners.codex.sandbox> \
  -c approval_policy="<runners.codex.approval_policy>" \
  -o <job dir>/last-message.md \
  [-c sandbox_workspace_write.network_access=true]   # when sandbox is workspace-write and network_access is true
  [-m <model>] [-c model_reasoning_effort="<effort>"] \
  [-p <codex.profile>] \
  --add-dir <skill dir> --add-dir <job dir> [--add-dir <codex.add_dirs…>] \
  [--add-dir <git dir and git common dir of cwd and add_dirs>]   # when sandbox is workspace-write and git_write is true
  [--output-schema <job dir>/response.schema.json]   # response.mode: structured
  [-c mcp_servers.skillhook_job.command="<node>" -c 'mcp_servers.skillhook_job.args=["<cli.js>", "mcp", "--job", "--dir", "<home>"]' -c 'mcp_servers.skillhook_job.env={ SKILLHOOK_JOB_ID = "…", … }' -c mcp_servers.skillhook_job.default_tools_approval_mode="approve"]   # agent_api: mcp
  <runners.codex.args…> <codex.args…> -
```

A job with `trigger: resume` continues the thread instead:

```text
codex exec resume <thread id> --json --skip-git-repo-check \
  -c sandbox_mode="<sandbox>" -c approval_policy="<runners.codex.approval_policy>" -o <job dir>/last-message.md \
  [-c sandbox_workspace_write.network_access=true] [-m <model>] [-c model_reasoning_effort="<effort>"] [-p <profile>] \
  [--output-schema …] [-c mcp_servers.skillhook_job.…] <runners.codex.args…> <codex.args…> -
```

`codex exec resume` takes neither `-C`, `-s` nor `--add-dir`: the sandbox travels as `-c sandbox_mode`, the working directory is the one the process is started in (the original job's), and the extra directories are those the thread already had.

- The trailing `-` makes Codex read the prompt from stdin. Codex has no system-prompt flag, so the guardrails are prepended to the prompt, separated by a blank line.
- `response: { mode: structured }` writes the skill's schema to `response.schema.json` in the job directory and passes `--output-schema`; the final agent message is then parsed as JSON into `job.response` (its `summary` becomes `job.result`) and written to `response.json` ([skills.md](skills.md#reporting-the-outcome)).
- Codex's `workspace-write` sandbox keeps `.git` read-only inside every writable root, so `git fetch`, a commit or `git worktree add` fails with "Operation not permitted". With `git_write: true` (the default) skillhook names the repository's metadata directories (`git rev-parse --git-dir --git-common-dir` for the working directory and each `add_dirs` entry) as writable roots too, the same access the Claude runner has. `git_write: false` keeps Codex's protection.
- The job API's tools are pre-approved (`default_tools_approval_mode="approve"` on that one server): with `approval_policy: never`, Codex would otherwise refuse each call that asks for approval.
- Defaults: sandbox `workspace-write`, `network_access: true` (webhook automations usually need to call APIs; Codex's own default is no network in that sandbox), `approval_policy: never`.
- `-o <file>` makes Codex write its final message to `last-message.md`; skillhook reads it when the JSON stream did not contain an `agent_message`.
- `agent_api: mcp` (the default) configures the per-run job API server through `-c mcp_servers.skillhook_job.*` for this run only; nothing is written to `~/.codex/config.toml`.

Output handling: `thread.started` provides the `thread_id` (stored as `session_id`), `item.completed` with `type: agent_message` provides the result, `turn.completed` provides `usage`, and `turn.failed` / `error` mark the job `failed` unless a later `turn.completed` confirms recovery. Codex can emit transient reconnect errors before completing; those remain in the raw log but do not fail a completed turn. A non-zero process exit still fails the job. Codex does not report cost, so `cost_usd` is absent for Codex jobs.

Resume: `skillhook jobs resume <id>` prints `cd <cwd> && codex resume <thread_id>`.

Server-wide settings:

```json
{
  "runners": {
    "codex": {
      "command": "codex",
      "sandbox": "workspace-write",
      "network_access": true,
      "git_write": true,
      "approval_policy": "never",
      "args": []
    }
  }
}
```

## Shell runner

For scripts, other agents, or forwarding. The skill must set `skillhook.shell.command`:

```yaml
skillhook:
  runner: shell
  shell:
    command: "./handle.sh"            # string: run via /bin/sh -c
    # command: ["python3", "handle.py"]   # array: executed directly
```

- stdin: the payload as pretty-printed JSON (or the raw text body).
- Environment: the same as the agent runners (below), including `SKILLHOOK_PAYLOAD_PATH`, `SKILLHOOK_EVENT_PATH`, `SKILLHOOK_PROMPT_PATH`, `SKILLHOOK_JOB_DIR`.
- cwd: resolved like any other job (skill `cwd`, `defaults.cwd`, else the skill directory), so relative script paths resolve against the skill directory by default.
- Result: stdout becomes `result`; exit code 0 means `succeeded`, anything else `failed` with the last stderr lines as the error. `--model`/`--effort` are ignored; no session is recorded.

The rendered prompt is still written to `prompt.md`, so a shell command can hand it to another LLM tool.

In a repository's `skillhook.yaml` a shell hook is written as `run: <command>` (string or array) and runs in the repository by default; see [projects.md](projects.md#run-hooks).

## Readiness

Before a job spawns, skillhook checks that its runner is usable: installed (`runners.<name>.command` resolves) and logged in, or given an API key (`ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY`); for Claude Code, `runners.claude.auth` narrows that to the login or to the key ([Choosing the credential](#choosing-the-credential)). The check runs `claude auth status` / `codex login status` with the same environment as a job; for a Claude Code subscription login it then asks Claude Code itself through its control protocol (`initialize`, `get_status`: no prompt, nothing billed), because `auth status` only reads the stored credentials and still says "logged in" for an access token that expired and can no longer be refreshed. Such a login is not ready (`expired: true`, `detail: login expired: Claude Code could not use or refresh the stored token`), so its jobs go to the fallback before a run fails; a CLI too old to answer keeps what `auth status` said. The answer is trusted for `health.readiness_cache_seconds` (60), then re-checked; a run that fails to authenticate forgets it at once. A check that gets no answer (the CLI hangs; it is killed after `health.probe_timeout_seconds`, 15 s at most for these quick calls) is a failed check, not a logged-out runner: the job runs on its runner anyway, logged as `readiness check failed; running anyway`, and no probe is awaited longer than the quick calls and the login try together plus a margin (55 s with the defaults), so a stuck CLI never holds the queue. `skillhook runners [--refresh] [--local]`, `GET /runners?refresh=1` and the MCP tool `get_runners` show the answer per runner (`found`, `version`, `authenticated`, `method`: `subscription` or `api_key`, `detail`, `hint`, `ready`), and `runners.changed` is published on the event stream when it changes. The shell runner is always ready; `skillhook health` checks each shell skill's binary.

A job whose runner is not ready never starts: it fails at once with `error: <runner> is not ready: …`, `failure.kind: auth` (or `not_found`), no `command` and no process, unless a [fallback](#fallback-and-retry) runner is ready.

## Failure kinds

Every job that ends `failed` or `timed_out` carries `failure: {kind, code?, retryable, message?}`, classified from what the runner printed (the captured real lines are the fixtures; the kind never changes the job's `status`):

| `kind` | When | `retryable` |
|---|---|---|
| `auth` | not logged in, an expired OAuth session, an invalid API key, a `401`; also a job refused by the readiness check | no |
| `billing` | Claude Code refused to use the subscription. Named accounts are skipped until [automatic recovery](accounts.md#subscription-recovery) | no |
| `usage_limit` | the subscription's usage or quota is exhausted (`You've hit your usage limit`) | no |
| `rate_limit` | a `429`, "rate limit", "overloaded", "too many requests" | yes |
| `budget` | Claude's `error_max_budget_usd` (`claude.max_budget_usd`) | no |
| `max_turns` | Claude's `error_max_turns` | no |
| `not_found` | the command could not be started (`ENOENT`) | no |
| `timeout` | `timeout_seconds` elapsed | no |
| `crash` | a signal or a non-zero exit with no recognisable reason | yes |
| `unknown` | the runner reported an error skillhook does not recognise | no |

`code` is Claude's result `subtype` when it is not `success`. `skillhook jobs list` shows the kind next to the status (`failed (auth)`), `--failure <kind>` (`GET /jobs?failure=`, MCP `list_jobs {failure}`) filters by it.

## Fallback and retry

```yaml
skillhook:
  fallback:
    runners: [{runner: codex, model: gpt-6.1-sol, effort: medium}] # in order of preference; shell only for a skill with shell.command
    on: [not_ready]               # default; near_limit also acts before the run; auth, usage_limit, rate_limit, crash re-run a failed job on the next runner
  retry:
    attempts: 1                   # more runs on the same runner (1–3)
    on: [rate_limit, crash]       # default
    backoff_seconds: 30           # default
```

`fallback` names other runners for when this one cannot run. With the default `on: [not_ready]` it acts only before the run: the readiness check fails, the first ready runner of the list takes over, and the job records `runner` (the one that ran), `runner_requested` (the one asked for) and `runner_reason` (`fallback: claude not logged in`). `defaults.fallback` in `skillhook.json` applies to every skill that sets none.

`near_limit` acts before the run as well. When the best account the runner has left for the job is close to a usage limit (a window, 5-hour or weekly, at or above `account_policy.usage_avoid_percent`), the first runner of the list that has an account with usage left takes the job (`runner_reason: "fallback: claude is near its usage limits (work: 5h 94%)"`). A runner without accounts has no known usage and counts as having some left; one that is near its limits too is passed over, and when none is better the job stays. Nothing is re-run, so it is safe for any skill.

A machine can also say which runner each kind of work prefers (`tasks` in `skillhook.json`, `task:` in a skill): the rest of that list then acts as the skill's fallback, `near_limit` included. See [accounts.md](accounts.md#which-runner-for-which-work).

Retries on the current runner happen first; once exhausted, fallbacks are considered in list order. Each runner is visited at most once per job (same-runner retries are still allowed). Object targets set their own `model` and `effort`; plain names retain the original settings. Claude synthetic API error messages do not count as agent work, but real assistant messages and tool activity prevent fallback.

Subscription recovery uses a separate Claude Code control session with `--tools ""`, `--disable-slash-commands`, `--max-turns 1`, `--model haiku` and `--no-session-persistence`. A billing refusal uses the `usage_limit` fallback trigger. Skillhook never retries it on the same account, even with an explicit retry list.

The other triggers (`auth`, `usage_limit`, `rate_limit`, `crash`) and `retry` act after a run failed that way, **only when the agent had not produced anything yet** (no assistant message): the failed run becomes an entry of `attempts` (`{runner, started_at, finished_at, status, error, failure}`), the next run starts on the same runner (`retry`, after `backoff_seconds`) or on the next ready fallback runner, and the job record is the last attempt. A run that had already started acting is never repeated, because a repeat could redo its side effects; both features are off by default and belong on idempotent skills only. Each attempt gets the full `timeout_seconds`; `stdout.log` / `stderr.log` keep every attempt, separated by `--- attempt N (<runner>) ---`.

## Environment

Every runner gets a freshly built environment:

| Group | Variables |
|---|---|
| Base | `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TMPDIR`, `TERM`, `TZ`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `SSH_AUTH_SOCK`, `COLORTERM` (copied from the server process when set). |
| `PATH` | The server's `PATH` followed by `~/.local/bin`, `~/.npm-global/bin`, `~/.bun/bin`, `~/.cargo/bin`, `/opt/homebrew/bin`, `/opt/homebrew/sbin`, `/usr/local/bin`, `/usr/bin`, `/bin`, `/usr/sbin`, `/sbin`, so launchd's minimal PATH still finds `claude`, `codex`, `gh`, `node`. |
| Runner credentials | Every variable whose name starts with `ANTHROPIC_`, `CLAUDE_`, `OPENAI_` or `CODEX_`, plus `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, `https_proxy`, `http_proxy`, `no_proxy`. Values come from `.env` merged with the server environment. |
| Explicit | Names listed in `env_passthrough` (config) and the skill's `env:`. |
| Job | `SKILLHOOK_JOB_ID`, `SKILLHOOK_JOB_DIR`, `SKILLHOOK_SKILL`, `SKILLHOOK_SKILL_DIR`, `SKILLHOOK_PAYLOAD_PATH`, `SKILLHOOK_EVENT_PATH`, `SKILLHOOK_PROMPT_PATH`, `SKILLHOOK_RESPONSE_PATH` (where the agent reports the outcome), `SKILLHOOK_TRIGGER` (`webhook`/`cli`/`mcp`/`api`/`schedule`/`replay`/`test`/`resume`), `SKILLHOOK_RUNNER`, `SKILLHOOK_HOME`, `SKILLHOOK_HUMAN_WAIT_SECONDS`, and `SKILLHOOK_BIN` (the command line that runs this very skillhook, for `$SKILLHOOK_BIN job …`; absent when running from an unbuilt source checkout without `SKILLHOOK_BIN` in the server's environment). |
| Never implicit | `SKILLHOOK_ADMIN_TOKEN`, `SKILLHOOK_SECRET_*` (only if a skill lists them in `env:`). |

A `skillhook serve` started from inside an interactive Claude Code session does not leak that session's `CLAUDE_CODE_*` variables to child runs: prefix passthrough applies to `.env` only, and only the credential names listed above are copied from the server's environment.

## Working directory and extra directories

- `cwd` must exist when the job starts, otherwise the job fails immediately with `Working directory does not exist: <path> (skill "<name>" cwd)`. `~` is expanded.
- The skill directory and the job directory are always reachable: they are passed as `--add-dir` to Claude and Codex (unless one is the cwd) and given as absolute paths in the guardrails, the event block, `{{skill_dir}}`/`{{job_dir}}` and `SKILLHOOK_SKILL_DIR`/`SKILLHOOK_JOB_DIR`.
- Add more with `claude.add_dirs` / `codex.add_dirs`.
- Job directories are the intended place for artifacts (`{{job_dir}}/report.md`); they are deleted only by retention pruning.

## Timeouts, cancellation, concurrency

- Processes are spawned detached in their own process group. On timeout (`timeout_seconds`), cancel (`POST /jobs/<id>/cancel`, `skillhook jobs cancel`, MCP `cancel_job`) or server shutdown, the whole group gets `SIGTERM`, then `SIGKILL` 10 seconds later.
- Resulting statuses: `timed_out` (error `timed out after Ns`), `cancelled`, `interrupted` (server shut down or restarted while running; a queued job survives a restart and is re-queued). A `failed` or `timed_out` job also says why in `failure.kind` ([Failure kinds](#failure-kinds)).
- The queue starts skills with `priority: high` first and is otherwise FIFO, with a global cap of `concurrency` (default 2) running jobs and one job per skill at a time unless the skill sets `concurrency`. A job whose skill is at its limit is skipped in favour of the next eligible job.
- The `session_id`/`resume_command` are stored as soon as they appear, so an interrupted Claude or Codex run can be picked up with `skillhook jobs resume <id>`, and a person's answer can continue it as a new job (`skillhook jobs answer`).
- The timeout clock stops while the agent waits for a person (`job_ask_human` / `skillhook job ask`) and restarts with the remaining time on the answer, or by itself thirty seconds after the question's `wait_until` when no answer came. A waiting job keeps its concurrency slot.

## Cost and usage

`job.json` records `cost_usd`, `usage` and `num_turns` when the runner reports them (Claude does; Codex reports `usage` only), and `outcome` / `response` (whether the task was done, as the agent reported it; [skills.md](skills.md#reporting-the-outcome)). `skillhook jobs list` shows duration and outcome, `jobs show` shows cost and the reported summary, and the `?wait=` HTTP response and the MCP `get_job` tool include the full record.
