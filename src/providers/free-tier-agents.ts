import type { ProviderAdapter } from "./types.js";
import { asRecord } from "../shared/records.js";
import { freeAgentCatalog } from "../shared/free-agents.js";
import { opencode } from "./opencode.js";
import { homedir } from "node:os";
import { join } from "node:path";

const instructions = {
  chat: "Answer the question directly in text. Do not call tools.",
  review: "Read and search the project, then report findings. Do not edit files or run shell commands.",
  edit: "Work only in the dedicated Git worktree supplied as your working directory. Implement the task, run focused checks, and report changes and verification. Do not modify another checkout.",
};
const readTools = ["Read", "Grep", "Glob"];
const editTools = [...readTools, "Edit", "Write", "Bash"];
const deniedReads = ["Read(./.env)", "Read(./.env.*)", "Read(**/.env)", "Read(**/.env.*)"];
const parseVersion = (output: string) => output.match(/\b(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\b/)?.[1];
const promptFor = (prompt: string, mode: "chat" | "review" | "edit") => `${instructions[mode]}\n\n${prompt}`;
const diagnose = (name: string, command: string) => (stderr: string) =>
  /unauthenticated|authentication (?:failed|required)|not (?:logged|signed) in|login required/i.test(stderr)
    ? `${name} is not signed in. Run ${command} in a terminal to sign in, then refresh Connectors.` : undefined;

const permissions = (mode: "chat" | "review" | "edit") => ({
  "*": "deny", external_directory: "deny",
  ...(mode !== "chat" ? { read: { "*": "allow", ".env*": "deny", "*/.env*": "deny", "*.env": "deny" }, glob: "allow", grep: "allow" } : {}),
  ...(mode === "edit" ? { edit: "allow", write: "allow", patch: "allow", bash: "allow" } : {}),
});

export const kilo: ProviderAdapter = {
  id: "kilo", name: freeAgentCatalog.kilo.name, executableName: "kilo", override: "HONEYCOMB_KILO_PATH",
  npmLaunchers: [["@kilocode", "cli", "bin", "kilo"], ["@kilocode", "cli", "bin", "kilo.exe"]],
  authEnvironment: ["KILO_API_KEY", "KILOCODE_TOKEN", "KILO_ORG_ID"], secretEnvironment: ["KILO_API_KEY", "KILOCODE_TOKEN"],
  headless: true, jsonOutput: true, parseVersion, helpArgs: ["run", "--help"], requiredHelpFlags: ["--auto", "--format", "--model", "--agent"],
  command(prompt, model, _version, mode = "review") {
    const permission = permissions(mode);
    return {
      args: ["run", "--auto", "--format", "json", "--agent", "honeycomb-worker", ...(model ? ["--model", model] : [])],
      input: promptFor(prompt, mode),
      env: { KILO_CONFIG_CONTENT: JSON.stringify({ share: "disabled", permission,
        ...(model ? { small_model: model } : {}),
        agent: { "honeycomb-worker": { mode: "primary", prompt: instructions[mode], permission } } }),
        KILO_PERMISSION: JSON.stringify(permission) },
    };
  },
  decode: (event) => opencode.decode(event),
  diagnoseStderr: diagnose("Kilo Code", "kilo"),
};

export const codebuddy: ProviderAdapter = {
  id: "codebuddy", name: freeAgentCatalog.codebuddy.name, executableName: "codebuddy", override: "HONEYCOMB_CODEBUDDY_PATH",
  npmLaunchers: [["@tencent-ai", "codebuddy-code", "bin", "codebuddy"]],
  authEnvironment: ["CODEBUDDY_API_KEY", "CODEBUDDY_AUTH_TOKEN", "CODEBUDDY_CONFIG_DIR"],
  secretEnvironment: ["CODEBUDDY_API_KEY", "CODEBUDDY_AUTH_TOKEN"], probeEnvironment: { DISABLE_AUTOUPDATER: "1" },
  headless: true, jsonOutput: true, parseVersion,
  requiredHelpFlags: ["--print", "--output-format", "--tools", "--allowedTools", "--disallowedTools", "--permission-mode", "--strict-mcp-config", "--no-session-persistence"],
  command(prompt, model, _version, mode = "review") {
    const tools = mode === "chat" ? [] : mode === "edit" ? editTools : readTools;
    return {
      args: ["--print", "--verbose", "--output-format", "stream-json", "--tools", tools.join(","),
        "--permission-mode", "dontAsk", ...(tools.length ? ["--allowedTools", tools.join(",")] : []),
        "--disallowedTools", [...deniedReads, "WebFetch", "WebSearch", "Task", "Skill"].join(","),
        "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--no-session-persistence",
        ...(model ? ["--model", model] : [])],
      input: promptFor(prompt, mode),
    };
  },
  decode(event) {
    if (event.type !== "result") return;
    if (event.is_error === true || event.subtype && event.subtype !== "success") {
      return { failed: codebuddyFailure(event) };
    }
    const usage = asRecord(event.usage);
    return { completed: true, events: [{ type: "message", text: event.result },
      { type: "usage", inputTokens: usage?.input_tokens, outputTokens: usage?.output_tokens, cachedTokens: usage?.cache_read_input_tokens, costUsd: event.total_cost_usd }] };
  },
  diagnoseStderr: diagnose("CodeBuddy", "codebuddy"),
};

const CODEBUDDY_ERRORS: Record<string, string> = {
  auth: "CodeBuddy rejected the credentials. Check CODEBUDDY_API_KEY, or sign in again with codebuddy.",
  quota: "The CodeBuddy account is rate limited or out of credits. Wait for the quota to reset, or top up the account.",
  network: "CodeBuddy could not reach its service. Check the network and proxy settings, then retry.",
  model_service: "The CodeBuddy model service returned a server error. Try again shortly.",
};

function codebuddyFailure(event: Record<string, unknown>) {
  const result = typeof event.result === "string" ? event.result.trim() : "";
  if (result) return result;
  const info = Array.isArray(event.errors_info) ? event.errors_info.map((entry) => asRecord(entry)).filter(Boolean) : [];
  const category = info.map((entry) => typeof entry?.category === "string" ? entry.category : "").find((value) => CODEBUDDY_ERRORS[value]);
  if (category) return CODEBUDDY_ERRORS[category];
  const single = typeof event.error === "string" ? event.error.trim() : typeof event.message === "string" ? event.message.trim() : "";
  if (single) return single;
  const errors = Array.isArray(event.errors) ? event.errors.map((entry) => typeof entry === "string" ? entry.trim() : "").filter(Boolean) : [];
  if (errors.length) return errors.join(" " );
  const details = info.map((entry) => [entry?.message, entry?.details].filter((value): value is string => typeof value === "string" && Boolean(value.trim())).join(": ")).filter(Boolean);
  return details[0] || "CodeBuddy could not complete the task.";
}

export const kiro: ProviderAdapter = {
  id: "kiro", name: freeAgentCatalog.kiro.name, executableName: "kiro-cli", override: "HONEYCOMB_KIRO_PATH", npmLaunchers: [],
  // The Windows installer uses the user-local folder; an administrator install uses Program Files.
  installDirectories: process.platform === "win32"
    ? [join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "Kiro-Cli"),
      join(process.env.ProgramFiles || "C:\\Program Files", "Kiro-Cli")]
    : [],
  authEnvironment: ["KIRO_API_KEY"], secretEnvironment: ["KIRO_API_KEY"], headless: true, parseVersion,
  helpArgs: ["chat", "--help"], requiredHelpFlags: ["--no-interactive", "--trust-tools", "--output-format", "--model", "--v3"],
  versionIssue(version) {
    const [major = 0, minor = 0] = version.split(".").map(Number);
    if (major < 3 || major === 3 && minor < 3) return "Honeycomb requires Kiro CLI 3.3 or newer for V3 tool permissions.";
  },
  command(prompt, model, _version, mode = "review") {
    return { args: ["chat", "--v3", "--no-interactive", "--output-format", "text",
      "--trust-tools=" + (mode === "chat" ? "" : mode === "edit" ? "read,grep,glob,write,shell" : "read,grep,glob"),
      ...(model ? ["--model", model] : [])], input: promptFor(prompt, mode) };
  },
  decode() { return undefined; },
  diagnoseStderr: diagnose("Kiro", "kiro-cli login"),
};

