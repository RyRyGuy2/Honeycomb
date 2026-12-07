import type {
  RemoteCommandName, RemoteCommandRequest, RemoteDeviceSummary, RemoteErrorBody, RemoteEventEnvelope,
  RemoteOperation, RemoteReview, RemoteRunDetail, RemoteServerMessage, RemoteSnapshot, RemoteUsage, RemoteClientMessage,
} from "../../src/shared/remote-contracts.js";
import { REMOTE_EVENTS_PATH, REMOTE_PATH_PREFIX, REMOTE_PROTOCOL_VERSION } from "../../src/shared/remote-contracts.js";
import { challengeBytes, signChallenge } from "./device.js";

export type ConnectionState =
  | { kind: "idle" }
  | { kind: "connecting" }
  | { kind: "connected"; device: RemoteDeviceSummary }
  | { kind: "reconnecting"; attempt: number }
  | { kind: "auth_required"; message: string }
  | { kind: "revoked"; message: string }
  | { kind: "unreachable"; message: string };

export class RemoteApiError extends Error {
  readonly body: RemoteErrorBody;

  constructor(body: RemoteErrorBody) {
    super(body.message);
    this.name = "RemoteApiError";
    this.body = body;
  }

  get retryable() {
    return this.body.retryable;
  }
}

interface ApiOptions {
  endpoint: string;
  /** The app's own origin, which the PC pins at pairing time. */
  origin: string;
  deviceId: string;
  computerId: string;
  sign: (fields: Parameters<typeof challengeBytes>[0]) => Promise<string>;
  onState(state: ConnectionState): void;
  onEvent(event: RemoteEventEnvelope): void;
  onResync(reason: string): void;
}

const MAX_BACKOFF_MS = 30_000;

/**
 * Talks to one computer. Access tokens live in memory only and are renewed with
 * the device key, so a reload never resurrects a reusable credential.
 */
