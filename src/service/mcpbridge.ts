import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { createServer, connect, type Server, type Socket } from "node:net";
import { isAbsolute, join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";

/**
 * The MCP bridge is a thin client of the one running Honeycomb service. It never opens its own
 * copy of the run store, the worktree leases or the usage ledger. The app owns this module's
 * server side; the stdio entry point in `src/mcp/server.ts` only sends requests to it.
 */

export interface McpRouteView {
  id: string;
  connector: string;
  model: string;
  kind: "exact" | "dynamic";
  billing: string;
  status: string;
  reason?: string;
}

export interface McpSelectRequest {
  /** An exact model the caller asked for. Empty means the saved order decides. */
  model?: string;
  /** A capability the step needs, such as `edit` for a writer. */
  needs?: readonly ("chat" | "review" | "edit" | "coordinator")[];
}

export interface McpRunView {
  runId: string;
  routeId: string;
  status: string;
  startedAt?: string;
}

export interface McpStartInput {
  ownerId: string;
  projectPath: string;
  routeId: string;
  prompt: string;
  requestId: string;
}

export interface McpFailureInput {
  ownerId: string;
  runId: string;
  text?: string;
  status?: number;
  cancelled?: boolean;
  timedOut?: boolean;
}

/** The operations the running service publishes. The bridge adds scope, idempotency and limits. */
export interface McpServiceHost {
  listRoutes(ownerId: string): Promise<readonly McpRouteView[]>;
  selectRoute(ownerId: string, request: McpSelectRequest): Promise<McpRouteView | undefined>;
  reportFailure(input: McpFailureInput): Promise<{ recorded: boolean }>;
  startRun(input: McpStartInput): Promise<McpRunView>;
}

export interface ScopedProject {
  projectId: string;
  path: string;
}

const MAX_PROMPT = 20_000;
const MAX_REQUEST_ID = 120;
const MAX_TEXT = 400;
const MAX_LINE = 1_000_000;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;
const SECRET_FIELDS = new Set([
  "apikey", "token", "accesstoken", "refreshtoken", "secret", "clientsecret",
  "password", "authorization", "cookie", "sessiontoken",
]);
const SELECT_METHODS = ["list_routes", "select_route", "scope_project", "start_run", "report_failure"] as const;
export type BridgeMethod = typeof SELECT_METHODS[number];

function text(value: unknown, label: string, max = MAX_TEXT): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > max) {
    throw new Error(`${label} must be text of 1 to ${max} characters.`);
  }
  return value;
}

function identifier(value: unknown, label: string): string {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) {
    throw new Error(`${label} must be 1 to 128 letters, digits or . _ : / @ + -.`);
  }
  return value;
}

/** A credential-looking field is refused by name, before any value is read. */
export function rejectSecretFields(record: Record<string, unknown>, label = "Arguments"): void {
  for (const key of Object.keys(record)) {
    if (SECRET_FIELDS.has(key.toLowerCase().replace(/[-_]/g, ""))) {
      throw new Error(`${label} must not contain a secret field.`);
    }
  }
}

/** The MCP surface never receives a route, project or owner value it did not ask for. */
function routeView(value: unknown): McpRouteView {
  if (!value || typeof value !== "object") throw new Error("The service returned an invalid route.");
  const route = value as Record<string, unknown>;
  const kind = route.kind === "dynamic" ? "dynamic" : "exact";
  return {
    id: identifier(route.id, "Route ID"),
    connector: text(route.connector, "Route connector", 64),
    model: text(route.model, "Route model", 200),
    kind,
    billing: text(route.billing, "Route billing", 32),
    status: text(route.status, "Route status", 32),
    ...(typeof route.reason === "string" ? { reason: text(route.reason, "Route reason") } : {}),
  };
}

function runView(value: unknown): McpRunView {
  if (!value || typeof value !== "object") throw new Error("The service returned an invalid run.");
  const run = value as Record<string, unknown>;
  return {
    runId: identifier(run.runId, "Run ID"),
    routeId: identifier(run.routeId, "Route ID"),
    status: text(run.status, "Run status", 64),
    ...(typeof run.startedAt === "string" ? { startedAt: text(run.startedAt, "Run start time", 40) } : {}),
  };
}

function sameRoot(candidate: string, root: string): boolean {
  const trimmed = root.endsWith(sep) ? root : `${root}${sep}`;
  return candidate === root || candidate.startsWith(trimmed);
}

export interface McpBridge {
  scopeProject(ownerId: string, projectPath: string): Promise<ScopedProject>;
  listRoutes(ownerId: string): Promise<McpRouteView[]>;
  selectRoute(ownerId: string, request: McpSelectRequest): Promise<McpRouteView | undefined>;
  startRun(ownerId: string, projectId: string, input: { routeId: string; prompt: string; requestId: string }): Promise<McpRunView>;
  reportFailure(ownerId: string, input: Omit<McpFailureInput, "ownerId">): Promise<{ recorded: boolean }>;
}

