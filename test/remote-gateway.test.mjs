import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createRemoteAccess } from "../dist/service/remote-access.js";
import { createRemoteCommands } from "../dist/service/remote-commands.js";
import { pairingChallengeBytes } from "../dist/service/remote-devices.js";
import { createRemoteMapper } from "../dist/service/remote-snapshot.js";

const ORIGIN = "https://owner.github.io";
const mapper = createRemoteMapper();

/** A real free port, so test files never collide. */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/**
 * A raw HTTP call. `fetch` refuses to set Origin (it is a forbidden header), and the
 * gateway's whole point is checking that header, so the tests must send it themselves.
 */
function call(endpoint, path, { method = "GET", headers = {}, body } = {}) {
  const url = new URL(path, endpoint);
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: url.hostname, port: url.port, path: `${url.pathname}${url.search}`, method,
      headers: {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...headers,
      },
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed;
        try {
          parsed = text ? JSON.parse(text) : undefined;
        } catch {
          parsed = text;
        }
        resolve({ status: response.statusCode, body: parsed });
      });
    });
    request.on("error", reject);
    if (body !== undefined) request.write(JSON.stringify(body));
    request.end();
  });
}

/** A fake desktop with the same service shapes, so no provider ever runs. */
function fakeDesktop(root) {
  const projects = [
    { name: "Alpha", path: join(root, "alpha") },
    { name: "Beta", path: join(root, "beta") },
  ];
  const worktrees = new Map([
    ["worktree-a", { id: "worktree-a", repository: projects[0].path, branch: "honeycomb/edit-aaaa", state: "active", baseCommit: "a".repeat(40), path: join(root, "wt-a"), createdAt: new Date().toISOString() }],
    ["worktree-b", { id: "worktree-b", repository: projects[1].path, branch: "honeycomb/edit-bbbb", state: "active", baseCommit: "b".repeat(40), path: join(root, "wt-b"), createdAt: new Date().toISOString() }],
  ]);
  const runs = [];
  const calls = [];
  const connectors = [
    { id: "codex", name: "Codex", status: "detected" },
    { id: "freebuff", name: "Freebuff", status: "detected" },
    { id: "opencode", name: "OpenCode", status: "missing", detail: "Install OpenCode first." },
  ];
  const commands = createRemoteCommands({
    runs: {
      start(folder, request) {
        calls.push({ kind: "start", folder: folder?.path, request });
        const id = `run-${runs.length + 1}`;
        runs.push({
          id, conversationId: id, providerId: request.providerId, providerName: "Codex", mode: "code",
          folder, status: "running", prompt: request.prompt, startedAt: new Date().toISOString(),
          events: [], usage: {}, revision: 1, edit: request.edit === true,
        });
        return id;
      },
      stop(runId) {
        calls.push({ kind: "stop", runId });
        const run = runs.find((entry) => entry.id === runId);
        if (run) run.status = "stopping";
      },
      runById: (runId) => runs.find((entry) => entry.id === runId),
      conversation: (id) => runs.filter((entry) => entry.conversationId === id),
    },
    worktrees: {
      find: (id) => worktrees.get(id),
      keep(id) { worktrees.get(id).state = "kept"; calls.push({ kind: "keep", id }); return true; },
      apply(id, token) {
        calls.push({ kind: "apply", id, token });
        worktrees.get(id).state = "applied";
        return Promise.resolve({ status: "applied", branch: "main", commit: "c".repeat(40) });
      },
      discard(id) { worktrees.get(id).state = "discarded"; return Promise.resolve(true); },
      isChanging: () => false,
      diff: async () => ({ baseCommit: "a".repeat(40), files: [] }),
    },
    executions: {
      find: () => undefined, start: async () => { throw new Error("unused"); }, stop: () => {},
      retry: () => { throw new Error("unused"); }, approve: () => { throw new Error("unused"); }, hasActive: () => false,
    },
    graphs: { readGraph: async () => undefined },
    workflows: { find: () => undefined, decide: () => {} },
    smart: {
      find: () => undefined, start: () => { throw new Error("unused"); },
      message: () => {}, answer: async () => {}, resume: () => {}, reroute: () => {},
    },
    workflowBusy: () => false,
    connectors: () => connectors,
    selectedModel: () => "gpt-5",
    worktreeProject: (id) => projects.find((project) => project.path === worktrees.get(id)?.repository),
    runProject: (runId) => runs.find((entry) => entry.id === runId)?.folder,
    executionProject: () => undefined,
    workflowProject: () => undefined,
    publishWorktreeState: async () => {},
  });
  return { projects, runs, calls, commands, worktrees, connectors };
}

