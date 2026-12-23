import { basename, isAbsolute } from "node:path";
import type { Readable } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { RunEventData, RunUsage } from "../shared/contracts.js";
import { asRecord } from "../shared/records.js";

/**
 * Runs one external MCP server as a Honeycomb worker. The server is started without a shell,
 * from a short allow-list of launch programs, and every argument is passed as one literal argv
 * entry. A run calls exactly one tool, reports the tool's text as a message and its usage when
 * the server reports one. A cancelled run stops the child process and never reports completed.
 */

/** Only these launch programs are accepted. A full path is allowed when its name is on this list. */
export const MCP_WORKER_COMMANDS = ["node", "bun", "uvx"] as const;
export const DEFAULT_MCP_WORKER_TIMEOUT_MS = 10 * 60_000;
export const MAX_MCP_WORKER_TEXT = 12_000;

const MAX_PROGRAM_PATH = 1_024;
const MAX_ARGUMENT = 4_096;
const MAX_ENV_VALUE = 8_192;
const MAX_DIAGNOSTIC = 600;
const MAX_TOOLS = 200;
const SHELL_CONTROL = /[\u0000-\u001f\u007f|&;<>`]/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export interface McpWorkerServer {
  /** A launch program on the allow-list, by name or by absolute path. */
  command: string;
  args?: readonly string[];
  /** Extra environment for the server only. Secrets are never logged. */
  env?: Readonly<Record<string, string>>;
  cwd?: string;
}

export interface McpWorkerRequest {
  server: McpWorkerServer;
  /** The one tool this run calls. It must be listed by the server. */
  tool: string;
  arguments?: Readonly<Record<string, unknown>>;
  timeoutMs?: number;
  maxText?: number;
}

export type McpWorkerStatus = "completed" | "failed" | "cancelled";

export interface McpWorkerResult {
  status: McpWorkerStatus;
  events: RunEventData[];
  usage: RunUsage;
  /** The tool names the server listed, bounded. Empty when the server never answered. */
  tools: string[];
  detail?: string;
}

function safeText(value: unknown, label: string, max: number): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > max || SHELL_CONTROL.test(value)) {
    throw new Error(`${label} must be text of 1 to ${max} characters without shell characters.`);
  }
  return value;
}

/** A launch program is accepted by name from the allow-list, or by absolute path to that program. */
function launchProgram(value: unknown): string {
  const command = safeText(value, "The MCP launch command", MAX_PROGRAM_PATH);
  const name = basename(command).replace(/\.(?:exe|cmd|bat)$/i, "").toLowerCase();
  if (!(MCP_WORKER_COMMANDS as readonly string[]).includes(name)) {
    throw new Error(`The MCP launch command must be one of ${MCP_WORKER_COMMANDS.join(", ")}.`);
  }
  if (command !== name && !isAbsolute(command)) {
    throw new Error("A full MCP launch path must be absolute.");
  }
  return command;
}

export function validateWorkerServer(value: unknown): McpWorkerServer {
  const record = asRecord(value);
  if (!record) throw new Error("The MCP worker needs a server with a command.");
  const command = launchProgram(record.command);
  const args = record.args === undefined ? undefined : Array.isArray(record.args)
    ? record.args.map((entry, index) => safeText(entry, `MCP argument ${index + 1}`, MAX_ARGUMENT))
    : undefined;
  if (record.args !== undefined && !args) throw new Error("The MCP arguments must be a list of text.");
  const env: Record<string, string> = {};
  if (record.env !== undefined) {
    const source = asRecord(record.env);
    if (!source) throw new Error("The MCP environment must be an object of key and value pairs.");
    for (const [key, raw] of Object.entries(source)) {
      if (!ENV_KEY.test(key)) throw new Error(`The MCP environment key ${key.slice(0, 40)} is not a valid name.`);
      env[key] = safeText(raw, `MCP environment value ${key}`, MAX_ENV_VALUE);
    }
  }
  let cwd: string | undefined;
  if (record.cwd !== undefined) {
    const folder = safeText(record.cwd, "The MCP working directory", MAX_PROGRAM_PATH);
    if (!isAbsolute(folder)) throw new Error("The MCP working directory must be absolute.");
    cwd = folder;
  }
  return {
    command,
    ...(args ? { args } : {}),
    ...(record.env !== undefined ? { env } : {}),
    ...(cwd ? { cwd } : {}),
  };
}

function bounded(value: string, max = MAX_DIAGNOSTIC): string {
  const text = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Only fields the run record knows are kept; an absent counter stays absent, never zero. */
function usageFrom(value: unknown): RunUsage | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const count = (key: string) => {
    const raw = record[key];
    return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : undefined;
  };
  const inputTokens = count("inputTokens");
  const outputTokens = count("outputTokens");
  const cachedTokens = count("cachedTokens");
  const costUsd = count("costUsd");
  if (inputTokens === undefined && outputTokens === undefined && cachedTokens === undefined && costUsd === undefined) return undefined;
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

/** Text and embedded resource text are joined; images and audio are named, never guessed. */
function resultText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    const record = asRecord(item);
    if (!record) continue;
    if (record.type === "text" && typeof record.text === "string") parts.push(record.text);
    else if (record.type === "resource") {
      const resource = asRecord(record.resource);
      if (typeof resource?.text === "string") parts.push(resource.text);
    } else if (record.type === "image" || record.type === "audio") parts.push(`[${record.type} content]`);
  }
  return parts.join("\n").trim();
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : "The MCP worker failed.";
}

/**
 * Runs one tool on one MCP server. The caller supplies the abort signal and receives run events
 * in order. Nothing here throws for a provider failure: the result carries `failed` and a detail,
 * so the caller keeps the attempt visible instead of losing it.
 */
export async function runMcpWorker(request: McpWorkerRequest, hooks: { signal?: AbortSignal } = {}): Promise<McpWorkerResult> {
  const server = validateWorkerServer(request.server);
  if (typeof request.tool !== "string" || !TOOL_NAME.test(request.tool)) {
    throw new Error("The MCP tool name must be 1 to 128 letters, digits or . _ : -.");
  }
  const tool = request.tool;
  const timeoutMs = typeof request.timeoutMs === "number" && Number.isSafeInteger(request.timeoutMs) && request.timeoutMs >= 1_000
    ? Math.min(request.timeoutMs, 60 * 60_000) : DEFAULT_MCP_WORKER_TIMEOUT_MS;
  const maxText = typeof request.maxText === "number" && Number.isSafeInteger(request.maxText) && request.maxText >= 100
    ? request.maxText : MAX_MCP_WORKER_TEXT;
  const signal = hooks.signal;
  const events: RunEventData[] = [];
  const emit = (event: RunEventData) => { events.push(event); };

  const cancelled = (detail: string): McpWorkerResult => {
    emit({ type: "finished", status: "cancelled", text: detail });
    return { status: "cancelled", events, usage: {}, tools: [], detail };
  };
  const failed = (detail: string, tools: string[], usage: RunUsage = {}): McpWorkerResult => {
    emit({ type: "error", text: detail });
    emit({ type: "finished", status: "failed", text: detail });
    return { status: "failed", events, usage, tools, detail };
  };

  if (signal?.aborted) return cancelled("Stopped before the MCP worker started.");

  const client = new Client({ name: "honeycomb-mcp-worker", version: "0.1.0" }, { capabilities: {} });
  const transport = new StdioClientTransport({
    command: server.command,
    ...(server.args ? { args: [...server.args] } : {}),
    ...(server.env ? { env: { ...server.env } } : {}),
    ...(server.cwd ? { cwd: server.cwd } : {}),
    // Diagnostics stay with Honeycomb and never reach the run as output.
    stderr: "pipe",
    maxBufferSize: 10 * 1024 * 1024,
  });
  let diagnostic = "";
  const stderr = transport.stderr as Readable | null;
  stderr?.setEncoding("utf8");
  stderr?.on("data", (chunk: string) => { diagnostic = `${diagnostic}${chunk}`.slice(-MAX_DIAGNOSTIC); });
  const options = { timeout: timeoutMs, ...(signal ? { signal } : {}) };

  try {
    await client.connect(transport, options);
    emit({ type: "started", text: `Started the MCP worker with ${basename(server.command)}.` });
    const listed = await client.listTools(undefined, options);
    const tools = listed.tools.map((entry) => entry.name).filter((name) => TOOL_NAME.test(name)).slice(0, MAX_TOOLS);
    if (!tools.includes(tool)) {
      return failed(`The MCP server does not list the tool ${tool}. Tools: ${tools.length ? tools.join(", ") : "none"}.`, tools);
    }
    emit({ type: "tool_call", text: tool });
    const answer = asRecord(await client.callTool({ name: tool, arguments: { ...(request.arguments ?? {}) } }, undefined, options)) ?? {};
    const text = resultText(answer.content);
    const usage = usageFrom(answer.structuredContent) ?? usageFrom(asRecord(answer._meta)?.usage) ?? usageFrom(answer.usage) ?? {};
    emit({ type: "tool_result", text: text ? bounded(text) : `${tool} returned no text.` });
    if (Object.keys(usage).length) emit({ type: "usage", ...usage });
    if (answer.isError === true) return failed(bounded(text || `The MCP tool ${tool} reported an error.`), tools, usage);
    const message = text ? bounded(text, maxText) : `The MCP tool ${tool} returned no text.`;
    emit({ type: "message", text: message });
    emit({ type: "finished", status: "completed", text: "The MCP worker completed." });
    return { status: "completed", events, usage, tools };
  } catch (error) {
    if (signal?.aborted) return cancelled("Stopped by the owner.");
    const detail = bounded(`${describe(error)}${diagnostic.trim() ? ` ${diagnostic.trim()}` : ""}`);
    return failed(detail || "The MCP worker failed.", []);
  } finally {
    // Closing the client ends the child process, so no worker outlives its run.
    await client.close().catch(() => undefined);
  }
}