export const junie: ProviderAdapter = {
  id: "junie", name: freeAgentCatalog.junie.name, executableName: "junie", override: "HONEYCOMB_JUNIE_PATH", npmLaunchers: [],
  // Use the saved JetBrains login for Lite; do not forward unrelated BYOK keys.
  authEnvironment: ["JUNIE_HOME", "JUNIE_DATA_DIR"], headless: true, parseVersion,
  requiredHelpFlags: ["--input-format", "--output-format", "--agent", "--agent-location", "--mcp-default-locations", "--config-default-locations", "--skip-update-check"],
  command(prompt, model, _version, mode = "review", effort) {
    const tools = mode === "chat" ? [] : mode === "edit" ? editTools : readTools;
    const profile = `---\nname: honeycomb-worker\ndescription: Honeycomb scoped worker\ntools: ${JSON.stringify(tools)}\npermissionMode: ${mode === "edit" ? "acceptEdits" : "dontAsk"}\n---\n${instructions[mode]}\n`;
    return {
      args: ["--input-format", "text", "--output-format", "text", "--skip-update-check",
        "--agent", "honeycomb-worker", "--agent-location", "{honeycombFiles}", "--agent-default-location", "false",
        "--config-default-locations", "false", "--mcp-default-locations", "false", "--skill-default-locations", "false", "--command-default-location", "false",
        ...(model ? ["--model", model] : []), ...(model && effort ? ["--effort", effort] : [])],
      input: promptFor(prompt, mode), files: { "honeycomb-worker.md": profile },
      env: { JUNIE_DATA: process.env.JUNIE_DATA_DIR || join(homedir(), ".local", "share", "junie") },
    };
  },
  decode() { return undefined; },
  diagnoseStderr: diagnose("Junie", "junie"),
};

