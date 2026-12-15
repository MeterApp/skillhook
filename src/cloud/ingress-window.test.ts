import { expect, it, vi } from "vitest";
import { ingressWindow } from "./ingress-window.js";
import type { SyncResponse } from "./protocol.js";

const batch = (id: string) => ({ commands: [], ingress: [{ id }] }) as unknown as SyncResponse;

it("keeps one batch in reserve while the main loop is blocked, with ordered handoff", () => {
  const send = vi.fn();
  const forward = vi.fn();
  const socket = ingressWindow(send, forward);
  socket.incoming("ready+ingress");
  socket.incoming(batch("1"));
  socket.incoming(batch("2"));
  socket.incoming("ping");
  expect(send.mock.calls).toEqual([["ingress"]]);
  expect(forward.mock.calls).toEqual([["ready+ingress"], [batch("1")], ["ping"]]);
  expect(() => socket.incoming(batch("3"))).toThrow();
  socket.outgoing("ingress");
  expect(forward).toHaveBeenLastCalledWith(batch("2"));
  expect(send).toHaveBeenCalledTimes(2);
  socket.outgoing("ingress");
  expect(send).toHaveBeenCalledTimes(2);
  socket.incoming(batch("next"));
  expect(forward).toHaveBeenLastCalledWith(batch("next"));
  expect(send).toHaveBeenCalledTimes(3);
});

it("never requests additional work on a legacy socket", () => {
  const send = vi.fn();
  const forward = vi.fn();
  const socket = ingressWindow(send, forward);
  socket.incoming("ready");
  socket.outgoing("pull");
  socket.incoming(batch("1"));
  expect(forward).toHaveBeenLastCalledWith(batch("1"));
  expect(send.mock.calls).toEqual([["pull"]]);
});
