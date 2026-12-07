import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

test("the app resource server exposes the complete renderer module graph", async () => {
  const main = await readFile(new URL("../dist/main/index.js", import.meta.url), "utf8");
  const routes = new Map([...main.matchAll(/\["([^"\n]+)", \["([^"\n]+)", "text\/javascript"\]\]/g)]
    .map((match) => [match[1], match[2]]));
  const visited = new Set();
  async function visit(path) {
    if (visited.has(path)) return;
    visited.add(path);
    assert.ok(routes.has(path), `Missing renderer resource route: ${path}`);
    const source = await readFile(new URL(`../dist/renderer/${routes.get(path)}`, import.meta.url), "utf8");
    for (const match of source.matchAll(/^(?:import|export)\s+(?:[^;]*?\sfrom\s*)?["']([^"']+)["']/gm)) {
      const dependency = new URL(match[1], `honeycomb://app${path}`);
      assert.equal(dependency.protocol, "honeycomb:", `External renderer dependency: ${match[1]}`);
      await visit(dependency.pathname);
    }
  }
  await visit("/app.js");
});
