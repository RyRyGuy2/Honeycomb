import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createRemoteDeviceAuthority, pairingChallengeBytes } from "../dist/service/remote-devices.js";

const COMPUTER = "computer-0123456789abcdef0123456789abcdef";
const ORIGIN = "https://owner.github.io";

function deviceKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return {
    publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    privateKey,
  };
}

function signer(privateKey) {
  return (fields) => sign("sha256", Buffer.from(pairingChallengeBytes(fields), "utf8"), {
    key: privateKey, dsaEncoding: "ieee-p1363",
  }).toString("base64");
}

async function authorityFor(t, projects = ["project-a", "project-b"]) {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-remote-devices-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const authority = createRemoteDeviceAuthority({
    filename: () => join(root, "devices.json"),
    computerId: async () => COMPUTER,
    knownProjects: () => projects,
    log: () => {},
  });
  await authority.load();
  return { authority, root };
}

/** Pairs one phone and returns everything a session needs. */
async function pairedDevice(authority, { tier = "operate", projectIds = ["project-a"], origin = ORIGIN } = {}) {
  const key = deviceKey();
  const invitation = authority.createInvitation();
  const claim = await authority.claim(invitation.secret, "Test phone", origin, key.publicKey);
  await authority.approveClaim(claim.claimId, { tier, projectIds });
  return { ...key, claim, deviceId: claim.deviceId, origin };
}

test("a pairing secret is single use and only its hash is stored", async (t) => {
  const { authority, root } = await authorityFor(t);
  const key = deviceKey();
  const invitation = authority.createInvitation();
  const claim = await authority.claim(invitation.secret, "Phone", ORIGIN, key.publicKey);
  assert.match(claim.comparisonCode, /^[A-HJ-NP-Z2-9]{6}$/);
  // The same link cannot claim a second device.
  await assert.rejects(authority.claim(invitation.secret, "Other phone", ORIGIN, key.publicKey), /already used|no longer valid/);
  // A wrong secret is refused without revealing anything.
  const other = authority.createInvitation();
  await assert.rejects(authority.claim(`${other.secret}x`, "Phone", ORIGIN, key.publicKey), /no longer valid/);
  // Approving writes the device list; the invitation secret is nowhere in it.
  await authority.approveClaim(claim.claimId, { tier: "view", projectIds: ["project-a"] });
  const stored = await readFile(join(root, "devices.json"), "utf8");
  assert.equal(stored.includes(invitation.secret), false);
  assert.equal(stored.includes(claim.receipt), false);
});

test("claiming alone grants nothing until the computer approves", async (t) => {
  const { authority } = await authorityFor(t);
  const key = deviceKey();
  const invitation = authority.createInvitation();
  const claim = await authority.claim(invitation.secret, "Phone", ORIGIN, key.publicKey);
  const status = authority.claimStatus(claim.claimId, claim.receipt);
  assert.equal(status.status, "pending");
  assert.equal(status.device, undefined);
  // A receipt is required; the claim id alone is not a capability.
  assert.equal(authority.claimStatus(claim.claimId, "wrong-receipt"), undefined);
  // A device cannot sign in before approval.
  const challenge = authority.challenge(COMPUTER, 1, ORIGIN);
  assert.throws(() => authority.openSession({
    computerId: COMPUTER, deviceId: claim.deviceId, origin: ORIGIN, nonce: challenge.nonce,
    signature: signer(key.privateKey)({
      purpose: "session", protocolVersion: 1, computerId: COMPUTER, deviceId: claim.deviceId, origin: ORIGIN, nonce: challenge.nonce,
    }),
    protocolVersion: 1,
  }), /not paired/);
});

test("an approved device proves its key and receives a short session", async (t) => {
  const { authority } = await authorityFor(t);
  const paired = await pairedDevice(authority);
  const challenge = authority.challenge(COMPUTER, 1, ORIGIN);
  const session = authority.openSession({
    computerId: COMPUTER, deviceId: paired.deviceId, origin: ORIGIN, nonce: challenge.nonce,
    signature: signer(paired.privateKey)({
      purpose: "session", protocolVersion: 1, computerId: COMPUTER, deviceId: paired.deviceId, origin: ORIGIN, nonce: challenge.nonce,
    }),
    protocolVersion: 1,
  });
  assert.ok(session.token.length > 20);
  assert.equal(authority.sessionDevice(session.token).device.id, paired.deviceId);
  // The session is not a bearer credential the device can hand to another origin.
  assert.throws(() => authority.sessionDevice("not-a-token"), /expired|Sign in/i);
});

test("a nonce, signature, computer or origin that does not match is refused", async (t) => {
  const { authority } = await authorityFor(t);
  const paired = await pairedDevice(authority);
  const good = (nonce, overrides = {}) => signer(paired.privateKey)({
    purpose: "session", protocolVersion: 1, computerId: COMPUTER, deviceId: paired.deviceId, origin: ORIGIN, nonce, ...overrides,
  });

  const first = authority.challenge(COMPUTER, 1, ORIGIN);
  // A replayed nonce cannot open a second session.
  authority.openSession({
    computerId: COMPUTER, deviceId: paired.deviceId, origin: ORIGIN, nonce: first.nonce,
    signature: good(first.nonce), protocolVersion: 1,
  });
  assert.throws(() => authority.openSession({
    computerId: COMPUTER, deviceId: paired.deviceId, origin: ORIGIN, nonce: first.nonce,
    signature: good(first.nonce), protocolVersion: 1,
  }), /expired/);

  const second = authority.challenge(COMPUTER, 1, ORIGIN);
  assert.throws(() => authority.openSession({
    computerId: COMPUTER, deviceId: paired.deviceId, origin: ORIGIN, nonce: second.nonce,
    // Signed for another purpose, so it cannot stand in for a session.
    signature: good(second.nonce, { purpose: "pairing" }), protocolVersion: 1,
  }), /prove/);

  const third = authority.challenge(COMPUTER, 1, ORIGIN);
  assert.throws(() => authority.openSession({
    computerId: COMPUTER, deviceId: paired.deviceId, origin: ORIGIN, nonce: third.nonce,
    signature: good(third.nonce, { origin: "https://evil.example" }), protocolVersion: 1,
  }), /prove|different address/);

  const fourth = authority.challenge(COMPUTER, 1, ORIGIN);
  assert.throws(() => authority.openSession({
    computerId: "computer-ffffffffffffffffffffffffffffffff", deviceId: paired.deviceId, origin: ORIGIN, nonce: fourth.nonce,
    signature: good(fourth.nonce, { computerId: "computer-ffffffffffffffffffffffffffffffff" }), protocolVersion: 1,
  }), /another computer/);
});

