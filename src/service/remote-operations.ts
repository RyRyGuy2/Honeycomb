import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { REMOTE_COMMAND_ID } from "../shared/remote-contracts.js";
import type { RemoteCommandName, RemoteErrorBody, RemoteOperation, RemoteOperationStatus } from "../shared/remote-contracts.js";
import { RemoteRequestError } from "../shared/remote-contracts.js";
import { asRecord } from "../shared/records.js";

/** Enough history to reconcile a retry, bounded so the file stays small. */
const MAX_OPERATIONS = 400;
const MAX_AGE_MS = 7 * 24 * 60 * 60_000;
/** An operation whose outcome is unknown is never retried automatically. */
const UNRESOLVED_GRACE_MS = 60_000;

interface StoredOperation extends RemoteOperation {
  /** A hash of the canonical payload, so a command id cannot be reused for other work. */
  payloadHash: string;
  /** Set when the side effect was started but its outcome was not recorded. */
  sideEffectStarted?: boolean;
}

export interface RemoteOperationLedger {
  load(): Promise<void>;
  /** A fresh command id, or the same one for an identical retry. */
  begin(input: {
    deviceId: string; commandId: unknown; command: unknown; payload: unknown;
  }): { operation: RemoteOperation; replay: boolean };
  complete(commandId: string, result: Record<string, unknown>, resourceId?: string): Promise<void>;
  fail(commandId: string, error: RemoteErrorBody): Promise<void>;
  markStarted(commandId: string): Promise<void>;
  /** After a restart, an operation that began but never finished can only be reconciled. */
  markInterrupted(): Promise<void>;
  find(commandId: string): RemoteOperation | undefined;
  recent(limit?: number): RemoteOperation[];
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
}

