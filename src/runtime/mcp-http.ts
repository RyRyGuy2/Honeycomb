import { randomBytes } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpServer } from "../mcp/tools.js";
import { MCP_HTTP_HOST, MCP_HTTP_PATH, mcpHttpUrl } from "../shared/mcp-setup.js";
import { sameCredential } from "./ipc.js";

/**
 * The runtime's localhost Streamable HTTP MCP endpoint. It is stateless, so every POST gets a
 * fresh MCP server that calls the same runtime IPC as the stdio adapter. Only loopback clients
 * with the current link token are served. The token lives only in the URL link and in
 * mcp-http.json in the data folder, and logs never include it. Replacing mcp-http.json and
 * restarting the runtime retires the old link.
 */

const STATE_FILE = "mcp-http.json";
const MAX_REQUEST_BYTES = 1_048_576;
const TOKEN_PATTERN = /^[a-f0-9]{64}$/;

export interface McpHttpServer {
  /** Full URL with the access token. Keep it private. */
  url: string;
  close: () => Promise<void>;
}

interface SavedState {
  port?: number;
  token?: string;
}

async function readState(file: string): Promise<SavedState> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as { port?: unknown; token?: unknown };
    const port = typeof parsed?.port === "number" && Number.isSafeInteger(parsed.port) && parsed.port >= 1 && parsed.port <= 65_535
      ? parsed.port : undefined;
    const token = typeof parsed?.token === "string" && TOKEN_PATTERN.test(parsed.token) ? parsed.token : undefined;
    return { ...(port ? { port } : {}), ...(token ? { token } : {}) };
  } catch {
    return {};
  }
}

async function saveState(file: string, state: { port: number; token: string }): Promise<void> {
  const temporary = `${file}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, file);
}

function sendJsonRpcError(res: ServerResponse, status: number, code: number, message: string,
  headers: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
}

function requestToken(req: IncomingMessage, url: URL): string {
  const query = url.searchParams.get("token");
  if (query) return query.trim();
  const authorization = req.headers.authorization;
  if (typeof authorization === "string") {
    const value = /^Bearer\s+(.+)$/i.exec(authorization.trim())?.[1]?.trim();
    if (value) return value;
  }
  return "";
}

function hostAllowed(req: IncomingMessage, port: number): boolean {
  const host = req.headers.host;
  if (typeof host !== "string") return false;
  const normalized = host.toLowerCase();
  return normalized === `${MCP_HTTP_HOST}:${port}` || normalized === `localhost:${port}`;
}

async function listenOn(server: Server, port: number): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      const address = server.address();
      if (address && typeof address === "object") resolve(address.port);
      else reject(new Error("The MCP HTTP server has no port."));
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, MCP_HTTP_HOST);
  });
}

export async function startMcpHttpServer(options: {
  dataDir: string;
  endpoint: string;
  ownerToken: string;
  log?: (message: string) => void;
}): Promise<McpHttpServer> {
  const log = options.log ?? (() => undefined);
  const stateFile = join(options.dataDir, STATE_FILE);
  const saved = await readState(stateFile);
  const token = saved.token ?? randomBytes(32).toString("hex");

  let port = 0;
  const createHandler = () => (req: IncomingMessage, res: ServerResponse): void => {
    void handleRequest(req, res).catch((error: unknown) => {
      sendJsonRpcError(res, 500, -32603, "Internal server error.");
      log(`Honeycomb MCP HTTP request failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  };

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${MCP_HTTP_HOST}:${port}`);
    if (url.pathname !== MCP_HTTP_PATH) {
      sendJsonRpcError(res, 404, -32000, "Not found.");
      return;
    }
    if (!hostAllowed(req, port)) {
      sendJsonRpcError(res, 403, -32000, "The Host header is not allowed.");
      return;
    }
    const presented = requestToken(req, url);
    if (presented.length === 0 || presented.length > 256 || !sameCredential(presented, token)) {
      sendJsonRpcError(res, 401, -32001, "The Honeycomb credential is not valid.", { "www-authenticate": "Bearer" });
      return;
    }
    if (req.method !== "POST") {
      sendJsonRpcError(res, 405, -32000, "Method not allowed.", { allow: "POST" });
      return;
    }
    const server = createMcpServer({ endpoint: options.endpoint, token: options.ownerToken });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize: MAX_REQUEST_BYTES,
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } finally {
      await transport.close().catch(() => undefined);
      await server.close().catch(() => undefined);
    }
  }

  let server = createServer(createHandler());
  try {
    port = await listenOn(server, saved.port ?? 0);
  } catch (error) {
    if (!saved.port) throw error;
    log(`Honeycomb MCP HTTP could not use port ${saved.port}; trying another port.`);
    server = createServer(createHandler());
    port = await listenOn(server, 0);
  }
  if (saved.port !== port || saved.token !== token) await saveState(stateFile, { port, token });
  const url = mcpHttpUrl(port, token);
  log(`Honeycomb MCP HTTP listening on http://${MCP_HTTP_HOST}:${port}${MCP_HTTP_PATH} (access token in mcp-http.json).`);
  return {
    url,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    }),
  };
}
