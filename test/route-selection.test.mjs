import assert from "node:assert/strict";
import { test } from "node:test";
import { parseModelRoute } from "../dist/shared/model-routes.js";
import { parseRoutingPolicy } from "../dist/shared/routing-policy.js";
import { resolveRoute } from "../dist/service/route-selection.js";

const ALL = { chat: true, edit: true, coordinator: true, exactModel: true };
const LAST = "2026-12-07T00:00:00Z";

function route(id, model, extra = {}) {
  return parseModelRoute({
    id, connector: "kilo", kind: "exact", model, capabilities: ALL, billing: "free", provenance: "catalog", ...extra,
  });
}

function entry(item, status = "available") {
  return { route: item, name: item.model, status, lastSeen: LAST };
}

function registry(...entries) {
  return { entries, skipped: [] };
}

function policy({ workerRoutes = [], coordinatorRoutes = [], fallback = "cross-model", allowedBilling = ["free", "included", "metered"] } = {}) {
  return parseRoutingPolicy({ schemaVersion: 1, id: "p", revision: 1, name: "P", workerRoutes, coordinatorRoutes, fallback, allowedBilling });
}

function outcomes(selection) {
  return Object.fromEntries(selection.decisions.map((decision) => [decision.routeId, decision.outcome]));
}

test("priority one beats priority two, and a metered route cannot be reordered by price", () => {
  const a = route("a", "m1", { billing: "metered" });
  const b = route("b", "m2", { billing: "free" });
  const selection = resolveRoute(policy({ workerRoutes: ["a", "b"] }), registry(entry(a), entry(b)), { role: "worker" });
  assert.equal(selection.selected, "a");
  assert.deepEqual(outcomes(selection), { a: "selected", b: "fallback" });
});

test("a blocked route is skipped with its reason and the next eligible route is selected", () => {
  const a = route("a", "m1");
  const b = route("b", "m2");
  const selection = resolveRoute(policy({ workerRoutes: ["a", "b"] }), registry(entry(a), entry(b)), {
    role: "worker", blocked: [{ routeId: "a", reason: "Shared quota is exhausted until its reset." }],
  });
  assert.equal(selection.selected, "b");
  assert.equal(selection.decisions[0].reason, "Shared quota is exhausted until its reset.");
});

test("a vanished or unavailable route in the chain is skipped and never selected", () => {
  const gone = route("gone", "m1");
  const off = route("off", "m2");
  const live = route("live", "m3");
  const selection = resolveRoute(policy({ workerRoutes: ["gone", "off", "live"] }), registry(
    entry(gone, "vanished"), entry(off, "unavailable"), entry(live),
  ), { role: "worker" });
  assert.equal(selection.selected, "live");
  assert.match(selection.decisions[0].reason, /no longer lists/);
  assert.match(selection.decisions[1].reason, /currently unavailable/);
});

test("a dynamic router never satisfies a request for an exact model", () => {
  const auto = route("auto", "auto", { kind: "dynamic" });
  const exact = route("exact", "m1");
  const withExact = resolveRoute(policy({ workerRoutes: ["auto", "exact"] }), registry(entry(auto), entry(exact)), {
    role: "worker", model: "m1",
  });
  assert.equal(withExact.selected, "exact");
  assert.match(withExact.decisions[0].reason, /dynamic router/);

  const onlyAuto = resolveRoute(policy({ workerRoutes: ["auto"] }), registry(entry(auto)), { role: "worker", model: "m1" });
  assert.equal(onlyAuto.selected, undefined);
});

test("a direct model request is binding unless the job grants a fallback chain", () => {
  const a = route("a", "m1");
  const b = route("b", "m2");
  const reg = registry(entry(a), entry(b));
  const binding = resolveRoute(policy({ workerRoutes: ["a", "b"] }), reg, { role: "worker", model: "m2" });
  assert.equal(binding.selected, "b");
  assert.match(binding.decisions[0].reason, /Not the requested model m2/);
  assert.equal(binding.decisions[1].outcome, "selected");

  const granted = resolveRoute(policy({ workerRoutes: ["a", "b"] }), reg, { role: "worker", model: "m2", grantFallback: true });
  assert.equal(granted.selected, "a");
});

test("same-model fallback accepts only routes serving the selected model, including verified canonical equivalents", () => {
  const a = route("a", "m1");
  const b = route("b", "m2");
  const c = route("c", "m1-alt", { canonicalModel: "m1" });
  const reg = registry(entry(a), entry(b), entry(c));
  const sameModel = resolveRoute(policy({ workerRoutes: ["a", "b", "c"], fallback: "same-model" }), reg, { role: "worker" });
  assert.equal(sameModel.selected, "a");
  assert.deepEqual(outcomes(sameModel), { a: "selected", b: "skipped", c: "fallback" });

  const crossModel = resolveRoute(policy({ workerRoutes: ["a", "b", "c"], fallback: "cross-model" }), reg, { role: "worker" });
  assert.deepEqual(outcomes(crossModel), { a: "selected", b: "fallback", c: "fallback" });
});

