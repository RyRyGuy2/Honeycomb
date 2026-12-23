// A tiny MCP server used only by test/mcp-worker.test.mjs. It speaks the real protocol over stdio
// so the worker adapter is tested against a real client and server, not a mock.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "honeycomb-mcp-fixture", version: "1.0.0" });

server.registerTool("echo", {
  description: "Return the given text and a small usage report.",
  inputSchema: { text: z.string() },
}, async ({ text }) => ({
  content: [{ type: "text", text: `echo:${text}` }],
  _meta: { usage: { inputTokens: 12, outputTokens: 7 } },
}));

server.registerTool("crash", {
  description: "Exit the process before answering, to test a server that dies mid-call.",
}, () => {
  process.exit(7);
});

server.registerTool("slow", {
  description: "Wait, then answer. Used to test cancellation.",
  inputSchema: { seconds: z.number() },
}, async ({ seconds }) => {
  await new Promise((resolve) => setTimeout(resolve, Math.min(seconds, 30) * 1_000));
  return { content: [{ type: "text", text: "slow done" }] };
});

await server.connect(new StdioServerTransport());
