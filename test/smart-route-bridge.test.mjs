import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRoutingPolicy } from "../dist/shared/routing-policy.js";
import {
  blockedRoutesForCatalog, EXHAUSTED_POOL_REASON, routeRegistryFromCatalog, selectRouteForSmart,
} from "../dist/service/smart-route-bridge.js";

const AT = "2026-12-10T00:00:00Z";
const FREE = { input: 0, output: 0 };

function model(id, extra = {}) {
  return { id, name: id, available: true, online: true, price: FREE, ...extra };
}

function entry(connector, models, extra = {}) {
  return { connector, catalog: { models, selected: models[0]?.id ?? "" }, ...extra };
}

function quota(connector, remaining, extra = {}) {
  return {
    connector, status: "available",
    windows: [{ id: `${connector}:shared`, label: "Shared", remaining, unit: "percent" }],
    ...extra,
  };
}

function policy({
  workerRoutes = [], coordinatorRoutes = [], fallback = "cross-model",
  allowedBilling = ["free", "included", "metered", "unknown"],
} = {}) {
  return parseRoutingPolicy({
    schemaVersion: 1, id: "p", revision: 1, name: "P", workerRoutes, coordinatorRoutes, fallback, allowedBilling,
  });
}

test("the saved order decides the selected route, not price or catalog order", () => {
  const catalog = [entry("kilo", [model("m1")]), entry("codex", [model("m2")])];
  const result = selectRouteForSmart(policy({ workerRoutes: ["codex/m2", "kilo/m1"] }), catalog, { role: "worker" });
  assert.equal(result.selection.selected, "codex/m2");
  assert.deepEqual(result.choice, {
    connector: "codex", model: "m2", effort: "", reason: "First eligible route in priority order.",
  });
});

test("a missing price stays unknown billing, and still selects when the policy allows it", () => {
  const catalog = [entry("kilo", [{ id: "m1", name: "M1", available: true, online: true }])];
  const registry = routeRegistryFromCatalog(catalog, AT);
  assert.equal(registry.entries[0].route.billing, "unknown");
  const result = selectRouteForSmart(policy({ workerRoutes: ["kilo/m1"] }), catalog, { role: "worker" });
  assert.equal(result.selection.selected, "kilo/m1");
});

test("a spent pool blocks all of its routes with one shared reason", () => {
  const catalog = [
    entry("kilo", [model("m1"), model("m2")], { quota: quota("kilo", 0) }),
    entry("codex", [model("m3")], { quota: quota("codex", 60) }),
  ];
  const blocked = blockedRoutesForCatalog(catalog);
  assert.deepEqual(blocked, [
    { routeId: "kilo/m1", reason: EXHAUSTED_POOL_REASON },
    { routeId: "kilo/m2", reason: EXHAUSTED_POOL_REASON },
  ]);
  const result = selectRouteForSmart(policy({ workerRoutes: ["kilo/m1", "codex/m3"] }), catalog, { role: "worker" });
  assert.equal(result.selection.selected, "codex/m3");
  assert.equal(result.selection.decisions[0].reason, EXHAUSTED_POOL_REASON);
});

test("independent pools stay independent", () => {
  const catalog = [
    entry("kilo", [model("m1")], { quota: quota("kilo", 0) }),
    entry("codex", [model("m2")], { quota: quota("codex", 25) }),
  ];
  assert.deepEqual(blockedRoutesForCatalog(catalog), [{ routeId: "kilo/m1", reason: EXHAUSTED_POOL_REASON }]);
});

test("unknown usage never blocks, and the owner's overage setting lifts a spent block", () => {
  const unknown = [entry("kilo", [model("m1"), model("m2")])];
  assert.deepEqual(blockedRoutesForCatalog(unknown), []);
  assert.equal(selectRouteForSmart(policy({ workerRoutes: ["kilo/m2"] }), unknown, { role: "worker" }).selection.selected, "kilo/m2");

  const spent = [entry("kilo", [model("m1")], { quota: quota("kilo", 0) })];
  assert.deepEqual(blockedRoutesForCatalog(spent, { allowOverage: true }), []);
  assert.equal(selectRouteForSmart(policy({ workerRoutes: ["kilo/m1"] }), spent,
    { role: "worker", allowOverage: true }).selection.selected, "kilo/m1");
});

test("a route excluded earlier in the job is skipped with its own reason", () => {
  const catalog = [entry("kilo", [model("m1")]), entry("codex", [model("m2")])];
  const result = selectRouteForSmart(policy({ workerRoutes: ["kilo/m1", "codex/m2"] }), catalog,
    { role: "worker", excluded: ["kilo"] });
  assert.equal(result.selection.selected, "codex/m2");
  assert.equal(result.selection.decisions[0].reason, "Skipped earlier in this job.");
  const byModel = selectRouteForSmart(policy({ workerRoutes: ["kilo/m1", "codex/m2"] }), catalog,
    { role: "worker", excluded: ["kilo:m1"] });
  assert.equal(byModel.selection.selected, "codex/m2");
});

test("an unavailable route is never selected", () => {
  const catalog = [
    entry("kilo", [model("m1", { available: false })]),
    entry("codex", [model("m2")]),
  ];
  const result = selectRouteForSmart(policy({ workerRoutes: ["kilo/m1", "codex/m2"] }), catalog, { role: "worker" });
  assert.equal(result.selection.selected, "codex/m2");
  assert.match(result.selection.decisions[0].reason, /currently unavailable/);
});

test("a direct model request is binding unless the job grants a fallback chain", () => {
  const catalog = [entry("kilo", [model("m1")]), entry("codex", [model("m2")])];
  const order = policy({ workerRoutes: ["kilo/m1", "codex/m2"] });
  const binding = selectRouteForSmart(order, catalog, { role: "worker", model: "m2" });
  assert.equal(binding.selection.selected, "codex/m2");
  assert.match(binding.selection.decisions[0].reason, /Not the requested model m2/);
  const granted = selectRouteForSmart(order, catalog, { role: "worker", model: "m2", grantFallback: true });
  assert.equal(granted.selection.selected, "kilo/m1");
});

test("a coordinator chain needs coordinator capability, so Freebuff and edit-only routes are skipped", () => {
  const catalog = [entry("freebuff", [model("m1")]), entry("codex", [model("m2")])];
  const result = selectRouteForSmart(policy({ coordinatorRoutes: ["freebuff/m1", "codex/m2"] }), catalog,
    { role: "coordinator" });
  assert.equal(result.selection.selected, "codex/m2");
  assert.match(result.selection.decisions[0].reason, /coordinator use/);
});

test("smart fallback is deferred to the existing ranking and gives no bridge choice", () => {
  const catalog = [entry("kilo", [model("m1")])];
  const result = selectRouteForSmart(policy({ workerRoutes: ["kilo/m1"], fallback: "smart" }), catalog,
    { role: "worker" });
  assert.equal(result.selection.deferredToSmart, true);
  assert.equal(result.choice, undefined);
});

test("a stale policy that names no live route returns no choice instead of throwing", () => {
  const catalog = [entry("kilo", [model("m1")])];
  const result = selectRouteForSmart(policy({ workerRoutes: ["codex/m9"] }), catalog, { role: "worker" });
  assert.equal(result.selection.selected, undefined);
  assert.equal(result.choice, undefined);
  assert.match(result.selection.decisions[0].reason, /route registry/);
});