test("a route whose billing the policy does not allow is skipped", () => {
  const metered = route("metered", "m1", { billing: "metered" });
  const free = route("free", "m2", { billing: "free" });
  const selection = resolveRoute(policy({ workerRoutes: ["metered", "free"], allowedBilling: ["free"] }),
    registry(entry(metered), entry(free)), { role: "worker" });
  assert.equal(selection.selected, "free");
  assert.match(selection.decisions[0].reason, /Billing metered is not allowed/);
});

test("the coordinator chain requires coordinator capability", () => {
  const editOnly = route("edit-only", "m1", { capabilities: { edit: true } });
  const coordinator = route("coordinator", "m2", { capabilities: { coordinator: true } });
  const selection = resolveRoute(policy({ coordinatorRoutes: ["edit-only", "coordinator"] }),
    registry(entry(editOnly), entry(coordinator)), { role: "coordinator" });
  assert.equal(selection.selected, "coordinator");
  assert.match(selection.decisions[0].reason, /coordinator use/);
});

test("a worker step that needs editing skips routes without the edit capability", () => {
  const readOnly = route("read-only", "m1", { capabilities: { chat: true } });
  const writer = route("writer", "m2", { capabilities: { edit: true } });
  const selection = resolveRoute(policy({ workerRoutes: ["read-only", "writer"] }),
    registry(entry(readOnly), entry(writer)), { role: "worker", needs: ["edit"] });
  assert.equal(selection.selected, "writer");
  assert.match(selection.decisions[0].reason, /Does not support edit/);
});

test("a route ID missing from the registry is reported, not dropped", () => {
  const live = route("live", "m1");
  const selection = resolveRoute(policy({ workerRoutes: ["ghost", "live"] }), registry(entry(live)), { role: "worker" });
  assert.equal(selection.selected, "live");
  assert.equal(selection.decisions[0].outcome, "skipped");
  assert.match(selection.decisions[0].reason, /route registry/);
});

test("when every route is ineligible nothing is selected and each route has a reason", () => {
  const a = route("a", "m1");
  const selection = resolveRoute(policy({ workerRoutes: ["a"] }), registry(entry(a, "unavailable")), { role: "worker" });
  assert.equal(selection.selected, undefined);
  assert.deepEqual(outcomes(selection), { a: "skipped" });
});

test("smart mode is deferred to the existing Smart ranking and produces no decisions here", () => {
  const selection = resolveRoute(policy({ workerRoutes: ["a"], fallback: "smart" }), registry(entry(route("a", "m1"))), { role: "worker" });
  assert.equal(selection.deferredToSmart, true);
  assert.equal(selection.selected, undefined);
  assert.deepEqual(selection.decisions, []);
});

test("repeated inputs give identical results", () => {
  const a = route("a", "m1", { billing: "metered" });
  const b = route("b", "m2");
  const args = [policy({ workerRoutes: ["a", "b"] }), registry(entry(a), entry(b)), { role: "worker", blocked: [] }];
  assert.deepEqual(resolveRoute(...args), resolveRoute(...args));
});


test("a verified canonical equivalent satisfies a requested model", () => {
  const c = route("c", "m1-alt", { canonicalModel: "m1" });
  const selection = resolveRoute(policy({ workerRoutes: ["c"] }), registry(entry(c)), { role: "worker", model: "m1" });
  assert.equal(selection.selected, "c");
});

test("a dynamic router cannot anchor or join a same-model chain", () => {
  const auto = route("auto", "auto", { kind: "dynamic" });
  const exact = route("exact", "m1");
  const selection = resolveRoute(policy({ workerRoutes: ["auto", "exact"], fallback: "same-model" }),
    registry(entry(auto), entry(exact)), { role: "worker" });
  assert.equal(selection.selected, "auto");
  assert.equal(selection.decisions[1].outcome, "skipped");
  assert.match(selection.decisions[1].reason, /dynamic router/);
});

test("a route whose model matches only the other route's canonical ID still joins the same-model chain", () => {
  const a = route("a", "m1");
  const b = route("b", "m9", { canonicalModel: "m1" });
  const selection = resolveRoute(policy({ workerRoutes: ["a", "b"], fallback: "same-model" }),
    registry(entry(a), entry(b)), { role: "worker" });
  assert.deepEqual(outcomes(selection), { a: "selected", b: "fallback" });
});