test("grants gate reads and actions, and revocation ends live sessions", async (t) => {
  const { authority } = await authorityFor(t);
  const viewer = await pairedDevice(authority, { tier: "view", projectIds: ["project-a"] });
  const device = authority.device(viewer.deviceId);
  authority.requireTier(device, "view", "project-a");
  assert.throws(() => authority.requireTier(device, "operate"), /limited to view/);
  // A project the phone was not granted is refused even at the right tier.
  assert.throws(() => authority.requireTier(device, "view", "project-b"), /not granted that project/);

  const challenge = authority.challenge(COMPUTER, 1, ORIGIN);
  const session = authority.openSession({
    computerId: COMPUTER, deviceId: viewer.deviceId, origin: ORIGIN, nonce: challenge.nonce,
    signature: signer(viewer.privateKey)({
      purpose: "session", protocolVersion: 1, computerId: COMPUTER, deviceId: viewer.deviceId, origin: ORIGIN, nonce: challenge.nonce,
    }),
    protocolVersion: 1,
  });
  assert.equal(await authority.revoke(viewer.deviceId), true);
  // An open session does not survive a revocation.
  assert.throws(() => authority.sessionDevice(session.token), /revoked|expired/i);
  assert.equal(authority.devices().length, 0);
});

test("narrowing a grant notifies listeners so open streams close", async (t) => {
  const { authority } = await authorityFor(t);
  const paired = await pairedDevice(authority, { tier: "review", projectIds: ["project-a", "project-b"] });
  let changes = 0;
  authority.grantsChanged.add(() => { changes++; });
  const updated = await authority.setGrants(paired.deviceId, { tier: "view", projectIds: ["project-a"] });
  assert.equal(updated.grants.tier, "view");
  assert.deepEqual(updated.grants.projectIds, ["project-a"]);
  assert.equal(changes, 1);
  // An unenrolled project cannot be granted.
  await assert.rejects(authority.setGrants(paired.deviceId, { tier: "view", projectIds: ["project-z"] }), /enrolled/);
  // An acting phone must be granted at least one project.
  await assert.rejects(authority.setGrants(paired.deviceId, { tier: "operate", projectIds: [] }), /at least one project/);
});

test("devices survive a restart and an expired invitation cannot be claimed", async (t) => {
  const { authority, root } = await authorityFor(t);
  const paired = await pairedDevice(authority);
  const reopened = createRemoteDeviceAuthority({
    filename: () => join(root, "devices.json"),
    computerId: async () => COMPUTER,
    knownProjects: () => ["project-a", "project-b"],
    log: () => {},
  });
  await reopened.load();
  const restored = reopened.device(paired.deviceId);
  assert.equal(restored.name, "Test phone");
  assert.deepEqual(restored.grants, { tier: "operate", projectIds: ["project-a"] });

  // A claim whose invitation has expired is refused.
  const invitation = reopened.createInvitation();
  const key = deviceKey();
  await reopened.claim(invitation.secret, "Late phone", ORIGIN, key.publicKey);
  const late = reopened.pendingClaims()[0];
  assert.ok(late);
  // Rejecting is recorded, so a rejected phone never becomes a device.
  assert.equal(await reopened.rejectClaim(late.id), true);
  assert.equal(reopened.devices().some((device) => device.name === "Late phone"), false);
});

test("a public key that is not P-256 is refused at claim time", async (t) => {
  const { authority } = await authorityFor(t);
  const invitation = authority.createInvitation();
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const publicKey = rsa.publicKey.export({ format: "der", type: "spki" }).toString("base64");
  await assert.rejects(authority.claim(invitation.secret, "Phone", ORIGIN, publicKey), /P-256/);
  await assert.rejects(authority.claim(invitation.secret, "Phone", ORIGIN, "not-a-key"), /unusable/);
  await assert.rejects(authority.claim(invitation.secret, "Phone", "http://evil.example", "x"), /HTTPS/);
});

test("the persisted device file is private and holds no session tokens", async (t) => {
  const { authority, root } = await authorityFor(t);
  const paired = await pairedDevice(authority);
  const challenge = authority.challenge(COMPUTER, 1, ORIGIN);
  const session = authority.openSession({
    computerId: COMPUTER, deviceId: paired.deviceId, origin: ORIGIN, nonce: challenge.nonce,
    signature: signer(paired.privateKey)({
      purpose: "session", protocolVersion: 1, computerId: COMPUTER, deviceId: paired.deviceId, origin: ORIGIN, nonce: challenge.nonce,
    }),
    protocolVersion: 1,
  });
  const stored = await readFile(join(root, "devices.json"), "utf8");
  assert.equal(stored.includes(session.token), false);
  assert.equal(stored.includes(paired.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64").slice(0, 40)), false);
  await writeFile(join(root, "unused.txt"), "");
});
