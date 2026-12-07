import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import {
  REMOTE_EVENT_AUTH_TIMEOUT_MS, REMOTE_EVENTS_PATH, REMOTE_PATH_PREFIX, REMOTE_PROTOCOL_VERSION,
} from "../shared/remote-contracts.js";
import type {
  RemoteClientMessage, RemoteServerMessage,
} from "../shared/remote-contracts.js";
import { RemoteRequestError } from "../shared/remote-contracts.js";
import { asRecord } from "../shared/records.js";
import { remoteErrorBody } from "./remote-events.js";
import type { RemoteEvent } from "./remote-events.js";
import { acceptKey, createFrameParser, encodeClose, encodeControl, encodeText, isWebSocketUpgrade } from "./remote-websocket.js";

const MAX_BODY_BYTES = 512 * 1024;
const MAX_SUBSCRIBERS = 8;
const PING_INTERVAL_MS = 25_000;
/** A phone that stops reading must not grow the process without bound. */
const MAX_QUEUED_BYTES = 1_500_000;
/** The published app is same-origin only: no inline script, no third-party code. */
const APP_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  // A paired phone talks to its computer, which may be another origin.
  "connect-src 'self' https: wss:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const ASSET_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

interface Subscriber {
  socket: Socket;
  deviceId: string;
  origin: string;
  sequence: number;
  authenticated: boolean;
  timer?: ReturnType<typeof setTimeout>;
  heartbeat?: ReturnType<typeof setInterval>;
  closed: boolean;
}

export interface RemoteServerHandlers {
  info(headers: Record<string, string | string[] | undefined>): Record<string, unknown>;
  /** Serves any state the caller is allowed to read; authentication is the handler's job. */
  request(path: string, url: URL, body: unknown, request: RemoteRequestContext): Promise<unknown>;
  /** Authenticates the first frame on a new event socket and returns the device it belongs to. */
  authorizeEventSocket(token: string): { deviceId: string; projectIds: string[] };
  /** False when the device is revoked or its session ended; the socket is then closed. */
  stillAuthorized(deviceId: string): boolean;
  /** Whether one event belongs to a project this device may still read. */
  mayReceive(deviceId: string, event: RemoteEvent): boolean;
  /**
   * Events after a cursor, filtered for this device. `resync` means the cursor is too
   * old to replay and the phone must reload an authorized snapshot instead.
   */
  replayFrom(since: number, deviceId: string): { events: RemoteEvent[]; resync: boolean };
  /** True while Remote access is enabled; a disabled gateway sends nothing. */
  enabled(): boolean;
  epoch(): string;
  /** The stream's current cursor. */
  watermark(): number;
}

export interface RemoteRequestContext {
  origin: string;
  headers: Record<string, string | string[] | undefined>;
  requestId: string;
}

export interface RemoteGatewayServer {
  start(port: number, host: string): Promise<{ host: string; port: number }>;
  stop(): Promise<void>;
  url: string | undefined;
  /** Broadcasts a sanitized event to every authorized subscriber. */
  broadcast(event: RemoteEvent): void;
  /** Closes the sockets belonging to one device, for a revocation. */
  closeDevice(deviceId: string): void;
  closeAll(): void;
  /** Serves the same static bundle the Pages site publishes, from the gateway origin. */
  serveAssets(directory: string): void;
  subscriberCount(): number;
}

