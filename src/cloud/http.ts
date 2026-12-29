// The one HTTP client for Skillhook Cloud (the link, pairing, `cloud report`, `cloud login` and the API-key commands): bearer token,
// protocol header, a timeout, JSON in and out. The token is never logged or included in an error message.
import { VERSION } from "../version.js";
import { PROTOCOL_VERSION } from "./protocol.js";
import { setImmediate } from "node:timers/promises";

/** Only known codes survive. Causes may contain request headers, URLs and proxy credentials. */
export function networkCause(error: unknown): "dns" | "tls" | "refused" | "timeout" | "reset" | undefined {
  for (let depth = 0; depth < 5 && error instanceof Error; depth++, error = error.cause) {
    const code = (error as NodeJS.ErrnoException).code;
    if (typeof code !== "string") continue;
    if (["ENOTFOUND", "EAI_AGAIN", "EAI_FAIL"].includes(code)) return "dns";
    if (code.startsWith("ERR_TLS_") || code.startsWith("ERR_SSL_") || code.startsWith("CERT_") ||
        ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN"].includes(code)) return "tls";
    if (code === "ECONNREFUSED") return "refused";
    if (code === "ETIMEDOUT" || (code.startsWith("UND_ERR_") && code.endsWith("_TIMEOUT"))) return "timeout";
    if (["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"].includes(code)) return "reset";
  }
  return undefined;
}

const networkAdvice = {
  dns: "DNS lookup failed. Check name resolution in the environment running Skillhook.",
  tls: "TLS verification failed. Check the clock and certificate chain.",
  refused: "Connection refused. Check the service address and proxy.",
  timeout: "The connection timed out. Check reachability and try again.",
  reset: "The connection closed unexpectedly. Check the network or proxy.",
};

/** Only transport failures are eligible for existing idempotent network retries. */
export function transportFailure(error: CloudHttpError): boolean {
  return error.status === 0 && (error.code === "network" || Object.hasOwn(networkAdvice, error.code));
}

export class CloudHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly retryAfterMs?: number,
    public readonly minProtocolVersion?: number,
    /** The cloud's id for the request (`request_id` of a problem answer, or `x-request-id`), for support. */
    public readonly requestId?: string,
  ) {
    super(message);
    this.name = "CloudHttpError";
  }
}

export interface CloudRequestOptions {
  /** Never forward sign-in codes across a redirect. */
  redirect?: "error";
  method?: "GET" | "POST" | "PUT";
  token?: string;
  body?: unknown;
  /** Raw bytes instead of JSON (artifact chunks). */
  raw?: { body: Uint8Array; contentType: string; headers?: Record<string, string> };
  timeoutMs?: number;
  /** Decoded response bytes; sync supplies its smaller protocol limit. */
  maxResponseBytes?: number;
  fetchImpl?: typeof fetch;
  /** More request headers (the public API's `x-skillhook-client`). */
  headers?: Record<string, string>;
}

export interface CloudResponse<T = unknown> {
  status: number;
  body: T;
  headers: Headers;
}

/**
 * Sends one request; non-2xx answers become `CloudHttpError` with what the body says when it is JSON: `error` / `message`
 * from the agent API, `code` / `detail` / `request_id` from the public API's RFC 9457 problems, `error` /
 * `error_description` from the OAuth-style answers of a browser sign-in (`cloud login`).
 */