export function createRemoteApi(options: ApiOptions) {
  let token: string | undefined;
  let tokenExpires = 0;
  let socket: WebSocket | undefined;
  let sequence = 0;
  let attempt = 0;
  let closed = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  function base() {
    return `${options.endpoint.replace(/\/+$/, "")}${REMOTE_PATH_PREFIX}`;
  }

  async function request<T>(path: string, body?: unknown, authenticated = true): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`${base()}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...(authenticated && token ? { Authorization: `Bearer ${token}` } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        // Credentials are never sent, and no cache may keep a private response.
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
      });
    } catch {
      throw new RemoteApiError({
        code: "internal", message: "Cannot reach this computer. Check that it is on, awake, online and running Honeycomb.", retryable: true,
      });
    }
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      throw new RemoteApiError({ code: "internal", message: "This computer sent an unexpected reply.", retryable: true });
    }
    if (!response.ok) {
      const error = (parsed as { error?: RemoteErrorBody } | undefined)?.error;
      if (response.status === 401) {
        token = undefined;
        throw new RemoteApiError(error ?? { code: "unauthenticated", message: "Sign in to this computer again.", retryable: false });
      }
      throw new RemoteApiError(error ?? {
        code: "internal", message: `This computer refused the request (${response.status}).`, retryable: response.status >= 500,
      });
    }
    return parsed as T;
  }

  async function authenticate() {
    const challenge = await request<{ nonce: string; expiresAt: string }>("/auth/challenge", {
      computerId: options.computerId,
      protocolVersion: REMOTE_PROTOCOL_VERSION,
    }, false);
    const signature = await options.sign({
      purpose: "session", protocolVersion: REMOTE_PROTOCOL_VERSION, computerId: options.computerId,
      deviceId: options.deviceId, origin: options.origin, nonce: challenge.nonce,
    });
    const session = await request<{ token: string; expiresAt: string; deviceId: string }>("/auth/session", {
      computerId: options.computerId, deviceId: options.deviceId, origin: options.origin,
      nonce: challenge.nonce, signature, protocolVersion: REMOTE_PROTOCOL_VERSION,
    }, false);
    token = session.token;
    tokenExpires = Date.parse(session.expiresAt);
  }

  async function ensureToken() {
    // Renew a little early so a request never races the expiry.
    if (!token || Date.now() > tokenExpires - 30_000) await authenticate();
  }

  /** Reconnect with a fresh session, because an ended session is what closed the socket. */
  async function renewAndConnect() {
    await ensureToken();
    await connect();
  }

  function scheduleReconnect(reason: string) {
    if (closed) return;
    if (retryTimer) clearTimeout(retryTimer);
    attempt++;
    options.onState({ kind: "reconnecting", attempt });
    // Backoff with jitter keeps a crowd of phones from retrying in lockstep.
    const delay = Math.min(MAX_BACKOFF_MS, 500 * 2 ** Math.min(attempt, 6)) * (0.75 + Math.random() * 0.5);
    retryTimer = setTimeout(() => {
      void renewAndConnect().catch(() => scheduleReconnect(reason));
    }, delay);
  }

  function connect(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const url = new URL(`${options.endpoint.replace(/^http/, "ws").replace(/\/+$/, "")}${REMOTE_EVENTS_PATH}`);
      let opened: WebSocket;
      try {
        opened = new WebSocket(url);
      } catch {
        reject(new Error("This app cannot open a live connection."));
        return;
      }
      socket = opened;
      let ready = false;
      opened.onopen = () => {
        const auth: RemoteClientMessage = { type: "auth", token: token ?? "", protocolVersion: REMOTE_PROTOCOL_VERSION, since: sequence };
        opened.send(JSON.stringify(auth));
      };
      opened.onmessage = (message) => {
        let parsed: RemoteServerMessage;
        try {
          parsed = JSON.parse(String(message.data)) as RemoteServerMessage;
        } catch {
          return;
        }
        if (parsed.type === "ready") {
          ready = true;
          attempt = 0;
          sequence = parsed.sequence;
          heartbeat ??= setInterval(() => {
            if (opened.readyState === WebSocket.OPEN) opened.send(JSON.stringify({ type: "ping" } satisfies RemoteClientMessage));
          }, 20_000);
          resolve();
          return;
        }
        if (parsed.type === "event") {
          // Deduplicate anything already applied, including a replayed window.
          if (parsed.event.sequence <= sequence) return;
          sequence = parsed.event.sequence;
          options.onEvent(parsed.event);
          return;
        }
        if (parsed.type === "resync_required") {
          options.onResync(parsed.reason);
          return;
        }
        if (parsed.type === "error") {
          if (parsed.error.code === "protocol_mismatch") {
            closed = true;
            options.onState({ kind: "auth_required", message: parsed.error.message });
          }
          if (!ready) reject(new RemoteApiError(parsed.error));
        }
      };
      opened.onerror = () => {
        if (!ready) reject(new Error("The live connection failed."));
      };
      opened.onclose = (event) => {
        if (heartbeat) clearInterval(heartbeat);
        heartbeat = undefined;
        socket = undefined;
        if (closed) return;
        // The computer ended the session or refused it, so the next attempt must re-authenticate.
        if (event.code === 1008) token = undefined;
        if (!ready) reject(new Error("The live connection closed."));
        else scheduleReconnect("closed");
      };
    });
  }

  async function snapshot(): Promise<RemoteSnapshot> {
    await ensureToken();
    try {
      return await request<RemoteSnapshot>("/snapshot");
    } catch (error) {
      // One silent re-authentication covers a token that expired mid-flight.
      if (error instanceof RemoteApiError && error.body.code === "unauthenticated") {
        await authenticate();
        return request<RemoteSnapshot>("/snapshot");
      }
      throw error;
    }
  }

  async function open() {
    closed = false;
    await ensureToken();
    options.onState({ kind: "connecting" });
    // Snapshot first, then subscribe from its watermark, so nothing falls between the
    // two and no replayed event is applied twice.
    const current = await snapshot();
    sequence = current.watermark;
    await connect();
    options.onState({ kind: "connected", device: current.device });
    return current;
  }

  return {
    snapshot,
    open,
    async run(runId: string): Promise<RemoteRunDetail> {
      await ensureToken();
      return request<RemoteRunDetail>(`/run?id=${encodeURIComponent(runId)}`);
    },
    async review(worktreeId: string): Promise<RemoteReview> {
      await ensureToken();
      return request<RemoteReview>(`/worktrees/review?id=${encodeURIComponent(worktreeId)}`);
    },
    async usage(): Promise<RemoteUsage> {
      await ensureToken();
      return request<RemoteUsage>("/usage");
    },
    async command(input: Omit<RemoteCommandRequest, "commandId"> & { commandId?: string }): Promise<RemoteOperation> {
      await ensureToken();
      const commandId = input.commandId ?? crypto.randomUUID().replace(/-/g, "");
      const result = await request<{ operation: RemoteOperation; replayed?: boolean }>("/commands", {
        commandId, command: input.command as RemoteCommandName, payload: input.payload,
      });
      return result.operation;
    },
    async operation(commandId: string): Promise<RemoteOperation> {
      await ensureToken();
      return request<RemoteOperation>(`/operations?id=${encodeURIComponent(commandId)}`);
    },
    /** After a resync, the new snapshot's watermark is where the stream resumes. */
    setCursor(watermark: number) {
      if (Number.isSafeInteger(watermark) && watermark >= 0) sequence = watermark;
    },
    close() {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (heartbeat) clearInterval(heartbeat);
      socket?.close(1000, "The app closed the connection.");
      socket = undefined;
    },
    signChallenge: (fields: Parameters<typeof challengeBytes>[0]) => options.sign(fields),
    signFor: (privateKey: CryptoKey, fields: Parameters<typeof challengeBytes>[0]) => signChallenge(privateKey, fields),
  };
}

export type RemoteApi = ReturnType<typeof createRemoteApi>;
