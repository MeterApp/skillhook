// CPU work for both direct HTTP requests and hosted deliveries. No filesystem,
// network, event bus or mutable queue state is needed for these decisions.
import { verifyRequest, type AuthOutcome } from "./auth.js";
import { describeCondition, evaluateConditions } from "./filters.js";
import { deliveryFingerprint, parseBody, type ParsedBody } from "./payload.js";
import type { NormalizedAuth, Skill } from "./skills.js";
import { getPath } from "./util.js";

export interface WebhookInput {
  auth: NormalizedAuth;
  secret?: string;
  when: Skill["config"]["when"];
  dedupe: Skill["config"]["dedupe"];
  inFlight: boolean;
  headers: Record<string, string>;
  body: Uint8Array;
  ip: string;
  search: string;
}

export type PreparedWebhook = Exclude<AuthOutcome, { ok: true }> | (ParsedBody & {
  ok: true;
  deliveryId?: string;
  fingerprint?: string;
  challenge?: string;
  skip?: { condition: string; reason: string };
});

export function prepareWebhook(input: WebhookInput): PreparedWebhook {
  const { auth, headers, secret, dedupe, body } = input;
  const rawBody = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  const params = new URLSearchParams(input.search);
  const verdict = verifyRequest(auth, auth.type !== "none" && secret ? { [auth.secret_env]: secret } : {}, { headers, rawBody, query: params, ip: input.ip });
  if (!verdict.ok) return verdict;
  const { kind, payload } = parseBody(headers["content-type"], rawBody);
  if (auth.type === "slack" && payload && typeof payload === "object" && "type" in payload && payload.type === "url_verification"
      && "challenge" in payload && typeof payload.challenge === "string") {
    return { ok: true, kind, payload, challenge: payload.challenge };
  }
  let deliveryId = verdict.deliveryId;
  if (dedupe?.header) deliveryId = headers[dedupe.header.toLowerCase()] ?? deliveryId;
  if (dedupe?.path) {
    const id = getPath(payload, dedupe.path);
    if (id !== undefined && id !== null) deliveryId = String(id);
  }
  params.delete("token");
  params.delete("wait");
  const query = Object.fromEntries(params);
  const filter = evaluateConditions(input.when, { payload, headers, query });
  if (!filter.ok) return { ok: true, kind, payload, deliveryId, skip: { condition: describeCondition(filter.condition), reason: filter.reason } };
  const fingerprint = input.inFlight ? deliveryFingerprint({ kind, payload, rawBody, query }) : undefined;
  return { ok: true, kind, payload, deliveryId, fingerprint };
}
