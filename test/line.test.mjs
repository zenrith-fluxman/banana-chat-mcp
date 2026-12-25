// The line (lib/line.mjs): a device list the server sends in parts (e2e_keys_part, when it
// is too long for one WebSocket frame) reaches the device and its waiters once, whole.

import assert from "node:assert/strict";
import { test } from "node:test";

import { assembleKeyList, createLine } from "../lib/line.mjs";


class FakeSocket {
  constructor() {
    this.readyState = 1;
    this.listeners = {};
    this.sent = [];
  }

  addEventListener(kind, listener) { this.listeners[kind] = listener; }
  send(text) { this.sent.push(JSON.parse(text)); }
  close() {}
  receive(frame) { this.listeners.message({ data: JSON.stringify(frame) }); }
}


test("a device list in parts is answered as one e2e_keys, in part order", async () => {
  const sockets = [];
  const frames = [];
  const line = createLine({ socketUrl: "wss://socket.example", accessToken: async () => "token", deviceId: () => "", openSocket: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; }, onFrame: (frame) => frames.push(frame) });

  line.start();
  await new Promise((resolve) => setTimeout(resolve, 0));
  sockets[0].listeners.open();

  try {
    const answer = line.request({ action: "e2e_keys" }, (frame) => frame.type === "e2e_keys");

    sockets[0].receive({ type: "e2e_keys_part", list_id: "x", part: 2, parts: 2, devices: [{ device_id: "b" }] });
    assert.deepEqual(frames, [], "a piece of a list is never handed on");

    sockets[0].receive({ type: "e2e_keys_part", list_id: "x", part: 1, parts: 2, devices: [{ device_id: "a" }] });

    assert.deepEqual((await answer).devices, [{ device_id: "a" }, { device_id: "b" }]);
    assert.deepEqual(frames, [{ type: "e2e_keys", devices: [{ device_id: "a" }, { device_id: "b" }] }]);
  } finally {
    line.stop();
  }
});


test("a malformed part is ignored and only a few unfinished lists are kept", () => {
  const unfinished = new Map();

  assert.equal(assembleKeyList(unfinished, { list_id: "x", part: 0, parts: 2, devices: [] }), null);
  assert.equal(unfinished.size, 0);

  for (const id of ["a", "b", "c", "d"]) assembleKeyList(unfinished, { list_id: id, part: 1, parts: 2, devices: [] });

  assert.deepEqual([...unfinished.keys()], ["b", "c", "d"]);
});