async function startGateway(t) {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-remote-gateway-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const desktop = fakeDesktop(root);
  const access = createRemoteAccess({
    computerName: "Test PC",
    userData: () => root,
    settingsPath: () => join(root, "remote-settings.json"),
    devicesPath: () => join(root, "remote-devices.json"),
    operationsPath: () => join(root, "remote-operations.json"),
    projects: () => desktop.projects,
    inspectConnectors: async () => desktop.connectors,
    runs: () => desktop.runs,
    worktrees: () => [...desktop.worktrees.values()],
    graphs: async () => [],
    executions: () => [],
    workflows: () => [],
    diffs: async () => new Map([["worktree-a", {
      baseCommit: "a".repeat(40),
      files: [{ path: "app.ts", status: "modified", patch: "@@ -1 +1 @@\n-old\n+new" }],
    }]]),
    usage: async () => ({ checkedAt: new Date().toISOString(), windows: [], unknown: ["codex"] }),
    commands: () => desktop.commands,
    hostBusy: () => false,
    worktreeProject: (id) => desktop.projects.find((project) => project.path === desktop.worktrees.get(id)?.repository),
    reviewApply: async (id) => ({ token: "d".repeat(64), branch: "main", targetCommit: "e".repeat(40), patch: `review of ${id}` }),
    log: () => {},
  });
  await access.load();
  const port = await freePort();
  await access.saveSettings({ allowedOrigins: [ORIGIN], port });
  const status = await access.enable();
  t.after(() => access.shutdown());
  return {
    access, desktop, endpoint: `http://127.0.0.1:${status.port}`, root,
    alpha: mapper.idForPath(desktop.projects[0].path),
    beta: mapper.idForPath(desktop.projects[1].path),
  };
}

/** Pairs a phone over the real HTTP routes and returns its session. */
async function pair(endpoint, access, { tier = "review", projectIds }) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const offer = await access.createPairingOffer();
  const secret = new URL(offer.url).hash.split("s=")[1];
  assert.ok(secret, "the invitation secret travels in the fragment");

  const claim = await call(endpoint, "/remote/v1/pair/claim", {
    method: "POST",
    headers: { Origin: ORIGIN },
    body: {
      secret, deviceName: "Test phone",
      publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    },
  });
  assert.ok(claim.body.claimId, JSON.stringify(claim.body));

  await access.approveClaim(claim.body.claimId, { tier, projectIds });

  const challenge = await call(endpoint, "/remote/v1/auth/challenge", {
    method: "POST",
    headers: { Origin: ORIGIN },
    body: { computerId: claim.body.computerId, protocolVersion: 1 },
  });
  const signature = sign("sha256", Buffer.from(pairingChallengeBytes({
    purpose: "session", protocolVersion: 1, computerId: claim.body.computerId, deviceId: claim.body.deviceId,
    origin: ORIGIN, nonce: challenge.body.nonce,
  }), "utf8"), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64");
  const session = await call(endpoint, "/remote/v1/auth/session", {
    method: "POST",
    headers: { Origin: ORIGIN },
    body: {
      computerId: claim.body.computerId, deviceId: claim.body.deviceId, origin: ORIGIN,
      nonce: challenge.body.nonce, signature, protocolVersion: 1,
    },
  });
  assert.ok(session.body.token, JSON.stringify(session.body));
  return { token: session.body.token, deviceId: claim.body.deviceId };
}

test("the gateway refuses an unlisted origin before anything else", async (t) => {
  const { endpoint } = await startGateway(t);
  const response = await call(endpoint, "/remote/v1/snapshot", { headers: { Origin: "https://evil.example" } });
  assert.equal(response.status, 403);
  assert.equal(response.body.error.code, "no_access");
});

