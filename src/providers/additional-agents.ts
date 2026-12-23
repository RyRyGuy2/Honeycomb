import { homedir } from "node:os";
import { join } from "node:path";
import { asRecord } from "../shared/records.js";
import type { ProviderAdapter } from "./types.js";

const parseVersion = (text: string) => text.match(/\b(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\b/)?.[1];
const instructions = {
  edit: "Work only in the supplied Honeycomb Git worktree. Implement the task, run permitted focused checks, and report changes and verification. If a command is denied, report it; do not work around permissions or modify another checkout.",
  review: "Read and search the project and report findings. Do not edit files or run commands.",
  chat: "Answer directly in text. Do not use tools or inspect project files.",
};
const scopedPrompt = (prompt: string, mode: keyof typeof instructions) => `${instructions[mode]}\n\n${prompt}`;
const localBin = join(homedir(), ".local", "bin");
function editingOnly(name: string, mode: string) {
  if (mode !== "edit") throw new Error(`${name} supports editing workers only in Honeycomb. Choose another connector for Chat or read-only review.`);
}
function savedEffortOnly(name: string, effort?: string) {
  if (effort) throw new Error(`${name} has no verified per-run thinking flag. Choose default thinking and configure effort in its CLI.`);
}
const diagnose = (name: string, login: string) => (stderr: string) =>
  /not (?:signed|logged) in|unauthenticated|authentication (?:failed|required)|login required|sign.in required/i.test(stderr)
    ? `${name} is not signed in. Run ${login} in a terminal, then refresh Connectors.` : undefined;

/** Uses the Vibe-specific account key, not a general Studio API entitlement. */
export const vibe: ProviderAdapter = {
  id: "vibe", name: "Mistral Vibe", executableName: "vibe", override: "HONEYCOMB_VIBE_PATH",
  installDirectories: [localBin], npmLaunchers: [], authEnvironment: ["MISTRAL_API_KEY", "VIBE_HOME"],
  secretEnvironment: ["MISTRAL_API_KEY"], headless: true, editOnly: true, parseVersion,
  requiredHelpFlags: ["--prompt", "--output", "--approval-policy", "--model", "--thinking"],
  command(prompt, model, _version, mode = "review", effort) {
    editingOnly("Mistral Vibe", mode);
    return { args: ["-p", "--output", "text", "--approval-policy", "accept-edits",
      ...(model ? ["--model", model] : []), ...(effort ? ["--thinking", effort] : [])], input: scopedPrompt(prompt, mode) };
  },
  decode() { return undefined; },
  diagnoseStderr: diagnose("Mistral Vibe", "vibe --setup"),
};

export const omi: ProviderAdapter = {
  id: "omi", name: "Omi CLI", executableName: "omi", override: "HONEYCOMB_OMI_PATH",
  npmLaunchers: [["@builditomi", "cli", "bin", "omi.js"]], authEnvironment: ["OMI_TOKEN"], secretEnvironment: ["OMI_TOKEN"],
  headless: true, editOnly: true, jsonOutput: true, parseVersion,
  requiredHelpFlags: ["-p", "--auto-edit", "--output-format", "--model"],
  command(prompt, model, _version, mode = "review", effort) {
    editingOnly("Omi", mode);
    savedEffortOnly("Omi", effort);
    // -p is the one-shot flag and the task is the final positional argument.
    return { args: ["-p", "--auto-edit", "--output-format", "json", ...(model ? ["--model", model] : []),
      scopedPrompt(prompt, mode)], input: "" };
  },
  decode(event) {
    if (event.ok === false || typeof event.error === "string") return { failed: typeof event.error === "string" ? event.error : "Omi could not complete the task." };
    if (typeof event.result !== "string") return;
    // Omi reports combined tokens; do not mislabel them as input or output tokens.
    return { completed: true, event: { type: "message", text: event.result } };
  },
  diagnoseStderr: diagnose("Omi", "omi login"),
};

const ALYSIS_ANSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;

/** Keeps only the final answer after Alysis's one-shot status block and rule line. */
export function cleanAlysisOutput(output: string) {
  const text = output.replace(ALYSIS_ANSI, "").replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  let start = -1;
  for (let index = lines.length - 1; index >= 0; index--) {
    if (/^\s*[─━]{10,}(?:\s.*)?$/.test(lines[index] ?? "")) { start = index + 1; break; }
  }
  const answer = (start >= 0 ? lines.slice(start) : lines).join("\n").trim();
  return answer || text.trim();
}

export const alysis: ProviderAdapter = {
  id: "alysis", name: "Alysis Code", executableName: "alysis", override: "HONEYCOMB_ALYSIS_PATH",
  installDirectories: [localBin], npmLaunchers: [], authEnvironment: [], headless: true, editOnly: true, parseVersion,
  // Rich truncates long options at narrow widths, hiding the managed-host flag from detection.
  probeEnvironment: { COLUMNS: "240", PYTHONUTF8: "1" },
  helpArgs: ["run", "--help"], requiredHelpFlags: ["--instruction-stdin", "--mode", "--model", "--no-stream"],
  helpIssue: "Update Alysis Code to a version that supports run --instruction-stdin for managed hosts.",
  command(prompt, model, _version, mode = "review", effort) {
    editingOnly("Alysis Code", mode);
    savedEffortOnly("Alysis Code", effort);
    return { args: ["run", "--instruction-stdin", "--mode", "auto", "--no-stream", ...(model ? ["--model", model] : [])],
      input: scopedPrompt(prompt, mode), env: { PYTHONUTF8: "1" } };
  },
  decode() { return undefined; },
  cleanOutput: cleanAlysisOutput,
  diagnoseStderr: diagnose("Alysis Code", "alysis login"),
};

export const clixad: ProviderAdapter = {
  id: "clixad", name: "Clixad", executableName: "clixad", override: "HONEYCOMB_CLIXAD_PATH",
  npmLaunchers: [["clixad", "dist", "clixad.mjs"]], authEnvironment: [], headless: true, parseVersion,
  requiredHelpFlags: ["-p", "ask"],
  command(prompt, model, _version, mode = "review", effort) {
    if (mode === "edit") throw new Error("Clixad headless runs are read-only. Choose another connector for editing.");
    if (model || effort) throw new Error("Clixad uses its saved model and thinking settings. Choose the default model here; run clixad model <id> to select it in the CLI.");
    return { args: [mode === "chat" ? "ask" : "-p"], input: scopedPrompt(prompt, mode), promptInArgvFromStdin: true };
  },
  decode() { return undefined; },
  // Some Clixad auth failures are printed to stdout with exit code zero.
  diagnoseOutput(stdout) {
    if (/^\s*Not logged in\. Run [`']?clixad login/m.test(stdout)) return "Clixad is not signed in. Run clixad login, then refresh Connectors.";
    return undefined;
  },
  diagnoseStderr: diagnose("Clixad", "clixad login"),
};

function hermesFailure(event: Record<string, unknown>) {
  if (typeof event.error === "string" && event.error.trim()) return event.error.trim();
  const error = asRecord(event.error);
  if (typeof error?.message === "string" && error.message.trim()) return error.message.trim();
  if (typeof error?.details === "string" && error.details.trim()) return error.details.trim();
  return "";
}

export const hermes: ProviderAdapter = {
  id: "hermes", name: "Hermes Agent", executableName: "hermes", override: "HONEYCOMB_HERMES_PATH",
  installDirectories: [localBin, ...(process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, "hermes", "bin")] : [])],
  npmLaunchers: [], authEnvironment: ["HERMES_HOME"], headless: true, editOnly: true, jsonOutput: true, parseVersion,
  helpArgs: ["chat", "--help"], requiredHelpFlags: ["--query-file", "--oneshot", "--toolsets", "--model", "--format"],
  helpIssue: "Update Hermes Agent to a version that supports chat --query-file, --oneshot and --format stream-json.",
  command(prompt, model, _version, mode = "review", effort) {
    editingOnly("Hermes Agent", mode);
    savedEffortOnly("Hermes Agent", effort);
    return { args: ["chat", "--query-file", "-", "--oneshot", "--format", "stream-json", "--toolsets", "file,terminal",
      ...(model ? ["--model", model] : [])], input: scopedPrompt(prompt, mode) };
  },
  decode(event) {
    if (event.type === "text" && typeof event.text === "string" && event.text) {
      return { event: { type: "delta", text: event.text } };
    }
    if (event.type === "tool_use" && typeof event.name === "string") {
      return { event: { type: "tool_call", text: `Hermes ${event.name}` } };
    }
    if (event.type === "tool_result" && typeof event.name === "string") {
      const output = typeof event.output === "string" && event.output.trim() ? `\n${event.output.slice(0, 500)}` : "";
      return { event: { type: "tool_result", text: `Hermes ${event.name} ${event.is_error === true ? "failed" : "finished"}.${output}` } };
    }
    if (event.type !== "result") return undefined;
    const failure = hermesFailure(event);
    if (failure) return { failed: failure };
    const code = typeof event.exit_code === "number" ? event.exit_code : 0;
    const text = typeof event.text === "string" ? event.text : "";
    if (code !== 0) return { failed: text.trim() || `Hermes stopped with exit code ${code}.` };
    const tokens = asRecord(event.tokens);
    return {
      completed: true,
      events: [
        { type: "message", text },
        { type: "usage", inputTokens: tokens?.input, outputTokens: tokens?.output, cachedTokens: tokens?.cache_read },
      ],
    };
  },
  diagnoseStderr: diagnose("Hermes Agent", "hermes setup"),
};

// A Nous route uses the same installed Hermes CLI and OAuth account, with user
// config disabled for the run so a configured fallback cannot silently change providers.
export const nous: ProviderAdapter = {
  ...hermes, id: "nous", name: "Nous Portal via Hermes",
  requiredHelpFlags: [...hermes.requiredHelpFlags!, "--provider", "--ignore-user-config"],
  command(prompt, model, _version, mode = "review", effort) {
    editingOnly("Nous Portal via Hermes", mode);
    savedEffortOnly("Nous Portal via Hermes", effort);
    return { args: ["chat", "--query-file", "-", "--oneshot", "--format", "stream-json", "--ignore-user-config",
      "--provider", "nous", "--toolsets", "file,terminal", "--model", model || "nvidia/nemotron-3-ultra:free"],
      input: scopedPrompt(prompt, mode) };
  },
  diagnoseStderr: diagnose("Nous Portal", "hermes setup --portal"),
};

export const additionalAgents: readonly ProviderAdapter[] = [vibe, omi, alysis, clixad, hermes, nous];
