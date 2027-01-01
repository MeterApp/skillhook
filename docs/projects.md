# Version-controlled hooks: `skillhook.yaml`

A repository can declare its own webhooks in a `skillhook.yaml` at its root. The file maps each webhook name to what runs (a shell command, a `SKILL.md` in the repository, or inline instructions for an agent) and lives in git next to the code it acts on. Anyone on the team can change which skill answers which webhook in a pull request, `git log` shows who changed it and when, and every machine that links the repository serves the same hooks. The question "which skill is running from which webhook" has one answer: the file in the repository.

Related: [skills.md](skills.md) (every field a hook accepts, filters, placeholders), [runners.md](runners.md) (the shell runner), [operations.md](operations.md) (the `projects` config key), [mcp.md](mcp.md) (`link_project`, `list_projects`).

## Quick start

In the repository:

```bash
skillhook projects init          # writes skillhook.yaml with a starter hook and links this directory
```

Edit the file, commit it. On each machine that should serve the hooks:

```bash
skillhook link ~/dev/your-repo   # registers the repository in ~/.skillhook/skillhook.json
```

```bash
skillhook secret set GITHUB_WEBHOOK_SECRET   # secrets stay on the machine, never in the repository
```

```bash
skillhook url pull-after-merge   # the URL to configure at the sender
```

The hooks are live on the running server as soon as the file is linked or edited; no restart. `skillhook projects` lists every linked repository with its hooks, `skillhook skills list` shows them next to the skills in `~/.skillhook/skills` with a `source` column.

## Let skillhook check the repository out

On a machine nobody set up by hand (a server, [a container](docker.md)), give `link` the remote instead of a directory:

```bash
skillhook link github:you/your-repo     # or an https://, ssh:// or file:// URL, or git@host:you/your-repo.git
```

It clones the repository into `<home>/repos/<owner>/<repo>` (`--into DIR` chooses another place), links it, and adds the checkout to `project_refresh`, so every job starts from the newest `origin/main` (next section). Running it again changes nothing. A repository without a `skillhook.yaml` is cloned and left unlinked, with the `skillhook projects init` command that starts one.

- Git authenticates with what the machine already has: `gh auth setup-git`, a credential helper or an SSH key. skillhook holds no repository credential, never prompts, and refuses a URL with a credential in it (Git would store it in the checkout). Plain `http://` and `git://` remotes are refused too.
- Only `main` is kept current. A repository whose default branch has another name is linked as cloned and says so; `--no-refresh` leaves a `main` checkout alone as well.
- Only this command clones, when a person runs it. The server never does, and a path that does not exist is an error, never a request to a server.
- `skillhook unlink <dir>` stops serving the hooks; the checkout stays until you delete it.

## A whole operating loop: `--template company`

```bash
skillhook projects init . --template company
```

writes, instead of the one-hook starter, the hooks that let agents carry a repository's routine work, and the skills they run, into the repository:

| Hook | Trigger | What it does |
|---|---|---|
| `<project>-task` | a GitHub issue gets the label `agent` | carries the issue out to a pull request with green checks, or to one precise question |
| `<project>-incident` | a Sentry alert (new or regressed error) | finds the root cause; a small tested fix as a pull request, or an issue for a person |
| `<project>-daily` | every day at 07:05 UTC | finishes unfinished agent work, reports the day, proposes up to three next steps as issues |
| `<project>-health` | every 15 minutes | a shell probe of `HEALTH_URL`; a failing job is what alerts |

`<project>` is the directory's name, and the files name the GitHub repository of `origin` (`OWNER/REPO` to fill in when there is none). The skills are plain files in `.claude/skills/` (`company-task`, `company-incident`, `company-daily`) and all read `.claude/skills/company-rules.md` first: what an agent decides alone, where it works (its own worktree, never the served checkout), what it writes, and what needs a person (money, customer communication, legal, security, irreversible changes, loosening a check). By default the agents open pull requests and never merge, and the daily loop proposes work instead of assigning it to itself; both are one edit in those files. They are yours once written: edit them, commit them, and remove the hooks you do not use.

Files that already exist are kept (`--force` overwrites them). Each hook's setup (the GitHub webhook, the Sentry integration, `HEALTH_URL`) is in the comments of the written `skillhook.yaml`, and the command prints the secrets still to set. The agents use `git` and `gh` as the machine's user, so `gh auth status` must succeed there.

## Fetch main before a project job runs

Opt in on the machine that serves the project. Give Skillhook a dedicated checkout of a repository you trust, on branch `main` with a working `origin` remote and noninteractive Git credentials. Include the checkout root in `project_refresh` as well as linking the project.

