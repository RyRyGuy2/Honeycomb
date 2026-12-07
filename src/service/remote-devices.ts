import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  REMOTE_CHALLENGE_TTL_MS, REMOTE_INVITATION_TTL_MS, REMOTE_SESSION_TTL_MS, REMOTE_TIER_RANK,
  isRemoteTier, tierAllows,
} from "../shared/remote-contracts.js";
import type {
  RemoteClaimStatus, RemoteClaimSummary, RemoteDeviceRecord, RemoteDeviceSummary, RemoteGrants, RemoteTier,
} from "../shared/remote-contracts.js";
import { RemoteRequestError } from "../shared/remote-contracts.js";
import { asRecord } from "../shared/records.js";

/** Claims that were never approved are dropped after this long. */
const MAX_DEVICES = 50;
const MAX_CHALLENGES = 200;
const CLAIM_RETENTION_MS = 15 * 60_000;
const COMPARISON_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** Base64url SHA-256 over the exact bytes the phone signs. */
function digest(value: string) {
  return createHash("sha256").update(value).digest("base64url");
}

function comparisonCode() {
  const bytes = randomBytes(6);
  return [...bytes].map((byte) => COMPARISON_ALPHABET[byte % COMPARISON_ALPHABET.length]).join("");
}

/**
 * The challenge bytes are canonical and unambiguous: each field is labelled and
 * length-prefixed, so no two different sessions can ever produce the same string.
 */
export function pairingChallengeBytes(fields: {
  purpose: string;
  protocolVersion: number;
  computerId: string;
  deviceId: string;
  origin: string;
  nonce: string;
}) {
  // ASCII-only by construction; each field is length-prefixed so a value cannot
  // spill into the next field.
  const parts: Array<[string, string]> = [
    ["honeycomb-remote", "1"],
    ["purpose", fields.purpose],
    ["protocol", String(fields.protocolVersion)],
    ["computer", fields.computerId],
    ["device", fields.deviceId],
    ["origin", fields.origin],
    ["nonce", fields.nonce],
  ];
  return parts.map(([key, value]) => `${key}:${Buffer.byteLength(value, "utf8")}:${value}`).join("\n");
}

interface StoredDevice {
  id: string;
  name: string;
  origin: string;
  publicKey: string;
  createdAt: string;
  approvedAt?: string;
  lastSeenAt?: string;
  revokedAt?: string;
  grants: RemoteGrants;
}

interface StoredClaim {
  id: string;
  invitationHash: string;
  /** Only the hash is kept; the phone holds the receipt itself. */
  receiptHash: string;
  deviceName: string;
  origin: string;
  publicKey: string;
  comparisonCode: string;
  createdAt: string;
  expiresAt: string;
  status: RemoteClaimStatus;
  deviceId?: string;
}

interface Session {
  tokenHash: string;
  deviceId: string;
  origin: string;
  expiresAt: number;
  lastSeenAt: number;
}

