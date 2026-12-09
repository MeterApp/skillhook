// The command-line tools of third-party systems a machine's agents use (GitHub, Vercel, Supabase, Stripe, Sentry, …):
// a fixed catalogue of what each one is called, how it installs and updates, how it says who is signed in, and how it
// signs in without a terminal (docs/clis.md). Skillhook Cloud names an entry by its id and nothing else: every command
// line here is an argv array written in this file, never a shell and never text from outside. The parsers are pure and
// exported so captured real outputs pin them down in the tests; an answer they do not recognise is "unknown", never an
// error.

/** How a CLI installs: a Homebrew formula (or cask), or a global npm package. The first one whose manager exists wins. */
export type InstallSource = { manager: "brew"; formula: string; cask?: boolean } | { manager: "npm"; package: string };

/** What installed the binary on PATH, from where it really lives. `other`: neither (a vendor installer, a hand copy). */
export type PackageManager = "brew" | "npm" | "pnpm" | "other";

/** A credential a CLI reads from its environment: kept in `.env` and passed to every run (docs/clis.md, "Tokens"). */
export interface TokenField {
  env: string;
  label: string;
}

/**
 * Signing in with the browser of whoever asked, wherever they are: the CLI prints a link (and usually a code to enter
 * there) and waits until it is approved. Some print and exit, and a second command waits (`finish`); some then ask for a
 * code the browser shows, on stdin (`input`). A CLI whose browser sign-in only answers on `localhost` of the machine
 * (wrangler, RevenueCat's `rc`) has none here: the browser that approves it is not on the machine.
 */
export interface BrowserLogin {
  start: string[];
  finish?: string[];
  /** The sign-in asks for a code the browser shows; `cli.login.input` sends it. */
  input?: { label: string };
  /** The link to open: the first capture group, or the whole match. */
  url: RegExp;
  /** The code to check or enter on that page. */
  code?: RegExp;
  /** Run once signed in (gh: make git use the login). Failures are noted, not fatal. */
  after?: string[][];
}

export interface CliCheck {
  args: string[];
  /** Signed in or not from the check's exit code and output (default: exit code 0); `undefined` when it cannot tell. */
  signedIn?: (out: string, code: number | null) => boolean | undefined;
  /** Who is signed in, in the CLI's words (an email is masked before it leaves the machine). */
  identity?: (out: string) => string | undefined;
}

export interface CliSpec {
  id: string;
  name: string;
  /** The system it reaches. */
  service: string;
  bin: string;
  /** Where its own documentation is. */
  docs: string;
  install: InstallSource[];
  check: CliCheck;
  browser?: BrowserLogin;
  token?: TokenField[];
  /** Signs the CLI's own login out (a token kept in `.env` is removed either way). */
  logout?: string[];
  /** How to sign in at the machine itself, when neither way above is possible. */
  manual?: string;
}

const lines = (out: string) =>
  stripAnsi(out)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
const lastLine = (out: string) => lines(out).at(-1);

function json(out: string): unknown {
  const text = stripAnsi(out).trim();
  const start = text.search(/[[{]/);
  if (start === -1) return undefined;
  // A notice after the document (supabase: "A new version … is available") is not part of it: end at a closing bracket.
  for (let end = text.length; end > start; end = Math.max(text.lastIndexOf("]", end - 1), text.lastIndexOf("}", end - 1)) + 1 || start) {
    try {
      return JSON.parse(text.slice(start, end));
    } catch {
      /* try an earlier end */
    }
  }
  return undefined;
}

function field(value: unknown, ...keys: string[]): unknown {
  let node = value;
  for (const key of keys) {
    if (!node || typeof node !== "object" || Array.isArray(node)) return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return node;
}

const str = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);

const gcloudAccount = (out: string) => lines(out).find((line) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(line));

/** Colours and cursor movement, which some CLIs print even without a terminal. */
export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\u001b\][^\u0007]*\u0007/g, "");
}

/** `x.y.z` from a `--version` answer (the first one: `gh version 2.83.0 (2025-11-04)` → `2.83.0`). */
export function parseVersion(out: string): string | undefined {
  return /\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?/.exec(stripAnsi(out))?.[0];
}

