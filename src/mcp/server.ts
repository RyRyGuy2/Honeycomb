import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { callBridge, defaultBridgePath, type BridgeEndpoint, type BridgeMethod } from "../service/mcpbridge.js";

/**
 * The stdio MCP server is a client of the running Honeycomb service. Protocol messages use
 * stdout only; every diagnostic goes to stderr. This module never imports Electron and never
 * starts the app on import, so Codex or Claude Code can spawn it as a plain Node program.
 */

export const MCP_SERVER_NAME = "honeycomb";

function call(endpoint: BridgeEndpoint, ownerId: string, method: BridgeMethod, params: Record<string, unknown> = {}) {
  return callBridge(endpoint, method, { owner: ownerId, ...params });
}

function json(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

export function createMcpServer(endpoint: BridgeEndpoint, ownerId: string): McpServer {
  const server = new McpServer({ name: MCP_SERVER_NAME, version: "0.1.0" }, {
    instructions: "These tools report and start work in the running Honeycomb app. Call scope_project before start_run. A start needs a stable requestId so a retry never launches twice.",
  });

  server.registerTool("list_routes", {
    description: "List the model routes the Honeycomb service knows, with availability and billing.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async () => json(await call(endpoint, ownerId, "list_routes")));

  server.registerTool("select_route", {
    description: "Ask the saved routing policy which route would run a step. An exact model is binding.",
    inputSchema: {
      model: z.string().max(200).optional().describe("An exact model ID the caller needs."),
      needs: z.array(z.enum(["chat", "review", "edit", "coordinator"])).max(4).optional()
        .describe("Capabilities the step needs, such as edit for a writer."),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ model, needs }) => {
    const route = await call(endpoint, ownerId, "select_route", {
      ...(model ? { model } : {}), ...(needs ? { needs } : {}),
    });
    return json(route ?? { route: null, reason: "No saved route can run this step right now." });
  });

  server.registerTool("scope_project", {
    description: "Turn an absolute project folder into an opaque project ID for start_run. Folders outside the allowed list are refused.",
    inputSchema: { path: z.string().min(1).max(1_000).describe("The absolute project folder path.") },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ path }) => json(await call(endpoint, ownerId, "scope_project", { path })));

  server.registerTool("start_run", {
    description: "Start one Honeycomb run on a route. The same requestId returns the same run and never launches twice.",
    inputSchema: {
      projectId: z.string().min(1).max(128).describe("The project ID from scope_project."),
      routeId: z.string().min(1).max(128).describe("The route ID from list_routes or select_route."),
      prompt: z.string().min(1).max(20_000).describe("The task for the worker."),
      requestId: z.string().min(1).max(120).describe("A stable ID for this request, reused on every retry."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ projectId, routeId, prompt, requestId }) =>
    json(await call(endpoint, ownerId, "start_run", { projectId, routeId, prompt, requestId })));

  server.registerTool("report_failure", {
    description: "Report how a run ended so the service can classify the failure and update route health.",
    inputSchema: {
      runId: z.string().min(1).max(128).describe("The run ID returned by start_run."),
      text: z.string().max(1_000).optional().describe("The provider error text, if any."),
      status: z.number().int().optional().describe("The HTTP status, if the provider sent one."),
      cancelled: z.boolean().optional(),
      timedOut: z.boolean().optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ runId, text, status, cancelled, timedOut }) => json(await call(endpoint, ownerId, "report_failure", {
    runId, ...(text ? { text } : {}), ...(status !== undefined ? { status } : {}),
    ...(cancelled ? { cancelled } : {}), ...(timedOut ? { timedOut } : {}),
  })));

  return server;
}

/** Starts the stdio server. Returns a process exit code; it never writes to stdout itself. */
export async function main(): Promise<number> {
  const token = process.env.HONEYCOMB_MCP_TOKEN ?? "";
  const endpoint: BridgeEndpoint = {
    path: process.env.HONEYCOMB_MCP_ENDPOINT || defaultBridgePath(),
    token,
  };
  if (!token) {
    console.error("Honeycomb MCP: set HONEYCOMB_MCP_TOKEN from the Honeycomb app before starting this server.");
    return 1;
  }
  const ownerId = process.env.HONEYCOMB_MCP_OWNER || "local-user";
  const server = createMcpServer(endpoint, ownerId);
  await server.connect(new StdioServerTransport());
  console.error(`Honeycomb MCP server ready for ${ownerId}.`);
  return 0;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  void main().then((code) => {
    if (code !== 0) process.exitCode = code;
  }).catch((error: unknown) => {
    console.error("Honeycomb MCP server failed:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