function header(headers: Record<string, string | string[] | undefined>, name: string) {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

export function createRemoteGatewayServer(options: {
  handlers: RemoteServerHandlers;
  allowedOrigins: () => readonly string[];
  log?: (message: string) => void;
  now?: () => number;
}): RemoteGatewayServer {
  let server: Server | undefined;
  let listening: { port: number; host: string } | undefined;
  let assetsDirectory: string | undefined;
  const subscribers = new Set<Subscriber>();
  const sockets = new Set<Socket>();
  const now = options.now ?? (() => Date.now());

  function corsHeaders(origin: string | undefined, headers: Record<string, string | string[] | undefined>) {
    const allowed = options.allowedOrigins();
    const response: Record<string, string> = {
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      Vary: "Origin",
    };
    if (origin && allowed.includes(origin)) {
      response["Access-Control-Allow-Origin"] = origin;
      response["Access-Control-Allow-Headers"] = "authorization, content-type";
      response["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
      response["Access-Control-Max-Age"] = "600";
    }
    void headers;
    return response;
  }

  function sendJson(response: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) {
    const data = JSON.stringify(body);
    response.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": String(Buffer.byteLength(data)),
      // Private state is never cached by a browser or an intermediary.
      "Cache-Control": "no-store",
      ...extra,
    });
    response.end(data);
  }

  function sendError(response: ServerResponse, error: unknown, requestId: string, extra: Record<string, string>) {
    const body = remoteErrorBody(error, requestId);
    const status = body.code === "no_access" ? 403
      : body.code === "unauthenticated" ? 401
      : body.code === "not_found" ? 404
      : body.code === "stale_state" ? 409
      : body.code === "host_busy" ? 429
      : body.code === "protocol_mismatch" ? 426
      : body.code === "invalid_input" ? 400
      : body.code === "rate_limited" ? 429
      : body.code === "unsupported_action" ? 400
      : body.code === "provider_restricted" ? 400
      : 500;
    sendJson(response, status, { error: body }, extra);
  }

  function bearer(request: IncomingMessage) {
    const value = header(request.headers, "authorization");
    if (typeof value !== "string" || !value.startsWith("Bearer ")) return "";
    return value.slice(7).trim();
  }

  async function readBody(request: IncomingMessage) {
    const declared = Number(header(request.headers, "content-length") ?? "0");
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      throw new RemoteRequestError("invalid_input", "That request was too large.");
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > MAX_BODY_BYTES) throw new RemoteRequestError("invalid_input", "That request was too large.");
      chunks.push(buffer);
    }
    if (!total) return undefined;
    const text = Buffer.concat(chunks).toString("utf8");
    try {
      return JSON.parse(text);
    } catch {
      throw new RemoteRequestError("invalid_input", "That request was not valid JSON.");
    }
  }

  async function serveAsset(url: URL, request: IncomingMessage, response: ServerResponse, cors: Record<string, string>) {
    if (!assetsDirectory) return false;
    const directory = assetsDirectory;
    const path = url.pathname === "/" ? "/index.html" : url.pathname;
    // The published bundle is a fixed, public tree; refuse traversal outright.
    if (path === REMOTE_EVENTS_PATH || path.startsWith(`${REMOTE_PATH_PREFIX}/`)) return false;
    if (path.split("/").some((part) => part === ".." || part === "." || part.includes("\\") || part.includes("\0"))) {
      throw new RemoteRequestError("not_found", "That page is not available.");
    }
    const file = `${directory}${path}`;
    let body: Buffer;
    try {
      body = await readFile(file);
    } catch {
      // A hash route reloads index.html; the app shell is the only fallback.
      if (extname(path)) return false;
      try {
        body = await readFile(`${directory}/index.html`);
      } catch {
        return false;
      }
      response.writeHead(200, {
        ...cors,
        "Content-Type": ASSET_TYPES[".html"]!,
        "Content-Security-Policy": APP_CSP,
      });
      response.end(request.method === "HEAD" ? undefined : body);
      return true;
    }
    const type = ASSET_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
    // The shell revalidates so a new deploy is picked up; icons may be cached.
    const shell = [".html", ".js", ".css", ".webmanifest"].includes(extname(path).toLowerCase());
    response.writeHead(200, {
      ...cors,
      "Content-Type": type,
      "Content-Length": String(body.length),
      "Cache-Control": shell ? "no-cache" : "public, max-age=86400",
      ...(type.startsWith("text/html") ? { "Content-Security-Policy": APP_CSP } : {}),
    });
    response.end(request.method === "HEAD" ? undefined : body);
    return true;
  }

  async function handleRequest(request: IncomingMessage, response: ServerResponse) {
    const requestId = `req-${now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const origin = header(request.headers, "origin");
    const cors = corsHeaders(origin, request.headers);
    try {
      const url = new URL(request.url ?? "/", `http://${header(request.headers, "host") ?? "127.0.0.1"}`);
      if (request.method === "OPTIONS") {
        response.writeHead(204, cors);
        response.end();
        return;
      }
      // A browser always sends Origin for cross-origin XHR; an unlisted Origin is refused
      // outright rather than merely lacking CORS headers.
      if (origin !== undefined && !options.allowedOrigins().includes(origin)) {
        throw new RemoteRequestError("no_access", "This address is not allowed to reach this computer.");
      }
      if (url.pathname === `${REMOTE_PATH_PREFIX}/info` && request.method === "GET") {
        sendJson(response, 200, options.handlers.info(request.headers), cors);
        return;
      }
      if (url.pathname.startsWith(`${REMOTE_PATH_PREFIX}/`)) {
        // The API speaks GET and POST only; anything else is not a Honeycomb request.
        if (request.method !== "GET" && request.method !== "POST") {
          throw new RemoteRequestError("unsupported_action", "Honeycomb Remote does not accept that request.");
        }
        const context: RemoteRequestContext = { origin: origin ?? "", headers: request.headers, requestId };
        const body = request.method === "POST" ? await readBody(request) : undefined;
        const result = await options.handlers.request(url.pathname.slice(REMOTE_PATH_PREFIX.length), url, body, context);
        sendJson(response, 200, result, cors);
        return;
      }
      if ((request.method === "GET" || request.method === "HEAD") && await serveAsset(url, request, response, cors)) return;
      sendJson(response, 404, { error: { code: "not_found", message: "Not found.", requestId, retryable: false } }, cors);
    } catch (error) {
      sendError(response, error, requestId, cors);
    }
  }

  function closeSubscriber(subscriber: Subscriber, code = 1000, reason = "") {
    if (subscriber.closed) return;
    subscriber.closed = true;
    if (subscriber.timer) clearTimeout(subscriber.timer);
    if (subscriber.heartbeat) clearInterval(subscriber.heartbeat);
    subscribers.delete(subscriber);
    try {
      subscriber.socket.end(encodeClose(code, reason));
    } catch {
      /* The socket is already gone. */
    }
    subscriber.socket.destroy();
  }

  function write(subscriber: Subscriber, message: RemoteServerMessage) {
    if (subscriber.closed) return;
    // A phone that cannot keep up is told to reload a snapshot and is then closed,
    // rather than being buffered without bound.
    if (subscriber.socket.writableLength > MAX_QUEUED_BYTES) {
      try {
        subscriber.socket.write(encodeText(JSON.stringify({ type: "resync_required", reason: "lagging" })));
      } catch {
        /* The socket is already gone. */
      }
      closeSubscriber(subscriber, 1013, "Too far behind.");
      return;
    }
    try {
      subscriber.socket.write(encodeText(JSON.stringify(message)));
    } catch {
      closeSubscriber(subscriber, 1011, "write failed");
    }
  }

  function handleUpgrade(request: IncomingMessage, socket: Socket) {
    const origin = header(request.headers, "origin");
    const url = new URL(request.url ?? "/", `http://${header(request.headers, "host") ?? "127.0.0.1"}`);
    function refuse(status: number, message: string) {
      const body = message;
      socket.end(`HTTP/1.1 ${status} ${status === 403 ? "Forbidden" : "Bad Request"}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
      socket.destroy();
    }
    if (url.pathname !== REMOTE_EVENTS_PATH) return refuse(404, "Not found.");
    if (!isWebSocketUpgrade(request.headers as Record<string, string | string[] | undefined>)) return refuse(400, "Expected a WebSocket upgrade.");
    // An event socket requires an allowlisted Origin; there is no token in the URL.
    if (!origin || !options.allowedOrigins().includes(origin)) return refuse(403, "This address is not allowed to reach this computer.");
    if (subscribers.size >= MAX_SUBSCRIBERS) return refuse(403, "Too many remote connections.");
    const key = header(request.headers, "sec-websocket-key");
    if (typeof key !== "string") return refuse(400, "Missing key.");
    const protocols = String(header(request.headers, "sec-websocket-protocol") ?? "").split(",").map((value) => value.trim()).filter(Boolean);
    const selected = protocols.includes("honeycomb-remote.v1") ? "honeycomb-remote.v1" : undefined;

    socket.write([
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${acceptKey(key)}`,
      ...(selected ? [`Sec-WebSocket-Protocol: ${selected}`] : []),
      "\r\n",
    ].join("\r\n"));
    socket.setNoDelay(true);
    sockets.add(socket);

    const subscriber: Subscriber = {
      socket, deviceId: "", origin, sequence: 0, authenticated: false, closed: false,
    };
    subscribers.add(subscriber);
    const parser = createFrameParser();

    // Nothing private is sent until the first frame proves possession of a session.
    subscriber.timer = setTimeout(() => {
      if (!subscriber.authenticated) closeSubscriber(subscriber, 1008, "Authentication required.");
    }, REMOTE_EVENT_AUTH_TIMEOUT_MS);

    function handleMessage(message: RemoteClientMessage) {
      if (message.type === "auth") {
        if (subscriber.authenticated) return;
        try {
          if (message.protocolVersion !== REMOTE_PROTOCOL_VERSION) {
            write(subscriber, {
              type: "error",
              error: { code: "protocol_mismatch", message: "Update the Honeycomb Remote app to use this computer.", retryable: false },
            });
            closeSubscriber(subscriber, 1002, "Protocol mismatch.");
            return;
          }
          const authorized = options.handlers.authorizeEventSocket(message.token);
          subscriber.deviceId = authorized.deviceId;
          subscriber.authenticated = true;
          if (subscriber.timer) clearTimeout(subscriber.timer);
          subscriber.heartbeat = setInterval(() => {
            if (!subscriber.closed) subscriber.socket.write(encodeControl(0x9));
          }, PING_INTERVAL_MS);
          const since = typeof message.since === "number" && Number.isFinite(message.since) ? Math.round(message.since) : 0;
          const replay = options.handlers.replayFrom(since, authorized.deviceId);
          if (replay.resync) {
            // The gap is larger than the buffer; a snapshot is the only safe resume.
            write(subscriber, { type: "resync_required", reason: "expired_cursor" });
            closeSubscriber(subscriber, 1000, "Reload a snapshot.");
            return;
          }
          // Missed events arrive before `ready`, so the phone's cursor advances first.
          for (const event of replay.events) write(subscriber, { type: "event", event });
          write(subscriber, {
            type: "ready",
            serverEpoch: options.handlers.epoch(),
            // The stream's current cursor; a filtered event still advances it.
            sequence: options.handlers.watermark(),
            protocolVersion: REMOTE_PROTOCOL_VERSION,
            deviceId: authorized.deviceId,
          });
          options.log?.(`A paired phone connected.`);
        } catch (error) {
          write(subscriber, { type: "error", error: remoteErrorBody(error) });
          closeSubscriber(subscriber, 1008, "Not authorized.");
        }
        return;
      }
      if (!subscriber.authenticated) return;
      if (message.type === "ping") write(subscriber, { type: "pong" });
      // A resync request is answered by the phone reloading /snapshot; the socket
      // only confirms that its subscription is live.
    }

    socket.on("data", (chunk: Buffer) => {
      const { frames, error } = parser.push(chunk);
      if (error) {
        closeSubscriber(subscriber, 1009, error);
        return;
      }
      for (const frame of frames) {
        if (frame.type === "close") {
          closeSubscriber(subscriber, frame.code === 1005 ? 1000 : frame.code);
          return;
        }
        if (frame.type === "ping") {
          try { subscriber.socket.write(encodeControl(0xa, frame.payload)); } catch { closeSubscriber(subscriber); }
          continue;
        }
        if (frame.type !== "text") continue;
        let message: RemoteClientMessage;
        try {
          const parsed = asRecord(JSON.parse(frame.text));
          if (!parsed || typeof parsed.type !== "string") continue;
          message = parsed as unknown as RemoteClientMessage;
        } catch {
          continue;
        }
        handleMessage(message);
      }
    });
    socket.on("error", () => closeSubscriber(subscriber));
    socket.on("close", () => closeSubscriber(subscriber));
  }

  return {
    async start(port, host) {
      if (server) throw new Error("The remote gateway is already running.");
      const created = createServer((request, response) => { void handleRequest(request, response); });
      created.on("upgrade", (request, socket, head) => {
        // Node hands the raw duplex socket here; the WebSocket path needs the full socket.
        void head;
        handleUpgrade(request, socket as Socket);
      });
      created.on("connection", (socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
      });
      await new Promise<void>((resolve, reject) => {
        const onError = (error: NodeJS.ErrnoException) => {
          created.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          created.off("error", onError);
          resolve();
        };
        created.once("error", onError);
        created.once("listening", onListening);
        // Loopback only: a forwarding path reaches this, never a LAN interface.
        created.listen(port, host);
      });
      const address = created.address();
      if (!address || typeof address === "string") {
        created.close();
        throw new Error("The remote gateway did not report a port.");
      }
      server = created;
      listening = { port: address.port, host };
      return { host, port: address.port };
    },
    async stop() {
      this.closeAll();
      const current = server;
      server = undefined;
      listening = undefined;
      if (!current) return;
      await new Promise<void>((resolve) => {
        current.close(() => resolve());
        for (const socket of sockets) socket.destroy();
        sockets.clear();
      });
    },
    get url() {
      return listening ? `http://${listening.host}:${listening.port}` : undefined;
    },
    broadcast(event) {
      if (!options.handlers.enabled()) return;
      for (const subscriber of subscribers) {
        if (!subscriber.authenticated || subscriber.closed) continue;
        // Revocation and session expiry end the stream; a project grant only filters it.
        if (!options.handlers.stillAuthorized(subscriber.deviceId)) {
          closeSubscriber(subscriber, 1008, "Access ended.");
          continue;
        }
        if (!options.handlers.mayReceive(subscriber.deviceId, event)) continue;
        write(subscriber, { type: "event", event });
      }
    },
    closeDevice(deviceId) {
      for (const subscriber of subscribers) {
        if (subscriber.deviceId !== deviceId) continue;
        write(subscriber, { type: "resync_required", reason: "revoked" });
        closeSubscriber(subscriber, 1008, "Access revoked.");
      }
    },
    closeAll() {
      for (const subscriber of [...subscribers]) closeSubscriber(subscriber, 1001, "The computer closed the connection.");
    },
    serveAssets(directory) {
      assetsDirectory = directory;
    },
    subscriberCount() {
      return [...subscribers].filter((subscriber) => subscriber.authenticated).length;
    },
  };
}
