import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const page = await readFile(new URL("../src/renderer/index.html", import.meta.url), "utf8");
const smart = await readFile(new URL("../src/renderer/smart.ts", import.meta.url), "utf8");
const main = await readFile(new URL("../src/main/index.ts", import.meta.url), "utf8");

test("the Smart settings card holds one route-order fieldset", () => {
  assert.equal(page.split('id="smart-route-policy"').length - 1, 1);
  assert.equal(page.split('id="smart-route-controls"').length - 1, 1);
  const fieldset = page.slice(page.indexOf('id="smart-route-policy"'), page.indexOf("</fieldset>"));
  assert.match(fieldset, /<legend>Route order<\/legend>/);
  assert.ok(page.indexOf('id="smart-route-policy"') > page.indexOf('id="smart-settings-form"'),
    "the fieldset belongs to the Smart settings form");
});

test("every fallback mode and billing name is offered", () => {
  for (const mode of ["same-model", "cross-model", "smart"]) {
    assert.match(smart, new RegExp(`\\["${mode}", "[^"]+"\\]`), `fallback mode ${mode}`);
  }
  for (const billing of ["free", "included", "metered", "unknown"]) {
    assert.match(smart, new RegExp(`"${billing}"`), `billing ${billing}`);
  }
});

test("the route order has move, remove and add controls", () => {
  assert.match(smart, /`Move \$\{routeId\} up`/);
  assert.match(smart, /`Move \$\{routeId\} down`/);
  assert.match(smart, /button\("Remove"/);
  assert.match(smart, /button\("Add route"/);
  assert.match(smart, /const routeId = `\$\{connector\}\/\$\{model\}`/);
});

test("route models come from the existing model list call", () => {
  assert.match(smart, /async function loadRouteModels\(\)/);
  assert.match(smart, /await api\.listModels\(id as Exclude<SmartConnector, "freebuff">\)/);
});

test("a save raises the policy revision and never saves an empty order", () => {
  const save = smart.slice(smart.indexOf("elem(\"smart-settings-form\").addEventListener"));
  assert.match(save, /revision: settings\.routingPolicy\.revision \+ 1/);
  assert.match(save, /: undefined/);
});

test("the page loads only modules the resource table serves", () => {
  const scripts = [...page.matchAll(/<script[^>]+src="([^"]+)"/g)]
    .map((match) => match[1].replace(/^\.\//, "/"));
  for (const script of scripts) {
    assert.match(script, /^\/[a-z0-9./-]+\.js$/i, `relative script ${script}`);
    assert.ok(main.includes(`["${script}",`), `resource table entry for ${script}`);
  }
});