export const cline: ProviderAdapter = {
  id: "cline", name: freeAgentCatalog.cline.name, executableName: "cline", override: "HONEYCOMB_CLINE_PATH",
  npmLaunchers: [["cline", "bin", "cline"]], authEnvironment: [], headless: true, editOnly: true, jsonOutput: true, parseVersion,
  requiredHelpFlags: ["--json", "--auto-approve", "--model"],
  command(prompt, model, _version, mode = "review", effort) {
    if (mode !== "edit") throw new Error("Cline is available for editing tasks only. Read-only and coordinator runs are not supported by this adapter.");
    // JSON mode needs the prompt as its argument; piped stdin alone is only context for Cline.
    return { args: ["--json", "--auto-approve", "true", ...(model ? ["--model", model] : []),
      ...(effort ? ["--thinking", effort] : []), promptFor(prompt, mode)], input: "" };
  },
  decode(event) {
    if (event.type !== "run_result") return;
    if (event.success === false || event.isError === true || event.error || event.status === "error") {
      return { failed: typeof event.error === "string" ? event.error : typeof event.text === "string" ? event.text : "Cline could not complete the task." };
    }
    return { completed: true, event: { type: "message", text: event.text } };
  },
  diagnoseStderr: diagnose("Cline", "cline auth"),
};

function requireEditing(name: string, mode: string) {
  if (mode !== "edit") throw new Error(`${name} supports editing workers only in Honeycomb. Choose another connector for Chat or read-only review.`);
}