function hashPayload(value: string) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${hash.toString(16).padStart(8, "0")}:${value.length.toString(16)}`;
}

export function createRemoteOperationLedger(filename: () => string): RemoteOperationLedger {
  const operations = new Map<string, StoredOperation>();
  const order: string[] = [];
  let loaded = false;
  let writes = Promise.resolve();

  function prune(now = Date.now()) {
    while (order.length > MAX_OPERATIONS) {
      const oldest = order[0];
      if (oldest === undefined) break;
      const operation = operations.get(oldest);
      // Never drop an unresolved outcome; it is the only record of what may have happened.
      if (operation?.status === "unresolved") break;
      order.shift();
      operations.delete(oldest);
    }
    for (const id of [...order]) {
      const operation = operations.get(id);
      if (!operation || operation.status === "unresolved") continue;
      if (now - Date.parse(operation.acceptedAt) < MAX_AGE_MS) continue;
      order.splice(order.indexOf(id), 1);
      operations.delete(id);
    }
  }

  function persist() {
    const path = filename();
    const data = JSON.stringify({ version: 1, operations: order.map((id) => operations.get(id)).filter(Boolean) });
    writes = writes.then(async () => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(`${path}.tmp`, data, { mode: 0o600 });
      await rename(`${path}.tmp`, path);
    }).catch((error) => {
      console.error("Could not save remote operations", error);
    });
    return writes;
  }

  function publicView(operation: StoredOperation): RemoteOperation {
    return {
      commandId: operation.commandId,
      deviceId: operation.deviceId,
      command: operation.command,
      status: operation.status,
      acceptedAt: operation.acceptedAt,
      updatedAt: operation.updatedAt,
      ...(operation.resourceId ? { resourceId: operation.resourceId } : {}),
      ...(operation.result ? { result: operation.result } : {}),
      ...(operation.error ? { error: operation.error } : {}),
    };
  }

  return {
    async load() {
      if (loaded) return;
      loaded = true;
      try {
        const saved = JSON.parse(await readFile(filename(), "utf8"));
        for (const value of Array.isArray(saved?.operations) ? saved.operations : []) {
          const raw = asRecord(value);
          if (!raw || typeof raw.commandId !== "string" || typeof raw.deviceId !== "string" ||
              typeof raw.command !== "string" || typeof raw.payloadHash !== "string") continue;
          const status = raw.status;
          if (!["accepted", "in_progress", "completed", "failed", "unresolved"].includes(String(status))) continue;
          const operation: StoredOperation = {
            commandId: raw.commandId,
            deviceId: raw.deviceId,
            command: raw.command as RemoteCommandName,
            status: status as RemoteOperationStatus,
            acceptedAt: typeof raw.acceptedAt === "string" ? raw.acceptedAt : new Date().toISOString(),
            updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
            payloadHash: raw.payloadHash,
            ...(typeof raw.resourceId === "string" ? { resourceId: raw.resourceId } : {}),
            ...(raw.result && typeof raw.result === "object" ? { result: raw.result as Record<string, unknown> } : {}),
            ...(raw.error && typeof raw.error === "object" ? { error: raw.error as RemoteErrorBody } : {}),
            ...(raw.sideEffectStarted === true ? { sideEffectStarted: true } : {}),
          };
          operations.set(operation.commandId, operation);
          order.push(operation.commandId);
        }
        prune();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("Could not read remote operations", error);
      }
    },
    begin(input) {
      prune();
      if (typeof input.commandId !== "string" || !REMOTE_COMMAND_ID.test(input.commandId)) {
        throw new RemoteRequestError("invalid_input", "This app sent an invalid command id.");
      }
      const payloadHash = hashPayload(canonical({ command: input.command, payload: input.payload }));
      const existing = operations.get(input.commandId);
      if (existing) {
        if (existing.deviceId !== input.deviceId) {
          throw new RemoteRequestError("invalid_input", "That command id belongs to another device.");
        }
        if (existing.payloadHash !== payloadHash) {
          // Reusing an id for different work would turn a retry into a second action.
          throw new RemoteRequestError("invalid_input", "That command id was already used for a different action.");
        }
        // A command whose outcome is unknown must be reconciled, never replayed.
        if (existing.status === "unresolved" && Date.now() - Date.parse(existing.updatedAt) < UNRESOLVED_GRACE_MS) {
          return { operation: publicView(existing), replay: true };
        }
        return { operation: publicView(existing), replay: existing.status !== "failed" || existing.sideEffectStarted === true };
      }
      const now = new Date().toISOString();
      const operation: StoredOperation = {
        commandId: input.commandId,
        deviceId: input.deviceId,
        command: input.command as RemoteCommandName,
        status: "accepted",
        acceptedAt: now,
        updatedAt: now,
        payloadHash,
      };
      operations.set(operation.commandId, operation);
      order.push(operation.commandId);
      prune();
      // The intent is durable before any provider is started.
      void persist();
      return { operation: publicView(operation), replay: false };
    },
    async complete(commandId, result, resourceId) {
      const operation = operations.get(commandId);
      if (!operation) return;
      operation.status = "completed";
      operation.result = result;
      if (resourceId !== undefined) operation.resourceId = resourceId;
      operation.updatedAt = new Date().toISOString();
      await persist();
    },
    async fail(commandId, error) {
      const operation = operations.get(commandId);
      if (!operation) return;
      operation.status = "failed";
      operation.error = error;
      operation.updatedAt = new Date().toISOString();
      await persist();
    },
    async markStarted(commandId) {
      const operation = operations.get(commandId);
      if (!operation) return;
      operation.status = "in_progress";
      operation.sideEffectStarted = true;
      operation.updatedAt = new Date().toISOString();
      await persist();
    },
    async markInterrupted() {
      let changed = false;
      for (const operation of operations.values()) {
        if (operation.status !== "accepted" && operation.status !== "in_progress") continue;
        // Honeycomb closed between accepting and recording the outcome. The domain
        // state, not a replay, is the authority now.
        operation.status = "unresolved";
        operation.error = {
          code: "internal",
          message: "Honeycomb closed before this action finished. Check the current state before trying again.",
          retryable: false,
        };
        operation.updatedAt = new Date().toISOString();
        changed = true;
      }
      if (changed) await persist();
    },
    find(commandId) {
      const operation = operations.get(commandId);
      return operation ? publicView(operation) : undefined;
    },
    recent(limit = 20) {
      return [...order].reverse().slice(0, limit)
        .map((id) => operations.get(id))
        .filter((operation): operation is StoredOperation => Boolean(operation))
        .map(publicView);
    },
  };
}
