/** The launch data the desktop writes into an MCP host configuration. */
export interface McpLaunchSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface FreebuffMcpSetupStatus {
  /** True when the Freebuff CLI was found on this computer. Desktop also reads the same config. */
  found: boolean;
  configured: boolean;
  /** The shared config file Freebuff reads from the home folder. */
  configPath: string;
  detail?: string;
}

/** The localhost Streamable HTTP MCP endpoint for apps that support remote MCP servers. */
export interface McpHttpStatus {
  running: boolean;
  /** Complete localhost URL including its access token. Present only while the endpoint runs. */
  url?: string;
  detail?: string;
}

export interface McpSetupStatus {
  dataDir: string;
  entry: string;
  runtimeRunning: boolean;
  http: McpHttpStatus;
  codex: {
    found: boolean;
    configured: boolean;
    detail?: string;
  };
  freebuff: FreebuffMcpSetupStatus;
  /** A complete `codex mcp add` command, for copying when the button cannot run. */
  setupCommand: string;
}

export const MCP_HTTP_HOST = "127.0.0.1";
export const MCP_HTTP_PATH = "/mcp";

/** Build the copyable localhost link for the runtime's Streamable HTTP MCP endpoint. */
export function mcpHttpUrl(port: number, token: string): string {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error("The MCP HTTP port is not valid.");
  }
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("The MCP HTTP token is not valid.");
  return `http://${MCP_HTTP_HOST}:${port}${MCP_HTTP_PATH}?token=${token}`;
}

/** Freebuff keeps MCP servers under `mcpServers` in this shared home config. */
export const FREEBUFF_MCP_SERVER_NAME = "honeycomb";
export const FREEBUFF_MCP_CONFIG_FILE = "mcp.json";
export const FREEBUFF_MCP_IMPORTED_OFF_FILE = "mcp-imported-off.json";
/** Freebuff's own readers use these limits for the config and the import-off list. */
export const FREEBUFF_MCP_CONFIG_LIMIT = 1_048_576;
export const FREEBUFF_MCP_IMPORTED_OFF_LIMIT = 65_536;

export interface FreebuffMcpServerEntry {
  type: "stdio";
  command: string;
  args: string[];
  env: Record<string, string>;
}

export function codexMcpAddArgs(name: string, launch: McpLaunchSpec): string[] {
  const env = Object.entries(launch.env).flatMap(([key, value]) => ["--env", `${key}=${value}`]);
  return ["mcp", "add", name, ...env, "--", launch.command, ...launch.args];
}

export function codexMcpGetArgs(name: string): string[] {
  return ["mcp", "get", name, "--json"];
}

export function codexMcpRemoveArgs(name: string): string[] {
  return ["mcp", "remove", name];
}

/** Quote an argument for display and copy. It is never passed through a shell by the app. */
export function formatArg(value: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : `"${value.replace(/"/g, '\\"')}"`;
}

export function formatArgv(argv: string[]): string {
  return argv.map(formatArg).join(" ");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** The exact stdio entry Freebuff's strict config schema accepts. */
export function freebuffMcpEntry(launch: McpLaunchSpec): FreebuffMcpServerEntry {
  return {
    type: "stdio",
    command: launch.command,
    args: [...launch.args],
    env: { ...launch.env },
  };
}

/** The complete config object for copying into Freebuff Desktop's custom MCP form. */
export function freebuffMcpDocument(launch: McpLaunchSpec): { mcpServers: Record<string, FreebuffMcpServerEntry> } {
  return { mcpServers: { [FREEBUFF_MCP_SERVER_NAME]: freebuffMcpEntry(launch) } };
}

export function formatFreebuffMcpConfig(launch: McpLaunchSpec): string {
  return `${JSON.stringify(freebuffMcpDocument(launch), null, 2)}\n`;
}

function sameStringMap(left: Record<string, unknown>, right: Record<string, string>): boolean {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length &&
    leftKeys.every((key) => Object.hasOwn(right, key) && left[key] === right[key]);
}

/**
 * True only when the existing server definition is exactly what Honeycomb would write now.
 * Freebuff uses a strict schema, so extra fields or keychain references count as not configured.
 */
export function freebuffMcpEntryMatches(value: unknown, launch: McpLaunchSpec): boolean {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.some((key) => !["type", "command", "args", "env"].includes(key))) return false;
  if (value.type !== undefined && value.type !== "stdio") return false;
  if (value.command !== launch.command) return false;
  if (!Array.isArray(value.args) || value.args.length !== launch.args.length ||
      value.args.some((entry, index) => entry !== launch.args[index])) return false;
  if (!isPlainObject(value.env) || !sameStringMap(value.env, launch.env)) return false;
  return true;
}

