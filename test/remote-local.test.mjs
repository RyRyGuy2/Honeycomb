import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createRemoteAccess } from "../dist/service/remote-access.js";
import { pairingChallengeBytes } from "../dist/service/remote-devices.js";

const webAppDirectory = fileURLToPath(new URL("../dist/remote-web/", import.meta.url));

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-remote-local-"));
  const access = createRemoteAccess({
    computerName: () => "Local test PC",
    userData: () => root,
    settingsPath: () => join(root, "settings.json"),
    devicesPath: () => join(root, "devices.json"),
    operationsPath: () => join(root, "operations.json"),
    webAppDirectory: options.webAppDirectory ?? webAppDirectory,
    projects: () => [],
    inspectConnectors: async () => [],
    runs: () => [],
    worktrees: () => [],
    graphs: async () => [],
    executions: () => [],
    workflows: () => [],
    diffs: async () => new Map(),
    usage: async () => ({ checkedAt: new Date().toISOString(), windows: [], unknown: [] }),
    commands: () => { throw new Error("Local pairing tests must not start provider work."); },
    hostBusy: () => false,
    worktreeProject: () => undefined,
    reviewApply: async () => { throw new Error("No worktree in this fixture."); },
    log: () => {},
  });
  t.after(async () => {
    await access.shutdown();
    await rm(root, { recursive: true, force: true });
  });
  await access.load();
  await access.saveSettings({ port: await freePort(), ...options.settings });
  return access;
}

async function call(endpoint, path, { body, token, origin = endpoint } = {}) {
  const response = await fetch(`${endpoint}/remote/v1${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Origin: origin,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

test("local browser testing serves the real PWA and keeps normal pairing, authorization and revocation", async (t) => {
  const access = await fixture(t);
  assert.equal(access.status().enabled, false);
  const offer = await access.createLocalPairingOffer();
  const app = new URL(offer.url);
  const endpoint = app.origin;
  const pairing = new URLSearchParams(app.hash.slice("#/pair?".length));
  assert.equal(app.hostname, "127.0.0.1");
  assert.equal(pairing.get("e"), endpoint);
  assert.equal(app.search, "");
  assert.equal(access.status().enabled, true);
  assert.deepEqual(access.settings().allowedOrigins, []);
  assert.equal(access.settings().publicEndpoint, "");

  const shell = await fetch(endpoint);
  assert.equal(shell.status, 200);
  assert.match(await shell.text(), /Honeycomb/);
  const script = await fetch(`${endpoint}/app.js`);
  assert.equal(script.status, 200);
  assert.match(script.headers.get("content-type"), /javascript/);
  assert.equal((await call(endpoint, "/snapshot")).status, 401);
  assert.equal((await call(endpoint, "/info", { origin: "https://untrusted.example" })).status, 403);

  const keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const claim = await call(endpoint, "/pair/claim", { body: {
    secret: pairing.get("s"), deviceName: "Local browser",
    publicKey: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  } });
  assert.equal(claim.status, 200);
  assert.equal(access.status().pendingClaims.length, 1);
  assert.equal((await call(endpoint, "/snapshot")).status, 401, "claiming is not approval");
  const device = await access.approveClaim(claim.body.claimId, { tier: "view", projectIds: [] });
  const challenge = await call(endpoint, "/auth/challenge", { body: {
    computerId: pairing.get("c"), protocolVersion: 1,
  } });
  assert.equal(challenge.status, 200);
  const fields = {
    purpose: "session", protocolVersion: 1, computerId: pairing.get("c"),
    deviceId: device.id, origin: endpoint, nonce: challenge.body.nonce,
  };
  const signature = sign("sha256", Buffer.from(pairingChallengeBytes(fields)), {
    key: keys.privateKey, dsaEncoding: "ieee-p1363",
  }).toString("base64");
  const session = await call(endpoint, "/auth/session", { body: { ...fields, signature } });
  assert.equal(session.status, 200);
  const snapshot = await call(endpoint, "/snapshot", { token: session.body.token });
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.body.computerName, "Local test PC");
  assert.equal(snapshot.body.device.id, device.id);
  assert.equal((await call(endpoint, "/commands", { token: session.body.token, body: {
    command: "startRun", commandId: "local-test-command", payload: { prompt: "No provider should start" },
  } })).status, 403, "view-only remains view-only on localhost");
  await access.revoke(device.id);
  assert.equal((await call(endpoint, "/snapshot", { token: session.body.token })).status, 401);
  await access.disable();
  await assert.rejects(fetch(endpoint));
});

test("local pairing ignores a configured tunnel and Pages subpath without replacing either", async (t) => {
  const settings = {
    publicEndpoint: "https://pc.example.com",
    allowedOrigins: ["https://owner.github.io/Honeycomb/"],
  };
  const access = await fixture(t, { settings });
  const before = access.settings();
  const local = await access.createLocalPairingOffer();
  assert.equal(new URL(local.url).origin, `http://127.0.0.1:${before.port}`);
  assert.deepEqual(access.settings(), before);
  const normal = await access.createPairingOffer();
  const app = new URL(normal.url);
  assert.equal(app.origin, "https://owner.github.io");
  assert.equal(app.pathname, "/Honeycomb/");
  assert.equal(new URLSearchParams(app.hash.slice("#/pair?".length)).get("e"), settings.publicEndpoint);
});

test("local testing uses the actual listening port after a pending settings change", async (t) => {
  const access = await fixture(t);
  const first = await access.createLocalPairingOffer();
  const nextPort = await freePort();
  await access.saveSettings({ port: nextPort });
  const again = await access.createLocalPairingOffer();
  assert.equal(new URL(again.url).origin, new URL(first.url).origin);
  assert.equal(access.settings().port, nextPort);
});

test("a missing PWA build does not start a listener or change settings", async (t) => {
  const access = await fixture(t, { webAppDirectory: fileURLToPath(new URL("../dist/missing-remote-web/", import.meta.url)) });
  const before = access.settings();
  await assert.rejects(access.createLocalPairingOffer(), /npm run build/);
  assert.equal(access.status().enabled, false);
  assert.equal(access.listening(), undefined);
  assert.deepEqual(access.settings(), before);
});