test("an unpaired phone cannot read a snapshot or start work", async (t) => {
  const { endpoint } = await startGateway(t);
  const snapshot = await call(endpoint, "/remote/v1/snapshot", { headers: { Origin: ORIGIN } });
  assert.equal(snapshot.status, 401);
  const commands = await call(endpoint, "/remote/v1/commands", {
    method: "POST",
    headers: { Origin: ORIGIN, Authorization: "Bearer made-up" },
    body: { commandId: "command-0000000001", command: "startRun", payload: { prompt: "hi" } },
  });
  assert.equal(commands.status, 401);
});

test("pairing yields a grant-limited snapshot and a command that reaches the desktop once", async (t) => {
  const { access, desktop, endpoint, alpha, beta } = await startGateway(t);
  const phone = await pair(endpoint, access, { tier: "review", projectIds: [alpha] });
  const headers = { Origin: ORIGIN, Authorization: `Bearer ${phone.token}` };

  const snapshot = (await call(endpoint, "/remote/v1/snapshot", { headers })).body;
  assert.equal(snapshot.computerName, "Test PC");
  // Only the granted project, its worktree and its chats are visible.
  assert.deepEqual(snapshot.projects.map((project) => project.name), ["Alpha"]);
  assert.deepEqual(snapshot.worktrees.map((worktree) => worktree.id), ["worktree-a"]);
  assert.equal(snapshot.device.grants.tier, "review");
  // A manual-only connector is reported honestly instead of offered.
  const freebuff = snapshot.connectors.find((connector) => connector.id === "freebuff");
  assert.equal(freebuff.remote, false);
  assert.match(freebuff.reason, /manual handoff/);
  assert.ok(beta);

  const body = {
    commandId: "command-aaaaaaaaaa", command: "startRun",
    payload: { projectId: alpha, providerId: "codex", prompt: "Review the parser", mode: "code", edit: true },
  };
  const started = await call(endpoint, "/remote/v1/commands", { method: "POST", headers, body });
  assert.equal(started.body.operation.status, "completed");
  assert.equal(started.body.operation.resourceId, "run-1");
  // The desktop received the resolved project, not a phone-supplied path.
  assert.equal(desktop.calls[0].folder, desktop.projects[0].path);

  const retried = await call(endpoint, "/remote/v1/commands", { method: "POST", headers, body });
  assert.equal(retried.body.replayed, true);
  assert.equal(desktop.calls.filter((entry) => entry.kind === "start").length, 1);
});

test("a project outside the grant is refused for reads, commands and worktrees", async (t) => {
  const { access, desktop, endpoint, alpha, beta } = await startGateway(t);
  const phone = await pair(endpoint, access, { tier: "review", projectIds: [alpha] });
  const headers = { Origin: ORIGIN, Authorization: `Bearer ${phone.token}` };

  const foreign = await call(endpoint, "/remote/v1/commands", {
    method: "POST", headers,
    body: {
      commandId: "command-bbbbbbbbbb", command: "startRun",
      payload: { projectId: beta, providerId: "codex", prompt: "Sneak", mode: "code" },
    },
  });
  assert.equal(foreign.status, 403);

  const review = await call(endpoint, "/remote/v1/worktrees/review?id=worktree-b", { headers });
  assert.equal(review.status, 403);

  const apply = await call(endpoint, "/remote/v1/commands", {
    method: "POST", headers,
    body: {
      commandId: "command-cccccccccc", command: "applyWorktree",
      payload: { worktreeId: "worktree-b", token: "d".repeat(64) },
    },
  });
  assert.equal(apply.status, 403);
  assert.equal(desktop.calls.some((entry) => entry.kind === "apply"), false);
});

test("a view-only phone reads but cannot act", async (t) => {
  const { access, endpoint, alpha } = await startGateway(t);
  const viewer = await pair(endpoint, access, { tier: "view", projectIds: [alpha] });
  const headers = { Origin: ORIGIN, Authorization: `Bearer ${viewer.token}` };
  assert.equal((await call(endpoint, "/remote/v1/snapshot", { headers })).status, 200);
  const stop = await call(endpoint, "/remote/v1/commands", {
    method: "POST", headers,
    body: { commandId: "command-dddddddddd", command: "stopRun", payload: { runId: "run-1" } },
  });
  assert.equal(stop.status, 403);
  assert.match(stop.body.error.message, /limited to view/);
});

