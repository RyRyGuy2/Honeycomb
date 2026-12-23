import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { readOwnerToken, stopRuntime } from "../dist/runtime/launcher.js";
import { runtimeEndpointPath } from "../dist/runtime/ipc.js";
import { createRuntimeService } from "../dist/runtime/service.js";
import { RuntimeStore } from "../dist/runtime/store.js";
import { ROUTE_DISCOVERY_META_KEY, ROUTE_PROBLEM_TTL_MS } from "../dist/shared/runtime.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function routeFixture(t, executor) {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-route-health-"));
  const project = join(root, "project");
  await mkdir(project, { recursive: true });
  const store = new RuntimeStore(join(root, "runtime.db"));
  const config = {
    revision: 1, allowedProjects: [project],
    connectors: [{ connector: "codex", models: ["codex-max"], edit: true }],
    coordinatorRoutes: ["codex/codex-max"], workerRoutes: ["codex/codex-max"],
    maxConcurrentAssignments: 2, maxAssignmentsPerRun: 4, maxAttemptsPerAssignment: 1,
    leaseMs: 5_000, externalClaimWindowMs: 0, budgets: [],
  };
  const service = createRuntimeService({
    store, config: () => config, executor,
    worktrees: { create: async () => ({ id: "w", path: root, branch: "b", baseCommit: "c" }) },
  });
  t.after(async () => {
    await service.shutdown().catch(() => undefined);
    await sleep(10);
    store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  return { store, service, config };
}

function insertProblem(store, connector, observedAt) {
  store.database.prepare("INSERT INTO route_health (connector, status, detail, action, observed_at) VALUES (?, 'auth-required', ?, NULL, ?)")
    .run(connector, `${connector} is not signed in.`, observedAt);
}

function routeProblemConnectors(store) {
  return store.database.prepare("SELECT connector FROM route_health ORDER BY connector").all()
    .map((row) => row.connector);
}

test("expired route health rows are deleted on read while fresh rows remain", () => {
  const store = new RuntimeStore(":memory:");
  try {
    const old = new Date(Date.now() - ROUTE_PROBLEM_TTL_MS - 1_000).toISOString();
    insertProblem(store, "kilo", old);
    store.recordRouteProblem({ connector: "codex", detail: "Codex is not signed in." });

    const problems = store.routeProblems();

    assert.deepEqual(problems.map((problem) => problem.connector), ["codex"], "only fresh evidence is reported");
    assert.deepEqual(routeProblemConnectors(store), ["codex"], "the expired row is removed from the table");
  } finally {
    store.close();
  }
});

test("recording a route problem removes expired rows in the same pass", () => {
  const store = new RuntimeStore(":memory:");
  try {
    const old = new Date(Date.now() - ROUTE_PROBLEM_TTL_MS - 1_000).toISOString();
    insertProblem(store, "kilo", old);

    store.recordRouteProblem({ connector: "codex", detail: "Codex is not signed in." });

    assert.deepEqual(routeProblemConnectors(store), ["codex"]);
  } finally {
    store.close();
  }
});

test("a stored route problem expires when the hold window has passed", () => {
  const store = new RuntimeStore(":memory:");
  try {
    store.recordRouteProblem({ connector: "codex", detail: "Codex is not signed in." });
    assert.equal(store.routeProblems().length, 1);

    const later = Date.now() + ROUTE_PROBLEM_TTL_MS + 1_000;
    assert.deepEqual(store.routeProblems(later), []);
    assert.deepEqual(routeProblemConnectors(store), [], "reading after the hold window deletes the row");
  } finally {
    store.close();
  }
});

test("checkedAt is absent before discovery and recorded after discovery", async (t) => {
  const noDiscovery = await routeFixture(t, {
    plan: async () => ({ summary: "x", assignments: [] }),
    run: async () => ({ status: "completed", text: "x" }),
  });
  const withoutProbe = await noDiscovery.service.routes("owner");
  assert.equal(withoutProbe.length, 1);
  assert.equal("checkedAt" in withoutProbe[0], false, "no discovery timestamp exists before discovery runs");

  let probes = 0;
  const withDiscovery = await routeFixture(t, {
    plan: async () => ({ summary: "x", assignments: [] }),
    run: async () => ({ status: "completed", text: "x" }),
    async availability() {
      probes += 1;
      return { status: "ready", canCoordinate: true, canEdit: true };
    },
  });
  const before = Date.now();
  const routes = await withDiscovery.service.routes("owner");
  const route = routes[0];

  assert.equal(probes, 1, "discovery ran once");
  assert.equal(typeof route.checkedAt, "string");
  const checkedAt = Date.parse(route.checkedAt);
  assert.ok(Number.isFinite(checkedAt), "checkedAt is an ISO timestamp");
  assert.ok(checkedAt >= before && checkedAt <= Date.now());
  assert.equal(withDiscovery.store.meta(ROUTE_DISCOVERY_META_KEY), route.checkedAt, "the timestamp is kept for later views");
});

test("expired sign-in evidence clears from saved route views and the table", async (t) => {
  const { service, store } = await routeFixture(t, {
    plan: async () => ({ summary: "x", assignments: [] }),
    run: async () => ({ status: "completed", text: "x" }),
    async availability() {
      return { status: "ready", canCoordinate: true, canEdit: true };
    },
  });
  store.recordRouteProblem({ connector: "codex", detail: "Codex is not signed in." });

  const blocked = (await service.routes("owner"))[0];
  assert.equal(blocked.status, "auth-required");
  assert.match(blocked.action, /15 minutes/, "the action says when the note clears");

  const old = new Date(Date.now() - ROUTE_PROBLEM_TTL_MS - 1_000).toISOString();
  store.database.prepare("UPDATE route_health SET observed_at = ? WHERE connector = 'codex'").run(old);

  const cleared = (await service.routes("owner"))[0];
  assert.equal(cleared.status, "ready", "a stale auth-required row no longer blocks the route");
  assert.equal(cleared.detail, undefined);
  assert.deepEqual(routeProblemConnectors(store), [], "the stale row is deleted");
});

function mcpEnv(dataDir, fixture) {
  const env = Object.fromEntries(Object.entries({ ...process.env, HONEYCOMB_RUNTIME_DATA_DIR: dataDir })
    .filter(([, value]) => typeof value === "string"));
  if (fixture) env.HONEYCOMB_RUNTIME_EXECUTOR = "fixture";
  else delete env.HONEYCOMB_RUNTIME_EXECUTOR;
  delete env.HONEYCOMB_MCP_TOKEN;
  return env;
}

async function mcpSession(t, { fixture }) {
  const root = await mkdtemp(join(tmpdir(), "honeycomb-route-mcp-"));
  const project = join(root, "project");
  const dataDir = join(root, "data");
  await mkdir(project, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, "config.json"), JSON.stringify({
    schemaVersion: 1, revision: 1, allowedProjects: [project],
    connectors: [{ connector: "codex", models: ["codex-max"], edit: true, billing: "included" }],
    coordinatorRoutes: ["codex/codex-max"], workerRoutes: ["codex/codex-max"],
    externalClaimWindowMs: 0,
  }));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(process.cwd(), "dist", "mcp", "server.js")],
    env: mcpEnv(dataDir, fixture),
    stderr: "pipe",
  });
  const client = new Client({ name: "honeycomb-route-health-test", version: "1.0.0" }, { capabilities: {} });
  await client.connect(transport);
  t.after(async () => {
    await client.close().catch(() => undefined);
    const token = await readOwnerToken(dataDir);
    if (token) await stopRuntime({ dataDir, token, endpoint: runtimeEndpointPath(dataDir) }).catch(() => undefined);
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  return client;
}

function firstText(result) {
  const first = result.content?.[0];
  assert.equal(first?.type, "text", "the tool returns text content");
  return JSON.parse(first.text);
}

test("list_routes exposes checkedAt when discovery runs and omits it when it cannot run", async (t) => {
  const discovered = await mcpSession(t, { fixture: false });
  const routes = firstText(await discovered.callTool({ name: "list_routes", arguments: {} }));
  assert.equal(routes.length, 1);
  assert.equal(routes[0].id, "codex/codex-max");
  assert.equal(typeof routes[0].checkedAt, "string", "the native runtime ran discovery and reports when");
  assert.ok(Number.isFinite(Date.parse(routes[0].checkedAt)), "checkedAt is an ISO timestamp");

  const fixtureClient = await mcpSession(t, { fixture: true });
  const fixtureRoutes = firstText(await fixtureClient.callTool({ name: "list_routes", arguments: {} }));
  assert.equal(fixtureRoutes.length, 1);
  assert.equal("checkedAt" in fixtureRoutes[0], false, "an executor without discovery reports no checkedAt");
});
