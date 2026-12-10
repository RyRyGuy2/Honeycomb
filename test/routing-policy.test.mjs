import assert from "node:assert/strict";
import { test } from "node:test";
import { parseModelRoute, parseModelRoutes } from "../dist/shared/model-routes.js";
import { newRoutingPolicy, parseRouteIdList, parseRoutingPolicy } from "../dist/shared/routing-policy.js";

const exact = {
  id: "kilo-big-pickle",
  connector: "kilo",
  backend: "kilo-gateway",
  kind: "exact",
  model: "big-pickle",
  capabilities: { chat: true, edit: true },
  billing: "free",
  provenance: "catalog",
  catalogAt: "2026-12-07T00:00:00Z",
};
const dynamic = {
  id: "kilo-auto",
  connector: "kilo",
  kind: "dynamic",
  model: "auto",
  capabilities: { chat: true },
  billing: "included",
  provenance: "seed",
};

test("exact and dynamic routes stay distinct, and a dynamic router cannot name a canonical model", () => {
  assert.equal(parseModelRoute(exact).kind, "exact");
  assert.equal(parseModelRoute(dynamic).kind, "dynamic");
  assert.equal(parseModelRoute({ ...exact, canonicalModel: "big-pickle-v2" }).canonicalModel, "big-pickle-v2");
  assert.throws(() => parseModelRoute({ ...dynamic, canonicalModel: "auto-2" }), /dynamic router/);
});

test("missing capabilities default to unsupported and missing billing is unknown", () => {
  const route = parseModelRoute({ ...exact, capabilities: {}, billing: undefined });
  assert.equal(route.capabilities.edit, false);
  assert.equal(route.capabilities.exactModel, false);
  assert.equal(route.billing, "unknown");
});

test("unknown or non-boolean capability flags are rejected", () => {
  assert.throws(() => parseModelRoute({ ...exact, capabilities: { teleport: true } }), /unsupported field: teleport/);
  assert.throws(() => parseModelRoute({ ...exact, capabilities: { edit: "yes" } }), /must be true or false/);
});

test("secret fields and secret-looking values are refused", () => {
  assert.throws(() => parseModelRoute({ ...exact, apiKey: "value" }), /secret field/);
  assert.throws(() => parseModelRoute({ ...exact, access_token: "value" }), /secret field/);
  assert.throws(() => parseModelRoute({ ...exact, model: "sk-abcdefghijklmnopqrstuv" }), /looks like a secret/);
  assert.throws(() => parseModelRoute({ ...exact, account: "sk-abcdefghijklmnopqrstuv" }), /never a secret/);
});

test("machine-specific account paths are refused in favour of opaque references", () => {
  assert.throws(() => parseModelRoute({ ...exact, account: "C:\\Users\\someone\\auth.json" }), /opaque credential reference/);
  assert.equal(parseModelRoute({ ...exact, account: "kilo-main" }).account, "kilo-main");
});

test("malformed routes, unknown fields and oversized identifiers are rejected", () => {
  assert.throws(() => parseModelRoute({ ...exact, connector: "nope" }), /known connector/);
  assert.throws(() => parseModelRoute({ ...exact, kind: "auto" }), /must be one of exact, dynamic/);
  assert.throws(() => parseModelRoute({ ...exact, billing: "cheap" }), /billing must be one of/);
  assert.throws(() => parseModelRoute({ ...exact, provenance: undefined }), /provenance must be one of/);
  assert.throws(() => parseModelRoute({ ...exact, extra: 1 }), /unsupported field: extra/);
  assert.throws(() => parseModelRoute({ ...exact, id: "x".repeat(129) }), /1 to 128 letters/);
  assert.throws(() => parseModelRoute({ ...exact, catalogAt: "not a date" }), /ISO date/);
});

test("a route list rejects duplicate route IDs instead of dropping either entry", () => {
  assert.equal(parseModelRoutes([exact, dynamic]).length, 2);
  assert.throws(() => parseModelRoutes([exact, { ...dynamic, id: exact.id }]), /kilo-big-pickle is listed more than once/);
  assert.throws(() => parseModelRoutes({ 0: exact }), /must be a list/);
});

test("a new policy is opt-in: same-model fallback, free and included billing only, no routes", () => {
  const policy = newRoutingPolicy("worker-default", "Worker default");
  assert.equal(policy.revision, 1);
  assert.equal(policy.fallback, "same-model");
  assert.deepEqual(policy.allowedBilling, ["free", "included"]);
  assert.deepEqual(policy.workerRoutes, []);
  assert.deepEqual(policy.budgets, { maxRouteChanges: 8, maxTransientRetries: 2 });
});

test("a saved policy keeps route order in both chains", () => {
  const policy = parseRoutingPolicy({
    schemaVersion: 1,
    id: "ranked",
    revision: 3,
    name: "Ranked build",
    workerRoutes: ["kilo-big-pickle", "kilo-exact", "kilo-auto"],
    coordinatorRoutes: ["codex-main"],
    fallback: "cross-model",
    allowedBilling: ["free"],
  });
  assert.deepEqual(policy.workerRoutes, ["kilo-big-pickle", "kilo-exact", "kilo-auto"]);
  assert.deepEqual(policy.coordinatorRoutes, ["codex-main"]);
  assert.equal(policy.fallback, "cross-model");
  assert.deepEqual(policy.budgets, { maxRouteChanges: 8, maxTransientRetries: 2 });
});

test("a policy with a duplicate or malformed route ID is rejected", () => {
  assert.throws(() => parseRouteIdList(["a", "b", "a"], "Worker routes"), /appears more than once in worker routes/);
  assert.throws(() => parseRouteIdList(["a b"], "Worker routes"), /must be 1 to 128/);
  assert.throws(() => parseRouteIdList("a", "Worker routes"), /must be a list/);
});

test("policy schema, revision and budget limits are enforced", () => {
  const base = { schemaVersion: 1, id: "p", revision: 1, name: "P", workerRoutes: [], coordinatorRoutes: [], fallback: "smart" };
  assert.throws(() => parseRoutingPolicy({ ...base, schemaVersion: 2 }), /schema 2 is not supported/);
  assert.throws(() => parseRoutingPolicy({ ...base, revision: 0 }), /revision must be a whole number of 1 or more/);
  assert.throws(() => parseRoutingPolicy({ ...base, budgets: { maxRouteChanges: 51 } }), /Route changes must be/);
  assert.throws(() => parseRoutingPolicy({ ...base, budgets: { maxTransientRetries: -1 } }), /Transient retries must be/);
  assert.throws(() => parseRoutingPolicy({ ...base, fallback: "random" }), /Fallback mode must be one of/);
});

test("policy billing permissions reject unknown and repeated categories", () => {
  const base = { schemaVersion: 1, id: "p", revision: 1, name: "P", workerRoutes: [], coordinatorRoutes: [], fallback: "smart" };
  assert.throws(() => parseRoutingPolicy({ ...base, allowedBilling: ["free", "free"] }), /listed more than once/);
  assert.throws(() => parseRoutingPolicy({ ...base, allowedBilling: ["overage"] }), /Allowed billing must be one of/);
});

test("a policy cannot carry credentials", () => {
  const base = { schemaVersion: 1, id: "p", revision: 1, name: "P", workerRoutes: [], coordinatorRoutes: [], fallback: "smart" };
  assert.throws(() => parseRoutingPolicy({ ...base, token: "value" }), /secret field/);
});