test("an apply token that is not a current review token is refused", async (t) => {
  const { access, desktop, endpoint, alpha } = await startGateway(t);
  const phone = await pair(endpoint, access, { tier: "review", projectIds: [alpha] });
  const headers = { Origin: ORIGIN, Authorization: `Bearer ${phone.token}` };
  const malformed = await call(endpoint, "/remote/v1/commands", {
    method: "POST", headers,
    body: { commandId: "command-ffffffffff", command: "applyWorktree", payload: { worktreeId: "worktree-a", token: "short" } },
  });
  assert.equal(malformed.status, 409);
  assert.equal(desktop.calls.some((entry) => entry.kind === "apply"), false);

  // The review route hands the phone the token the existing service owns.
  const review = (await call(endpoint, "/remote/v1/worktrees/review?id=worktree-a", { headers })).body;
  assert.equal(review.token, "d".repeat(64));
  assert.equal(review.files[0].path, "app.ts");
  const applied = await call(endpoint, "/remote/v1/commands", {
    method: "POST", headers,
    body: { commandId: "command-hhhhhhhhhh", command: "applyWorktree", payload: { worktreeId: "worktree-a", token: review.token } },
  });
  assert.equal(applied.body.operation.status, "completed");
  assert.equal(applied.body.operation.result.commit, "c".repeat(40));
});

test("an internal execution field from the phone is refused, not forwarded", async (t) => {
  const { access, desktop, endpoint, alpha } = await startGateway(t);
  const phone = await pair(endpoint, access, { tier: "review", projectIds: [alpha] });
  const response = await call(endpoint, "/remote/v1/commands", {
    method: "POST",
    headers: { Origin: ORIGIN, Authorization: `Bearer ${phone.token}` },
    body: {
      commandId: "command-gggggggggg", command: "startRun",
      payload: { projectId: alpha, providerId: "codex", prompt: "Hi", mode: "code", graphExecutionId: "graph-run-1" },
    },
  });
  assert.equal(response.status, 400);
  assert.match(response.body.error.message, /internal field/);
  assert.equal(desktop.calls.length, 0);
});

test("an unavailable connector is reported as a provider restriction", async (t) => {
  const { access, endpoint, alpha } = await startGateway(t);
  const phone = await pair(endpoint, access, { tier: "review", projectIds: [alpha] });
  const response = await call(endpoint, "/remote/v1/commands", {
    method: "POST",
    headers: { Origin: ORIGIN, Authorization: `Bearer ${phone.token}` },
    body: {
      commandId: "command-iiiiiiiiii", command: "startRun",
      payload: { projectId: alpha, providerId: "opencode", prompt: "Hi", mode: "code" },
    },
  });
  assert.equal(response.status, 400);
  assert.equal(response.body.error.code, "provider_restricted");
  assert.match(response.body.error.message, /Install OpenCode/);
});

test("revoking a device ends its session immediately", async (t) => {
  const { access, endpoint, alpha } = await startGateway(t);
  const phone = await pair(endpoint, access, { tier: "review", projectIds: [alpha] });
  const headers = { Origin: ORIGIN, Authorization: `Bearer ${phone.token}` };
  assert.equal((await call(endpoint, "/remote/v1/snapshot", { headers })).status, 200);
  assert.equal(await access.revoke(phone.deviceId), true);
  assert.equal((await call(endpoint, "/remote/v1/snapshot", { headers })).status, 401);
});

test("disabling Remote access closes the listener", async (t) => {
  const { access, endpoint } = await startGateway(t);
  await access.disable();
  assert.equal(access.status().enabled, false);
  await assert.rejects(call(endpoint, "/remote/v1/info"));
});

test("info reports the protocol and pairing state without private data", async (t) => {
  const { access, desktop, endpoint } = await startGateway(t);
  const info = (await call(endpoint, "/remote/v1/info")).body;
  assert.equal(info.protocolVersion, 1);
  assert.equal(info.remoteEnabled, true);
  assert.equal(info.computerName, "Test PC");
  assert.match(info.computerId, /^computer-[0-9a-f]{32}$/);
  // The public info route names no project path.
  const text = JSON.stringify(info);
  for (const project of desktop.projects) assert.equal(text.includes(project.path), false);
  assert.equal(access.status().devices.length, 0);
});