/**
 * One bridge per service owner. Project IDs are opaque and bound to the owner that scoped them.
 * A start with the same owner and request ID returns the first run and never launches twice,
 * including while the first launch is still in flight.
 */
export function createMcpBridge(options: {
  host: McpServiceHost;
  allowedProjects: (ownerId: string) => readonly string[] | Promise<readonly string[]>;
}): McpBridge {
  const projects = new Map<string, { ownerId: string; path: string }>();
  const runs = new Map<string, McpRunView>();
  const starting = new Map<string, Promise<McpRunView>>();

  function projectFor(ownerId: string, projectId: string) {
    const project = projects.get(projectId);
    if (!project || project.ownerId !== ownerId) throw new Error("Unknown project. Scope it with scope_project first.");
    return project;
  }

  async function startOnce(key: string, input: McpStartInput): Promise<McpRunView> {
    const seen = runs.get(key);
    if (seen) return seen;
    const pending = starting.get(key);
    if (pending) return pending;
    const run = (async () => {
      const routes = await options.host.listRoutes(input.ownerId);
      const route = routes.find((item) => item.id === input.routeId);
      if (!route) throw new Error("The route is not in the registry. It may have been removed.");
      if (route.status !== "available") throw new Error(`The route is not available: ${route.status}.`);
      const started = runView(await options.host.startRun(input));
      runs.set(key, started);
      return started;
    })().finally(() => starting.delete(key));
    starting.set(key, run);
    return run;
  }

  return {
    async scopeProject(ownerId, projectPath) {
      const owner = text(ownerId, "Owner ID", 128);
      if (typeof projectPath !== "string" || !isAbsolute(projectPath)) throw new Error("The project path must be absolute.");
      let candidate: string;
      try {
        candidate = await realpath(resolve(projectPath));
      } catch {
        throw new Error("The project folder does not exist or cannot be read.");
      }
      const allowed = await options.allowedProjects(owner);
      const roots = await Promise.all(allowed.map(async (root) => {
        try { return await realpath(resolve(root)); } catch { return undefined; }
      }));
      if (!roots.some((root) => root !== undefined && sameRoot(candidate, root))) {
        throw new Error("The project folder is outside the folders this owner allowed.");
      }
      const projectId = `project-${createHash("sha256").update(`${owner}\u0000${candidate}`).digest("hex").slice(0, 24)}`;
      projects.set(projectId, { ownerId: owner, path: candidate });
      return { projectId, path: candidate };
    },
    async listRoutes(ownerId) {
      const owner = text(ownerId, "Owner ID", 128);
      return (await options.host.listRoutes(owner)).map(routeView);
    },
    async selectRoute(ownerId, request) {
      const owner = text(ownerId, "Owner ID", 128);
      const record = request && typeof request === "object" ? request as Record<string, unknown> : {};
      rejectSecretFields(record);
      const chosen = await options.host.selectRoute(owner, {
        ...(typeof record.model === "string" && record.model ? { model: text(record.model, "Model", 200) } : {}),
        ...(Array.isArray(record.needs) ? { needs: record.needs.filter((need): need is "chat" | "review" | "edit" | "coordinator" =>
          need === "chat" || need === "review" || need === "edit" || need === "coordinator") } : {}),
      });
      return chosen ? routeView(chosen) : undefined;
    },
    async startRun(ownerId, projectId, input) {
      const project = projectFor(ownerId, text(projectId, "Project ID", 128));
      rejectSecretFields(input as unknown as Record<string, unknown>);
      const requestId = text(input.requestId, "Request ID", MAX_REQUEST_ID);
      const routeId = identifier(input.routeId, "Route ID");
      const prompt = text(input.prompt, "Prompt", MAX_PROMPT);
      return startOnce(`${ownerId}\u0000${requestId}`, {
        ownerId, projectPath: project.path, routeId, prompt, requestId,
      });
    },
    async reportFailure(ownerId, input) {
      const owner = text(ownerId, "Owner ID", 128);
      rejectSecretFields(input as unknown as Record<string, unknown>);
      return options.host.reportFailure({
        ownerId: owner,
        runId: identifier(input.runId, "Run ID"),
        ...(typeof input.text === "string" ? { text: text(input.text, "Failure text", 1_000) } : {}),
        ...(typeof input.status === "number" && Number.isInteger(input.status) ? { status: input.status } : {}),
        ...(input.cancelled === true ? { cancelled: true } : {}),
        ...(input.timedOut === true ? { timedOut: true } : {}),
      });
    },
  };
}

/** The endpoint path is per user: a named pipe on Windows, a socket in the temp folder elsewhere. */
export function defaultBridgePath(scope = process.env.USERNAME ?? process.env.USER ?? "user"): string {
  const suffix = createHash("sha256").update(scope).digest("hex").slice(0, 12);
  return process.platform === "win32"
    ? `\\\\.\\pipe\\honeycomb-mcp-${suffix}`
    : join(tmpdir(), `honeycomb-mcp-${suffix}.sock`);
}

export function createBridgeToken(): string {
  return randomBytes(32).toString("hex");
}

