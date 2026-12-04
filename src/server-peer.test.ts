import { describe, expect, it } from "vitest";
import { peerAddress, rememberPeer } from "./server.js";

describe("peer address", () => {
  it("keeps the address read at connection time once the socket has lost it", () => {
    const socket: { remoteAddress?: string } = { remoteAddress: "127.0.0.1" };
    rememberPeer(socket);
    socket.remoteAddress = undefined;
    expect(peerAddress(socket)).toBe("127.0.0.1");
    expect(peerAddress({})).toBeUndefined();
  });
});
