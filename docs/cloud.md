# Skillhook Cloud

Cloud requests keep their timeout through response-body reading. Machine sync answers are limited to 4 MiB of decoded bytes; other Cloud API answers are limited to 64 MiB (large inline artifacts fit within this bound). Oversized streams are cancelled with a `too_large` error before JSON parsing. Partial or unreadable answers are not acknowledged as completed work; the existing reconciliation and retry rules still apply. Body-read failures receive the same credential redaction and transport error handling as connection failures.

[Skillhook Cloud](https://skillhook.dev/?ref=skillhook-docs) is the hosted control plane for machines running skillhook, by the same team: every webhook and job of every machine in one place, health of the CLIs and their MCP servers, replay, stats, a playground for skills, remote configuration from a browser or from an MCP client, an inbox of the questions agents ask people, alerts, teams and roles, and hosted webhook URLs that keep deliveries while a machine is asleep or has no public URL. Its own documentation is at https://skillhook.dev/docs?ref=skillhook-docs (machines and pairing, hosted URLs, webhook history and replay, jobs and answers, alerts, teams, the API and its keys, the hosted MCP server, the CLI) and its plans at https://skillhook.dev/pricing?ref=skillhook-docs; the Free plan covers two machines. It is a separate service (`MeterApp/skillhook-cloud`); this document is about the machine side.

**Status.** The link is in this version: `skillhook cloud connect` pairs a machine, the running server keeps an outbound link to the cloud, uploads what happens, runs the commands below as far as `cloud.mode` and the allow/deny lists permit, and delivers webhooks that arrived at the machine's hosted URLs.

## Principles

- **Opt-in, outbound only.** A machine talks to the cloud only after `skillhook cloud connect` pairs it (a code from the dashboard) and only by opening HTTPS requests and an optional secure WebSocket to `cloud.url` (plain `http` only to a loopback address or with `SKILLHOOK_CLOUD_ALLOW_INSECURE=1`); the cloud never connects to the machine and never holds the admin token. It works behind NAT without Tailscale. Besides the link, [`cloud report`](#reporting-a-problem) and the [API-key commands and tools](#the-whole-organisation-with-an-api-key) send requests to the same URL when a person runs one or their agent calls one. Operators can also enable a [read before agent runs](#research-before-a-run).
- **Observe by default.** A freshly paired machine is in `mode: observe`: the cloud can read, not act. `--control` at pairing (what the dashboard's pairing page prints) or `cloud.mode: control` later lets it run skills, answer jobs, change the configuration and restart the server. `cloud.allow_commands` / `cloud.deny_commands` refine either mode per command type; the cloud cannot raise a machine's exposure, only the machine's own config can.
- **Payloads are data, secrets stay home.** Headers are redacted on the machine before anything is uploaded; every uploaded string is scrubbed against private values in `.env` and in the files `cloud.scrub_env_files` names, and the value of every credential-looking `NAME=value` (`…_TOKEN=`, `…_API_KEY=`, `…_SECRET=`: what a printed environment looks like) is blanked whether or not the machine knows it; webhook bodies (a delivery's, and a job's `payload`, `event` and `prompt`, which quotes it) travel only when both `cloud.upload_payloads` and the organisation's policy allow, and never beyond 256 KiB. What an agent writes is its own output and can quote anything it read, the body included: its transcript goes only with `cloud.upload_artifacts`, its result with the job record (the first 8 KiB). `SKILLHOOK_CLOUD_*` variables never reach a run, even when a skill lists them in `env:`. A secret the cloud asks skillhook to generate is sealed to the requester's key; the cloud never stores it in the clear.
- **Kill switches.** `cloud.enabled: false`, `SKILLHOOK_NO_CLOUD=1` in the server's environment, or `skillhook cloud disconnect` stop all traffic; the link never starts from `init`, from a job, or on its own. With `SKILLHOOK_NO_CLOUD=1` in its environment, `cloud report` and the API-key commands refuse to send anything too.

## Settings

| Key | Default | Meaning |
|---|---|---|
| `cloud.enabled` | `false` | Whether the running server keeps a link open. Written by `skillhook cloud connect` / `disconnect`; the server follows it within seconds, without a restart. |
| `cloud.url` | `https://skillhook.dev` | The service: Skillhook Cloud itself unless this names another deployment. `SKILLHOOK_CLOUD_URL` overrides it; plain `http` is accepted only for loopback addresses or with `SKILLHOOK_CLOUD_ALLOW_INSECURE=1`. |
| `cloud.machine_id` | unset | Assigned at pairing. |
| `cloud.mode` | `observe` | `observe` or `control`. |
| `cloud.allow_commands`, `cloud.deny_commands` | `[]` | Command types (`skill.run`, patterns like `job.*`, `*`) allowed regardless of mode, or refused regardless of anything. `secret.set` is never allowed without an explicit allow entry. |
| `cloud.upload_payloads` | `true` | Upload webhook payloads with deliveries (redacted headers; bodies at most 256 KiB). When false (or the organisation keeps no bodies), the job artifacts that hold the body (`payload`, `event`, and `prompt`, which quotes it) stay on the machine too; an agent's transcript can still quote it (`cloud.upload_artifacts: false` keeps transcripts home). |
| `cloud.scrub_env_files` | `[]` | More dotenv files whose values are scrubbed from every upload, as `.env`'s are: a shell profile's `~/.env`, an operations file. A runner's shell can hold variables skillhook never passed (Claude Code loads the login shell's profile), so name every file such a profile loads. |
| `cloud.upload_artifacts` | `true` | Let the cloud fetch job artifacts and live output. |
| `cloud.ingress` | `true` | Accept hosted-ingress deliveries (webhooks the cloud received for this machine). |
| `cloud.upload_definitions` | `true` | Answer `definitions.get` and the content of `skill.get`: the text of the skills this machine serves, so the dashboard shows every skill from its own copy ([Skill definitions in the cloud](#skill-definitions-in-the-cloud)). |
| `cloud.managed_skills` | `false` | Serve the skills the cloud assigns to this machine, pulled from the cloud into `<home>/cloud-skills` and checked against it before each run ([Cloud-managed skills](#cloud-managed-skills)). Pulling also needs `mode: control` or `skills.sync` in `allow_commands`. `false` stops serving them at once (their files stay on disk for when it is turned on again). |
| `cloud.require_fresh_definitions` | `false` | Fail a cloud-managed skill's job when the cloud cannot confirm its definition right before the run, instead of running the copy on disk. |
| `cloud.snapshot_interval_seconds` | `60` | How often the full snapshot (skills, schedules, config, health summary) is sent. |
| `cloud.health_interval_seconds` | `600` | How often a deep health report is sent (also sooner, at most once a minute, when a job falls back from a failed Claude Code login or a runner or account becomes usable or unusable). |
| `cloud.outbox_max_events` | `5000` | Events kept on disk while the cloud is unreachable. |

The machine token lives in `.env` as `SKILLHOOK_CLOUD_TOKEN` (an optional X25519 private key as `SKILLHOOK_CLOUD_PRIVATE_KEY`); both are written once by `skillhook cloud connect` and never printed again. An organisation API key that a person keeps with `skillhook cloud login` lives there as `SKILLHOOK_CLOUD_API_KEY`; the link never uses it. Like every `SKILLHOOK_CLOUD_*` variable, none of them ever reaches a run.

## Connecting

On the dashboard's pairing page choose *Control* or *Observe* and copy the command it prints:

```bash
skillhook cloud connect --code ABCD-EFGH --control --url https://skillhook.dev
```

`connect` sends the code with a description of the machine (hostname, OS, architecture, skillhook and Node versions, public URL), receives a machine id and a machine token, stores the token in `.env` as `SKILLHOOK_CLOUD_TOKEN` (mode 600, never printed), writes `cloud.url`, `cloud.machine_id`, `cloud.mode` and finally `cloud.enabled: true` to `skillhook.json`, and tells a running server to re-read its configuration; the link is up within seconds. Without `--control` the machine is paired in `observe` mode. `--url` (or `SKILLHOOK_CLOUD_URL`) names the deployment: the dashboard's command always does, and without it the machine pairs with Skillhook Cloud itself, `https://skillhook.dev`. `--token` pairs with a machine token instead of a code; `--force` pairs a machine that is already connected again.

```bash
skillhook cloud status        # enabled, URL, machine id, mode, token present, and the running server's link state
```

```bash
skillhook cloud disconnect    # cloud.enabled: false, token removed from .env and revoked, local spool deleted
```

`disconnect --keep-token` leaves the token in `.env`. `skillhook doctor` and `skillhook health` report a `cloud link` check: skipped when not connected, failing when `cloud.enabled` has no token, an `http` URL, or a revoked token or disabled machine, warning when no server runs, the link is degraded or events were dropped.

## Public environment configuration

The upload scrubber treats unknown `.env` values as private. If that file also contains public configuration, such as a
repository slug, declare its variable name locally so GitHub links remain usable:

```bash
skillhook config set cloud.public_env '["METER_REPO_SLUG"]'
```

Only list values you intend to make public. Credential names (token, secret, password, key, auth, cookie, credential,
signature) and `SKILLHOOK_*` names are refused. A public value that also appears under a private variable still gets
redacted. The cloud cannot change this setting. It applies live to subsequent uploads, artifact reads, diagnostics and
command results; already scrubbed cloud records need to be refreshed from the machine's original job, not guessed or
replayed (a replay runs the skill again).

## Feedback and reviews

The [feedback board](https://skillhook.dev/feedback?ref=skillhook-docs) is shared by every Skillhook organisation: ask for a feature, vote
for what others asked, report an issue with the request that failed, follow it to done. With the API key of
`skillhook cloud login`:

```bash
skillhook feedback list --kind feature --search retry         # the board: status, votes, comments
skillhook feedback request "Retry failed jobs automatically"  # lists similar requests first; --force files anyway
skillhook feedback upvote 12                                  # one vote per organisation; --remove takes it back
skillhook feedback comment 12 "We need this for on-call"
skillhook feedback report "Replays hang" --last --job 20261017T101500Z-a1b2c3
skillhook feedback show 12 · skillhook feedback mine
skillhook review --rating 5 --likes "The inbox" --dislikes "…" · skillhook reviews
```

Each is a tool of the cloud's catalogue (`list_feedback`, `request_feature`, `report_issue`, `upvote_feedback`,
`remove_feedback_vote`, `comment_on_feedback`, `get_feedback`, `list_my_feedback`, `submit_review`, `list_reviews`), so
`skillhook mcp --cloud` offers the same to an agent. `report --last` attaches the last request the cloud refused from
this computer (its request id, endpoint, status and error code, kept in `<home>/cloud-last-failure.json`); every report
carries the skillhook version, Node and the platform. Reports stay private to your organisation and the Skillhook team.
Machine-filed reports (`skillhook cloud report`, below) keep working and appear on the board too.

## Reporting a problem

A person on a paired machine can tell the Skillhook team about a problem without leaving the terminal:

```bash
skillhook cloud report "GitHub deliveries fail since the update" --body-file notes.txt --job 20260929T101500Z-a1b2c3 --email ada@example.com
skillhook cloud report "Where do hosted URLs come from?" --kind question --no-diagnostics
skillhook cloud report "Replays hang" --body - --dry-run < notes.txt     # print exactly what would be sent, send nothing
```

It sends one request, `POST {cloud.url}/api/agent/issues` with the machine token ([cloud-protocol.md](cloud-protocol.md#issue-reports)), carrying exactly:

- `title`: the argument (or `--title`), at most 200 characters;
- `body`: `--body TEXT`, `--body -` (stdin) or `--body-file PATH`, at most 20,000 characters;
- `kind` (`--kind bug|question|feature|other`; the cloud files a report without one as `bug`), `severity` (`--severity low|normal|high|urgent`; `normal`) and `contact_email` (`--email`), when given;
- `job_id` (the machine's own job id), `delivery_id` and `skill` (`--job`, `--delivery`, `--skill`), when given: references only, the job or delivery itself stays on the machine;
- `report_id`: a UUID generated for this report, the same on every attempt, so the cloud files it once however often it is retried;
- unless `--no-diagnostics`, `diagnostics`: `skillhook_version`, `node_version`, `os`, `arch`, the machine's `cloud.mode`, the link's `state`, `reason` and `last_error` (from the running server), whether each runner is ready (`{runner, ready}` only), and the health summary (how many checks are ok, warn, fail, skip) with the checks that fail or warn (`id`: the check's name, `status`, `message`: its detail line; at most 50). With a running server these are its cached answers; without one, a quick local check (the doctor's checks, no network probes) and the runners' readiness.

Every private value in `.env` is replaced with `[redacted]` in the title, the body, the references and the diagnostics before anything leaves, as for everything the link sends (a contact address that is itself a value from `.env` is refused). Nothing else goes: never payloads, logs, prompts, job output, command lines, environments or `.env` itself. `--dry-run` prints the JSON that would be sent. The answer is `Reported as #N: <url>` and whether a confirmation email went out; `--json` prints the cloud's answer (`{ok, issue_id, number, url, acknowledged}`). Network errors, timeouts and `5xx` answers are retried (three attempts), a `429` only when the cloud asks for a pause of at most 15 seconds, another `4xx` never.

It needs a paired machine (`cloud.enabled` and `SKILLHOOK_CLOUD_TOKEN`); on one that is not, pair it first or report the problem on the dashboard or through its hosted MCP server. It refuses under `SKILLHOOK_NO_CLOUD=1` and to a `cloud.url` that is not https. The MCP tool `cloud_report_issue` sends the same report for an agent the person asked to file one ([mcp.md](mcp.md)).

## The whole organisation with an API key

Everything the dashboard shows and does for an organisation (every machine's jobs, deliveries, alerts, health and
stats; answering agents, replaying, running and testing skills; skills, secrets, hosted URLs and machines) is a tool of
the cloud, and skillhook offers each one in a terminal and to an agent. They use an organisation API key (`shc_…`, which
`skillhook cloud login` gets by signing in with the browser, or one an admin made on the dashboard under Settings → API
keys), never the machine token: a paired machine cannot read the rest of its organisation, only someone holding a key
can. Its scope decides what it can do: `fleet:read` looks,
`fleet:run` also answers agents, runs, tests, replays and cancels, `fleet:admin` also changes skills, configuration,
hosted URLs, machines and settings and generates secrets.

```bash
skillhook cloud login                                   # signs in with the browser: approve the code, the new key is kept here; --url for another deployment
skillhook cloud login --key                             # keeps a key from Settings → API keys instead (asked for at a terminal; --key - reads stdin)
skillhook cloud overview                                # what needs a person: waiting agents, alerts, failing checks, failures, the day's numbers
skillhook cloud tools                                   # every tool this key has (and which a wider key would add)
skillhook cloud tools answer_job                        # one tool's parameters
skillhook cloud answer_job 20260929T101500Z-a1b2c3 "yes" --option yes
skillhook cloud get_stats --days 30 --json
skillhook cloud run_skill mac-mini triage --payload @event.json --wait-seconds 120
skillhook cloud save_skill mac-mini triage --content-file skills/triage/SKILL.md
skillhook cloud secret mac-mini triage                  # the skill's secret, generated there, opened only here
skillhook cloud machines
skillhook cloud jobs --waiting
skillhook cloud job 20260929T101500Z-a1b2c3
skillhook cloud logout                                  # forget the key here; revoke it on the dashboard to end it
```

### Setting up many machines

An admin or owner with an existing account can sign in from a private controller terminal without a browser.

```bash
skillhook cloud login --setup --email ADDRESS --org SLUG
```

Enter the code in the sign-in email at the prompt. Leave the link unopened. Add `--totp` to enter an authenticator code as well. The terminal sends the email address, then the codes, organisation slug and CLI name to `POST /api/auth/device/setup`. Never put an email or authenticator code in chat. For a non-interactive terminal, `--stdin` reads the codes on separate lines.

Setup authorises **every copy of the current admin key** for one hour. Use a dedicated `--dir` for the controller if its key is shared. With no key, setup signs you in and saves a new admin key. The extra permission expires after an hour. The admin key, issued keys and pairings last until revoked. Revoke the controller key in Settings to stop it sooner. An ordinary admin key alone cannot approve devices.

On each target, run one of these commands and keep the process running. The target polls for up to ten minutes.

```bash
skillhook cloud connect --no-browser                    # pair a worker without giving it a fleet key
skillhook cloud login --no-browser                      # CLI key only
skillhook cloud login --no-browser --connect --control --org SLUG  # CLI key and control pairing
```

Use each printed command on the controller, or collect the requests with `--json`. Each target writes one `machine_setup` event to stderr and its final result to stdout. Check the cloud URL and collect the `device` objects in a private JSON array, for example:

```json
[
  {"code":"ABCD-EFGH","mode":"observe"},
  {"code":"JKLM-NPQR","scope":"fleet:read"},
  {"code":"STUV-WXYZ","scope":"fleet:run","mode":"control"}
]
```

```bash
skillhook cloud approve_machine_setup --devices @devices.json --preview --json
skillhook cloud approve_machine_setup --devices @devices.json --json
```

Use up to 50 codes per batch. A public IP can start 20 requests per ten minutes. Stagger larger groups sharing an IP. Only approve requests you initiated on trusted machines. Preview shows each self-reported name and requested actions. Set `client` to require the same name when approving. Choose `fleet:read`, `fleet:run` or `fleet:admin` per login. Choose `observe` or `control` per pairing. Pin the expected workspace on the target with `--org SLUG`. This is required for control, which allows remote execution. Both ends must opt in. Check results by zero-based position. A batch with refusals exits nonzero and successful approvals stand.

The controller receives no device credentials. Only the target redeems its device code. Pairing adds the requested mode and whether a key is needed to the device request, then uses the one-time pairing code with `POST /api/agent/pair`. Start `skillhook serve` on each paired target or install its service. Check `skillhook cloud machines` on the controller.

For an agent, start or restart `skillhook mcp --cloud` on the authorised controller. Its `approve_machine_setup` tool accepts the same `devices` array and optional `preview`. Hosted OAuth apps can request setup through the consent screen. A target using local MCP can request just a CLI key with `skillhook_cloud_setup` and `no_browser: true`.

### Browser sign-in

**Signing in.** `skillhook cloud login` signs in with the browser, as RFC 8628 has devices do: it starts a sign-in at
the cloud (`POST /api/auth/device/code`, sending only the name this computer gives itself, `skillhook CLI on
<hostname>`, which becomes the key's name on the dashboard), prints the page and a code, and opens the page in the
browser with the system's opener (`open`, `xdg-open`; argv, never a shell; not over SSH, not on Linux without a display,
never with `--no-browser`). The person signs in there, checks that the page shows the same code, chooses the
organisation (one where they are an admin or owner: only they make keys) and the access (read, run or admin), and
approves or cancels. Meanwhile the CLI asks `POST /api/auth/device/token` with the device code every few seconds (five
seconds more after a `slow_down`, longer while the cloud cannot answer) for at most ten minutes; its first request after
the approval gets a new organisation API key, made by the cloud at that moment and handed over once. The link and the
code go to stderr, so `--json` keeps stdout for the result. A cloud from before browser sign-in says so, and `--key`
works there. In CI, use `--no-browser` for remote approval or provide an existing key.

`login` checks the key with `GET /api/v1/me` against the cloud `--url` names (else the one logged in to before, else
this machine's cloud: `SKILLHOOK_CLOUD_URL` or `cloud.url`, which is Skillhook Cloud itself, `https://skillhook.dev`,
unless it names another; when those two differ it asks for `--url` rather than send a key to the wrong one or sign in to
it) and keeps
both in `.env`, as `SKILLHOOK_CLOUD_API_KEY` and
`SKILLHOOK_CLOUD_API_URL` (mode 600, the key never printed); `logout` removes them. From then on the key goes to that
cloud and nowhere else: a `cloud.url` changed later moves neither the key nor this machine’s link. Only explicit pairing, including `login --connect`, changes the link. In CI, `SKILLHOOK_CLOUD_API_KEY` in the environment takes precedence, with `SKILLHOOK_CLOUD_API_URL`
there, else the cloud kept with the same key at login, else the machine's cloud. A key kept by skillhook 0.6 has no cloud
of its own either: it goes to the machine's cloud until the next `skillhook cloud login` (`cloud status` says so). A key
must look like one (`shc_` and then letters, digits, `-` and `_`), so a pasted second line or the machine token is
refused before anything is sent. HTTPS only (plain http only to a loopback address); they refuse under
`SKILLHOOK_NO_CLOUD=1`.

skillhook's own tools do not move the key or the link for an agent: the local MCP server refuses `cloud.*` settings in
`update_config` and `SKILLHOOK_CLOUD_*` names in `set_secret` and `generate_secret`, and no skill may name one of
skillhook's own credentials (`SKILLHOOK_CLOUD_*`, `SKILLHOOK_ADMIN_TOKEN`) as its `secret_env`. That is no boundary
against an agent that can run commands on this computer (a shell skill, a linked project's hook, a terminal): it acts
with your account's rights, `.env` included.

**Tools.** The cloud publishes its tools (`GET /api/v1/tools`: name, description, JSON Schema, the scope each needs), and
`skillhook cloud <tool>` runs one (`POST /api/v1/tools/<tool>`; `list-jobs` and `list_jobs` are the same), so a tool the
cloud adds works without a new skillhook. Only skillhook's own options may come before the tool's name; the words after
it are read with its schema: required parameters may be given as arguments in order, the others as `--param value` or `--param=value` (`--wait-seconds` or
`--wait_seconds`; `--` ends the flags); booleans are switches (`--waiting`, `--no-waiting`), numbers are checked, JSON
parameters (payloads, arguments) take a literal, `@file` or `-` for stdin, a long text takes `--param-file PATH`, and
`--input JSON|@file|-` gives the whole input (flags win over it). A text parameter takes the next word even when it
starts with a dash, except skillhook's own options (`--json`, `--help`/`-h`, `--version`/`-v`, `--dir`), which mean the
same wherever they stand: such a text goes after an equals sign, `--answer=--help`. The answer prints as indented text
(control characters and bidirectional overrides removed, as from every cloud command), or as the cloud sent it with
`--json` (where such characters are `\u` escapes, so the JSON is the same). A tool beyond the key's scope is refused before anything is sent.

**The MCP server.** `skillhook mcp --cloud` serves the same tools to an agent (the skillhook plugin registers it as
`skillhook-cloud`, next to this machine's own `skillhook` server): the catalogue is read when it starts, each call is
forwarded with the key, and the cloud validates, authorises and audits it as that key. Without a key it offers one tool,
`skillhook_cloud_setup`, which says what is missing and, without a working key, signs in with the browser like `cloud
login`: it opens the person's browser on this computer and gives the agent the link and the code to show them, and once
they approved, the key is kept in `.env` and the tools load. An agent never handles the key, and cannot choose the cloud
it signs in to (the key's, else the machine's). See [mcp.md](mcp.md#skillhook-cloud-skillhook-mcp---cloud).

**Secrets.** `skillhook cloud secret <machine> <skill|NAME> [--force]` (and the tool `generate_secret`) has the machine
generate a skill's secret and seal it to a key pair made for this one request: `POST /api/v1/machines/<m>/secrets` with
the public half, then `POST /api/v1/commands/<id>/claim` until the sealed value is there (the cloud keeps it two
minutes and hands it to this key once). Only this process holds the private half: the cloud stores and forwards the
sealed value and has no key to open it (as with the dashboard's own secrets, this relies on the cloud passing the
public key on unchanged). An existing secret is kept unless `--force` (which replaces it: the sender then needs the new
value). Only a skill's secret: the skill's name, a `SKILLHOOK_SECRET_*` variable, or a variable a skill on that machine
names as its secret; never the machine's admin token or a runner's key. It needs a `fleet:admin` key and a machine that
accepts `secret.generate` (control mode).

The fixed views:

| Command | Request |
|---|---|
| `cloud login` | `POST /api/auth/device/code`, then `POST /api/auth/device/token` every few seconds until the person approved the code (at most ten minutes), then `GET /api/v1/me` for the new key; with `--key`, `GET /api/v1/me` (the organisation, the key's name and scopes) |
| `cloud overview` | `POST /api/v1/tools/describe_cloud` |
| `cloud tools [tool]` | `GET /api/v1/tools` |
| `cloud machines` | `GET /api/v1/machines`: name, status, mode, skillhook version, last seen |
| `cloud jobs [--machine M] [--skill S] [--status ST] [--outcome O] [--waiting] [--limit N] [--before CURSOR]` | `GET /api/v1/jobs` with those filters (newest first; `--before` pages), and for the table `GET /api/v1/machines` for the machines' names |
| `cloud billing [--portal]` | `POST /api/v1/tools/get_billing` (`--portal`: `get_billing_link`): the plan, its renewal, every limit against its use, what the next plan adds |
| `cloud upgrade --plan pro\|business [--yearly] [--open]` | `POST /api/v1/tools/create_checkout_link` with a key; without one, `POST /api/v1/billing/checkout` with no credential (the plan's link, which signs the person in or up first). `--open` opens the link in the browser. Nothing is charged |
| `pricing [--json]` | `GET /api/v1/pricing?ref=agent-cli` with no credential, to the key's cloud or else the machine's |
| `cloud job <id>` | `GET /api/v1/jobs/{id}` (the machine's job id or the cloud's): status, outcome, the question waiting for a person, the answer, the result excerpt; and for the text `GET /api/v1/machines` for the machine's name |

Nothing from the machine goes with these requests beyond what the command or tool was given. A refused key (`401`) says
to run `skillhook cloud login` again, a missing scope (`403`) names it, a cloud from before the catalogue says so (the
fixed views still work there).

## What the link does

When Cloud offers a ticket, the running server opens a secure outbound WebSocket to the same host. While idle it
can receive a batch of commands and hosted webhooks directly. `skillhook cloud status` shows the active transport.
With a compatible Cloud, hosted webhooks arrive even during large event uploads and commands. The machine
confirms local delivery separately. `skillhook cloud status --json` reports `independent_ingress` on the link.
In installed builds the socket runs in its own Node worker. Another worker replays hosted requests through
the local HTTP listener, records durable receipts and sends them to Cloud. The socket worker may buffer one additional batch while local delivery is busy. The receipt worker can confirm an admitted
request even while a job is blocking the server thread. The link reports `webhook_workers` in
`skillhook cloud status --json`. A stalled server can still delay the initial admission and the final queue write.
If an upgrade fails, the connection goes quiet or the network blocks WebSockets, the machine keeps working over
HTTPS and retries the upgrade with backoff. No inbound port, tunnel setup or extra credential is required.

The machine uploads over `POST /api/agent/sync` and refreshes its status at least once a minute while idle. With
HTTPS alone, Cloud can hold an empty request open for up to 25 seconds ([cloud-protocol.md](cloud-protocol.md)).
Each request carries:

- **Events**: every delivery (the delivery record with redacted headers, and the body when `cloud.upload_payloads` allows it and it is at most 256 KiB), every job change (the job record without its command line; the result up to 8 KiB), progress lines (at most one per job every five seconds, questions and answers always), schedule and skill changes, configuration changes, health changes, runner readiness (checked once when the link connects, then whenever a job checks it) and the health of each [account](accounts.md) (`account.changed`, `account.updated`: checked once when the link connects, then whenever a job or a usage read learns something; [what travels](#accounts)), plus `link.started` / `link.stopped`.
- **A snapshot** on connect and every `cloud.snapshot_interval_seconds`: skill summaries (each with the content hash of its definition), projects, schedules, the effective configuration, the last health and readiness answers, a day of stats, and the [cloud-managed skills](#cloud-managed-skills) this machine serves.
- **A deep health report** every `cloud.health_interval_seconds`, and at the next sync (at most once a minute) after a job fell back from a failed Claude Code login or a runner or account became usable or unusable, so the alert on a failing check is not late.
- **Command results** and **hosted-ingress acknowledgements** (below).

Every string is scrubbed of private values in `.env` before it leaves, `authorization`, cookie, signature and token headers never leave, and command lines, environments and `.env` itself never do. Events wait in `jobs/.cloud/outbox.jsonl` while the cloud is unreachable (at most `cloud.outbox_max_events`, oldest dropped first and counted); a server restart loses nothing that was spooled. On errors the link backs off exponentially up to a minute, is reported `degraded` after three failures, stops on a revoked token (`401`) or a disabled machine (`403`) until the configuration or the token changes, halves its batches on `413`, honours `429`'s retry delay and waits ten minutes on `426` (update skillhook).

## Job resources

Job records can include [resource traces](operations.md#reading-a-jobs-resource-trace) alongside the existing
working directory. The machine sends numeric time samples and peaks, missed reads, optional directory sizes
and a later survivor check with up to 12 process IDs. A long run reports roughly once per minute and at exit.
The later check updates the same job. No process arguments, environments, individual file names or unrelated
processes are added. Only the machine can set `resource_tracing`. Choose `off` locally to disable it.

With [worktree tracking](operations.md#following-tests-into-another-worktree) enabled locally, the same counters
can be split by a configured label and immediate child name. The `resource_worktrees` mapping is excluded from
Cloud snapshots, events and config command results. The existing job working directory is still reported.
Cloud and the local MCP configuration editor cannot enable these measurements.

## Accounts

A machine can opt individual logins into [fleet routing](accounts.md#fleet-routing) by setting
`cloud.pool_seats` locally. A snapshot carries the configured seat IDs and approved project names with the
configuration and the current concurrency limit, reason and available host signals under `stats.capacity`.
This leaves the heartbeat compatible with older clouds. A pooled `job.prompt` is pinned to its chosen account.
While an account is enrolled Cloud cannot replace or remove its profile through `config.patch`. Change the
account on the machine or withdraw the seat first.

The dashboard shows whether each Claude Code / Codex account of `skillhook accounts` ([accounts.md](accounts.md)) can run, who it is, how much of its plan is left and what needs a person, from the events `account.changed` (an account became usable or stopped being so) and `account.updated` (a subscription lapsed, a run hit a usage limit, failed to log in or recovered, or its usage was read, by a probe or from a run), and from the read command `accounts.get` (the same report as `skillhook accounts`, or `skillhook accounts usage` with `usage: true`). A successful automatic subscription check sends a recovery event and resolves the billing alert. The link also sends the saved state of previously used accounts when it connects, including holds and resets that happened offline. For each account exactly this travels, through an allow-list (a field the accounts code adds later stays home until it is listed here):

- its name, runner, kind (`login`, `token`, `api_key`), label, whether it is disabled, whether it uses the runner's own directory (`default_dir`) and lives under `~/.skillhook/accounts` (`managed`), and the *name* of the `.env` variable holding a token or key (`secret_env`), never its value;
- its status (`ready`, `billing_lapsed`, `limited`, `expired`, `needs_login`, `missing_secret`, `not_installed`, `disabled`), the readiness answer (installed, version, logged in, method, expired, its detail and hint) and the attention items (`level`, `code`, `message`, `fix`: the command that fixes it);
- who it is logged in as: the plan, the subscription's paid-until date, the organisation's name, and the email **masked** to its first letter and domain (`a…@example.com`), here and in every other text about the account;
- its usage windows (`id`, `label`, `used_percent`, `resets_at`, `window_minutes`), credits (enabled, used, limit, balance, currency, unlimited), when they were read, and `limited_until` / `limited_reason`;
- the last use, success and failure (`kind`, `at`, the job's id, the CLI's message cut to 500 bytes), the jobs of the last 24 hours on it (counts and cost), the skills whose pool names it and the runners it is the default for.

Never: the account's directory or any other path (the CLI's binary, `CLAUDE_CONFIG_DIR`), its token, key or any `.env` value (every string is scrubbed like the rest of the link's uploads), a full email address, or anything the CLIs keep in the directory. `accounts.get` is a read command (allowed in `observe` mode); with `usage: true` it starts each subscription account's CLI once to read its usage, as `skillhook accounts usage` does, and keeps the answer.

## Hosted URLs

To set one up from a terminal: a person signs in at `https://skillhook.dev/pair` for a one-time code; `skillhook cloud connect --code XXXX-XXXX` on the machine; `skillhook cloud login` (the person approves a key with admin access, which creating a hosted URL needs); `skillhook cloud machines` for the machine's name; `skillhook cloud enable_hosted_url <machine> <skill>`, which `skillhook cloud get_hosted_url <machine> <skill>` reads back. Give the sender that URL and the skill's own secret. Creating a second URL for the same skill ends the first at once.

Temporary loopback transport failures, HTTP 429 rate limits and HTTP 5xx responses
remain unacknowledged, so Cloud can redeliver them after its lease expires and
until the hosted delivery expires (currently 72 hours). This does not retry a
finished agent task. Invalid signatures, explicit ingress opt-out, missing hook
credentials and authentication lockouts remain terminal. A trusted Cloud
delivery ID also deduplicates requests whose provider supplies no delivery ID,
including when the first job completed before its HTTP response was lost.

A skill can have a hosted webhook URL on the cloud (the dashboard creates it) in addition to, or instead of, its Tailscale URL. The cloud accepts the request, keeps it sealed until this machine collects it, and hands it over in a sync response; the link replays it to the local server as the original request (method, headers, body, query string without `wait`, the sender's address as `X-Forwarded-For`), so the signature is verified here with the local secret and deduplication, `when` filters and queueing apply exactly as for a direct webhook. The delivery record says `via: "ingress"` with the cloud's `ingress_id`, and the outcome goes back to the cloud with the next sync. A delivery the cloud sends twice is acknowledged again from `jobs/.cloud/ingress.json` and never run twice. `cloud.ingress: false` declines them (`503 ingress_disabled`). `?wait=` does not apply to hosted deliveries: the cloud has already answered the sender.

## Skill definitions in the cloud

The cloud keeps a copy of every skill a machine serves, so the dashboard shows and compares them from its own database and never has to ask a machine first. A **definition** is the text of the files that define one skill, identified by a hash of their content, never by a path: for a skill in `<home>/skills` the `SKILL.md` and the files next to it (no dotfiles, no symlinks, no `node_modules`); for a hook of a `skillhook.yaml` its own block of the file (as `hook.yaml`, with the file's `claude:` block) and, for a `skill:` hook, the SKILL.md directory it names at its path in the repository. The same files on three machines are one definition; a differing one is drift, and the cloud shows which machine runs which version and the diff between them.

Nothing is pushed blindly. Every skill summary (`GET /skills`, the snapshot) and every `skill.changed` event carries the definition's `sha256`; the cloud compares those hashes with what it has and asks for the ones it lacks with the read command `definitions.get` (up to twenty hashes at a time; `skill.get` also answers with the whole definition). The text travels scrubbed of private `.env` values like everything else, at most 256 KiB per file and 1 MiB per definition (larger or binary files are listed with their hash only). `cloud.upload_definitions: false` keeps the text on the machine: `definitions.get` answers `denied_by_policy` and `skill.get` says `content_withheld`; the hashes still travel, so the dashboard can tell two machines apart without reading either. The hash is also what `skillhook skills show` prints as `definition`, and `skillhook skills list --json` carries it per skill.

## Cloud-managed skills

A machine can also serve skills the other way round: the cloud is the source of truth and the machine pulls. A skill becomes **cloud-managed** when a person saves it on the dashboard, when a repository publishes it, or when the cloud adopts a skill the machine had in `<home>/skills` (`skill.adopt`, below). The machine keeps them under `<home>/cloud-skills/<name>/<sha256>/<name>/SKILL.md`, with the two earlier versions next to the current one and `.state.json` saying which is current; `skillhook skills list` shows them with the source `cloud <hash>`, `skillhook skills show <name>` the whole hash and when it was installed.

It is off by default. `cloud.managed_skills: true` turns it on (and `false` again stops serving every cloud-managed skill at once, files kept), and the pull also needs `cloud.mode: control` or `skills.sync` in `cloud.allow_commands`, since accepting a definition from the cloud is accepting code to run on this machine; `cloud.deny_commands: ["skills.*", "skill.adopt"]` keeps a control-mode machine on its own files. When on, the machine:

- **pulls on connect and at every snapshot interval**: `GET /api/agent/skills` lists what the cloud assigns to this machine (name and hash); what is new or changed is fetched with `GET /api/agent/skills/<name>`, what is no longer listed is removed (its files move to `jobs/.removed-skills/<name>-cloud-<time>/`). The result is the event `skills.synced` (`{reason, installed, updated, removed, unchanged, errors}`).
- **pulls when the cloud says so**: the control command `skills.sync` runs the same reconciliation now and answers with the report; the cloud sends it when someone saved a skill or a repository published one.
- **asks before every run**: right before a job of a cloud-managed skill starts, one request with `If-None-Match: "<installed hash>"` either confirms the definition (`304`), replaces it (`200`: the new one is installed and runs; a webhook job whose `auth`, `when`, `dedupe` or `webhook` changed meanwhile fails with `webhook policy changed since admission`, so the sender verifies again), or says the skill is no longer assigned (`404`: the job fails and the skill is removed). When the cloud cannot be asked, the copy on disk runs and the job record says `definition_fresh: false`; `cloud.require_fresh_definitions: true` fails the job instead. The record's `definition_sha256` and the run's `SKILLHOOK_DEFINITION` name the definition that ran. Admission (signature, filters, de-duplication) always uses the copy on disk: it must work in milliseconds and offline.

Every definition is checked before a file is written: every file's hash, the definition's digest, a `SKILL.md` at the root that parses with the skill's name, no dotfiles (nothing a tool run in that directory would read behind the skill's back), the size limits; the files are written completely before `.state.json` points at them. `auth: none` is refused unless the assignment carries `allow_unauthenticated`, a person's say-so, as with `skill.put`. A local skill of the same name in `<home>/skills`, or a hook of a linked repository, wins over the cloud copy and is reported as shadowing it (`skills list`, `doctor`, the dashboard), so a file on the machine is always the escape hatch. `skill.put` and `skill.delete` refuse a cloud-managed name: it is saved and unassigned on the cloud. Secrets never move: a cloud-managed skill names its `secret_env` and the value lives in this machine's `.env`.

`skill.adopt {name, sha256}` makes a skill of `<home>/skills` cloud-managed: the cloud, which already holds the definition from mirroring, names its hash; the machine checks that the file still hashes to it, installs it as the first cloud version and moves the home directory to `jobs/.removed-skills/<name>-adopted-<time>/`, so it no longer shadows the cloud copy. A hook of a linked repository is not adopted: the repository is published instead.

## What never leaves the machine

`.env` and its private values, the admin token, command lines and run environments, `authorization` / cookie / signature / token headers, job artifacts unless `cloud.upload_artifacts` allows them and a command asks, webhook bodies (deliveries, and a job's `payload`, `event` and `prompt`) unless `cloud.upload_payloads` allows them, the text of skills unless `cloud.upload_definitions` allows it (their content hashes always travel), and anything a command policy refuses. An agent's transcript and result are its own output: they can quote what it read, the body included.

## Commands the cloud may send

Read commands (both modes): `ping`, `health.get`, `snapshot.get`, `runners.get`, `accounts.get` (`{account?, refresh?, usage?}`, [what it answers](#accounts)), `skills.list`, `skill.get`, `definitions.get` (`{sha256: [...]}`, [skill definitions](#skill-definitions-in-the-cloud)), `delivery.list`, `delivery.get`, `job.list`, `job.get`, `job.artifact`, `job.watch`, `job.unwatch`, `job.progress.get`, `stats.get`, `config.get`, `secret.list` (names only), `service.status`, `logs.tail`, `schedules.list`, `update.check`, `expose.status`.

Control commands (`mode: control` or an allow entry): `skill.put`, `skill.delete`, `skills.sync`, `skill.adopt`, `skill.run`, `skill.test`, `delivery.replay`, `job.cancel`, `job.replay`, `job.answer`, `job.close`, `job.prompt`, `job.followup`, `config.patch`, `secret.generate`, `service.restart`, `schedule.run`, `schedule.pause`, `schedule.resume`, `update.install`.

Results are scrubbed like events. Each command runs once: its id is remembered in `jobs/.cloud/commands.json`, and a command the cloud sends again is answered from the kept result.

## Control mode

**Control mode gives the cloud, and everyone with access to this machine on the dashboard, the power to run code on the machine as the user who runs skillhook:** `skill.test` runs any SKILL.md, including `runner: shell` commands and agents with `bypassPermissions`, and `skill.put` installs one. Turn it on only for machines you would give those people a shell on. `cloud.deny_commands` narrows it (for example `["skill.put", "skill.test", "update.install"]` keeps running and answering installed skills while refusing new code), and `cloud.allow_commands` lets an `observe` machine accept a few chosen ones (`["job.answer"]` to answer the agents' questions from a phone and nothing else).

What each control command does, and the rules it adds on top of the policy:

| Command | Effect |
|---|---|
| `skill.run` | Runs an installed skill with the given payload as a new job (`trigger: api`, `source.method: CLOUD`, header `x-skillhook-cloud-user` with the requester's name). Answers `{accepted, job_id}` at once; the job's progress arrives as events. |
| `skill.test` | Runs a SKILL.md that is not installed, like `skillhook run --file` (`trigger: test`). |
| `delivery.replay`, `job.replay` | Replays a recorded delivery or an earlier job, like `skillhook deliveries replay` / `jobs replay` (`force` for a rejected delivery, `skip_filters`). |
| `job.cancel` | Cancels a queued or running job. |
| `job.answer` | A person's answer to a job waiting for one: delivered live, or a new job resumes the agent's session ([skills.md](skills.md#reporting-progress-and-asking-a-person)); `by` defaults to the requester's name. |
| `job.prompt` | Instructions for an agent in a linked project, by name (`{project, prompt, title?, by?, runner?, model?, effort?}`): an ad-hoc job in its directory, like `skillhook prompt` ([projects.md](projects.md#prompting-a-project)). Only linked projects qualify, so the cloud never picks a directory. Machines before 0.24.0 do not know it. |
| `job.followup` | A follow-up on a task (`{id, message, by?}`, `id` any of its jobs): live to a job asking a question, queued until a running job ends, or a new job continuing a finished one's session, like `skillhook jobs follow-up`. Machines before 0.24.0 do not know it. |
| `job.close` | Stops a finished job from waiting for a person without answering it (`reason`, `by` optional; `by` defaults to the requesting dashboard user). Machines before 0.18.0 do not know it. |
| `config.patch` | Changes `skillhook.json` like `PATCH /config`, except for `host`, `port`, `trust_proxy`, `runners`, `env_passthrough`, `projects`, `project_refresh` and `cloud`, which the cloud may never change. |
| `service.restart` | Restarts a server run by launchd / systemd once the cloud has the answer (`when: idle` pauses dispatch and lets running jobs finish up to `wait_seconds`, then resumes dispatch if jobs remain; `now` terminates them without waiting. Through version 0.10.4, even `idle` terminates jobs when the wait expires). |
| `schedule.run` | Fires a scheduled skill now. |
| `schedule.pause`, `schedule.resume` | Pauses a skill's or hook's `schedule:` (`{name, reason?, until?}`) or resumes it (`{name}`), like `skillhook schedules pause` / `resume`: nothing fires while paused, the webhook keeps working, missed slots are not caught up, and the pause survives repository pulls and restarts ([schedules.md](schedules.md#pausing-a-schedule)). `by` is the requester's name. The next sync carries a snapshot with the schedule's `paused`. |
| `update.install` | Installs a newer skillhook with the package manager that installed it; the server keeps running the old version until `service.restart`. |
| `secret.generate` | Generates a skill's secret (or any `ENV_NAME`) and returns it only sealed to the requester's key (`recipient_key`, required); the value never travels or rests in the clear. The machine's own credentials (`SKILLHOOK_CLOUD_*`, `SKILLHOOK_ADMIN_TOKEN`) are refused, by whatever name they are asked for (`admin`, a skill's, the variable's). |
| `skill.put` | Writes `skills/<name>/SKILL.md` after validating it. Never for a name that comes from a linked repository or is cloud-managed; `auth: none` needs `allow_unauthenticated`. No secret is created: `secret.generate` does that, sealed. |
| `skill.delete` | Removes a skill of `skills/` by moving its directory to `jobs/.removed-skills/<name>-<time>/`, where it can be restored. Never a cloud-managed skill: unassigning it on the cloud removes it here. |
| `skills.sync` | Reconciles the [cloud-managed skills](#cloud-managed-skills) with what the cloud assigns to this machine now, and answers with the report (`{reason, installed, updated, removed, unchanged, errors}`). `denied_by_policy` with the switch to flip while `cloud.managed_skills` is off. |
| `skill.adopt` | `{name, sha256}`: makes a skill of `skills/` cloud-managed, when its files still hash to what the cloud mirrored; the home directory moves to `jobs/.removed-skills/<name>-adopted-<time>/`. Needs `cloud.managed_skills` like `skills.sync`. |

| `cli.install`, `cli.update` | `{cli}`: installs a CLI of the catalogue ([clis.md](clis.md)) with Homebrew or npm, or updates it with the package manager that installed it. Answers `{cli, operation}` at once; the operation runs in the background and `clis.get` reports it. Never a command line from the cloud: `cli` names a catalogue entry. |
| `cli.login` | `{cli, method: browser\|token, sealed?}`: `browser` starts the CLI's own sign-in, whose link and code `clis.get` then reports; `token` opens `sealed` (a JSON object of the CLI's token variables, sealed to this machine's key) and keeps those variables in `.env` once the CLI accepts them. |
| `cli.login.input` | `{cli, sealed}`: the code a browser sign-in waits for (`needs_input`), sealed to this machine's key. |
| `cli.logout`, `cli.cancel` | `{cli}`: signs the CLI out (its kept tokens leave `.env`, its own sign-out runs), or stops its running operation. |

`clis.get` (`{cli?, refresh?}`, a read command) answers `{checked_at, managers: {brew, npm}, clis: [...]}` as [clis.md](clis.md#from-skillhook-cloud) lists: emails masked, no paths, scrubbed of `.env` values. Machines before 0.20.0 do not know `clis.get` or `cli.*`.

`secret.set` (a value sealed to this machine's key, created at pairing and kept in `.env` as `SKILLHOOK_CLOUD_PRIVATE_KEY`) is allowed only when listed in `cloud.allow_commands`, whatever the mode, and never for the machine's own credentials.

## Live output and artifacts

`job.watch` streams a job's `stdout` (or `stderr`) to the cloud as `job.output` events: complete lines, at most 64 KiB per job every two seconds, for at most five jobs at once, until the job ends (`eof: true` with its status) or `ttl_s` runs out (`expired: true`). `job.artifact` returns an artifact inline up to 256 KiB (`max_inline_bytes`) and uploads a larger one (up to 32 MiB) in 1 MiB chunks. Both are scrubbed of private `.env` values and need `cloud.upload_artifacts`.

Allow-list only: `secret.set` (a value sealed to this machine's key).

Restart recovery replays retained `interrupted` jobs as durable `job.finished` events on each new cloud-link session, including when recovery happened before pairing or a crash prevented the original publication. Events use the normal redaction and retry path. Duplicate terminal records are safe.

A job started with `skillhook run` runs in its own process, so the link reads it from disk: it is sent as `job.finished` with the first snapshot after it ends. One that ended while no server ran is sent at the next connection only when it waits for a person.

## Research before a run

On a paired machine the Claude and Codex guardrails ask improvement agents to check past results by topic, register their plan, link the PR and confirm production before recording a release. This covers project hooks, standalone skills, scheduled work, prompts and resumes. It grants no new permissions. Routine work and incident mitigation can continue when evidence is unavailable. Shell commands receive no research instructions.

For automatic retrieval on every project, sign into the paired organisation with `skillhook cloud login` and run `skillhook config set cloud.research true` locally. A read-only key suffices for the lookup. Keep write access and the reviewer's credentials separate. Only enable this on machines trusted with organisation research. Setting it to false disables the background read. The agent can still use its existing tools.

With this setting each agent attempt makes one read of `get_research` over HTTPS via the stored login, only when the saved URL matches the paired cloud. The request contains the machine ID and, for linked work, the project name. It sends no prompt, job body or response. The runner accepts at most five numeric references per group and fixed decision labels. It ignores unrecognised responses, errors and timeouts after three seconds. The local kill switch and disconnect disable the feature. Review the linked records for full evidence. A short list cannot establish that a test has never been tried.

## Connection and queue diagnostics

Run `skillhook cloud status` on the service host. The CLI's own Cloud access and the machine link can have different network paths and identities. A DNS, TLS, timeout, proxy or refused connection says nothing about the validity of a login. Check from the same process environment. A machine offline cannot update its Cloud status until the next sync. Local wake-ups do not cancel the failure delay or a server rate limit.

The queue reports the number of normal slots, oldest queued age and counts by gate. A queued job reports its last observed gate on the snapshot cadence (at most 20 changed jobs per snapshot). Each admission records a time and milliseconds by gate. Each interval has one reason, the first blocker found on a dispatch pass. Time before observation, including recovery after a restart, stays unobserved. These are scheduler decisions, not measurements of CPU or provider utilization.

Two built-in project prompts can run simultaneously in separate Git checkouts when the ordinary adaptive limit allows it. The second slot is unavailable to explicitly selected accounts and pool seats. Same-thread turns remain ordered and disk, checkout and account eligibility checks still apply. Existing installed skills keep their own concurrency rules. The machine never reroutes work to another host.

The 24-hour sample covers up to 2,000 recent jobs. The `phases` and `prompt_phases` stats use non-cumulative buckets with inclusive millisecond upper bounds and a final overflow bucket. Queue ends at admission, preflight at the recorded start, and run at finish. A start timestamp can also record an early failure. Review failed and missing starts separately. Coverage counts waits over 30 seconds with at most 5% unobserved time.

### Offline comparison

Run `node scripts/replay-prompts.mjs` for a synthetic 100-job comparison. Use `--stdin` with a JSON array of anonymized numeric records to compare recorded arrivals. Each record has `at` and positive `duration` in milliseconds and integer `root` and `thread` identifiers. Use eligible project prompts on a single host only and assign the same root to aliases. Do not include payloads, credentials, names or paths. The model holds durations fixed and assumes two ordinary slots are available. Check actual load, capacity changes and failure rates independently.