export interface RemoteDeviceAuthority {
  computerId(): Promise<string>;
  /** Opens a one-time invitation. Returns the secret the QR carries; it is never stored. */
  createInvitation(): { secret: string; code: string; expiresAt: string };
  invitationStatus(): { open: boolean; code?: string; expiresAt?: string };
  closeInvitation(): void;
  claim(secret: unknown, deviceName: unknown, origin: unknown, publicKey: unknown): Promise<{ claimId: string; receipt: string; comparisonCode: string; deviceId: string; expiresAt: string }>;
  claimStatus(claimId: unknown, receipt: unknown): RemoteClaimRecord | undefined;
  pendingClaims(): RemoteClaimSummary[];
  approveClaim(claimId: unknown, grants: unknown): Promise<RemoteDeviceSummary>;
  rejectClaim(claimId: unknown): Promise<boolean>;
  /** Loads the persisted device list once at startup. */
  load(): Promise<void>;
  devices(): RemoteDeviceSummary[];
  device(id: string): RemoteDeviceSummary | undefined;
  setGrants(id: unknown, grants: unknown): Promise<RemoteDeviceSummary>;
  revoke(id: unknown): Promise<boolean>;
  challenge(computerId: unknown, protocolVersion: unknown, origin: unknown): { nonce: string; expiresAt: string };
  /** Verifies a device signature and opens a short-lived access session. */
  openSession(request: {
    computerId: unknown; deviceId: unknown; origin: unknown; nonce: unknown; signature: unknown; protocolVersion: unknown;
  }): { token: string; deviceId: string; expiresAt: string };
  /** Verifies a bearer token on every request and returns the live device. */
  sessionDevice(token: string): { device: RemoteDeviceSummary; origin: string };
  requireTier(device: RemoteDeviceSummary, tier: RemoteTier, projectId?: string): void;
  /** A device that loses a grant stops receiving its events immediately. */
  grantsChanged: Set<() => void>;
  activeSessions(): number;
  /** True while this device holds a live session, so a stream can end with its session. */
  hasActiveSession(deviceId: string): boolean;
  touch(deviceId: string): void;
}

export interface RemoteClaimRecord {
  claimId: string;
  deviceId: string;
  comparisonCode: string;
  status: RemoteClaimStatus;
  expiresAt: string;
  device?: RemoteDeviceSummary;
}

function publicKeyObject(value: string) {
  return createPublicKey({ key: Buffer.from(value, "base64"), format: "der", type: "spki" });
}

function parsePublicKey(value: unknown) {
  if (typeof value !== "string" || value.length < 40 || value.length > 2_000) {
    throw new RemoteRequestError("invalid_input", "This app could not share a device key. Try pairing again.");
  }
  let key;
  try {
    key = publicKeyObject(value);
  } catch {
    throw new RemoteRequestError("invalid_input", "This app sent an unusable device key. Try pairing again.");
  }
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new RemoteRequestError("invalid_input", "Honeycomb accepts P-256 device keys only.");
  }
  return value;
}

function cleanName(value: unknown) {
  const name = typeof value === "string" ? value.replace(/[\u0000-\u001f<>]/g, "").trim() : "";
  if (!name) throw new RemoteRequestError("invalid_input", "Give this phone a name.");
  return name.slice(0, 60);
}

function cleanOrigin(value: unknown) {
  if (typeof value !== "string" || !value) throw new RemoteRequestError("invalid_input", "This app did not say where it is running.");
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new RemoteRequestError("invalid_input", "This app sent an unusable address.");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))) {
    throw new RemoteRequestError("invalid_input", "Pair this phone over HTTPS.");
  }
  return url.origin;
}

function parseGrants(value: unknown, knownProjects: readonly string[]): RemoteGrants {
  const raw = asRecord(value);
  const tier = raw?.tier;
  if (!isRemoteTier(tier)) throw new RemoteRequestError("invalid_input", "Choose an access level for this phone.");
  const requested = Array.isArray(raw?.projectIds) ? raw.projectIds : [];
  const projectIds = [...new Set(requested.filter((id): id is string => typeof id === "string"))];
  for (const id of projectIds) {
    if (!knownProjects.includes(id)) throw new RemoteRequestError("invalid_input", "Choose projects that are enrolled on this PC.");
  }
  if (REMOTE_TIER_RANK[tier] > 0 && !projectIds.length) {
    throw new RemoteRequestError("invalid_input", "Choose at least one project for a phone that can act.");
  }
  return { tier, projectIds: projectIds.slice(0, 100) };
}