export async function cloudRequest<T = unknown>(baseUrl: string, path: string, options: CloudRequestOptions = {}): Promise<CloudResponse<T>> {
  // The runtime quotes a header value it refuses in its error; a token that could not be a header never gets that far.
  if (options.token && !/^[\x21-\x7e]+$/.test(options.token)) throw new CloudHttpError(0, "invalid_credentials", "the token is not one line of printable characters");
  const fetchImpl = options.fetchImpl ?? fetch;
  const headers: Record<string, string> = { accept: "application/json", "user-agent": `skillhook/${VERSION} (cloud link)`, "x-skillhook-protocol": String(PROTOCOL_VERSION), ...(options.headers ?? {}), ...(options.raw?.headers ?? {}) };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  type FetchBody = NonNullable<Parameters<typeof fetch>[1]>["body"];
  let body: FetchBody | undefined;
  if (options.raw) {
    headers["content-type"] = options.raw.contentType;
    body = options.raw.body as unknown as FetchBody;
  } else if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  const signal = AbortSignal.timeout(options.timeoutMs ?? 30_000);
  let response: Response;
  let text: string;
  try {
    response = await fetchImpl(`${baseUrl}${path}`, { method: options.method ?? "POST", headers, body, signal, redirect: options.redirect });
    text = await boundedText(response, options.maxResponseBytes ?? 64 * 1024 * 1024, signal);
  } catch (error) {
    if (error instanceof CloudHttpError) throw error;
    const cause: unknown = signal.aborted ? signal.reason : error;
    const stage = networkCause(cause);
    if (stage) throw new CloudHttpError(0, stage, networkAdvice[stage]);
    const name = cause instanceof Error ? cause.name : "";
    if (name === "TimeoutError") throw new CloudHttpError(0, "timeout", networkAdvice.timeout);
    if (name === "AbortError") throw new CloudHttpError(0, "aborted", "Request cancelled.");
    throw new CloudHttpError(0, "network", "No response. Check network access in the environment running Skillhook.");
  }
  let parsed: unknown = undefined;
  if (text) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      parsed = undefined;
    }
  }
  if (!response.ok) {
    const record = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    const field = (...keys: string[]) => keys.map((key) => record[key]).find((value): value is string => typeof value === "string" && value !== "");
    const retryHeader = Number(response.headers.get("retry-after"));
    const delay = typeof record.retry_after_ms === "number" && record.retry_after_ms > 0 ? record.retry_after_ms : retryHeader * 1000;
    const retryAfterMs = Number.isFinite(delay) && delay > 0 ? Math.min(Math.ceil(delay), 2_147_483_647) : undefined;
    const identifier = field("request_id") ?? response.headers.get("x-request-id");
    const requestId = identifier && /^[a-zA-Z0-9_-]{1,96}$/.test(identifier) && !identifier.includes(options.token ?? "\0") ? identifier : undefined;
    const safe = (value: string) => options.token ? value.replaceAll(options.token, "[redacted]") : value;
    throw new CloudHttpError(response.status, safe(field("error", "code") ?? `http_${response.status}`), safe(field("message", "detail", "error_description", "title") ?? `${response.status} ${response.statusText}`.trim()), retryAfterMs, typeof record.min_protocol_version === "number" ? record.min_protocol_version : undefined, requestId);
  }
  return { status: response.status, body: parsed as T, headers: response.headers };
}

/** Count decoded bytes, including chunked/compressed answers, before buffering or parsing JSON. */
async function boundedText(response: Response, maxBytes: number, signal: AbortSignal): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  let bytes = Buffer.alloc(0);
  let size = 0;
  let reads = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      // Give timeout timers a turn even if a producer emits immediately resolved, empty chunks.
      if (++reads % 1024 === 0) await setImmediate(undefined, { signal });
      let onAbort: () => void = () => {};
      const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
      });
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await Promise.race([reader.read(), aborted]);
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
      const { done, value } = chunk;
      if (done) break;
      const nextSize = size + value.byteLength;
      if (nextSize > maxBytes) throw new CloudHttpError(response.status, "too_large", "Cloud response exceeds the byte limit");
      if (nextSize > bytes.length) {
        const grown = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(nextSize, 4096, bytes.length * 2)));
        bytes.copy(grown, 0, 0, size);
        bytes = grown;
      }
      bytes.set(value, size);
      size = nextSize;
    }
    return bytes.toString("utf8", 0, size);
  } catch (error) {
    // A broken producer may never settle cancellation. Do not let it hold the sync loop.
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}
