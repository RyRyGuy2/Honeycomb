import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createRemoteOperationLedger } from "../dist/service/remote-operations.js";
import { createRemoteEvents, remoteErrorBody } from "../dist/service/remote-events.js";
import { RemoteRequestError } from "../dist/shared/remote-contracts.js";
import {
  acceptKey, createFrameParser, encodeClose, encodeControl, encodeText, isWebSocketUpgrade,
} from "../dist/service/remote-websocket.js";

/** Builds one masked client frame, as a browser sends it. */
function clientFrame(opcode, payload, { fin = true } = {}) {
  const length = payload.length;
  const header = length < 126 ? Buffer.alloc(2) : Buffer.alloc(4);
  header[0] = (fin ? 0x80 : 0) | opcode;
  if (length < 126) header[1] = 0x80 | length;
  else {
    header[1] = 0x80 | 126;
    header.writeUInt16BE(length, 2);
  }
  const mask = randomBytes(4);
  const masked = Buffer.alloc(length);
  for (let index = 0; index < length; index++) masked[index] = payload[index] ^ mask[index % 4];
  return Buffer.concat([header, mask, masked]);
}

test("the operation ledger replays an identical retry instead of running it twice", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-remote-ops-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ledger = createRemoteOperationLedger(() => join(root, "operations.json"));
  await ledger.load();

  const payload = { projectId: "project-a", prompt: "Review the parser", providerId: "codex" };
  const first = ledger.begin({ deviceId: "device-1", commandId: "command-0000000001", command: "startRun", payload });
  assert.equal(first.replay, false);
  await ledger.markStarted("command-0000000001");
  await ledger.complete("command-0000000001", { runId: "run-1" }, "run-1");

  const retry = ledger.begin({ deviceId: "device-1", commandId: "command-0000000001", command: "startRun", payload });
  assert.equal(retry.replay, true);
  assert.equal(retry.operation.status, "completed");
  assert.equal(retry.operation.result.runId, "run-1");

  // The same id with different work is a client bug, not a retry.
  assert.throws(
    () => ledger.begin({ deviceId: "device-1", commandId: "command-0000000001", command: "startRun", payload: { ...payload, prompt: "Something else" } }),
    /different action/,
  );
  // Another device cannot borrow the id.
  assert.throws(
    () => ledger.begin({ deviceId: "device-2", commandId: "command-0000000001", command: "startRun", payload }),
    /another device/,
  );
  // Key order does not make a different payload.
  const reordered = { providerId: "codex", prompt: "Review the parser", projectId: "project-a" };
  assert.equal(ledger.begin({ deviceId: "device-1", commandId: "command-0000000001", command: "startRun", payload: reordered }).replay, true);
});

test("an interrupted operation becomes unresolved and is never replayed", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-remote-ops-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "operations.json");
  const ledger = createRemoteOperationLedger(() => path);
  await ledger.load();
  ledger.begin({ deviceId: "device-1", commandId: "command-0000000002", command: "applyWorktree", payload: { worktreeId: "w1" } });
  await ledger.markStarted("command-0000000002");

  // A restart cannot know whether the side effect happened.
  const reopened = createRemoteOperationLedger(() => path);
  await reopened.load();
  await reopened.markInterrupted();
  const operation = reopened.find("command-0000000002");
  assert.equal(operation.status, "unresolved");
  assert.match(operation.error.message, /Check the current state/);
  const retry = reopened.begin({ deviceId: "device-1", commandId: "command-0000000002", command: "applyWorktree", payload: { worktreeId: "w1" } });
  assert.equal(retry.replay, true);
  assert.equal(retry.operation.status, "unresolved");
});

test("invalid command ids are refused before anything is recorded", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-remote-ops-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ledger = createRemoteOperationLedger(() => join(root, "operations.json"));
  await ledger.load();
  assert.throws(() => ledger.begin({ deviceId: "device-1", commandId: "short", command: "stopRun", payload: {} }), /invalid command id/);
  assert.throws(() => ledger.begin({ deviceId: "device-1", commandId: 42, command: "stopRun", payload: {} }), /invalid command id/);
  assert.equal(ledger.recent().length, 0);
});

test("the event stream replays a gap, deduplicates, and asks for a resync past retention", () => {
  const events = createRemoteEvents({ serverEpoch: "epoch-1" });
  const first = events.publish({
    resourceType: "run", resourceId: "run-1", resourceRevision: 1, eventType: "run.updated",
    payload: { runId: "run-1", delta: "Hel" },
  });
  assert.equal(first.sequence, 1);
  const second = events.publish({
    resourceType: "run", resourceId: "run-1", resourceRevision: 2, eventType: "run.updated",
    payload: { runId: "run-1", delta: "lo" },
  });
  assert.deepEqual(events.replay(0).map((event) => event.sequence), [1, 2]);
  assert.deepEqual(events.replay(1).map((event) => event.sequence), [2]);
  assert.deepEqual(events.replay(2), []);
  // A cursor from the future cannot be trusted.
  assert.equal(events.replay(9), undefined);
  assert.equal(second.serverEpoch, "epoch-1");
  assert.equal(events.watermark(), 2);
});

test("a cursor older than the retained window is refused rather than skipping events", () => {
  const events = createRemoteEvents({ serverEpoch: "epoch-1" });
  for (let index = 0; index < 700; index++) {
    events.publish({
      resourceType: "run", resourceId: `run-${index}`, resourceRevision: 1, eventType: "run.updated", payload: {},
    });
  }
  // Retention is bounded, so an ancient cursor must trigger a snapshot reload.
  assert.equal(events.replay(1), undefined);
  assert.ok(events.replay(699).length === 1);
});

