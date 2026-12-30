import { homedir } from "node:os";
import { join } from "node:path";
import { asRecord } from "../shared/records.js";
import type { ProviderAdapter } from "./types.js";

function firstText(...values: unknown[]): string | undefined {
  const value = values.find((item): item is string => typeof item === "string" && Boolean(item.trim()));
  return value ? value.trim().slice(0, 500) : undefined;
}

/** Reports an actual tool error from the fields the CLI may include in tool_info or on the step. */
function antigravityToolError(step: Record<string, unknown>, info: Record<string, unknown> | undefined): string | undefined {
  for (const key of ["error", "error_message", "errorMessage"] as const) {
    const value = info?.[key] ?? step[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (value === true) return "The tool reported an error.";
  }
  if (info?.is_error === true || step.is_error === true) return "The tool reported an error.";
  if (info?.success === false || step.success === false) return "The tool reported a failure.";
  for (const value of [info?.status, step.status, info?.outcome]) {
    if (typeof value === "string" && /^(?:FAILED|FAILURE|ERROR|CANCELLED|CANCELED)$/i.test(value.trim())) {
      return `The tool reported ${value.trim().toLowerCase()}.`;
    }
  }
  for (const value of [info?.exit_code, info?.exitCode, step.exit_code]) {
    if (typeof value === "number" && value !== 0) return `The tool exited with code ${value}.`;
  }
  return undefined;
}

export const antigravity: ProviderAdapter = {
  id: "antigravity",
  name: "Google Antigravity CLI",
  executableName: "agy",
  installDirectories: [process.platform === "win32"
    ? join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "agy", "bin")
    : join(homedir(), ".local", "bin")],
  npmLaunchers: [],
  override: "HONEYCOMB_ANTIGRAVITY_PATH",
  authEnvironment: [],
  probeEnvironment: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
  requiredHelpFlags: ["--input-format", "--output-format", "--mode", "--sandbox"],
  parseVersion(output) {
    return output.match(/(?:^|\b)v?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)(?=\s|$)/i)?.[1];
  },
  command(prompt, model, _version, mode, effort) {
    const content = mode === "chat"
      ? "Answer directly as a text conversation without calling tools.\n\n" + prompt
      : "Review the project using read-only tools and report your findings.\n\n" + prompt;
    return {
      args: ["--input-format", "stream-json", "--output-format", "stream-json", "--mode", "plan", "--sandbox",
        ...(model ? ["--model=" + model] : []), ...(effort ? ["--effort=" + effort] : [])],
      input: JSON.stringify({ event: "user", message: { content } }) + "\n",
    };
  },
  decode(line) {
    const step = asRecord(line.step_update);
    if (line.event === "step_update" && step?.step_type === "agent_response" && typeof step.text_delta === "string") {
      return { event: { type: "delta", text: step.text_delta } };
    }
    if (line.event === "step_update" && step?.step_type === "tool" && typeof step.tool_name === "string") {
      const info = asRecord(step.tool_info);
      const detail = firstText(info?.command, info?.file_path, info?.path, step.command);
      if (step.state === "ACTIVE") {
        return { event: { type: "tool_call", text: step.tool_name, tool: step.tool_name, state: "started", ...(detail ? { detail } : {}) } };
      }
      if (step.state === "DONE") {
        const error = antigravityToolError(step, info);
        if (error) {
          return { event: {
            type: "tool_result", text: step.tool_name + " failed.", tool: step.tool_name, state: "failed",
            detail: firstText(error, detail) ?? error,
          } };
        }
        return { event: { type: "tool_result", text: step.tool_name + " finished.", tool: step.tool_name, state: "completed", ...(detail ? { detail } : {}) } };
      }
    }
    if (line.event !== "result") return;
    const result = asRecord(line.result);
    if (result?.status !== "SUCCESS") {
      return { failed: typeof result?.error === "string" ? result.error : "Antigravity did not complete the turn." };
    }
    const usage = asRecord(result.usage);
    return {
      completed: true,
      events: [
        { type: "message", text: result.response },
        { type: "usage", inputTokens: usage?.input_tokens, outputTokens: usage?.output_tokens, cachedTokens: usage?.cache_read_tokens },
      ],
    };
  },
  diagnoseStderr(stderr) {
    if (/authentication required|not (?:logged|signed) in|failed to authenticate/i.test(stderr)) {
      return "Run agy in a terminal and sign in to Google Antigravity, then try again.";
    }
  },
};
