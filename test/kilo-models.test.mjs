import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeKiloModels } from "../dist/providers/free-agent-models.js";

const catalog = { data: [
  { id: "kilo-auto/free", name: "Auto Free", isFree: true, pricing: { prompt: "0", completion: "0" } },
  { id: "a/free", name: "Free A", isFree: true, pricing: { prompt: "0.0", completion: "0" } },
  { id: "a/paid", name: "Paid", isFree: false, pricing: { prompt: "0.001", completion: "0.002" } },
  { id: "a/contradictory", isFree: true, pricing: { prompt: "0", completion: "0.1" } },
  { id: "a/missing", isFree: true, pricing: {} },
] };
const cli = "kilo/a/paid\nkilo/a/free\nkilo/kilo-auto/free\nkilo/a/contradictory\nkilo/a/missing\nother/a/free\n";
test("Kilo free filtering uses live prices, exact provider routes, and local availability", () => {
  const models = mergeKiloModels(cli, catalog, true);
  assert.deepEqual(models.map(model => model.id), ["kilo/kilo-auto/free", "kilo/a/free"]);
  assert.ok(models.every(model => model.price.input === 0 && model.price.output === 0));
  const all = mergeKiloModels(cli, catalog, false);
  assert.equal(all.length, 6);
  assert.deepEqual(all.slice(0, 2).map(model => model.id), ["kilo/kilo-auto/free", "kilo/a/free"]);
  assert.ok(!all.find(model => model.id === "other/a/free").price);
  assert.throws(() => mergeKiloModels(cli, {}, true), /invalid pricing/);
});
