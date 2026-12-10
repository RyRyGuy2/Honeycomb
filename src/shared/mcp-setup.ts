/** The launch data the desktop writes into an MCP host configuration. */
export interface McpLaunchSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface McpSetupStatus {
  dataDir: string;
  entry: string;
  runtimeRunning: boolean;
  codex: {
    found: boolean;
    configured: boolean;
    detail?: string;
  };
  /** A complete `codex mcp add` command, for copying when the button cannot run. */
  setupCommand: string;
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