test("a pairing link with a wrong secret never creates a claim", async (t) => {
  const { access, endpoint } = await startGateway(t);
  const offer = await access.createPairingOffer();
  const secret = new URL(offer.url).hash.split("s=")[1];
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const response = await call(endpoint, "/remote/v1/pair/claim", {
    method: "POST",
    headers: { Origin: ORIGIN },
    body: {
      secret: `${secret}x`, deviceName: "Bad phone",
      publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    },
  });
  assert.equal(response.status, 404);
  assert.equal(access.status().pendingClaims.length, 0);
});

test("the pairing link carries the secret in the fragment, never the query", async (t) => {
  const { access } = await startGateway(t);
  const offer = await access.createPairingOffer();
  const url = new URL(offer.url);
  assert.equal(url.search, "");
  assert.ok(url.hash.includes("s="));
  assert.equal(offer.origin, ORIGIN);
  assert.match(offer.comparisonCode, /^[A-HJ-NP-Z2-9]{6}$/);
});

/* --------------------------------------------------- live event socket */

/** A minimal browser-side WebSocket: masked frames out, unmasked frames in. */
function openSocket(endpoint, { origin = ORIGIN } = {}) {
  const url = new URL(endpoint);
  const key = randomBytes(16).toString("base64");
  const socket = connect({ host: url.hostname, port: Number(url.port) });
  let buffer = Buffer.alloc(0);
  const messages = [];
  const waiting = [];
  let upgraded = false;
  /** A refusal can arrive before anyone asks for a message, so it is remembered. */
  let failure;

  function fail(error) {
    failure ??= error;
    while (waiting.length) waiting.shift().reject(error);
  }

  function pump() {
    for (;;) {
      if (!upgraded) {
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) return;
        const head = buffer.subarray(0, end).toString("latin1");
        buffer = buffer.subarray(end + 4);
        if (!head.startsWith("HTTP/1.1 101")) {
          socket.destroy();
          fail(new Error(`Upgrade refused: ${head.split("\r\n")[0]}`));
          return;
        }
        upgraded = true;
        continue;
      }
      if (buffer.length < 2) return;
      const first = buffer[0];
      const opcode = first & 0x0f;
      let length = buffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (buffer.length < offset + length) return;
      const payload = buffer.subarray(offset, offset + length);
      buffer = buffer.subarray(offset + length);
      if (opcode === 0x8) {
        socket.destroy();
        fail(new Error("The socket closed."));
        return;
      }
      if (opcode !== 0x1) continue;
      const value = JSON.parse(payload.toString("utf8"));
      const waiter = waiting.shift();
      if (waiter) waiter.resolve(value);
      else messages.push(value);
    }
  }

  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    pump();
  });
  socket.on("error", () => fail(new Error("socket error")));
  socket.write([
    `GET ${url.pathname} HTTP/1.1`,
    `Host: ${url.host}`,
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Key: ${key}`,
    "Sec-WebSocket-Version: 13",
    `Origin: ${origin}`,
    "\r\n",
  ].join("\r\n"));

  function send(value) {
    const payload = Buffer.from(JSON.stringify(value), "utf8");
    const mask = randomBytes(4);
    const masked = Buffer.alloc(payload.length);
    for (let index = 0; index < payload.length; index++) masked[index] = payload[index] ^ mask[index % 4];
    const header = payload.length < 126
      ? Buffer.from([0x81, 0x80 | payload.length])
      : Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
    socket.write(Buffer.concat([header, mask, masked]));
  }

  return {
    send,
    next() {
      if (messages.length) return Promise.resolve(messages.shift());
      if (failure) return Promise.reject(failure);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("No message arrived.")), 4_000);
        waiting.push({
          resolve: (value) => { clearTimeout(timer); resolve(value); },
          reject: (error) => { clearTimeout(timer); reject(error); },
        });
      });
    },
    close() {
      socket.destroy();
    },
  };
}

test("an event socket refuses an unlisted origin and an unauthenticated first frame", async (t) => {
  const { access, endpoint, alpha } = await startGateway(t);
  await assert.rejects(openSocket(`${endpoint}/remote/v1/events`, { origin: "https://evil.example" }).next(), /Upgrade refused/);

  const phone = await pair(endpoint, access, { tier: "review", projectIds: [alpha] });
  const socket = openSocket(`${endpoint}/remote/v1/events`);
  t.after(() => socket.close());
  // A wrong token closes the socket without revealing anything.
  socket.send({ type: "auth", token: "not-a-token", protocolVersion: 1 });
  const refusal = await socket.next();
  assert.equal(refusal.type, "error");
  assert.equal(refusal.error.code, "unauthenticated");
  assert.equal(phone.token.length > 0, true);
});

test("an authenticated socket replays from its cursor and then streams live events", async (t) => {
  const { access, desktop, endpoint, alpha } = await startGateway(t);
  const phone = await pair(endpoint, access, { tier: "review", projectIds: [alpha] });

  // One event happens while the phone is disconnected.
  access.publishRun({
    id: "run-1", conversationId: "run-1", providerId: "codex", providerName: "Codex", mode: "code",
    folder: desktop.projects[0], status: "running", prompt: "Review", startedAt: new Date().toISOString(),
    events: [{ type: "message", text: "Hel", runId: "run-1", sequence: 2, at: new Date().toISOString() }],
    usage: {}, revision: 2,
  });

  const socket = openSocket(`${endpoint}/remote/v1/events`);
  t.after(() => socket.close());
  // The cursor is 0, so the missed event arrives before `ready`.
  socket.send({ type: "auth", token: phone.token, protocolVersion: 1, since: 0 });
  const replayed = await socket.next();
  assert.equal(replayed.type, "event");
  assert.equal(replayed.event.payload.runId, "run-1");
  assert.equal(replayed.event.payload.delta, "Hel");
  const ready = await socket.next();
  assert.equal(ready.type, "ready");
  assert.equal(ready.sequence, 1);

  // A live event follows the same socket.
  access.publishRun({
    id: "run-1", conversationId: "run-1", providerId: "codex", providerName: "Codex", mode: "code",
    folder: desktop.projects[0], status: "running", prompt: "Review", startedAt: new Date().toISOString(),
    events: [{ type: "message", text: "lo", runId: "run-1", sequence: 3, at: new Date().toISOString() }],
    usage: {}, revision: 3,
  });
  const live = await socket.next();
  assert.equal(live.type, "event");
  assert.equal(live.event.payload.delta, "lo");
  assert.equal(live.event.sequence, 2);
});

test("an event for a project the phone is not granted never reaches it", async (t) => {
  const { access, desktop, endpoint, alpha } = await startGateway(t);
  const phone = await pair(endpoint, access, { tier: "review", projectIds: [alpha] });
  const socket = openSocket(`${endpoint}/remote/v1/events`);
  t.after(() => socket.close());
  socket.send({ type: "auth", token: phone.token, protocolVersion: 1, since: 0 });
  assert.equal((await socket.next()).type, "ready");

  // Beta is not granted to this phone.
  access.publishRun({
    id: "run-b", conversationId: "run-b", providerId: "codex", providerName: "Codex", mode: "code",
    folder: desktop.projects[1], status: "running", prompt: "Other project", startedAt: new Date().toISOString(),
    events: [], usage: {}, revision: 1,
  });
  // A granted event proves the socket is alive and that the other was filtered out.
  access.publishRun({
    id: "run-a", conversationId: "run-a", providerId: "codex", providerName: "Codex", mode: "code",
    folder: desktop.projects[0], status: "running", prompt: "Granted", startedAt: new Date().toISOString(),
    events: [], usage: {}, revision: 1,
  });
  const received = await socket.next();
  assert.equal(received.type, "event");
  assert.equal(received.event.payload.runId, "run-a");
});

test("revoking a device closes its live socket", async (t) => {
  const { access, endpoint, alpha } = await startGateway(t);
  const phone = await pair(endpoint, access, { tier: "review", projectIds: [alpha] });
  const socket = openSocket(`${endpoint}/remote/v1/events`);
  t.after(() => socket.close());
  socket.send({ type: "auth", token: phone.token, protocolVersion: 1, since: 0 });
  assert.equal((await socket.next()).type, "ready");
  await access.revoke(phone.deviceId);
  // The next message is the revocation notice, and then the socket ends.
  const notice = await socket.next();
  assert.equal(notice.type, "resync_required");
  assert.equal(notice.reason, "revoked");
});
