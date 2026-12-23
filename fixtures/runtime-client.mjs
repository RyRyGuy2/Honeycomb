// A separate MCP-style client process for lifecycle tests. It attaches to one running runtime,
// sends one request and exits, so a test can prove the runtime survives the initiating client.
import { readOwnerToken } from "../dist/runtime/launcher.js";
import { callRuntime, runtimeEndpointPath } from "../dist/runtime/ipc.js";

const [dataDir, method, json, tokenOverride] = process.argv.slice(2);
if (!dataDir || !method) {
  console.error("usage: runtime-client.mjs <dataDir> <method> [json] [token]");
  process.exit(2);
}
const token = tokenOverride || await readOwnerToken(dataDir);
if (!token) {
  console.error("no owner token");
  process.exit(1);
}
const result = await callRuntime({ path: runtimeEndpointPath(dataDir) }, token, method, JSON.parse(json ?? "{}"));
process.stdout.write(`${JSON.stringify(result)}\n`);
