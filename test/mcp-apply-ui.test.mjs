import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

async function readSource(path) {
  return await readFile(join(process.cwd(), path), "utf8");
}

test("the desktop reviewed-apply UI and IPC wiring stay connected", async () => {
  const [view, main, preload, contracts, styles, tools, docs] = await Promise.all([
    readSource("src/renderer/runtime-view.ts"),
    readSource("src/main/index.ts"),
    readSource("src/main/preload.cts"),
    readSource("src/shared/contracts.ts"),
    readSource("src/renderer/styles.css"),
    readSource("src/mcp/tools.ts"),
    readSource("docs/mcp-setup.md"),
  ]);

  for (const needle of [
    "runtimeApplies", "runtimeDecideApply", "Apply requests", "Approve and apply", "Reject", "textContent",
  ]) {
    assert.ok(view.includes(needle), `runtime-view.ts includes ${needle}`);
  }
  assert.equal(view.includes("innerHTML"), false, "the runtime view never writes HTML strings");

  const readOnly = main.match(/const readOnlyCalls = new Set<keyof IpcCalls>\(\[([\s\S]*?)\]\);/);
  assert.ok(readOnly, "the read-only IPC list exists");
  assert.ok(readOnly[1].includes("\"runtime-applies\""), "reading applies is read-only");
  assert.equal(readOnly[1].includes("\"runtime-decide-apply\""), false, "deciding applies mutates state");
  assert.ok(main.includes("handle(\"runtime-applies\""));
  assert.ok(main.includes("handle(\"runtime-decide-apply\""));
  assert.ok(main.includes("runtimeCall(\"list_applies\", { status: \"pending\""));
  assert.ok(main.includes("Honeycomb apply request"));

  assert.ok(preload.includes("runtimeApplies: (runId) => invoke(\"runtime-applies\", runId)"));
  assert.ok(preload.includes("runtimeDecideApply: (request) => invoke(\"runtime-decide-apply\", request)"));

  assert.ok(contracts.includes("\"runtime-applies\""));
  assert.ok(contracts.includes("\"runtime-decide-apply\""));
  assert.ok(contracts.includes("runtimeApplies: Invoke<\"runtime-applies\">"));
  assert.ok(contracts.includes("runtimeDecideApply: Invoke<\"runtime-decide-apply\">"));

  assert.ok(styles.includes(".runtime-apply"), "the apply section has styles");

  for (const name of ["delegate_task", "wait_run", "list_runs", "request_apply", "get_apply", "withdraw_apply"]) {
    assert.ok(tools.includes(`registerTool("${name}"`), `tools.ts registers ${name}`);
  }
  assert.equal(tools.includes("registerTool(\"decide_apply\""), false, "MCP clients cannot approve applies");

  for (const needle of ["19 tools", "delegate_task", "request_apply", "wait_run", "list_runs", "get_apply", "withdraw_apply"]) {
    assert.ok(docs.includes(needle), `docs/mcp-setup.md mentions ${needle}`);
  }
  assert.match(docs, /desktop/i);
  assert.match(docs, /cannot approve|No MCP tool approves/i);
});