export const darce: ProviderAdapter = {
  id: "darce", name: freeAgentCatalog.darce.name, executableName: "darce", override: "HONEYCOMB_DARCE_PATH",
  npmLaunchers: [["darce-cli", "dist", "cli.js"]], authEnvironment: ["DARCE_API_KEY"], secretEnvironment: ["DARCE_API_KEY"],
  headless: true, editOnly: true, parseVersion, requiredHelpFlags: ["--print", "--mode", "--model"],
  command(prompt, model, _version, mode = "review") {
    requireEditing("Darce", mode);
    return { args: ["--print", "--mode", "auto", ...(model ? ["--model", model] : [])], input: promptFor(prompt, mode) };
  },
  decode() { return undefined; },
  diagnoseStderr: diagnose("Darce", "darce login"),
};

export const devin: ProviderAdapter = {
  id: "devin", name: freeAgentCatalog.devin.name, executableName: "devin", override: "HONEYCOMB_DEVIN_PATH", npmLaunchers: [],
  installDirectories: process.platform === "win32" && process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, "devin", "cli", "bin")] : [],
  authEnvironment: ["WINDSURF_API_KEY"], secretEnvironment: ["WINDSURF_API_KEY"], headless: true, editOnly: true, parseVersion,
  requiredHelpFlags: ["--print", "--prompt-file", "--config", "--permission-mode", "--respect-workspace-trust", "--model"],
  command(prompt, model, _version, mode = "review") {
    requireEditing("Devin", mode);
    return { args: ["--print", "--prompt-file", "{honeycombFiles}/prompt.txt", "--config", "{honeycombFiles}/config.json",
      "--permission-mode", "smart", "--respect-workspace-trust", "false", ...(model ? ["--model", model] : [])], input: "",
      files: { "prompt.txt": promptFor(prompt, mode), "config.json": JSON.stringify({ subagents_enabled: false,
        permissions: { deny: ["mcp__*", "Fetch(*)", "Read(.env)", "Read(.env.*)", "Read(**/.env)", "Read(**/.env.*)"] },
        read_config_from: Object.fromEntries(["cursor", "windsurf", "claude", "copilot", "codex", "kiro", "opencode", "zed", "cloud"].map((id) => [id, false])),
      }) },
    };
  },
  decode() { return undefined; },
  diagnoseStderr: diagnose("Devin", "devin auth login"),
};

export const cursor: ProviderAdapter = {
  id: "cursor", name: freeAgentCatalog.cursor.name, executableName: "grok", override: "HONEYCOMB_CURSOR_PATH", npmLaunchers: [],
  installDirectories: [join(process.env.GROK_HOME || join(homedir(), ".grok"), "bin")],
  // Only saved account authentication: never silently switch to separately billed API access.
  authEnvironment: ["GROK_HOME"], headless: true, editOnly: true, acp: true, parseVersion,
  requiredHelpFlags: ["--always-approve", "--model", "--reasoning-effort", "--no-subagents", "--no-memory", "--disable-web-search"],
  helpIssue: "Install the current unified Grok Build CLI. Legacy cursor-agent --print/--force builds are not compatible with this connector.",
  command(prompt, model, _version, mode = "review", effort) {
    requireEditing("Cursor / Grok Build", mode);
    return { args: ["--always-approve", "--no-subagents", "--no-memory", "--disable-web-search",
      ...(model ? ["--model", model] : []), ...(effort ? ["--reasoning-effort", effort] : []), "agent", "stdio"],
      env: { GROK_DISABLE_AUTOUPDATER: "1" }, input: promptFor(prompt, mode) };
  },
  decode() { return undefined; },
  diagnoseStderr: diagnose("Cursor / Grok Build", "grok login"),
};

export const freeTierAgents: readonly ProviderAdapter[] = [kilo, kiro, codebuddy, junie, cline, darce, cursor, devin];
