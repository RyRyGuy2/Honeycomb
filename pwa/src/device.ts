/**
 * Device identity for Honeycomb Remote.
 *
 * The phone holds a non-extractable P-256 key. Only the public half ever leaves
 * the device, and the private key cannot be read back by this app or exported to
 * another origin, so moving the app means pairing again.
 */

export const PROTOCOL_VERSION = 1;
const DB_NAME = "honeycomb-remote";
const DB_VERSION = 1;
const KEY_STORE = "identity";
const DRAFT_STORE = "drafts";
const IDENTITY_ID = "device";

export interface StoredIdentity {
  computerId: string;
  computerName: string;
  endpoint: string;
  deviceId: string;
  origin: string;
  createdAt: string;
  /** Absent when the browser could not store a non-extractable key. */
  privateKey?: CryptoKey;
}

export interface Draft {
  /** `${computerId}:${conversationId}` so two computers never share a draft. */
  id: string;
  text: string;
  updatedAt: string;
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(KEY_STORE)) db.createObjectStore(KEY_STORE);
      if (!db.objectStoreNames.contains(DRAFT_STORE)) db.createObjectStore(DRAFT_STORE, { keyPath: "id" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Storage is unavailable."));
  });
}

async function withStore<T>(store: string, mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDatabase();
  return new Promise<T>((resolve, reject) => {
    const transaction = db.transaction(store, mode);
    const request = run(transaction.objectStore(store));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Storage is unavailable."));
    transaction.oncomplete = () => db.close();
  });
}

function toBase64(bytes: ArrayBuffer) {
  const view = new Uint8Array(bytes);
  let binary = "";
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** The exact bytes the PC expects. Both sides must agree, so it is tested against the gateway. */
export function challengeBytes(fields: {
  purpose: string;
  protocolVersion: number;
  computerId: string;
  deviceId: string;
  origin: string;
  nonce: string;
}) {
  const parts: Array<[string, string]> = [
    ["honeycomb-remote", "1"],
    ["purpose", fields.purpose],
    ["protocol", String(fields.protocolVersion)],
    ["computer", fields.computerId],
    ["device", fields.deviceId],
    ["origin", fields.origin],
    ["nonce", fields.nonce],
  ];
  return parts.map(([key, value]) => `${key}:${new TextEncoder().encode(value).length}:${value}`).join("\n");
}

export interface DeviceKey {
  /** Base64 SPKI public key, sent once when pairing. */
  publicKey: string;
  privateKey: CryptoKey;
}

/**
 * Generates a device key whose private half cannot be exported again.
 *
 * A non-extractable pair cannot export even its public key, so the pair is made
 * extractable once, the public key is read, and the private key is immediately
 * re-imported as non-extractable. Only the second, non-extractable handle is kept.
 */
export async function createDeviceKey(): Promise<DeviceKey> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const publicKey = toBase64(await crypto.subtle.exportKey("spki", pair.publicKey));
  const pkcs8 = await crypto.subtle.exportKey("pkcs8", pair.privateKey);
  const privateKey = await crypto.subtle.importKey(
    "pkcs8", pkcs8, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"],
  );
  return { publicKey, privateKey };
}

export async function signChallenge(privateKey: CryptoKey, fields: Parameters<typeof challengeBytes>[0]) {
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" }, privateKey, new TextEncoder().encode(challengeBytes(fields)),
  );
  return toBase64(signature);
}

export async function saveIdentity(identity: StoredIdentity) {
  await withStore(KEY_STORE, "readwrite", (store) => store.put(identity, IDENTITY_ID));
}

export async function loadIdentity(): Promise<StoredIdentity | undefined> {
  try {
    const stored = await withStore<StoredIdentity | undefined>(KEY_STORE, "readonly", (store) => store.get(IDENTITY_ID));
    if (!stored || typeof stored.deviceId !== "string" || !stored.privateKey) return undefined;
    return stored;
  } catch {
    return undefined;
  }
}

export async function forgetIdentity() {
  try {
    await withStore(KEY_STORE, "readwrite", (store) => store.delete(IDENTITY_ID));
  } catch { /* Nothing was stored. */ }
}

export async function saveDraft(draft: Draft) {
  try {
    await withStore(DRAFT_STORE, "readwrite", (store) => store.put(draft));
  } catch { /* A draft that cannot be saved is still in memory. */ }
}

export async function loadDrafts(): Promise<Draft[]> {
  try {
    return await withStore<Draft[]>(DRAFT_STORE, "readonly", (store) => store.getAll());
  } catch {
    return [];
  }
}

export async function deleteDraft(id: string) {
  try {
    await withStore(DRAFT_STORE, "readwrite", (store) => store.delete(id));
  } catch { /* Nothing to delete. */ }
}
