# skillhook-authoring reference

Lookup tables for [SKILL.md](../SKILL.md): what each auth preset verifies, every placeholder, the `schedule:` block and dedupe.

## Auth presets and what each verifies

| `type` | Header(s) checked | Secret |
| --- | --- | --- |
| `bearer` (default) | `Authorization: Bearer <secret>`; `header:` names another header compared raw; `allow_query_token: true` also accepts `?token=` | skillhook generates it: `skillhook secret generate <skill>` |
| `basic` | `Authorization: Basic base64(user:password)` | the `user:password` string |
| `hmac` | `header` (default `x-signature-256`), `prefix` (`sha256=`), `encoding` hex/base64, `algorithm` sha256/sha1/sha512, optional `timestamp_header` (signs `<ts>.<body>`), `delivery_id_header` | generated, or the provider's |
| `github` | `X-Hub-Signature-256: sha256=<hex>`; delivery id `X-GitHub-Delivery` | the webhook secret typed into GitHub |
| `sentry` | `Sentry-Hook-Signature` (hex); delivery id `Request-ID` | the internal integration's Client Secret |
| `linear` | `Linear-Signature` (hex); delivery id `Linear-Delivery` | the webhook signing secret |
| `standard-webhooks`, `granola`, `svix` | `webhook-id` / `webhook-timestamp` / `webhook-signature` (`v1,<base64>`); svix also accepts `svix-*` | `whsec_…` |
| `stripe` | `Stripe-Signature: t=…,v1=…` | endpoint signing secret `whsec_…` |
| `slack` | `X-Slack-Signature` + `X-Slack-Request-Timestamp`; `url_verification` challenges are answered automatically | the app's signing secret |
| `none` | nothing — combine with `allow_ips` | — |

`secret_env` defaults to `SKILLHOOK_SECRET_<NAME>` (name uppercased, non-alphanumerics → `_`). Every type takes `allow_ips` (addresses or CIDRs); timestamped schemes take `tolerance_seconds` (default 300). Failed auth is `401`; a missing secret is `503 skill_not_configured`. Signature and authorization headers are stripped before the agent sees the request.

## Placeholders in the body

| Placeholder | Value |
| --- | --- |
| `{{payload}}` | pretty-printed JSON body (or the raw text); truncated inline past `jobs.inline_payload_max_bytes`, the file on disk is complete |
| `{{payload.a.b}}`, `{{payload.items.0.id}}` | one field: strings raw, objects and arrays as JSON, missing → empty |
| `{{payload_json}}` | compact JSON |
| `{{payload_path}}`, `{{event_path}}` | `payload.json` / `event.json` in the job directory |
| `{{headers}}`, `{{headers.x-github-event}}` | redacted headers (no auth or signature headers) |
| `{{query.foo}}` | a query-string parameter |
| `{{job_id}}`, `{{job_dir}}`, `{{skill_name}}`, `{{skill_dir}}` | run identity and where to write artifacts |
| `{{received_at}}`, `{{source_ip}}`, `{{delivery_id}}`, `{{trigger}}` | metadata; `trigger` is `webhook`, `cli`, `mcp`, `api` or `schedule` |

If the body never mentions `payload`, skillhook appends a `# Webhook event` section with metadata, `<webhook_headers>` and `<webhook_payload>`. As soon as you use `{{payload.x}}` it does not — quote what the agent needs yourself: `{{payload}}` in a fenced block for small payloads, or the key fields plus `{{payload_path}}` for large ones. References that render as multi-line JSON belong on their own line.

The agent's environment also carries `SKILLHOOK_JOB_ID`, `SKILLHOOK_JOB_DIR`, `SKILLHOOK_PAYLOAD_PATH`, `SKILLHOOK_EVENT_PATH`, `SKILLHOOK_SKILL_DIR`, `SKILLHOOK_TRIGGER` and `SKILLHOOK_RUNNER`, and the skill and job directories are added with `--add-dir` when `cwd` is elsewhere.

## Schedules

Work with no trigger (a sweep of overdue items, a weekday digest, a weekly report) gets a `schedule:` instead of, or next to, its webhook:

```yaml
skillhook:
  webhook: false                       # schedule-only: no URL, no secret
  schedule:
    cron: "5 9 * * 1-5"                # five fields or @hourly/@daily/@weekly/@monthly; read in `timezone`
    timezone: America/New_York
    catch_up: latest                   # slots missed while asleep: latest (default) | all (≤24) | none
    overlap: skip                      # previous run still going: skip (default) | queue
    until: 2027-01-15                  # optional: last day (in `timezone`) or instant it may fire
    max_runs: 200                      # optional: ends after this many scheduled runs
    stop_when_done: true               # optional: a run that reports "schedule_done": true ends it
```

The payload is skillhook's: `{ scheduled_for: <ISO instant>, schedule: { cron, timezone, slot: "2026-09-24T09:05", fired_at, caught_up, manual }, ...payload }`, so write the body around `{{payload.scheduled_for}}` or `{{payload.schedule.slot}}` and say what "now" means for the task. Each slot fires once (a restart or a repeated fall-back hour cannot double it); a newly added schedule waits for its next slot. Test with `skillhook schedules next <name>` (upcoming times) and `skillhook schedules run <name> --wait 60` (fires now with `manual: true`). Reference: docs/schedules.md.

## Dedupe

Dedupe runs before the filter. GitHub, Sentry, Linear and Standard-Webhooks senders carry a delivery id, and skillhook drops repeats of it for `jobs.dedupe_window_seconds` (24 hours). `dedupe: { path: note_id }` makes the *entity* the key instead — one run per note, issue or order, however many events arrive. Duplicates get `200 {"duplicate": true, "job_id": …}`.

Separately, after the filter, a delivery whose payload and query string equal those of a job of the same skill that is still queued or running is folded into that job (`200 {"duplicate": true, "in_flight": true, "job_id": …}`; with `?wait=` the caller gets that job's result). It runs again once the job has finished. This is on by default; set `dedupe: { in_flight: false }` only when each identical delivery must produce its own run (a button that queues one job per press).
