// Stands in for an MCP host. It starts the runtime, reports the endpoint, and then waits to be
// killed with its process tree. The runtime must keep the accepted job.
import { ensureRuntime } from "../dist/runtime/launcher.js";

const dataDir = process.argv[2];
const handle = await ensureRuntime({
  dataDir,
  env: { HONEYCOMB_RUNTIME_EXECUTOR: process.env.HONEYCOMB_RUNTIME_EXECUTOR ?? "fixture" },
});
process.stdout.write(`${JSON.stringify({ endpoint: handle.endpoint })}\n`);
setInterval(() => undefined, 1_000);
