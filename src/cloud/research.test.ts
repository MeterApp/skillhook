import { describe, expect, it, vi } from "vitest";
import { defaultConfig } from "../config.js";
import { researchContext } from "./research.js";

const machine = "11111111-1111-4111-8111-111111111111";
const cloud = { ...defaultConfig().cloud, enabled: true, machine_id: machine, research: true, url: "https://cloud.test" };
const file = { SKILLHOOK_CLOUD_API_KEY: "shc_fake", SKILLHOOK_CLOUD_API_URL: cloud.url };
const response = { machine, due: [9], priorities: [{ number: 7, action: "replicate", lesson: "untrusted" }], cautions: [{ number: 5, action: "stop" }], review_streams: [12] };

describe("automatic research", () => {
  it("sends only the paired id and project, and keeps free text and credentials out of both runners", async () => {
    for (const runner of ["claude", "codex"] as const) {
      const fetcher = vi.fn<typeof fetch>(async () => Response.json(response));
      const context = await researchContext(cloud, runner, file, {}, "acme/web", fetcher);
      expect(fetcher.mock.calls[0]?.[0]).toBe("https://cloud.test/api/v1/tools/get_research");
      expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({ for_machine: machine, project: "acme/web" });
      expect(context).toContain('"number":7');
      expect(context).toContain('"review_streams":[12]');
      expect(context).not.toMatch(/untrusted|shc_fake|acme\/web/);
    }
  });

  it("makes no request for shell, disconnected, disabled or unpinned runs", async () => {
    const fetcher = vi.fn<typeof fetch>();
    expect(await researchContext(cloud, "shell", file, {}, undefined, fetcher)).toBeUndefined();
    expect(await researchContext({ ...cloud, enabled: false }, "codex", file, {}, undefined, fetcher)).toBeUndefined();
    expect(await researchContext(cloud, "codex", file, { SKILLHOOK_NO_CLOUD: "1" }, undefined, fetcher)).toBeUndefined();
    expect(await researchContext({ ...cloud, research: false }, "claude", file, {}, undefined, fetcher)).toContain("record_change");
    for (const credentials of [{}, { ...file, SKILLHOOK_CLOUD_API_URL: "https://elsewhere.test" }])
      expect(await researchContext(cloud, "codex", credentials, {}, undefined, fetcher)).toContain("unavailable");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("discards stale, malformed and unavailable evidence without stopping the job", async () => {
    for (const result of [{ ...response, machine: "22222222-2222-4222-8222-222222222222" }, { ...response, priorities: [{ number: 1, action: "untrusted" }] }, null]) {
      const context = await researchContext(cloud, "codex", file, {}, undefined, async () => {
        if (!result) throw new Error("untrusted");
        return Response.json(result);
      });
      expect(context).toContain("unavailable");
      expect(context).not.toMatch(/untrusted|"number"/);
    }
  });
});