```bash
skillhook config set project_refresh '["~/dev/your-repo"]'
```

Before an accepted action runs, Skillhook fetches `origin/main`, fast-forwards the checkout if needed, and loads the job's hook and any referenced `SKILL.md` from that revision. The hook and skill files must be tracked inside the checkout. Skillhook leaves a dirty or divergent checkout alone and fails the job if Git is unavailable. Git commands have a 20-second timeout each. Hook listing, webhook admission and schedule discovery still read local files, so use a push hook or a periodic sync to discover new hook names. A queued webhook whose auth or filter policy changed fails and requires a fresh delivery.

The starting commit is saved as `project_commit` in the job record, written to the job’s stderr artifact, and passed to the runner as `SKILLHOOK_PROJECT_COMMIT`. The job keeps its configured working directory. Skillhook checks the served checkout again before the runner starts. When a hook opens its own worktree, it can use the environment variable to start from the same revision.

## The file

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/MeterApp/skillhook/main/schema/skillhook.yaml.schema.json
# The skills this repository owns, by name; hooks refer to them as @name.
skills:
  release-notes: .claude/skills/release-notes

hooks:
  # A shell command: no agent involved. Runs in the repository with the payload on stdin.
  pull-after-merge:
    description: Fast-forward this checkout when a pull request merges.
    run: git pull --ff-only
    auth: { type: github, secret_env: GITHUB_WEBHOOK_SECRET }
    when:
      - { header: x-github-event, equals: pull_request }
      - { path: action, equals: closed }
      - { path: pull_request.merged, equals: true }

  # An Agent Skill that lives in the repository, declared above. Its skillhook: block applies; keys set here win.
  release-notes:
    skill: "@release-notes"
    model: sonnet
    auth: { type: github, secret_env: GITHUB_WEBHOOK_SECRET }
    when:
      - { header: x-github-event, equals: release }
      - { path: action, equals: published }

  # Inline instructions for Claude Code or Codex, when a whole SKILL.md would be too much.
  summarize:
    prompt: Summarize the payload in three bullet points and write them to {{job_dir}}/summary.md.
    model: haiku
```

A top-level `claude:` block holds [Claude Code options](skills.md#claude-options) for every hook in the file; `config_dir` is the one it is for: the Claude login this repository's hooks run as, so one machine can run each repository under a different account ([details](runners.md#several-claude-accounts-on-one-machine)).

```yaml
claude:
  config_dir: ~/.claude-acme   # `CLAUDE_CONFIG_DIR=~/.claude-acme claude login` once, as the user that runs the server
hooks:
  # …
```

A hook's own `claude:` keys win over the file's, key by key, and so do those of the SKILL.md a `skill` hook names. A relative `config_dir` in `skillhook.yaml` is resolved against the repository. `run` hooks get it too: a shell command that starts `claude` uses the same login.

`hooks` is a map from webhook name to hook. The name follows the skill naming rule (1-64 lowercase letters, digits and single hyphens) and becomes the URL: `POST <public_url>/hooks/<name>`. `skillhook.yml` is accepted too. Unknown keys are rejected, so a typo cannot silently disable a filter.

## The repository's skills: `skills:`

`skills` names the Agent Skills the repository owns and says where each lives: a map from skill name to the SKILL.md directory (or the file itself), relative to the repository, as a path or `{ path: … }`. The name must be the SKILL.md's `name`, which is also its directory's name, so `release-notes: .claude/skills/release-notes` is the usual shape; keeping them under `.claude/skills/` lets Claude Code find them interactively too.

```yaml
skills:
  issue-triage: .claude/skills/issue-triage
  release-notes: { path: tools/skills/release-notes }
hooks:
  issue-opened:
    skill: "@issue-triage"
    when: [{ header: x-github-event, equals: issues }, { path: action, equals: opened }]
  issue-labelled:
    skill: "@issue-triage"
    when: [{ header: x-github-event, equals: issues }, { path: action, equals: labeled }]