export interface FreebuffMcpConfigInspection {
  configured: boolean;
  /** A problem with the existing file that stops Honeycomb from safely updating it. */
  invalid?: string;
}

function parseMcpDocument(existingText: string | undefined): { doc?: Record<string, unknown>; invalid?: string } {
  if (existingText === undefined || existingText.trim() === "") return { doc: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(existingText);
  } catch {
    return { invalid: "The existing MCP config is not valid JSON." };
  }
  if (!isPlainObject(parsed)) return { invalid: "The existing MCP config must be a JSON object." };
  if (parsed.mcpServers !== undefined && !isPlainObject(parsed.mcpServers)) {
    return { invalid: "The existing MCP config has an invalid mcpServers field." };
  }
  return { doc: parsed };
}

export function inspectFreebuffMcpConfig(
  existingText: string | undefined,
  launch: McpLaunchSpec,
): FreebuffMcpConfigInspection {
  const parsed = parseMcpDocument(existingText);
  if (parsed.invalid || !parsed.doc) return { configured: false, ...(parsed.invalid ? { invalid: parsed.invalid } : {}) };
  const servers = parsed.doc.mcpServers ?? {};
  return { configured: freebuffMcpEntryMatches((servers as Record<string, unknown>)[FREEBUFF_MCP_SERVER_NAME], launch) };
}

/**
 * Adds or replaces Honeycomb's entry in Freebuff's home config. Other servers and top-level keys
 * stay intact. An unreadable or malformed file is refused so Honeycomb never discards user data.
 */
export function mergeFreebuffMcpConfig(
  existingText: string | undefined,
  launch: McpLaunchSpec,
): { text: string; changed: boolean } {
  const parsed = parseMcpDocument(existingText);
  if (parsed.invalid || !parsed.doc) {
    throw new Error(`${parsed.invalid ?? "The existing MCP config cannot be read."} Honeycomb left it unchanged.`);
  }
  const doc = parsed.doc;
  const currentServers = doc.mcpServers;
  const servers = currentServers === undefined ? {} : { ...(currentServers as Record<string, unknown>) };
  if (freebuffMcpEntryMatches(servers[FREEBUFF_MCP_SERVER_NAME], launch)) {
    return { text: existingText ?? "", changed: false };
  }
  servers[FREEBUFF_MCP_SERVER_NAME] = freebuffMcpEntry(launch);
  return {
    text: `${JSON.stringify({ ...doc, mcpServers: servers }, null, 2)}\n`,
    changed: true,
  };
}

function parseImportedOff(existingText: string | undefined): { doc: Record<string, unknown>; servers: unknown[] } | undefined {
  if (existingText === undefined || existingText.trim() === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(existingText);
    return isPlainObject(parsed) && Array.isArray(parsed.servers)
      ? { doc: parsed, servers: parsed.servers }
      : undefined;
  } catch {
    return undefined;
  }
}

/** True when Freebuff's import-off list still hides the Honeycomb server from the CLI. */
export function freebuffImportedOff(existingText: string | undefined, name = FREEBUFF_MCP_SERVER_NAME): boolean {
  return Boolean(parseImportedOff(existingText)?.servers.includes(name));
}

/**
 * Explicit setup turns Honeycomb on for the CLI. Only the Honeycomb name is removed from the
 * import-off list; other imported servers stay off. Missing or malformed files are left alone.
 */
export function clearFreebuffImportedOff(
  existingText: string | undefined,
  name = FREEBUFF_MCP_SERVER_NAME,
): { text: string | undefined; changed: boolean } {
  const parsed = parseImportedOff(existingText);
  if (!parsed || !parsed.servers.includes(name)) return { text: existingText, changed: false };
  const servers = parsed.servers.filter((entry) => entry !== name);
  return {
    text: `${JSON.stringify({ ...parsed.doc, servers }, null, 2)}\n`,
    changed: true,
  };
}
