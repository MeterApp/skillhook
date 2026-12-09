# CLIs

Agents work best with the command-line tools of the systems they reach: `gh` for GitHub, `vercel`, `supabase`,
`stripe`, `sentry`, `gcloud` and the rest. skillhook knows a catalogue of them, so a machine can say which are
installed, which version, whether a newer one exists and who each is signed in as, and can install, update, sign in
and sign out any of them, from the terminal (`skillhook clis`) or from Skillhook Cloud's **CLIs** tab on the machine.

A CLI signed in on the machine serves every skill and every linked repository on it: its own login lives in the home
directory of the user who runs skillhook, which every run shares, and a token kept by a sign-in reaches every run.

## The catalogue

| Id | CLI | Installs with | Browser sign-in | Token sign-in |
|---|---|---|---|---|
| `gh` | GitHub CLI | `brew install gh` | Device code (then `gh auth setup-git`) | `GH_TOKEN` |
| `vercel` | Vercel CLI | `npm i -g vercel` | Device code | `VERCEL_TOKEN` |
| `supabase` | Supabase CLI | `brew install supabase/tap/supabase` | — | `SUPABASE_ACCESS_TOKEN` |
| `stripe` | Stripe CLI | `brew install stripe/stripe-cli/stripe` | Device code (`stripe login`, then `--complete-device`) | `STRIPE_API_KEY` |
| `sentry` | Sentry CLI | `npm i -g sentry` | Device code | `SENTRY_AUTH_TOKEN` |
| `gcloud` | Google Cloud CLI | `brew install --cask gcloud-cli` | A link, then the code the browser shows | — |
| `wrangler` | Wrangler (Cloudflare) | `npm i -g wrangler` | — (answers only on the machine's `localhost`) | `CLOUDFLARE_API_TOKEN` |
| `firebase` | Firebase CLI | `npm i -g firebase-tools` | — | — (`firebase login` on the machine) |
| `eas` | EAS CLI (Expo) | `npm i -g eas-cli` | — | `EXPO_TOKEN` |
| `rc` | RevenueCat CLI | `brew install revenuecat/tap/rc` | — (answers only on the machine's `localhost`) | `RC_API_KEY` |
| `superwall` | Superwall CLI | `npm i -g superwall` | Device code (`login`, then `login --poll`) | `SUPERWALL_API_KEY` |
| `intercom` | Intercom CLI | `npm i -g @intercom/cli` | — | `INTERCOM_TOKEN` |
| `wabi` | Wabi (WhatsApp) | `npm i -g @meterapp/wabi` | Device code | — |
| `twilio` | Twilio CLI | `brew install twilio/brew/twilio` | — | `TWILIO_ACCOUNT_SID`, `TWILIO_API_KEY`, `TWILIO_API_SECRET` |

The catalogue is code (`src/clis.ts`): every command line in it is an argv array written there. Skillhook Cloud names
an entry by its id and nothing else, so it can never make a machine run a command of its choosing through this.

## In the terminal

```bash
skillhook clis                      # each CLI: version (→ newer one), installed with, signed in as
skillhook clis --refresh            # check again and ask each package manager for its newest version
skillhook clis install gh           # Homebrew or npm, as the catalogue says
skillhook clis update vercel        # with the package manager that installed it (Homebrew, npm or pnpm)
skillhook clis login gh             # the CLI's own sign-in, in this terminal
GH_TOKEN=… skillhook clis login gh --token   # keep a token instead (or KEY=VALUE lines on stdin)
skillhook clis logout gh
```

Every subcommand takes `--json`.

## From Skillhook Cloud

The machine's **CLIs** tab shows the same list, and an administrator of the organisation can install, update, sign in
and sign out from there. The machine must accept control commands (`cloud.mode: control`, or the `cli.*` commands in
`cloud.allow_commands`); reading the list works in `observe` mode too.

- **Install / update** run in the background on the machine (up to ten minutes) and report how they went.
- **Sign in with the browser** starts the CLI's own sign-in on the machine. The dashboard shows the link it printed and
  the code to check or enter there, so it can be approved from any computer; the CLI on the machine waits up to fifteen
  minutes and keeps the login wherever it keeps its own. When the CLI then asks for a code the browser shows
  (`gcloud`), the dashboard asks for it and sends it sealed to the machine.
- **Sign in with a token** seals the token in the browser to the machine's key (made at pairing): the cloud never sees
  it. The machine opens it, keeps it in `.env` under the CLI's own variable and checks it with the CLI; a token the CLI
  refuses is not kept, and the value that was there before stays.
- **Sign out** removes the tokens kept for the CLI and runs its own sign-out.

What the machine reports for each CLI: its id, name and documentation link, installed or not, its version and the
newest one its package manager knows, how it was installed (`brew`, `npm`, `pnpm`, `other`), whether it is signed in
and as whom (emails masked: `a…@example.com`), whether through a token (`auth: token`) or its own login, the check's
last line when it is not signed in, and the current operation (`running`, `waiting` with the link and code,
`succeeded`, `failed`, `cancelled`, `timed_out`, with the last 4 KiB its commands printed). Never a path, never a token
(every upload is scrubbed of `.env` values).

## Tokens

A token sign-in writes the CLI's variable to `<home>/.env` and records its name in `jobs/.clis.json`; every run then
gets that variable, the way runs get the CLIs' own logins from the home directory. Only names the catalogue lists for
some CLI can be written or passed this way. `skillhook clis logout <cli>` (or **Sign out**) removes them again. A
variable you put in `.env` yourself is not passed to runs unless a skill's `env:` or `env_passthrough` names it, as
before.

## On the machine

- The checks run each CLI's own status command (`gh api user`, `vercel whoami`, `supabase orgs list`, …) with the
  job environment's PATH and session basics plus the tokens above, at most every five minutes unless refreshed; a
  check that does not answer in fifteen seconds reads as unknown.
- No browser opens on the machine: sign-ins run with `BROWSER=true`. Homebrew runs with `HOMEBREW_NO_AUTO_UPDATE`.
- npm 12 skips a package's install scripts unless allowed, and exits 0 anyway, so an npm install passes
  `--allow-scripts=<package>` on npm 12 and later, and every install or update ends with `<cli> --version`.
- One operation per CLI at a time; a sign-in nobody approves is stopped after fifteen minutes, or by **Cancel**.
