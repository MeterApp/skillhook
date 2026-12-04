import { describe, expect, it } from "vitest";
import { memoryCheck, parseDarwinSwap, parseMeminfo, parsePsTop } from "./memory.js";

const GIB = 1024 ** 3;

describe("memory parsers", () => {
  it("reads macOS swap usage", () => {
    expect(parseDarwinSwap("total = 28672.00M  used = 27225.12M  free = 1446.88M  (encrypted)\n")).toEqual({ total: 28672 * 1024 ** 2, used: 27225.12 * 1024 ** 2 });
    expect(parseDarwinSwap("total = 0.00M  used = 0.00M  free = 0.00M")).toEqual({ total: 0, used: 0 });
    expect(parseDarwinSwap("garbage")).toBeUndefined();
  });

  it("reads /proc/meminfo", () => {
    expect(parseMeminfo("MemTotal:       16000000 kB\nMemAvailable:    400000 kB\nSwapTotal:       2000000 kB\nSwapFree:         100000 kB\n")).toEqual({ total: 16000000 * 1024, available: 400000 * 1024, swapTotal: 2000000 * 1024, swapFree: 100000 * 1024 });
  });

  it("names the processes holding the most memory", () => {
    const ps = "  279424 /Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild\n29578240 /System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/FSEvents.framework/Versions/A/Support/fseventsd\n  186288 /opt/homebrew/bin/node\n 43952 node\n";
    expect(parsePsTop(ps, 2)).toEqual([{ name: "fseventsd", rss_bytes: 29578240 * 1024 }, { name: "xcodebuild", rss_bytes: 279424 * 1024 }]);
  });
});

describe("memoryCheck", () => {
  it("fails a Mac whose swap is a large share of its RAM and says what holds the memory", () => {
    const row = memoryCheck({ swap_total_bytes: 28 * GIB, swap_used_bytes: 26.6 * GIB, swap_grows: true, total_bytes: 64 * GIB, free_percent: 70, top: [{ name: "fseventsd", rss_bytes: 28.2 * GIB }] });
    expect(row.status).toBe("fail");
    expect(row.detail).toContain("swap 26.6 GiB used beside 64.0 GiB of RAM; most memory: fseventsd 28.2 GiB");
    expect(row.hint).toContain("sudo killall fseventsd");
  });

  it("does not take macOS's on-demand swap being nearly full as a problem", () => {
    expect(memoryCheck({ swap_total_bytes: 9 * GIB, swap_used_bytes: 8.2 * GIB, swap_grows: true, total_bytes: 48 * GIB, free_percent: 61, top: [] }).status).toBe("ok");
    expect(memoryCheck({ swap_total_bytes: 16 * GIB, swap_used_bytes: 12 * GIB, swap_grows: true, total_bytes: 48 * GIB, free_percent: 50, top: [] }).status).toBe("warn");
    expect(memoryCheck({ swap_total_bytes: 1 * GIB, swap_used_bytes: 0.5 * GIB, swap_grows: true, total_bytes: 48 * GIB, free_percent: 8, top: [] }).status).toBe("fail");
  });

  it("judges a fixed Linux swap by how full it is, and fails with almost nothing available", () => {
    expect(memoryCheck({ swap_total_bytes: 8 * GIB, swap_used_bytes: 7.5 * GIB, total_bytes: 64 * GIB, available_bytes: 20 * GIB, top: [] }).status).toBe("fail");
    expect(memoryCheck({ swap_total_bytes: 8 * GIB, swap_used_bytes: 5 * GIB, total_bytes: 64 * GIB, available_bytes: 20 * GIB, top: [] }).status).toBe("warn");
    expect(memoryCheck({ swap_total_bytes: 8 * GIB, swap_used_bytes: 1 * GIB, total_bytes: 64 * GIB, available_bytes: 20 * GIB, top: [] }).status).toBe("ok");
    expect(memoryCheck({ swap_total_bytes: 0, swap_used_bytes: 0, total_bytes: 16 * GIB, available_bytes: 0.5 * GIB, top: [] }).status).toBe("fail");
    expect(memoryCheck({ swap_total_bytes: 0, swap_used_bytes: 0, top: [] }).detail).toBe("no swap in use");
  });
});