```

A hook refers to a declared skill as `skill: "@name"` (quoted, since `@` starts a YAML tag). A path in `skill:` still works, so existing files need no change. The difference is what the file states: the `skills:` list is the repository's inventory of skills, checked whole on every load (a declared skill whose directory is missing, whose SKILL.md does not parse, or whose name differs from the key is reported as `@name` by `skillhook projects`, `skills validate` and `doctor`, used by a hook or not), a hook that names an undeclared `@name` is an error that lists what is declared, and `skillhook projects` shows each declared skill with the hooks that use it. The same list is what a repository publishes to Skillhook Cloud as its skills ([cloud.md](cloud.md)). In `GET /skills` a hook that refers to a declared skill carries `source.skill`, the declared name.

## What a hook accepts

Exactly one of these says what runs:

| Key | Type | What runs |
|---|---|---|
| `run` | string or list of strings | A shell command through the [shell runner](runners.md#shell-runner): a string is executed with `/bin/sh -c`, a list directly (first element is the executable). Implies `runner: shell`. |
| `skill` | `@name` or path | A skill declared under [`skills:`](#the-repositorys-skills-skills) as `"@name"`, or a directory containing a `SKILL.md` (or the path of the file), relative to the repository. The SKILL.md's frontmatter, body, `allowed-tools` and reference files are used exactly as for a skill in `~/.skillhook/skills`. |
| `prompt` | string | The body of an agent run, with the same `{{placeholders}}` as a SKILL.md body (`{{payload.x}}`, `{{job_dir}}`, …). |

Everything else is the [`skillhook:` block](skills.md#the-skillhook-block) of a SKILL.md, key for key: `description`, `runner`, `model`, `effort`, `cwd`, `timeout_seconds`, `auth`, `when`, `env`, `concurrency`, `priority`, `dedupe`, `claude`, `codex`, `shell`, `enabled`, `schedule`, `webhook`. Two defaults differ from a skill directory:

- `cwd` defaults to the repository (the directory containing `skillhook.yaml`), not the skill directory. A relative `cwd` is resolved against the repository; `~` and absolute paths work as usual. `defaults.cwd` from `skillhook.json` does not apply to hooks.
- The default secret variable is derived from the **hook** name: `SKILLHOOK_SECRET_<HOOK>`.

`description` defaults to the SKILL.md's description for `skill` hooks and to a line about the command otherwise. Without `auth` a hook expects `Authorization: Bearer $SKILLHOOK_SECRET_<HOOK>`, like a skill.

### `run` hooks

The command runs in the repository (or the hook's `cwd`) with:

- the payload on stdin, pretty-printed JSON (or the raw text body);
- the [job environment](runners.md#environment): `SKILLHOOK_PAYLOAD_PATH`, `SKILLHOOK_EVENT_PATH`, `SKILLHOOK_JOB_DIR`, `SKILLHOOK_PROMPT_PATH`, `SKILLHOOK_SKILL` (the hook name), `SKILLHOOK_SKILL_DIR` (the repository), `SKILLHOOK_TRIGGER`, plus the names listed in `env:`;
- the merged `PATH` that also finds tools in `~/.local/bin`, `/opt/homebrew/bin` and friends when the server runs as a service.

Exit code 0 makes the job `succeeded` with stdout as the result; anything else `failed` with the last stderr lines as the error; `timeout_seconds` (default 900) still applies. Payload data never reaches the command line: read it from stdin or `$SKILLHOOK_PAYLOAD_PATH` (`jq -r .pull_request.number "$SKILLHOOK_PAYLOAD_PATH"`). `run` cannot be combined with `runner` (other than `shell`) or `shell.command`.

```yaml
hooks:
  deploy:
    run: ./scripts/deploy.sh            # a script in the repository
    auth: { type: bearer }              # skillhook generates SKILLHOOK_SECRET_DEPLOY on link
    when:
      - { path: environment, equals: production }
  notify:
    run: ["python3", "scripts/notify.py", "--channel", "ops"]
    env: [SLACK_BOT_TOKEN]
    timeout_seconds: 60
```

### `skill` hooks

The SKILL.md keeps its own name (which must match its directory, as always), while the webhook gets the hook's name. This is how one skill can answer several webhooks with different filters, and how a skill that also serves Claude Code interactively (`.claude/skills/<name>/SKILL.md`) becomes a webhook without duplicating it:

```yaml
hooks:
  issue-opened:
    skill: .claude/skills/issue-triage
    when: [{ header: x-github-event, equals: issues }, { path: action, equals: opened }]
    auth: { type: github, secret_env: GITHUB_WEBHOOK_SECRET }
  issue-labelled:
    skill: .claude/skills/issue-triage
    when: [{ header: x-github-event, equals: issues }, { path: action, equals: labeled }, { path: label.name, equals: agent }]
    auth: { type: github, secret_env: GITHUB_WEBHOOK_SECRET }
