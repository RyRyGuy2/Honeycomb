import assert from "node:assert/strict";
import { test } from "node:test";
import { createMcpHost } from "../dist/service/mcp-host.js";
import { parseRoutingPolicy } from "../dist/shared/routing-policy.js";

function connector(id, ...models) {
  return {
    connector: id,
    catalog: { selected: models[0], models: models.map((model) => ({ id: model, name: model, available: true, online: true })) },
  };
}

const catalog = [connector("opencode", "opencode/a"), connector("codex", "codex-max", "codex-mini")];

function policy(workerRoutes, extra = {}) {
  return parseRoutingPolicy({
    schemaVersion: 1, id: "p", revision: 1, name: "P", workerRoutes, coordinatorRoutes: workerRoutes,
    fallback: "cross-model", allowedBilling: ["free", "included", "metered", "unknown"], ...extra,
  });
}

function host(overrides = {}) {
  const started = [];
  const failures = [];
  const service = createMcpHost({
    catalog: async () => catalog,
    policy: () => undefined,
    launch: (input) => {
      started.push(input);
      return `run-${started.length}`;
    },
    recordFailure: (input) => failures.push(input),
    ...overrides,
  });
  return { service, started, failures };
}

test("lists every catalog route with its billing and status", async () => {
  const { service } = host();
  const routes = await service.listRoutes("owner");
  assert.deepEqual(routes.map((route) => route.id), ["opencode/opencode/a", "codex/codex-max", "codex/codex-mini"]);
  assert.equal(routes[0].status, "available");
  assert.equal(routes[0].kind, "exact");
  assert.equal(routes[0].billing, "unknown");
});

test("without a policy the first live route is selected, never a spent one", async () => {
  const spent = [{ ...catalog[0], quota: { connector: "opencode", status: "available", windows: [
    { id: "opencode:rolling", remaining: 0, unit: "percent" },
  ] } }, { ...catalog[1], quota: { connector: "codex", status: "available", windows: [
    { id: "codex:primary", remaining: 0, unit: "percent" },
  ] } }];
  const { service } = host({ catalog: async () => spent });
  const routes = await service.listRoutes("owner");
  assert.deepEqual(routes.map((route) => [route.id, route.status]), [
    ["opencode/opencode/a", "available"], ["codex/codex-max", "blocked"], ["codex/codex-mini", "blocked"],
  ]);
  assert.equal((await service.selectRoute("owner", {})).id, "opencode/opencode/a");
  assert.equal(await service.selectRoute("owner", { model: "codex-max" }), undefined);
});

test("an exact model request is binding and a missing model selects nothing", async () => {
  const { service } = host();
  assert.equal((await service.selectRoute("owner", { model: "codex-mini" })).id, "codex/codex-mini");
  assert.equal(await service.selectRoute("owner", { model: "missing-model" }), undefined);
});

test("the saved policy order decides, and a requested model stays binding", async () => {
  const { service } = host({ policy: () => policy(["codex/codex-mini", "codex/codex-max"]) });
  assert.equal((await service.selectRoute("owner", {})).id, "codex/codex-mini");
  assert.equal((await service.selectRoute("owner", { model: "codex-max" })).id, "codex/codex-max");
  assert.equal((await service.selectRoute("owner", { needs: ["edit"] })).id, "codex/codex-mini");
});

test("a coordinator request uses the coordinator role", async () => {
  const { service } = host({ policy: () => policy(["codex/codex-max"]) });
  const chosen = await service.selectRoute("owner", { needs: ["coordinator"] });
  assert.equal(chosen.id, "codex/codex-max");
});

test("a start launches the named route and a second start of a new run is a new run", async () => {
  const { service, started } = host();
  const first = await service.startRun({ ownerId: "owner", projectPath: "C:/work/app", routeId: "codex/codex-max", prompt: "Inspect", requestId: "r1" });
  const second = await service.startRun({ ownerId: "owner", projectPath: "C:/work/app", routeId: "codex/codex-mini", prompt: "Inspect", requestId: "r2" });
  assert.equal(first.runId, "run-1");
  assert.equal(second.runId, "run-2");
  assert.deepEqual(started.map((input) => [input.project.path, input.project.name, input.connector, input.model]), [
    ["C:/work/app", "app", "codex", "codex-max"],
    ["C:/work/app", "app", "codex", "codex-mini"],
  ]);
});

test("a start on a route that is not live is refused", async () => {
  const { service, started } = host();
  await assert.rejects(service.startRun({ ownerId: "owner", projectPath: "C:/work", routeId: "codex/ghost", prompt: "x", requestId: "r1" }), /not in the registry/);
  assert.equal(started.length, 0);
});

test("a failure is journaled only for a run this host launched", async () => {
  const { service, failures } = host();
  await service.startRun({ ownerId: "owner", projectPath: "C:/work", routeId: "codex/codex-max", prompt: "x", requestId: "r1" });
  assert.deepEqual(await service.reportFailure({ ownerId: "owner", runId: "run-1", text: "Free usage limit reached" }), { recorded: true });
  assert.deepEqual(failures, [{ runId: "run-1", connector: "codex", model: "codex-max", text: "Free usage limit reached" }]);
  assert.deepEqual(await service.reportFailure({ ownerId: "owner", runId: "unknown", text: "x" }), { recorded: false });
});