test("errors map onto stable codes the phone can branch on", () => {
  assert.equal(remoteErrorBody(new RemoteRequestError("no_access", "No.")).code, "no_access");
  assert.equal(remoteErrorBody(new Error("Stop or finish the active run before starting another.")).code, "host_busy");
  assert.equal(remoteErrorBody(new Error("This worktree is no longer recorded.")).code, "not_found");
  // An unexpected internal failure is not echoed back as if it were a user message.
  const internal = remoteErrorBody(new Error("ENOENT: open C:\\Users\\me\\secret.txt"));
  assert.equal(internal.code, "internal");
  assert.equal(internal.message, "Honeycomb could not complete this action.");
  assert.equal(internal.message.includes("secret.txt"), false);
});

test("the WebSocket codec round-trips text, fragments and control frames", () => {
  const parser = createFrameParser();
  assert.deepEqual(parser.push(encodeText("hello")).frames, [{ type: "text", text: "hello" }]);
  assert.equal(encodeText("hello")[1] & 0x80, 0, "server frames are never masked");

  const ping = parser.push(encodeControl(0x9, Buffer.from("p"))).frames;
  assert.equal(ping[0].type, "ping");

  const close = parser.push(encodeClose(1000, "bye")).frames;
  assert.deepEqual(close[0], { type: "close", code: 1000, reason: "bye" });
});

test("a fragmented client message is reassembled before it is delivered", () => {
  const parser = createFrameParser();
  const payload = Buffer.from(JSON.stringify({ type: "auth", token: "t", protocolVersion: 1 }));
  const head = payload.subarray(0, 10);
  const tail = payload.subarray(10);
  const frames = [
    ...parser.push(clientFrame(0x1, head, { fin: false })).frames,
    ...parser.push(clientFrame(0x0, tail, { fin: true })).frames,
  ];
  assert.equal(frames.length, 1);
  assert.equal(frames[0].type, "text");
  assert.deepEqual(JSON.parse(frames[0].text), { type: "auth", token: "t", protocolVersion: 1 });
});

test("an unmasked client frame is refused, and a byte-at-a-time stream still parses", () => {
  const parser = createFrameParser();
  // A browser always masks; an unmasked frame means something else is on the socket.
  const unmasked = Buffer.from([0x81, 0x02, 0x68, 0x69]);
  assert.match(parser.push(unmasked).error, /not masked/);

  const second = createFrameParser();
  const frame = clientFrame(0x1, Buffer.from("split"));
  const collected = [];
  for (const byte of frame) collected.push(...second.push(Buffer.from([byte])).frames);
  assert.deepEqual(collected, [{ type: "text", text: "split" }]);
});

test("the upgrade handshake validates headers and derives the accept key", () => {
  const key = randomBytes(16).toString("base64");
  assert.equal(acceptKey(key), createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64"));
  assert.equal(isWebSocketUpgrade({ upgrade: "websocket", connection: "Upgrade", "sec-websocket-key": key }), true);
  assert.equal(isWebSocketUpgrade({ upgrade: "websocket", connection: "keep-alive", "sec-websocket-key": key }), false);
  assert.equal(isWebSocketUpgrade({ upgrade: "websocket", connection: "Upgrade", "sec-websocket-key": "short" }), false);
});

test("an oversized message is refused instead of buffered", () => {
  const parser = createFrameParser({ maxMessageBytes: 32 });
  const big = clientFrame(0x1, Buffer.from("x".repeat(64)));
  assert.match(parser.push(big).error, /too large/);
});

test("the phone and the computer sign exactly the same challenge bytes", async () => {
  const { pairingChallengeBytes: desktopBytes } = await import("../dist/service/remote-devices.js");
  const { challengeBytes: phoneBytes } = await import("../dist/pwa/pwa/src/device.js");
  const fields = {
    purpose: "session", protocolVersion: 1, computerId: "computer-0123456789abcdef0123456789abcdef",
    deviceId: "device-0123456789abcdef0123456789abcdef", origin: "https://owner.github.io", nonce: "abc",
  };
  assert.equal(phoneBytes(fields), desktopBytes(fields));
  // A field that shifts bytes into the next one cannot collide with a different split.
  const sneaky = { ...fields, origin: "https://owner.github.io\npurpose:6:session" };
  assert.notEqual(phoneBytes(sneaky), desktopBytes({ ...fields, nonce: sneaky.origin }));
  assert.notEqual(phoneBytes(fields), phoneBytes({ ...fields, nonce: "abd" }));
});

test("project ids are opaque, stable and distinct", async () => {
  const { projectIdForPath, tierAllows, isRemoteCommand } = await import("../dist/shared/remote-contracts.js");
  const id = projectIdForPath("C:\\Users\\owner\\projects\\alpha");
  assert.match(id, /^project-[0-9a-f]{20}$/);
  // Stable across calls and across platforms' path spellings of the same string.
  assert.equal(id, projectIdForPath("C:\\Users\\owner\\projects\\alpha"));
  // No path fragment leaks into the id.
  assert.equal(id.includes("alpha"), false);
  assert.notEqual(id, projectIdForPath("C:\\Users\\owner\\projects\\beta"));
  assert.notEqual(projectIdForPath("a"), projectIdForPath("b"));

  // Access tiers are ordered: review includes operate includes view.
  assert.equal(tierAllows("review", "operate"), true);
  assert.equal(tierAllows("operate", "review"), false);
  assert.equal(tierAllows("view", "view"), true);
  assert.equal(tierAllows("operate", "view"), true);

  // Only the allowlisted commands exist, and an unknown one is refused.
  assert.equal(isRemoteCommand("startRun"), true);
  assert.equal(isRemoteCommand("invokeChannel"), false);
  assert.equal(isRemoteCommand("constructor"), false);
  assert.equal(isRemoteCommand(undefined), false);
});