```

Keys set on the hook replace the same keys of the SKILL.md's `skillhook:` block (a whole `claude:` or `when:` block is replaced, not merged). The skill directory stays the one passed as `--add-dir` and `{{skill_dir}}`, so `references/*.md` next to the SKILL.md keep working; the agent's working directory is the repository unless `cwd` says otherwise.

### `prompt` hooks

`prompt` is the whole body: skillhook prepends `# Skill: <name>`, appends the event block when the prompt does not reference the payload, and adds the unattended-run guardrails, exactly as for a SKILL.md. Use it for one-paragraph jobs; move anything longer into a `SKILL.md` and point `skill:` at it.

### Scheduled hooks

Any hook can also carry a `schedule:`; with `webhook: false` it has no URL at all and needs no secret. The server fires it on time, in the zone you name, and catches up slots missed while the machine slept. This is how a repository keeps its timers next to its webhooks:

```yaml
hooks:
  overdue-sweep:
    run: node tools/sweep.mjs
    webhook: false
    schedule: "*/30 * * * *"
  weekly-review:
    skill: .claude/skills/weekly-review
    webhook: false
    schedule: { cron: "0 16 * * 5", timezone: America/New_York, catch_up: latest }
```

A `skill:` hook inherits its SKILL.md's schedule; `schedule: false` on the hook cancels it. Fields, catch-up and overlap policies, the payload a scheduled run gets, and `skillhook schedules`: [schedules.md](schedules.md).

## Checking the file before it is committed

`skillhook projects check [dir] [--strict] [--json]` reads the repository's `skillhook.yaml` where it is written and needs nothing else: no server, no home, no secrets, no linked machine. It exits 1 on anything the server would refuse to load (invalid YAML or keys, a hook that does not compile, an undeclared `@skill`, a declared skill whose SKILL.md is missing or misnamed). With `--strict` it also exits 1 on setups that load but fail later:

- a script a `run:` names (`$SKILLHOOK_SKILL_DIR/…`, or a relative path when the hook runs in the repository) that is not in the repository;
- a `cwd` or a command that spells out one person's home directory (`/Users/<name>/…`, `/home/<name>/…`), which exists on no other machine;
- a webhook with `auth: none` that `allow_ips` does not limit to `localhost`;
- a scheduled hook that reads like a pilot, trial, experiment, campaign, study or canary and never ends ([schedules.md](schedules.md#ending-a-schedule)).

Run it in CI and in a pre-commit hook, so the next edit, a person's or an agent's, is checked before it reaches the machines:

```yaml
# .github/workflows/skillhook.yml
on: { pull_request: { paths: [skillhook.yaml, ".claude/skills/**"] } }
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npx -y @meterapp/skillhook projects check --strict
```

`skillhook skills validate` is the machine-side counterpart: it adds what only the machine knows (secrets set, names shadowed by another source).

## Linking

```bash
skillhook link [dir]            # default: the current directory; also accepts the path of the YAML file
skillhook link <remote> [--into DIR] [--no-refresh]   # clone into <home>/repos, link, keep current (github:owner/repo or a Git URL)
```

`link` validates the file, appends the absolute path to `projects` in `~/.skillhook/skillhook.json`, generates the secrets it manages (bearer, basic, generic hmac; skip with `--no-secret`), names the provider secrets you still have to paste, and prints every hook with its URL. Linking the same repository again is a no-op that re-prints the hooks. `skillhook unlink <dir>` removes the entry; the hooks answer `404` at once and the repository is not touched. `skillhook projects` lists what is linked; `skillhook projects init [dir]` writes a starter file and links it. The MCP tools are `link_project` (with `init: true` to scaffold), `unlink_project` and `list_projects`.

Precedence and reloads:

- Routing order is `~/.skillhook/skills` first, then linked repositories in the order of `projects`. A name that is already taken is reported (`hook "deploy" in …/skillhook.yaml is shadowed by …`) by `skills list`, `skills validate`, `doctor` and the server log, and that later definition is not served. Rename one of them.
- The server re-reads `projects` when `skillhook.json` changes, and a repository's hooks when its `skillhook.yaml` or a referenced `SKILL.md` changes. `git pull` on the repository is enough to deploy a hook change.
- A `skillhook.yaml` that stops loading (a syntax error, an unknown key, two merges that each passed alone) does not take the repository's hooks down: the running server keeps serving the last version that loaded, whole, until the file loads again. `skills list`, the `project` health check and the server's `GET /skills` name the error meanwhile. That version is kept in memory, so a server started while the file is broken serves none of its hooks. Deleting the file, or unlinking the repository, still stops them at once. To stop a hook in a hurry, check that the edit loads (`skillhook projects check`).
- A repository that has moved or lost its file shows as an error in the same places; `unlink` it or restore the file.

Several machines can link the same repository; each has its own URL, secrets and job history, and all serve the same hooks. A hook that must run on only one machine can be disabled elsewhere with a machine-local skill of the same name in `~/.skillhook/skills` (`enabled: false`), which shadows it.

## Prompting a project

A linked repository can also be given work directly, without a hook: a prompt is an instruction for an agent working
in its directory, and a follow-up continues the same task later.

```bash
skillhook prompt web "Find why the login test is flaky and open a pull request with the fix."
skillhook jobs follow-up 20261208T101500Z-a1b2c3 "Also add a regression test."
```

- The project is named by its directory's name, `owner/repo` for a checkout `skillhook link <remote>` made under
  `<home>/repos`, a trailing part of its path, or the directory itself. Only linked projects qualify:
  `skillhook projects` lists them, and Skillhook Cloud sees their names in the machine's snapshot.
- The prompt becomes an ad-hoc job (`skill: prompt`, `project: <name>`) run with the machine's default runner
  (`--runner`, `--model`, `--effort` to choose) in the checkout as it is: unlike a hook, it does not fetch `main`
  first, so the agent sees what is there. Placeholders such as `{{job_dir}}` work as in a `prompt:` hook.
- The job's id is the task's thread. `jobs follow-up` takes any job of the task and reaches its latest job: the answer
  when that job is asking a question, queued until it ends when it is running (all the follow-ups it got continue its
  session together), or a new job (`trigger: resume`, the same `thread_id`) that reopens the finished session now.
- The same works through the server (`POST /prompt`, `POST /jobs/<id>/follow-up`), the MCP tools `prompt_project`
  and `follow_up_job`, and Skillhook Cloud (`job.prompt`, `job.followup`), which is how an always-on agent can hand
  out work across repositories and keep track of it.

## Secrets

`skillhook.yaml` names secrets (`secret_env`) and never contains them. Values live in `~/.skillhook/.env` on each machine: `skillhook secret generate <hook>` for a bearer token, `skillhook secret set NAME` for a provider's signing secret or an API key listed in `env:`. `skillhook doctor` reports a hook whose secret is missing (its webhook answers `503 skill_not_configured` until it is set).

## Seeing what runs where

| Where | What it shows |
|---|---|
| `skillhook.yaml` in the repository, and its git history | The intended mapping, reviewable in pull requests. |
| `skillhook projects` | Each linked repository with its hooks: runner, kind (`run`, `skill`, `prompt`), auth, URL, and any error; and its declared skills with the hooks that use each. |
| `skillhook skills list` | Every routable name with a `source` column (the skills directory or the repository). |
| `skillhook skills show <hook>` | The effective settings, the source file, and for `skill` hooks the SKILL.md path. |
| `GET /skills`, MCP `list_skills` / `list_projects` | The same as data: each skill carries `source: {type, dir, file, kind}`. |
| `skillhook jobs list` | Runs by hook name; `jobs show <id>` prints the working directory and the exact command. |
| `skillhook schedules list` | Every hook with a `schedule:`: cron, zone, next due, last run and its status. |

## Editor support

The first line of the starter file points editors at the JSON Schema: `# yaml-language-server: $schema=https://raw.githubusercontent.com/MeterApp/skillhook/main/schema/skillhook.yaml.schema.json` (VS Code with the YAML extension, JetBrains IDEs). The schema ships in the npm package as `schema/skillhook.yaml.schema.json`.

## Troubleshooting

### `No skillhook.yaml or skillhook.yml in …`

`link` needs the file to exist. Create it with `skillhook projects init <dir>` or write it by hand.

### `hook "x" in … is shadowed by …`

Two sources define the same name. Skills in `~/.skillhook/skills` win over repositories, earlier repositories over later ones. Rename the hook, or remove the other definition.

### `Hook "x": skill directory … does not exist`

`skill:` is resolved relative to the repository (the directory containing `skillhook.yaml`). Check the path and that the directory holds a `SKILL.md` whose `name` equals the directory name.

### The webhook answers `404` after `git pull`

The file was renamed or the hook removed, or the repository was unlinked on this machine. `skillhook projects` shows what is served; `skillhook skills validate` shows why something is not.

### A `run` hook fails with `command not found`

The service's `PATH` is fixed at install time plus the standard tool directories. Use an absolute path in `run`, or a script in the repository that sets up its own environment.
