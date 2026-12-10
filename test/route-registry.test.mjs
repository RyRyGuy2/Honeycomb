import assert from "node:assert/strict";
import { test } from "node:test";
import { buildRouteRegistry } from "../dist/service/route-registry.js";

const at = "2026-12-07T00:00:00Z";
const later = "2026-12-08T00:00:00Z";

function source(connector, models, extra = {}) {
  return { connector, catalogAt: at, catalog: { models, selected: "" }, ...extra };
}

test("the same model label from two connectors stays two routes", () => {
  const registry = buildRouteRegistry([
    source("kilo", [{ id: "big-pickle", name: "Big Pickle", available: true, online: true }]),
    source("opencode", [{ id: "big-pickle", name: "Big Pickle", available: true, online: true }]),
  ]);
  const ids = registry.entries.map((entry) => entry.route.id);
  assert.deepEqual(ids, ["kilo/big-pickle", "opencode/big-pickle"]);
});

test("a dynamic router keeps its identity and is never marked exact", () => {
  const registry = buildRouteRegistry([
    source("kilo", [{ id: "auto", name: "Kilo Auto", available: true, online: true }], { dynamicModels: ["auto"] }),
  ]);
  assert.equal(registry.entries[0].route.kind, "dynamic");
  assert.equal(registry.entries[0].route.model, "auto");
});

test("a model without a published price has unknown billing, never free", () => {
  const registry = buildRouteRegistry([
    source("opencode", [
      { id: "a", name: "A", available: true, online: true },
      { id: "b", name: "B", available: true, online: true, price: { input: 0, output: 0 } },
      { id: "c", name: "C", available: true, online: true, price: { input: 1, output: 2 } },
    ]),
  ]);
  const billing = Object.fromEntries(registry.entries.map((entry) => [entry.route.model, entry.route.billing]));
  assert.deepEqual(billing, { a: "unknown", b: "free", c: "metered" });
});

test("a duplicate model in one catalog is skipped with a reason, not merged", () => {
  const registry = buildRouteRegistry([
    source("kilo", [
      { id: "m", name: "M", available: true, online: true },
      { id: "m", name: "M again", available: true, online: true },
    ]),
  ]);
  assert.equal(registry.entries.length, 1);
  assert.equal(registry.skipped.length, 1);
  assert.match(registry.skipped[0].reason, /listed more than once/);
});

test("an unavailable model stays visible but is not marked available", () => {
  const registry = buildRouteRegistry([
    source("kilo", [{ id: "m", name: "M", available: false, online: true }]),
  ]);
  assert.equal(registry.entries[0].status, "unavailable");
});

test("a model that a refreshed catalog no longer lists stays visible as vanished", () => {
  const first = buildRouteRegistry([source("kilo", [{ id: "m", name: "M", available: true, online: true }])]);
  const second = buildRouteRegistry([source("kilo", [], { catalogAt: later })], first);
  assert.equal(second.entries.length, 1);
  assert.equal(second.entries[0].status, "vanished");
  assert.equal(second.entries[0].lastSeen, at);
});

test("routes of a connector that was not refreshed are carried over unchanged", () => {
  const first = buildRouteRegistry([
    source("kilo", [{ id: "m", name: "M", available: true, online: true }]),
    source("opencode", [{ id: "n", name: "N", available: true, online: true }]),
  ]);
  const second = buildRouteRegistry([source("kilo", [], { catalogAt: later })], first);
  const byId = Object.fromEntries(second.entries.map((entry) => [entry.route.id, entry.status]));
  assert.deepEqual(byId, { "kilo/m": "vanished", "opencode/n": "available" });
});

test("a route with an account reference keeps that reference in its identity", () => {
  const registry = buildRouteRegistry([
    source("kilo", [{ id: "m", name: "M", available: true, online: true }], { account: "kilo-main", backend: "gateway" }),
  ]);
  assert.equal(registry.entries[0].route.id, "kilo/gateway/kilo-main/m");
  assert.equal(registry.entries[0].route.account, "kilo-main");
});

test("a model ID that cannot be a route is skipped with a reason", () => {
  const registry = buildRouteRegistry([
    source("kilo", [{ id: "bad id with spaces", name: "x", available: true, online: true }]),
  ]);
  assert.equal(registry.entries.length, 0);
  assert.equal(registry.skipped.length, 1);
});
