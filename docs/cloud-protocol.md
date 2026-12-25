# Skillhook Cloud protocol

The messages between a machine and Skillhook Cloud, as zod schemas in `src/cloud/protocol.ts`, exported as `@meterapp/skillhook/protocol` (no Node built-ins, so the cloud can import it in any runtime). `PROTOCOL_VERSION` is 1; the cloud answers `426 upgrade_required` with `min_protocol_version` to a machine that is too old, and keeps accepting older versions within its supported range. The cloud's public API (`/api/v1`, organisation API keys), which `skillhook cloud login|overview|machines|jobs|job|tools|<tool>|secret` and `skillhook mcp --cloud` use, is the cloud's own and not part of this protocol; skillhook parses its answers loosely and takes its tools from the cloud's catalogue (`GET /api/v1/tools`) at run time ([cloud.md](cloud.md#the-whole-organisation-with-an-api-key)).

## Transport

All requests originate on the machine.

| Request | Purpose |
|---|---|
| `POST /api/agent/pair` | `PairRequest` (a pairing code from the dashboard, or a token) → `PairResponse` (`machine_id`, `machine_token` shown once, `mode`, `dashboard_url`). |
| `POST /api/agent/sync` | `SyncRequest` → `SyncResponse` (or `SyncError`). The machine's heartbeat, event upload, command channel and hosted-ingress channel, all in one; `wait: true` lets the cloud hold the request up to `LIMITS.long_poll_seconds` (25) when it has nothing to say. `Authorization: Bearer <machine_token>`, `x-skillhook-protocol: 1`. |
| `PUT /api/agent/artifacts/<job>/<name>` | Chunked upload of a job artifact for `job.artifact`: `application/octet-stream` bodies of `LIMITS.artifact_chunk_bytes` (1 MiB), in order, each with `Content-Range: bytes <start>-<end>/<total>` and `x-skillhook-sha256` (hex SHA-256 of the whole, already scrubbed, file); at most `LIMITS.max_artifact_bytes` (32 MiB). |
| `POST /api/agent/disconnect` | Revoke the token (`skillhook cloud disconnect`). |
| `GET /api/agent/skills` | `AssignedSkillsResponse` `{ok, skills: [{name, sha256, allow_unauthenticated?}]}`: the [cloud-managed skills](cloud.md#cloud-managed-skills) the cloud assigns to this machine. Sent on connect, at every snapshot interval and on `skills.sync`, only with `cloud.managed_skills` and a policy that allows `skills.sync`. |
| `GET /api/agent/skills/<name>` | `AssignedSkillResponse` `{ok, skill: {name, sha256, allow_unauthenticated?}, definition}` with the whole `Definition`; `304` when `If-None-Match: "<sha256>"` names the current one, `404 not_assigned` when the skill is not assigned to this machine. Sent for each skill the listing shows as new or changed, and once right before every job of a cloud-managed skill (five-second timeout). |
| `POST /api/agent/issues` | `IssueReportRequest` → `IssueReportResponse`: a problem report from a person on the machine (`skillhook cloud report`, MCP `cloud_report_issue`), never from the link. `Authorization: Bearer <machine_token>`, a JSON body of at most `LIMITS.max_issue_report_bytes` (64 KiB). See [Issue reports](#issue-reports). |

### Optional WebSocket for idle delivery

A successful sync with request header `x-skillhook-socket: v1` can return a short-lived opaque ticket in the same
response header. When absent, keep using HTTPS. The machine opens `/api/agent/socket` on the same cloud with
`wss:` (`ws:` only for loopback tests). Send the ticket as the first text frame. Never log it or put it in a URL.
The machine token stays on HTTPS. The Cloud service checks the backing credential again before claiming work.

- After `ready`, send one `pull` while idle. Cloud sends a single v1 `SyncResponse` containing work and an empty
  acknowledgement. Only HTTPS answers can acknowledge uploads, change hints, rotate tokens or send notices.
- To interrupt a pull, send `cancel` and wait for `cancelled` or the work already being claimed. Process that work
  through the usual local policy, delivery verifier and ledgers. Send results and acknowledgements over HTTPS.
- Answer `ping` with `pong`. On a stalled or broken socket, return to HTTPS long-polling and retry the upgrade
  with randomized backoff. Refresh machine status over HTTPS at least once a minute while idle. A normal server
  retirement requests a fresh ticket. An interrupted transfer uses the usual lease and redelivery rules.

### Independent ingress

Send `x-skillhook-ingress: v1` with the ticket request. Only `ready+ingress` enables this mode. Plain `ready`
keeps the idle protocol above. The socket may send one ingress-only `SyncResponse` immediately. Local events
cancel only the command pull. An `ingress` frame allows Cloud to send one further batch. Installed clients may read one batch ahead
while the preceding batch is admitted. Both batches enter the same ordered admission queue immediately. The socket worker keeps only a count of
outstanding batches, so a reconnect cannot discard a batch waiting on an earlier one. A credit never acknowledges a delivery. Only confirmed receipts release sealed payloads.
While active, uploads carry `x-skillhook-ingress: socket` so Cloud reserves webhook claims for the socket.

A separate writer sends `POST /api/agent/ingress-acks` with the machine bearer and a JSON array of one to
`LIMITS.max_ingress_items` protocol `IngressAck` records. Only `{ok: true}` confirms the batch. On failure,
keep the ledger and revert to ordinary sync. Local transient failures still have no receipt.

## `SyncRequest`

| Field | Content |
|---|---|
| `protocol_version` | `1` |
| `sent_at` | The machine clock (the cloud derives skew). |
| `wait` | Nothing is pending; the cloud may hold the request. |
| `machine` | `{id, hostname, os, arch, skillhook_version, node_version, started_at, public_url?}` |
| `status` | `{queue: {running, queued}, running_jobs, link: {state, reason?, mode, outbox_depth, dropped_total, watched_jobs}}` |
| `snapshot?` | On connect and every `cloud.snapshot_interval_seconds`: skills (each summary with `definition: {sha256, kind, bytes, files}` and its `source`, `{type: "cloud", sha256, installed_at}` for a cloud-managed one), skill errors, projects, schedules, effective config, health and readiness summaries, stats, and `managed?` (`ManagedSkillsState`: `{enabled, allowed, last_sync_at, skills: [{name, sha256, installed_at}]}`). The snapshot keeps fields it does not know (`.loose()`), so a newer machine that reports more still syncs with an older cloud. |
| `events` | Up to 200 `EventEnvelope`s: `{id: "<machine_id>:<seq>", seq, ts, machine_id, type, data}`; `seq` increases by one per durable event, `null` for transient `job.output`. Types: the server's own `delivery.received`, `job.*`, `schedule.*`, `skill.changed` (with `definition_sha256`), `skills.synced`, `config.changed`, `health.changed`, `runners.changed`, `account.changed`, `account.updated` (scrubbed as [cloud.md](cloud.md#accounts) lists), plus `link.started`, `link.stopped`, `health.report`, `job.output`. |
| `command_results` | Up to 50 `{command_id, ok, result?, error?: {code, message, hint?}, sensitive?, sealed?, started_at, finished_at, duration_ms}`; re-sent until acknowledged. |
| `ingress_acks` | `{id, outcome, http_status, job_id?, code?, reason?}` for hosted-ingress deliveries processed since the last sync. |
| `ack.commands_received` | Command ids received (the cloud stops re-sending them). |

## `SyncResponse`

| Field | Content |
|---|---|
| `ack.events_through` | Every event with `seq` ≤ this is durable on the cloud; the machine drops it from its outbox. `ack.command_results` lists result ids stored. |
| `commands` | Up to 50 `{id, type, args?, issued_at, expires_at?, timeout_ms?, requested_by?}`. The machine validates `args` against `COMMAND_ARGS[type]`, checks the policy (`commandAllowed`), runs them one at a time, and answers with a `CommandResult` in a later sync. |
| `ingress` | Up to 20 hosted-ingress deliveries `{id, skill, received_at, method, path, query, headers (raw), body_base64 (≤ 1 MiB), content_type, source_ip}`, fed through the ordinary webhook pipeline (signature verified with the local secret, dedupe, `when` filters, queue) and acknowledged in the next sync. |
| `next_poll_ms` | When to sync again if nothing is pending. |
| `hints?` | Only ever reduce or inform: `snapshot_interval_s`, `health_interval_s`, `upload_payloads: false`, `upload_artifacts: false`, `max_event_bytes`, `max_batch_events`, `mode: interactive \| idle`, `ingress_urls` (per skill). |
| `rotate?` | `{token, old_valid_until}`: a new machine token to store; the old one keeps working until then. |
| `notice?` | A line for the server log. |

Errors are `SyncError` `{ok: false, error, message?, retry_after_ms?, min_protocol_version?}` with HTTP status: `401 invalid_token` and `403 machine_disabled` stop the link until the config or the token changes; `413 payload_too_large` halves the batch; `426 upgrade_required` retries in ten minutes; `429 rate_limited` honours `retry_after_ms`; `5xx`, network errors and a `403` without `machine_disabled` (a firewall in front of the cloud) back off exponentially (1 s to 60 s with full jitter).

## Transient output

`job.watch` makes the machine send `job.output` events with `seq: null` and an id of the form `<machine_id>:out:<uuid>`: `{job_id, stream, offset, chunk, eof?, status?, expired?}`. They ride along with the next sync, are never spooled to disk and are not re-sent if that request fails.

## Command results worth knowing

- `schedule.pause`, `schedule.resume`: `{schedule}`, the schedule's status as `schedules.list` gives it, with `paused: {at, by?, reason?, until?}` or `null`. Machines before 0.17.0 do not know these types, and a machine refuses a whole sync response that carries a command type it does not know, so the cloud must send them only to machines that report 0.17.0 or later.
- `definitions.get` (`{sha256: [...]}`, up to `LIMITS.max_definitions_per_command`): `{definitions: [{definition, name, source}], missing: [sha256]}`, each `definition` a `Definition` (`{sha256, kind: skill|hook, name, files: [{path, sha256, bytes, text?, text_omitted?}], bytes, files_omitted?}`; `DEFINITION_KINDS`, `isDefinitionPath`, `LIMITS.max_definition_*`); `missing` lists hashes no served skill has now. `denied_by_policy` while `cloud.upload_definitions` is false. `skill.get` answers with the same `definition` next to `content`, or `content_withheld`.
- `skills.sync`: the `SkillsSyncReport` `{at, reason, installed, updated, removed, unchanged, errors: [{name, error}]}`; `skill.adopt` (`{name, sha256}`): `{name, sha256, changed, created, previous?, kept_at}`. Both answer `denied_by_policy` with a hint while the machine does not pull (`cloud.managed_skills` off, or `skills.sync` not allowed). Like the schedule commands, these three types and the `skills.synced` event are new in the version that ships cloud-managed skills: send them only to machines reporting it or later.
- `skill.run`, `skill.test`, `delivery.replay`, `job.replay`, `schedule.run`: `{accepted: true, job_id, …}` (a replay whose filters do not match: `{accepted: false, skipped: true, reason}`); the job itself is followed through its events.
- `job.answer`: `{job_id, delivered: live|resumed|recorded, answer, resume_job_id}`.
- `clis.get` (`{cli?, refresh?}`): `{checked_at, managers: {brew, npm}, clis: [{id, name, service, docs, installed, version, manager, install_with, latest, update_available, signed_in, identity, auth, detail, login: {browser, input, token: [{env, label}], manual}, operation, checked_at}]}`; `cli.install`, `cli.update`, `cli.login`, `cli.login.input`, `cli.logout`, `cli.cancel` (`{cli, …}`, `control`): `{cli, operation: {id, kind, method?, state, started_at, finished_at?, url?, code?, needs_input?, message?, output_tail?}}` at once, `state` one of `CLI_OPERATION_STATES`; the operation goes on in the background and the next `clis.get` reports it. `sealed` arguments are sealed to the machine's key like `secret.set`'s. These types are new in 0.20.0: send them only to machines reporting it or later ([clis.md](clis.md)).
- `job.close`: `{job_id, closed: {at, by?, reason?}}`; the job's next `job.updated` (`fields: ["closed"]`) carries the record with `closed`, which no longer waits. `conflict` when the job is not waiting or still running, `not_found` when the machine has no such job. Machines before 0.18.0 do not know this type, and a machine refuses a whole sync response that carries a command type it does not know, so the cloud must send it only to machines that report 0.18.0 or later.
- `job.prompt`: `{accepted: true, job_id, thread_id, project, runner}`; `not_found` for a project the machine has not linked (the message lists the linked ones), `conflict` for a name several share, `invalid_args` for an empty prompt. `snapshot.projects[].name` is the name to send.
- `job.followup`: `{job_id, thread_id, delivered: live|queued|resumed, resume_job_id}`, `job_id` the task's latest job, which the follow-up reached. Every job of a task carries `thread_id` (absent on the first, whose own id is the thread); `job.queued` of the resume job says it. `not_found` for an unknown job, `conflict` when another process runs it.
- `job.prompt` and `job.followup` are new in 0.24.0: send them only to machines that report 0.24.0 or later.
- Since 0.30.0 a `job.prompt` can include `pool: {account, seat}` with `runner` set to `claude` or `codex`.
  Both IDs follow the account name grammar. Only send this to machines that report a matching
  `cloud.pool_seats[account]` for that exact project. Older machines reject the field. The optional job
  record `resources` and snapshot `stats.capacity` fields are additive on protocol 1.
- `config.patch`: `{applied, restart_required_keys, pending_restart}`.
- `secret.generate`: `{secret_env, existed, generated}` with the value in the result's `sealed` field only, `sensitive: true`. It and `secret.set` answer `denied_by_policy` for the machine's own credentials (`SKILLHOOK_CLOUD_*`, `SKILLHOOK_ADMIN_TOKEN`) by any name.
- `job.artifact`: `{job_id, name, bytes, text, truncated}` inline, or `{job_id, name, uploaded: true, bytes, sha256, chunks}`. While webhook bodies may not leave the machine (`cloud.upload_payloads: false`, or the hint `upload_payloads: false`), `payload`, `event` and `prompt` answer `denied_by_policy`, and `job.get` leaves them out of `artifacts` and names them in `artifacts_withheld`.
- `service.restart`: `{restarting: true, when, wait_seconds, running}`; the restart begins once a sync response acknowledges this result (or 15 seconds later).

## Ordering and idempotency

Events carry a per-machine `seq`; the cloud de-duplicates on `(machine_id, seq)`, the machine on command ids and ingress ids, and both sides re-send until acknowledged, so a lost response is never lost work.

## Command classes and policy

`COMMAND_CLASS` says what each command type needs: `read` (both modes), `control` (`cloud.mode: control` or an entry in `cloud.allow_commands`) or `allow_list` (`secret.set`: only with an explicit entry). `cloud.deny_commands` wins over everything; patterns are exact types, `prefix.*` or `*`. `commandAllowed(type, policy)` in `src/cloud/config.ts` is the single implementation.

## Issue reports

`POST {cloud.url}/api/agent/issues` with `Authorization: Bearer <machine_token>` and a JSON `IssueReportRequest` of at most `LIMITS.max_issue_report_bytes` (64 KiB), which the machine sends only when a person asks for it:

| Field | Content |
|---|---|
| `title` | 1 to 200 characters. |
| `body?` | At most 20,000 characters. |
| `kind?` | `ISSUE_KINDS`: `bug`, `question`, `feature`, `other`; the cloud defaults to `bug`. |
| `severity?` | `ISSUE_SEVERITIES`: `low`, `normal`, `high`, `urgent`; the cloud defaults to `normal`. |
| `contact_email?` | An email address, at most 320 characters. |
| `job_id?`, `delivery_id?`, `skill?` | What the report is about: the machine's own job id, a delivery id, a skill name. References only. |
| `report_id?` | A client-generated idempotency key, 8 to 100 of `A-Z a-z 0-9 _ -`: a retry with the same `report_id` returns the original report instead of filing a second one. |
| `diagnostics?` | `IssueDiagnostics`: `skillhook_version`, `node_version`, `os`, `arch`, `mode`, `link {state, reason?, last_error? (≤ 500)}`, `runners [{runner, ready}]` (≤ 3), `health {ok, summary {ok, warn, fail, skip}, failing? [{id (≤ 200), status, message? (≤ 500)}] (≤ 50)}`; every field optional, unknown fields kept (`.loose()`). |

The request is strict (unknown fields are refused). The machine scrubs private `.env` values from the title, the body and the diagnostics before sending, like everything the link uploads, and never attaches payloads, logs, prompts or job output. The answer is `IssueReportResponse` `{ok: true, issue_id, number, url, acknowledged}`: the issue's id, its number and URL on the dashboard, and whether a confirmation email went out; it is the same for a new report and for a retry of one. `skillhook cloud report` generates a `report_id` (a UUID) per report and sends it with every attempt: it retries network errors, timeouts and `5xx` (three attempts in all), a `429` only after the `retry_after_ms` it asked for (when that is at most 15 seconds), and never another `4xx`. Errors have the agent API's shape (`{ok: false, error, message, retry_after_ms?}`, as `SyncError`): `401 invalid_token`, `403 machine_disabled`, `400 invalid_request`, `413 payload_too_large`, `429 rate_limited` (with `retry_after_ms`), `500 server_error`. The endpoint and its schemas are additive, so `PROTOCOL_VERSION` stays 1; a cloud without the route answers `404`, which the CLI reports as such.

## Sealed values

A `secret.generate` result (and a `secret.set` argument) is sealed to a recipient's X25519 public key: an ephemeral X25519 key pair, HKDF-SHA256 over the shared secret, AES-256-GCM; `{recipient_key, ephemeral_public_key, nonce, ciphertext}` as base64url. The cloud stores a sealed result for at most two minutes and only the recipient can open it.