export function createRemoteDeviceAuthority(options: {
  filename: () => string;
  computerId: () => Promise<string>;
  /** Enrolled project ids the owner may grant. */
  knownProjects: () => readonly string[];
  log?: (message: string) => void;
}): RemoteDeviceAuthority {
  const devices = new Map<string, StoredDevice>();
  const claims = new Map<string, StoredClaim>();
  const challenges = new Map<string, { computerId: string; expiresAt: number; used: boolean }>();
  const sessions = new Map<string, Session>();
  let invitation: { hash: string; code: string; expiresAt: number; claimId?: string } | undefined;
  let loaded = false;
  let writes = Promise.resolve();
  const grantsChanged = new Set<() => void>();

  function nowIso() {
    return new Date().toISOString();
  }

  function prune(now = Date.now()) {
    for (const [key, challenge] of challenges) {
      if (challenge.expiresAt <= now) challenges.delete(key);
    }
    // Keep the challenge map bounded even under a flood of pre-auth requests.
    while (challenges.size > MAX_CHALLENGES) {
      const oldest = challenges.keys().next();
      if (oldest.done) break;
      challenges.delete(oldest.value);
    }
    for (const [tokenHash, session] of sessions) {
      if (session.expiresAt <= now) sessions.delete(tokenHash);
    }
    for (const [id, claim] of claims) {
      if (claim.status === "pending" && Date.parse(claim.expiresAt) <= now) {
        claim.status = "expired";
      }
      if (now - Date.parse(claim.createdAt) > CLAIM_RETENTION_MS) claims.delete(id);
    }
    if (invitation && invitation.expiresAt <= now) {
      const claim = invitation.claimId ? claims.get(invitation.claimId) : undefined;
      if (!claim || claim.status !== "pending") invitation = undefined;
    }
  }

  function persist() {
    const path = options.filename();
    const data = JSON.stringify({
      version: 1,
      devices: [...devices.values()],
    });
    writes = writes.then(async () => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(`${path}.tmp`, data, { mode: 0o600 });
      await rename(`${path}.tmp`, path);
    }).catch((error) => {
      console.error("Could not save remote devices", error);
    });
    return writes;
  }

  async function load() {
    if (loaded) return;
    loaded = true;
    try {
      const saved = JSON.parse(await readFile(options.filename(), "utf8"));
      const list = Array.isArray(saved?.devices) ? saved.devices : [];
      for (const value of list) {
        const raw = asRecord(value);
        if (!raw || typeof raw.id !== "string" || typeof raw.publicKey !== "string" || typeof raw.origin !== "string") continue;
        const grants = asRecord(raw.grants);
        const tier = grants?.tier;
        if (!isRemoteTier(tier)) continue;
        devices.set(raw.id, {
          id: raw.id,
          name: typeof raw.name === "string" ? raw.name.slice(0, 60) : "Paired device",
          origin: raw.origin,
          publicKey: raw.publicKey,
          createdAt: typeof raw.createdAt === "string" ? raw.createdAt : nowIso(),
          ...(typeof raw.approvedAt === "string" ? { approvedAt: raw.approvedAt } : {}),
          ...(typeof raw.lastSeenAt === "string" ? { lastSeenAt: raw.lastSeenAt } : {}),
          ...(typeof raw.revokedAt === "string" ? { revokedAt: raw.revokedAt } : {}),
          grants: {
            tier,
            projectIds: Array.isArray(grants?.projectIds)
              ? grants.projectIds.filter((id: unknown): id is string => typeof id === "string")
              : [],
          },
        });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("Could not read remote devices", error);
    }
  }

  function summary(device: StoredDevice): RemoteDeviceSummary {
    return {
      id: device.id,
      name: device.name,
      origin: device.origin,
      createdAt: device.createdAt,
      ...(device.approvedAt ? { approvedAt: device.approvedAt } : {}),
      ...(device.lastSeenAt ? { lastSeenAt: device.lastSeenAt } : {}),
      grants: { tier: device.grants.tier, projectIds: [...device.grants.projectIds] },
    };
  }

  function approved(device: StoredDevice | undefined) {
    return device && !device.revokedAt && device.approvedAt ? device : undefined;
  }

  function closeSessionsFor(deviceId: string) {
    for (const [tokenHash, session] of sessions) {
      if (session.deviceId === deviceId) sessions.delete(tokenHash);
    }
  }

  return {
    grantsChanged,
    async computerId() {
      return options.computerId();
    },
    createInvitation() {
      prune();
      const secret = randomBytes(32).toString("base64url");
      invitation = {
        hash: digest(secret),
        code: comparisonCode(),
        expiresAt: Date.now() + REMOTE_INVITATION_TTL_MS,
      };
      return { secret, code: invitation.code, expiresAt: new Date(invitation.expiresAt).toISOString() };
    },
    invitationStatus() {
      prune();
      if (!invitation) return { open: false };
      return { open: true, code: invitation.code, expiresAt: new Date(invitation.expiresAt).toISOString() };
    },
    closeInvitation() {
      invitation = undefined;
    },
    async claim(secretValue, deviceName, originValue, publicKeyValue) {
      prune();
      if (typeof secretValue !== "string" || !secretValue) {
        throw new RemoteRequestError("invalid_input", "This pairing link is incomplete. Create a new one on the PC.");
      }
      // `invitation` is reassigned by closures, so work from a local snapshot.
      const open = invitation;
      // Compare digests in constant time so a wrong secret reveals nothing.
      const candidate = Buffer.from(digest(secretValue));
      const expected = open ? Buffer.from(open.hash) : undefined;
      if (!open || !expected || candidate.length !== expected.length || !timingSafeEqual(candidate, expected)) {
        throw new RemoteRequestError("not_found", "This pairing link is no longer valid. Create a new one on the PC.");
      }
      if (open.claimId) {
        const existing = claims.get(open.claimId);
        throw new RemoteRequestError(
          existing?.status === "pending" ? "stale_state" : "not_found",
          existing?.status === "pending"
            ? "This pairing link was already used. Compare the code on the PC or create a new link."
            : "This pairing link is no longer valid. Create a new one on the PC.",
        );
      }
      const name = cleanName(deviceName);
      const origin = cleanOrigin(originValue);
      const publicKey = parsePublicKey(publicKeyValue);
      const deviceId = `device-${randomUUID().replace(/-/g, "")}`;
      const claimId = `claim-${randomUUID()}`;
      const receipt = randomBytes(32).toString("base64url");
      const claim: StoredClaim = {
        id: claimId,
        invitationHash: open.hash,
        receiptHash: digest(receipt),
        deviceName: name,
        origin,
        publicKey,
        comparisonCode: open.code,
        createdAt: nowIso(),
        expiresAt: new Date(Date.now() + REMOTE_INVITATION_TTL_MS).toISOString(),
        status: "pending",
        deviceId,
      };
      claims.set(claimId, claim);
      open.claimId = claimId;
      options.log?.(`Remote pairing requested by ${name}.`);
      return { claimId, receipt, comparisonCode: claim.comparisonCode, deviceId, expiresAt: claim.expiresAt };
    },
    claimStatus(claimId, receipt) {
      prune();
      if (typeof claimId !== "string" || typeof receipt !== "string" || !receipt) return undefined;
      const claim = claims.get(claimId);
      if (!claim) return undefined;
      // The receipt was generated here and handed only to the claiming phone.
      const offered = Buffer.from(digest(receipt));
      const expected = Buffer.from(claim.receiptHash);
      if (offered.length !== expected.length || !timingSafeEqual(offered, expected)) return undefined;
      const claimed = approved(claim.deviceId ? devices.get(claim.deviceId) : undefined);
      return {
        claimId: claim.id,
        deviceId: claim.deviceId ?? "",
        comparisonCode: claim.comparisonCode,
        status: claim.status,
        expiresAt: claim.expiresAt,
        ...(claimed ? { device: summary(claimed) } : {}),
      };
    },
    pendingClaims() {
      prune();
      return [...claims.values()]
        .filter((claim) => claim.status === "pending")
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map((claim) => ({
          id: claim.id,
          deviceName: claim.deviceName,
          comparisonCode: claim.comparisonCode,
          createdAt: claim.createdAt,
          expiresAt: claim.expiresAt,
          status: claim.status,
        }));
    },
    async approveClaim(claimIdValue, grantsValue) {
      prune();
      if (typeof claimIdValue !== "string") throw new RemoteRequestError("invalid_input", "Choose a device to approve.");
      const claim = claims.get(claimIdValue);
      if (!claim) throw new RemoteRequestError("not_found", "This pairing request has expired.");
      if (claim.status === "approved") throw new RemoteRequestError("stale_state", "This device is already approved.");
      if (claim.status !== "pending" || Date.parse(claim.expiresAt) <= Date.now()) {
        claim.status = "expired";
        throw new RemoteRequestError("not_found", "This pairing request has expired. Create a new link.");
      }
      const grants = parseGrants(grantsValue, options.knownProjects());
      const device: StoredDevice = {
        id: claim.deviceId!,
        name: claim.deviceName,
        origin: claim.origin,
        publicKey: claim.publicKey,
        createdAt: claim.createdAt,
        approvedAt: nowIso(),
        grants,
      };
      devices.set(device.id, device);
      claim.status = "approved";
      invitation = undefined;
      if (devices.size > MAX_DEVICES) {
        const oldest = [...devices.values()]
          .filter((entry) => entry.id !== device.id)
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
        if (oldest) {
          oldest.revokedAt = nowIso();
          closeSessionsFor(oldest.id);
        }
      }
      await persist();
      options.log?.(`Paired ${device.name}.`);
      return summary(device);
    },
    async rejectClaim(claimIdValue) {
      prune();
      if (typeof claimIdValue !== "string") return false;
      const claim = claims.get(claimIdValue);
      if (!claim || claim.status !== "pending") return false;
      claim.status = "rejected";
      if (invitation?.claimId === claim.id) invitation = undefined;
      return true;
    },
    load,
    devices() {
      return [...devices.values()].filter((device) => !device.revokedAt).map(summary);
    },
    device(id) {
      const device = devices.get(id);
      return device && !device.revokedAt ? summary(device) : undefined;
    },
    async setGrants(id, grantsValue) {
      const device = typeof id === "string" ? devices.get(id) : undefined;
      if (!device || device.revokedAt) throw new RemoteRequestError("not_found", "This device is no longer paired.");
      device.grants = parseGrants(grantsValue, options.knownProjects());
      await persist();
      // Grants apply to open streams too, not only the next request.
      for (const listener of grantsChanged) listener();
      return summary(device);
    },
    async revoke(id) {
      const device = typeof id === "string" ? devices.get(id) : undefined;
      if (!device || device.revokedAt) return false;
      device.revokedAt = nowIso();
      closeSessionsFor(device.id);
      await persist();
      for (const listener of grantsChanged) listener();
      options.log?.(`Revoked ${device.name}.`);
      return true;
    },
    challenge(computerIdValue, protocolVersion, originValue) {
      prune();
      // A challenge is bound to this computer, so a phone paired to another PC cannot use it.
      if (typeof computerIdValue !== "string") throw new RemoteRequestError("invalid_input", "This app did not identify the computer.");
      cleanOrigin(originValue);
      if (typeof protocolVersion !== "number" || !Number.isSafeInteger(protocolVersion) || protocolVersion < 1) {
        throw new RemoteRequestError("invalid_input", "This app did not send a protocol version.");
      }
      const nonce = randomBytes(32).toString("base64url");
      const expiresAt = Date.now() + REMOTE_CHALLENGE_TTL_MS;
      challenges.set(nonce, { computerId: computerIdValue, expiresAt, used: false });
      while (challenges.size > MAX_CHALLENGES) {
        const oldest = challenges.keys().next();
        if (oldest.done) break;
        challenges.delete(oldest.value);
      }
      return { nonce, expiresAt: new Date(expiresAt).toISOString() };
    },
    openSession(request) {
      prune();
      const { computerId: computerIdValue, deviceId, origin: originValue, nonce, signature, protocolVersion } = request;
      if (typeof computerIdValue !== "string" || typeof deviceId !== "string" || typeof nonce !== "string" ||
          typeof signature !== "string" || typeof protocolVersion !== "number") {
        throw new RemoteRequestError("invalid_input", "This app did not send a complete sign-in.");
      }
      const active = approved(typeof deviceId === "string" ? devices.get(deviceId) : undefined);
      if (!active) throw new RemoteRequestError("no_access", "This phone is not paired with Honeycomb on this PC.");
      // Consume the nonce before any other check so a replay can never succeed.
      const challenge = challenges.get(nonce);
      if (!challenge || challenge.used || challenge.expiresAt <= Date.now()) {
        throw new RemoteRequestError("unauthenticated", "This sign-in expired. Reconnect the app.");
      }
      challenge.used = true;
      challenges.delete(nonce);
      if (challenge.computerId !== computerIdValue) {
        throw new RemoteRequestError("unauthenticated", "This sign-in belongs to another computer.");
      }
      const origin = cleanOrigin(originValue);
      if (origin !== active.origin) {
        throw new RemoteRequestError("no_access", "This phone was paired from a different address. Pair it again.");
      }
      let valid = false;
      try {
        valid = verify(
          "sha256",
          Buffer.from(pairingChallengeBytes({
            purpose: "session", protocolVersion, computerId: computerIdValue, deviceId: active.id, origin, nonce,
          }), "utf8"),
          { key: publicKeyObject(active.publicKey), dsaEncoding: "ieee-p1363" },
          Buffer.from(signature, "base64"),
        );
      } catch {
        valid = false;
      }
      if (!valid) throw new RemoteRequestError("unauthenticated", "This phone could not prove it is paired. Pair it again.");
      const token = randomBytes(32).toString("base64url");
      const expiresAt = Date.now() + REMOTE_SESSION_TTL_MS;
      sessions.set(digest(token), { tokenHash: digest(token), deviceId: active.id, origin, expiresAt, lastSeenAt: Date.now() });
      active.lastSeenAt = nowIso();
      void persist();
      return { token, deviceId: active.id, expiresAt: new Date(expiresAt).toISOString() };
    },
    sessionDevice(token) {
      prune();
      if (typeof token !== "string" || !token) {
        throw new RemoteRequestError("unauthenticated", "Sign in to this computer.");
      }
      const session = sessions.get(digest(token));
      if (!session || session.expiresAt <= Date.now()) {
        throw new RemoteRequestError("unauthenticated", "This session expired. Reconnect.");
      }
      const active = approved(devices.get(session.deviceId));
      if (!active) throw new RemoteRequestError("no_access", "This phone's access was revoked on the PC.");
      session.lastSeenAt = Date.now();
      return { device: summary(active), origin: session.origin };
    },
    requireTier(device, tier, projectId) {
      if (!tierAllows(device.grants.tier, tier)) {
        throw new RemoteRequestError("no_access", `This phone's access is limited to ${device.grants.tier}. Change it on the PC to continue.`);
      }
      if (projectId !== undefined && !device.grants.projectIds.includes(projectId)) {
        throw new RemoteRequestError("no_access", "This phone is not granted that project. Change it on the PC.");
      }
    },
    activeSessions() {
      prune();
      return sessions.size;
    },
    hasActiveSession(deviceId) {
      prune();
      for (const session of sessions.values()) {
        if (session.deviceId === deviceId && session.expiresAt > Date.now()) return true;
      }
      return false;
    },
    touch(deviceId) {
      const device = devices.get(deviceId);
      if (!device) return;
      device.lastSeenAt = nowIso();
    },
  };
}
