import { pathToFileURL } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { callRuntime } from "../runtime/ipc.js";
import { ensureRuntime, type RuntimeHandle } from "../runtime/launcher.js";
import { createMcpServer } from "./tools.js";

/** Starts the stdio server. Returns a process exit code; protocol messages never use stderr. */
export async function main(): Promise<number> {
  let handle: RuntimeHandle;
  try {
    const ensured = await ensureRuntime();
    const envToken = process.env.HONEYCOMB_MCP_TOKEN?.trim();
    handle = ensured;
    if (envToken) {
      try {
        // Any valid credential may read the latest accessible run. A scoped worker token passes.
        await callRuntime({ path: ensured.endpoint }, envToken, "get_run", { latest: true }, 5_000);
        handle = { ...ensured, token: envToken };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // An older app-level token stays in some host configs. It is not a runtime credential.
        if (!/credential is not valid/i.test(message)) throw error;
        console.error("Honeycomb MCP: ignoring a saved HONEYCOMB_MCP_TOKEN that this runtime does not know; using the runtime owner token.");
      }
    }
    console.error(`Honeycomb MCP: attached to ${handle.endpoint} in ${handle.dataDir} ` +
      `(token ${process.env.HONEYCOMB_MCP_TOKEN ? "from environment" : "from the runtime file"}).`);
  } catch (error) {
    console.error("Honeycomb MCP: the background runtime is not available.", error instanceof Error ? error.message : error);
    return 1;
  }
  const server = createMcpServer(handle);
  await server.connect(new StdioServerTransport());
  console.error(`Honeycomb MCP server ready. Runtime data: ${handle.dataDir}`);
  return 0;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  void main().then((code) => {
    if (code !== 0) process.exitCode = code;
  }).catch((error: unknown) => {
    console.error("Honeycomb MCP server failed:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
