import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const page = await readFile(new URL("../src/renderer/index.html", import.meta.url), "utf8");
const smart = await readFile(new URL("../src/renderer/smart/SmartSettings.tsx", import.meta.url), "utf8");
const settings = await readFile(new URL("../src/renderer/smart/settings.ts", import.meta.url), "utf8");
const main = await readFile(new URL("../src/main/index.ts", import.meta.url), "utf8");

test("the Smart settings card holds one route-order fieldset", () => {
  assert.equal(smart.split('id="smart-route-policy"').length - 1, 1);
  assert.equal(smart.split('id="smart-route-controls"').length - 1, 1);
  const fieldset = smart.slice(smart.indexOf('id="smart-route-policy"'), smart.indexOf("</fieldset>", smart.indexOf('id="smart-route-policy"')));
  assert.match(fieldset, /<legend>Route order<\/legend>/);
  assert.ok(smart.indexOf('id="smart-route-policy"') > smart.indexOf('id="smart-settings-form"'),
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
  assert.match(smart, /aria-label=\{`Move \$\{name\} up`\}/);
  assert.match(smart, /aria-label=\{`Move \$\{name\} down`\}/);
  const routes = smart.slice(smart.indexOf("function RouteControls("));
  assert.match(routes, /<OrderedRow key=\{routeId\} name=\{routeId\}/);
  assert.match(routes, /onClick=\{\(\) => remove\(routeId\)\}>Remove<\/button>/);
  assert.match(routes, /onClick=\{addRoute\}>Add route<\/button>/);
  assert.match(routes, /const routeId = `\$\{connector\}\/\$\{model\}`/);
});

test("route models come from the existing model list call", () => {
  assert.match(smart, /await api\.listModels\(connector as Exclude<SmartConnector, "freebuff">\)/);
  const routes = smart.slice(smart.indexOf("function RouteControls("));
  assert.match(routes, /availableModels\(connector\)/);
});

test("a save raises the policy revision and never saves an empty order", () => {
  const save = settings.slice(settings.indexOf("export async function saveSettings()"));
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
