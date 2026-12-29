import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { describeApiFailure, CloudApiError, fleetClient, MeSchema } from "./api.js";
import { CloudHttpError, cloudRequest } from "./http.js";

// Placeholder values: nothing here is a real credential.
const KEY = "shc_placeholder-key-for-http-tests";

const servers: Server[] = [];
afterEach(async () => {
  while (servers.length) {
    const server = servers.pop() as Server;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function answering(status: number, body: string, headers: Record<string, string>): Promise<string> {
  const server = createServer((_req, res) => {
    res.writeHead(status, headers);
    res.end(body);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  return `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
}

async function failure(request: Promise<unknown>): Promise<CloudHttpError> {
  const error = await request.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(CloudHttpError);
  return error as CloudHttpError;
}

describe("cloudRequest", () => {
  it("cancels a chunked oversized answer before consuming its remaining data", async () => {
    let cancelled = false;
    let reads = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads++;
        controller.enqueue(new TextEncoder().encode("12345"));
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    const reply: typeof fetch = async () => new Response(stream);
    expect(await failure(cloudRequest("https://cloud.example", "/api/agent/sync", { fetchImpl: reply, maxResponseBytes: 8 }))).toMatchObject({ code: "too_large" });
    expect(cancelled).toBe(true);
    expect(reads).toBe(2);
  });

  it("counts bytes and decodes UTF-8 split across chunks at the exact limit", async () => {
    const bytes = new TextEncoder().encode('{"text":"é"}');
    const reply: typeof fetch = async () => new Response(new ReadableStream({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    }));
    expect((await cloudRequest("https://cloud.example", "/api/v1/me", { fetchImpl: reply, maxResponseBytes: bytes.length })).body).toEqual({ text: "é" });
    expect(await failure(cloudRequest("https://cloud.example", "/api/v1/me", { fetchImpl: reply, maxResponseBytes: bytes.length - 1 }))).toMatchObject({ code: "too_large" });
  });

  it("times out after headers when the body stalls and cancels the producer", async () => {
    let cancelled = false;
    const reply: typeof fetch = async () => new Response(new ReadableStream({ cancel() { cancelled = true; } }));
    expect(await failure(cloudRequest("https://cloud.example", "/api/agent/sync", { fetchImpl: reply, timeoutMs: 20 }))).toMatchObject({ status: 0, code: "timeout" });
    expect(cancelled).toBe(true);
  });

  it("normalizes and redacts errors from the response body, too", async () => {
    const reply: typeof fetch = async () => new Response(new ReadableStream({ start(controller) { controller.error(new TypeError(`body refused Bearer ${KEY}`)); } }));
    expect(await failure(cloudRequest("https://cloud.example", "/api/v1/me", { token: KEY, fetchImpl: reply }))).toMatchObject({ status: 0, code: "network", message: expect.stringMatching(/^No response/) });
  });

  it("times out an empty-chunk flood even when cancellation never settles", async () => {
    let cancelled = false;
    const reply: typeof fetch = async () => new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array()); },
      cancel() { cancelled = true; return new Promise<void>(() => {}); },
    }, { highWaterMark: 0 }));
    expect(await failure(cloudRequest("https://cloud.example", "/api/agent/sync", { fetchImpl: reply, timeoutMs: 20 }))).toMatchObject({ code: "timeout" });
    expect(cancelled).toBe(true);
  });

  it("reads the public API's problems as well as the agent API's errors", async () => {
    const problem = await answering(403, JSON.stringify({ type: "https://cloud.example/docs/api#forbidden", title: "forbidden", status: 403, code: "forbidden", detail: "Sending job.answer needs the member role.", request_id: "req_7" }), { "content-type": "application/problem+json" });
    expect(await failure(cloudRequest(problem, "/api/v1/jobs", { method: "GET", token: KEY }))).toMatchObject({ status: 403, code: "forbidden", message: "Sending job.answer needs the member role.", requestId: "req_7" });
    const agent = await answering(429, JSON.stringify({ ok: false, error: "rate_limited", message: "slow down" }), { "content-type": "application/json", "retry-after": "30", "x-request-id": "req_8" });
    expect(await failure(cloudRequest(agent, "/api/agent/issues", { token: KEY, body: {} }))).toMatchObject({ status: 429, code: "rate_limited", message: "slow down", retryAfterMs: 30_000, requestId: "req_8" });
    const page = await answering(404, "<!DOCTYPE html><title>404</title>", { "content-type": "text/html" });
    expect(await failure(cloudRequest(page, "/api/agent/issues", { token: KEY, body: {} }))).toMatchObject({ status: 404, code: "http_404", message: "404 Not Found" });
  });

  it("never lets a credential into an error message", async () => {
    // A key pasted with a line break would make the runtime quote the whole header in its error.
    const twoLines = `${KEY}\nshc_placeholder-second-line`;
    const refused = await failure(cloudRequest("http://127.0.0.1:1", "/api/v1/me", { method: "GET", token: twoLines }));
    expect(refused).toMatchObject({ status: 0, code: "invalid_credentials" });
    expect(refused.message).not.toContain("shc_");
    // Whatever else the transport says about the header is redacted.
    const quoting: typeof fetch = async (_input, init) => {
      throw new TypeError(`invalid header value: ${String((init?.headers as Record<string, string>).authorization)}`);
    };
    const quoted = await failure(cloudRequest("http://127.0.0.1:1", "/api/v1/me", { method: "GET", token: KEY, fetchImpl: quoting }));
    expect(quoted.message).toMatch(/^No response/);
    expect(quoted.message).not.toContain(KEY);
  });
});

describe("fleetClient", () => {
  function refusal(make: () => unknown): CloudApiError {
    try {
      make();
    } catch (error) {
      expect(error).toBeInstanceOf(CloudApiError);
      return error as CloudApiError;
    }
    throw new Error("the client was not refused");
  }

  it("sends a key without a cloud of its own to the machine's, Skillhook Cloud itself unless one is named", async () => {
    // Answered here: no test reaches the real cloud.
    const sent: string[] = [];
    const production: typeof fetch = async (input, init) => {
      sent.push(`${init?.method} ${String(input)} ${(init?.headers as Record<string, string>).authorization}`);
      return Response.json({ organisation: { id: "o_1", name: "Fake Org" }, key: { id: "k_1", name: "laptop", scopes: ["fleet:read"] }, role: "viewer" });
    };
    const client = fleetClient({}, {}, { key: KEY, url: undefined }, { fetchImpl: production });
    expect(client.url).toBe("https://skillhook.dev");
    expect((await client.get("/me", MeSchema)).data.organisation.name).toBe("Fake Org");
    expect(sent).toEqual([`GET https://skillhook.dev/api/v1/me Bearer ${KEY}`]);
    expect(fleetClient({}, { url: "https://cloud.example/" }, { key: KEY, url: undefined }).url).toBe("https://cloud.example");
    expect(fleetClient({ SKILLHOOK_CLOUD_URL: "https://env.example" }, { url: "https://cloud.example" }, { key: KEY, url: undefined }).url).toBe("https://env.example");
    // The cloud named at login, and from then on the cloud kept with the key, whatever the machine's says.
    expect(fleetClient({}, {}, { key: KEY, url: undefined }, { url: "https://named.example" }).url).toBe("https://named.example");
    expect(fleetClient({ SKILLHOOK_CLOUD_URL: "https://env.example" }, { url: "https://cloud.example" }, { key: KEY, url: "https://kept.example" }).url).toBe("https://kept.example");
  });

  it("refuses without a key, with what looks like no key, under the kill switch and to plain http", () => {
    // Without a key, the command that keeps one: --url only for a cloud other than Skillhook Cloud's own.
    expect(refusal(() => fleetClient({}, {}, { key: undefined, url: undefined }))).toMatchObject({ code: "no_key", message: "No organisation API key. Sign in with the browser: skillhook cloud login   (or set SKILLHOOK_CLOUD_API_KEY)" });
    expect(refusal(() => fleetClient({}, { url: "https://cloud.example" }, { key: undefined, url: undefined })).message).toContain("Sign in with the browser: skillhook cloud login --url https://cloud.example   (or set");
    expect(refusal(() => fleetClient({}, {}, { key: "shm_machine-token", url: undefined }))).toMatchObject({ code: "invalid_key" });
    expect(refusal(() => fleetClient({}, {}, { key: `${KEY}\nshc_placeholder-second-line`, url: undefined }))).toMatchObject({ code: "invalid_key" });
    expect(refusal(() => fleetClient({ SKILLHOOK_NO_CLOUD: "1" }, {}, { key: KEY, url: undefined }))).toMatchObject({ code: "disabled" });
    expect(refusal(() => fleetClient({ SKILLHOOK_CLOUD_URL: "http://cloud.example" }, {}, { key: KEY, url: undefined }))).toMatchObject({ code: "insecure_url" });
  });
});

it.each([["ENOTFOUND", "dns"], ["EAI_AGAIN", "dns"], ["CERT_HAS_EXPIRED", "tls"], ["ECONNREFUSED", "refused"], ["UND_ERR_CONNECT_TIMEOUT", "timeout"], ["ECONNRESET", "reset"], ["OTHER", "network"]])("classifies %s for anonymous and signed reads without printing nested causes", async (code, stage) => {
  for (const token of [undefined, KEY]) {
    const fetchImpl = async (): Promise<Response> => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("private cause"), { code }) }); };
    const error = await failure(cloudRequest("https://cloud.example", "/api/v1/me", { method: "GET", token, fetchImpl }));
    expect(error.code).toBe(stage);
    expect(error.message).not.toMatch(/private cause|shc_|login/i);
  }
});

it("only suggests sign-in for a Cloud identity failure and keeps retry advice separate", async () => {
  const url = "https://cloud.example";
  const describe = (status: number, code: string) => describeApiFailure(new CloudHttpError(status, code, "blocked", 3000), url);
  for (const [status, code] of [[0, "dns"], [401, "http_401"], [403, "http_403"], [407, "proxy"]] as const) expect(describe(status, code)).not.toMatch(/login|log in/i);
  expect(describe(401, "invalid_token")).toContain("Log in");
  expect(describe(429, "rate_limited")).toContain("3 seconds");
  const error = await failure(cloudRequest(url, "/api/v1/me", { token: KEY, fetchImpl: async () =>
    Response.json({ code: KEY, message: KEY, request_id: KEY, retry_after_ms: -1 }, { status: 429, headers: { "retry-after": "2" } }) }));
  expect(error.retryAfterMs).toBe(2000);
  expect(describeApiFailure(error, url)).not.toContain(KEY);
});