/** -1, 0 or 1 for two `x.y.z` versions; a pre-release sorts before its release. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [main = "", pre] = v.split(/[-+]/, 2);
    return { parts: main.split(".").map((n) => Number(n) || 0), pre: pre !== undefined && v.includes("-") };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < Math.max(x.parts.length, y.parts.length); i++) {
    const d = (x.parts[i] ?? 0) - (y.parts[i] ?? 0);
    if (d) return d > 0 ? 1 : -1;
  }
  if (x.pre !== y.pre) return x.pre ? -1 : 1;
  return 0;
}

/** Which package manager installed a binary, from its resolved path (npm and pnpm before Homebrew: Homebrew's node keeps npm's globals under its prefix). */
export function managerOf(realPath: string): PackageManager {
  // pnpm's global bin holds shell shims (`~/Library/pnpm/bin/vercel`), not links into node_modules.
  if (realPath.includes("/pnpm/")) return "pnpm";
  if (realPath.includes("/node_modules/")) return "npm";
  // A cask may live under the prefix's share/ (gcloud-cli: /opt/homebrew/share/google-cloud-sdk).
  if (realPath.includes("/Cellar/") || realPath.includes("/Caskroom/") || realPath.includes("/Homebrew/") || realPath.startsWith("/opt/homebrew/") || realPath.startsWith("/home/linuxbrew/")) return "brew";
  return "other";
}

/** The link and code a browser sign-in printed so far, when it did. */
export function parseBrowserPrompt(login: BrowserLogin, out: string): { url?: string; code?: string } {
  const text = stripAnsi(out);
  const url = login.url.exec(text);
  const code = login.code?.exec(text);
  return { url: url ? (url[1] ?? url[0]) : undefined, code: code ? (code[1] ?? code[0]) : undefined };
}

