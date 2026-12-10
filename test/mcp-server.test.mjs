import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createBridgeToken, createMcpBridge, startBridgeServer } from "../dist/service/mcpbridge.js";

const endpoint = () => process.platform === "win32"
  ? `\\\\.\\pipe\\honeycomb-mcp-test-${randomUUID()}`
  : join(tmpdir(), `honeycomb-mcp-test-${randomUUID()}.sock`);

const ROUTES = [
  { id: "kilo/big-pickle", connector: "kilo", model: "big-pickle", kind: "exact", billing: "free", status: "available" },
];

async function session(t) {
  const project = await mkdtemp(join(tmpdir(), "honeycomb-mcp-server-"));
  const starts = [];
  const bridge = createMcpBridge({
    allowedProjects: () => [project],
    host: {
      async listRoutes() { return ROUTES; },
      async selectRoute() { return ROUTES[0]; },
      async startRun(input) {
        starts.push(input);
        return { runId: `run-${starts.length}`, routeId: input.routeId, status: "running" };
      },
      async reportFailure() { return { recorded: true }; },
    },
  });
  const token = createBridgeToken();
  const path = endpoint();
  const server = await startBridgeServer({ bridge, endpoint: { path, token } });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(process.cwd(), "dist", "mcp", "server.js")],
    env: {
      ...process.env,
      HONEYCOMB_MCP_ENDPOINT: path,
      HONEYCOMB_MCP_TOKEN: token,
      HONEYCOMB_MCP_OWNER: "owner-1",
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "honeycomb-test", version: "1.0.0" }, { capabilities: {} });
  await client.connect(transport);
  t.after(async () => {
    await client.close().catch(() => undefined);
    await server.close();
    await rm(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });
  return { client, project, starts };
}

function parse(result) {
  const first = result.content?.[0];
  assert.equal(first?.type, "text", "the tool returns text content");
  return JSON.parse(first.text);
}

test("the stdio server exposes the routing tools over a clean protocol channel", async (t) => {
  const { client } = await session(t);
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map((tool) => tool.name).sort(),
    ["list_routes", "report_failure", "scope_project", "select_route", "start_run"]);
  const routes = parse(await client.callTool({ name: "list_routes", arguments: {} }));
  assert.deepEqual(routes.map((route) => route.id), ["kilo/big-pickle"]);
  const selected = parse(await client.callTool({ name: "select_route", arguments: { model: "big-pickle" } }));
  assert.equal(selected.id, "kilo/big-pickle");
});

test("a repeated start over stdio returns the same run and never launches twice", async (t) => {
  const { client, project, starts } = await session(t);
  const scoped = parse(await client.callTool({ name: "scope_project", arguments: { path: project } }));
  assert.match(scoped.projectId, /^project-/);
  const args = { projectId: scoped.projectId, routeId: "kilo/big-pickle", prompt: "Inspect the tests.", requestId: "repeat-1" };
  const first = parse(await client.callTool({ name: "start_run", arguments: args }));
  const second = parse(await client.callTool({ name: "start_run", arguments: args }));
  assert.equal(first.runId, "run-1");
  assert.equal(second.runId, "run-1");
  assert.equal(starts.length, 1);
  const failed = parse(await client.callTool({ name: "report_failure", arguments: { runId: first.runId, status: 429 } }));
  assert.equal(failed.recorded, true);
});

test("a missing bridge token stops the server before it writes to stdout", async (t) => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(process.cwd(), "dist", "mcp", "server.js")],
    env: { ...process.env, HONEYCOMB_MCP_TOKEN: "", HONEYCOMB_MCP_ENDPOINT: endpoint() },
    stderr: "pipe",
  });
  const client = new Client({ name: "honeycomb-test", version: "1.0.0" }, { capabilities: {} });
  await assert.rejects(client.connect(transport), /closed|exit|spawn/i);
  await client.close().catch(() => undefined);
  t.diagnostic("the server exits when no token is set");
});