const TOKEN_FILE_PATTERN = /^[a-f0-9]{64}$/;

/**
 * The app reuses the token it wrote earlier, so a client stays configured after a restart.
 * A missing or malformed file means the app creates a new token instead.
 */
export async function readBridgeToken(path: string): Promise<string | undefined> {
  try {
    const token = (await readFile(path, "utf8")).trim();
    return TOKEN_FILE_PATTERN.test(token) ? token : undefined;
  } catch {
    return undefined;
  }
}

export interface BridgeEndpoint {
  path: string;
  token: string;
}

function sameToken(given: unknown, expected: string): boolean {
  if (typeof given !== "string") return false;
  const left = Buffer.from(given);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Runs one request against the bridge. Every method needs the owner and a known project. */
export async function runBridgeMethod(bridge: McpBridge, method: string, params: unknown): Promise<unknown> {
  const record = params && typeof params === "object" ? params as Record<string, unknown> : {};
  rejectSecretFields(record);
  const ownerId = typeof record.owner === "string" ? record.owner : "";
  switch (method) {
    case "list_routes":
      return bridge.listRoutes(ownerId);
    case "select_route":
      return bridge.selectRoute(ownerId, {
        ...(typeof record.model === "string" && record.model ? { model: record.model } : {}),
        ...(Array.isArray(record.needs) ? { needs: record.needs as McpSelectRequest["needs"] } : {}),
      }) ?? null;
    case "scope_project":
      return bridge.scopeProject(ownerId, typeof record.path === "string" ? record.path : "");
    case "start_run":
      return bridge.startRun(ownerId, typeof record.projectId === "string" ? record.projectId : "", {
        routeId: typeof record.routeId === "string" ? record.routeId : "",
        prompt: typeof record.prompt === "string" ? record.prompt : "",
        requestId: typeof record.requestId === "string" ? record.requestId : "",
      });
    case "report_failure": {
      const input = { ...record } as unknown as Omit<McpFailureInput, "ownerId">;
      delete (input as unknown as Record<string, unknown>).owner;
      return bridge.reportFailure(ownerId, input);
    }
    default:
      throw new Error("Unknown bridge method.");
  }
}

interface BridgeRequest {
  id?: unknown;
  token?: unknown;
  method?: unknown;
  params?: unknown;
}

/** One newline-delimited JSON request per connection. Diagnostics never go to the caller's stdout. */
export async function startBridgeServer(options: {
  bridge: McpBridge;
  endpoint: BridgeEndpoint;
}): Promise<{ server: Server; close: () => Promise<void> }> {
  const server = createServer((socket: Socket) => {
    let buffer = "";
    let answered = false;
    socket.setEncoding("utf8");
    const reply = (payload: unknown) => {
      if (answered) return;
      answered = true;
      socket.end(`${JSON.stringify(payload)}\n`);
    };
    socket.on("error", () => undefined);
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_LINE) return reply({ error: "The request is too large." });
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      const line = buffer.slice(0, newline);
      let request: BridgeRequest;
      try {
        request = JSON.parse(line) as BridgeRequest;
      } catch {
        return reply({ error: "The request is not valid JSON." });
      }
      if (!sameToken(request.token, options.endpoint.token)) return reply({ error: "The bridge token is not valid." });
      const method = typeof request.method === "string" && (SELECT_METHODS as readonly string[]).includes(request.method)
        ? request.method : "";
      if (!method) return reply({ error: "Unknown bridge method." });
      void runBridgeMethod(options.bridge, method, request.params)
        .then((result) => reply({ id: request.id ?? null, ok: true, result }))
        .catch((error: unknown) => reply({ id: request.id ?? null, ok: false,
          error: error instanceof Error ? error.message : "The bridge request failed." }));
    });
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(options.endpoint.path, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });
  return {
    server,
    close: () => new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
    }),
  };
}

/** Sends one request to the running service and returns its result. */
export function callBridge(endpoint: BridgeEndpoint, method: BridgeMethod, params: Record<string, unknown>): Promise<unknown> {
  return new Promise((resolveCall, rejectCall) => {
    const socket = connect(endpoint.path);
    let buffer = "";
    let settled = false;
    const finish = (error: Error | undefined, result?: unknown) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) rejectCall(error);
      else resolveCall(result);
    };
    socket.setEncoding("utf8");
    socket.setTimeout(30_000, () => finish(new Error("The Honeycomb service did not answer in time.")));
    socket.on("error", (error) => finish(new Error(`The Honeycomb service is not reachable: ${error.message}`)));
    socket.on("connect", () => socket.write(`${JSON.stringify({ token: endpoint.token, method, params })}\n`));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_LINE) return finish(new Error("The service answer is too large."));
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      try {
        const answer = JSON.parse(buffer.slice(0, newline)) as { ok?: unknown; error?: unknown; result?: unknown };
        if (answer.ok === true) finish(undefined, answer.result);
        else finish(new Error(typeof answer.error === "string" ? answer.error : "The service request failed."));
      } catch {
        finish(new Error("The service answer is not valid JSON."));
      }
    });
  });
}