/** The sample of Meter's tools (docs/engineering/agent-tools.md in its repository) every machine knows. */
export const CLI_CATALOG: readonly CliSpec[] = [
  {
    id: "gh",
    name: "GitHub CLI",
    service: "GitHub",
    bin: "gh",
    docs: "https://cli.github.com/manual/",
    install: [{ manager: "brew", formula: "gh" }],
    check: { args: ["api", "user", "--jq", ".login"], identity: (out) => lastLine(out) },
    browser: {
      start: ["auth", "login", "--web", "--hostname", "github.com", "--git-protocol", "https", "--skip-ssh-key"],
      url: /https:\/\/github\.com\/login\/device\b[^\s"']*/,
      code: /\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/,
      after: [["auth", "setup-git", "--hostname", "github.com"]],
    },
    token: [{ env: "GH_TOKEN", label: "Personal access token" }],
    logout: ["auth", "logout", "--hostname", "github.com"],
  },
  {
    id: "vercel",
    name: "Vercel CLI",
    service: "Vercel",
    bin: "vercel",
    docs: "https://vercel.com/docs/cli",
    install: [{ manager: "npm", package: "vercel" }],
    check: { args: ["whoami"], identity: (out) => lines(out).filter((line) => !line.startsWith("<") && !/^Vercel CLI/i.test(line)).at(-1) },
    browser: { start: ["login"], url: /https:\/\/vercel\.com\/oauth\/device\?user_code=[A-Z0-9-]+/, code: /user_code=([A-Z0-9-]+)/ },
    token: [{ env: "VERCEL_TOKEN", label: "Access token" }],
    logout: ["logout"],
  },
  {
    id: "supabase",
    name: "Supabase CLI",
    service: "Supabase",
    bin: "supabase",
    docs: "https://supabase.com/docs/reference/cli",
    install: [{ manager: "brew", formula: "supabase/tap/supabase" }],
    check: {
      args: ["orgs", "list", "-o", "json"],
      identity: (out) => {
        const orgs = json(out);
        if (!Array.isArray(orgs)) return undefined;
        const names = orgs.map((org) => str(field(org, "name"))).filter((name): name is string => Boolean(name));
        return names.length ? `${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}` : undefined;
      },
    },
    token: [{ env: "SUPABASE_ACCESS_TOKEN", label: "Access token" }],
    logout: ["logout", "--yes"],
    manual: "supabase login",
  },
  {
    id: "stripe",
    name: "Stripe CLI",
    service: "Stripe",
    bin: "stripe",
    docs: "https://docs.stripe.com/stripe-cli",
    install: [{ manager: "brew", formula: "stripe/stripe-cli/stripe" }],
    check: {
      args: ["config", "--list"],
      signedIn: (out, code) => (code === 0 ? /^\s*account_id\s*=/m.test(out) : undefined),
      identity: (out) => /^\s*display_name\s*=\s*'([^'\n]*)'/m.exec(out)?.[1] || undefined,
    },
    browser: {
      start: ["login"],
      finish: ["login", "--complete-device"],
      url: /https:\/\/[a-z.]*stripe\.com\/[^\s"']*device[^\s"']*/,
      code: /"verification_code"\s*:\s*"([A-Za-z0-9-]+)"/,
    },
    token: [{ env: "STRIPE_API_KEY", label: "Restricted key" }],
    logout: ["logout"],
  },
  {
    id: "sentry",
    name: "Sentry CLI",
    service: "Sentry",
    bin: "sentry",
    docs: "https://cli.sentry.dev",
    install: [{ manager: "npm", package: "sentry" }],
    check: { args: ["auth", "status"], identity: (out) => /Authenticated as ([^\n]+)/.exec(stripAnsi(out))?.[1]?.trim() },
    browser: { start: ["auth", "login"], url: /https:\/\/[a-z.]*sentry\.io\/oauth\/device\/[^\s"']*/, code: /Code:\s*([A-Z0-9-]+)/ },
    token: [{ env: "SENTRY_AUTH_TOKEN", label: "Auth token" }],
    logout: ["auth", "logout"],
  },
  {
    id: "gcloud",
    name: "Google Cloud CLI",
    service: "Google Cloud",
    bin: "gcloud",
    docs: "https://cloud.google.com/sdk/gcloud",
    install: [{ manager: "brew", formula: "gcloud-cli", cask: true }],
    // The answer is the active account's address, or nothing; gcloud also prints warnings (on stderr) that are not one.
    check: { args: ["auth", "list", "--filter=status:ACTIVE", "--format=value(account)"], signedIn: (out, code) => (code === 0 ? Boolean(gcloudAccount(out)) : undefined), identity: (out) => gcloudAccount(out) },
    browser: { start: ["auth", "login", "--no-launch-browser"], url: /https:\/\/accounts\.google\.com\/o\/oauth2\/auth[^\s"']*/, input: { label: "Verification code" } },
    logout: ["auth", "revoke", "--all", "--quiet"],
  },
  {
    id: "wrangler",
    name: "Wrangler",
    service: "Cloudflare",
    bin: "wrangler",
    docs: "https://developers.cloudflare.com/workers/wrangler/",
    install: [{ manager: "npm", package: "wrangler" }],
    check: {
      args: ["whoami"],
      signedIn: (out, code) => (/not authenticated/i.test(out) ? false : code === 0 && /logged in/i.test(out) ? true : undefined),
      identity: (out) => /associated with the (?:email|account) ([^\s]+?)\.?(?:\s|$)/.exec(stripAnsi(out))?.[1],
    },
    token: [{ env: "CLOUDFLARE_API_TOKEN", label: "API token" }],
    manual: "wrangler login",
  },
  {
    id: "firebase",
    name: "Firebase CLI",
    service: "Firebase",
    bin: "firebase",
    docs: "https://firebase.google.com/docs/cli",
    install: [{ manager: "npm", package: "firebase-tools" }],
    check: { args: ["login:list"], signedIn: (out, code) => (code === 0 ? /Logged in as/i.test(out) : undefined), identity: (out) => /Logged in as (\S+)/.exec(stripAnsi(out))?.[1] },
    logout: ["logout"],
    manual: "firebase login",
  },
  {
    id: "eas",
    name: "EAS CLI",
    service: "Expo",
    bin: "eas",
    docs: "https://docs.expo.dev/eas/cli/",
    install: [{ manager: "npm", package: "eas-cli" }],
    check: { args: ["whoami"], identity: (out) => lines(out).find((line) => !/^[›»!]/.test(line)) },
    token: [{ env: "EXPO_TOKEN", label: "Access token" }],
    logout: ["logout"],
    manual: "eas login",
  },
  {
    id: "rc",
    name: "RevenueCat CLI",
    service: "RevenueCat",
    bin: "rc",
    docs: "https://www.revenuecat.com/docs/tools/cli",
    install: [{ manager: "brew", formula: "revenuecat/tap/rc" }],
    check: { args: ["whoami"], signedIn: (out, code) => (code === 0 ? /Logged in/i.test(out) : /not logged in/i.test(out) ? false : undefined), identity: (out) => /profile: ([^)\s]+)/.exec(out)?.[1] },
    token: [{ env: "RC_API_KEY", label: "Secret API key" }],
    logout: ["logout"],
    manual: "rc login",
  },
  {
    id: "superwall",
    name: "Superwall CLI",
    service: "Superwall",
    bin: "superwall",
    docs: "https://superwall.com/docs",
    install: [{ manager: "npm", package: "superwall" }],
    check: {
      args: ["whoami", "--json"],
      signedIn: (out) => {
        const value = field(json(out), "authenticated");
        return typeof value === "boolean" ? value : undefined;
      },
      identity: (out) => str(field(json(out), "user", "email")),
    },
    browser: { start: ["login", "--json"], finish: ["login", "--poll", "--timeout", "900"], url: /https:\/\/auth\.superwall\.com\/device[^\s"']*/, code: /user_code=([A-Z0-9-]+)/ },
    token: [{ env: "SUPERWALL_API_KEY", label: "Organization API key" }],
    logout: ["logout"],
  },
  {
    id: "intercom",
    name: "Intercom CLI",
    service: "Intercom",
    bin: "intercom",
    docs: "https://developers.intercom.com",
    install: [{ manager: "npm", package: "@intercom/cli" }],
    check: {
      args: ["me"],
      identity: (out) => {
        const me = json(out);
        const app = str(field(me, "app", "name"));
        const who = str(field(me, "email")) ?? str(field(me, "name"));
        return app && who ? `${who} (${app})` : (who ?? app);
      },
    },
    token: [{ env: "INTERCOM_TOKEN", label: "Access token" }],
    logout: ["auth", "logout"],
  },
  {
    id: "wabi",
    name: "Wabi",
    service: "WhatsApp (Wabi)",
    bin: "wabi",
    docs: "https://getwabi.dev",
    install: [{ manager: "npm", package: "@meterapp/wabi" }],
    check: { args: ["whoami"], identity: (out) => str(field(json(out), "name")) ?? str(field(json(out), "slug")) },
    browser: { start: ["login", "--no-browser"], url: /https:\/\/getwabi\.dev\/activate\?code=[A-Za-z0-9-]+[^\s"')]*/, code: /\bcode ([A-Z0-9]{4}-[A-Z0-9]{4})\b/ },
    logout: ["logout"],
  },
  {
    id: "twilio",
    name: "Twilio CLI",
    service: "Twilio",
    bin: "twilio",
    docs: "https://www.twilio.com/docs/twilio-cli",
    install: [{ manager: "brew", formula: "twilio/brew/twilio" }],
    check: {
      args: ["profiles:list"],
      signedIn: (out, code) => (code === 0 ? lines(out).some((line) => /\btrue$/.test(line)) : undefined),
      identity: (out) => lines(out).find((line) => /\btrue$/.test(line))?.split(/\s{2,}/)[0],
    },
    token: [
      { env: "TWILIO_ACCOUNT_SID", label: "Account SID" },
      { env: "TWILIO_API_KEY", label: "API key SID" },
      { env: "TWILIO_API_SECRET", label: "API key secret" },
    ],
    manual: "twilio login",
  },
];

export function getCliSpec(id: string): CliSpec | undefined {
  return CLI_CATALOG.find((spec) => spec.id === id);
}

/** Every token variable the catalogue names: what a cloud sign-in may write to `.env`, and nothing else. */
export const CLI_TOKEN_ENV: ReadonlySet<string> = new Set(CLI_CATALOG.flatMap((spec) => (spec.token ?? []).map((t) => t.env)));
