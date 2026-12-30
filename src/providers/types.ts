import type { CliProviderId, RunUsage, ToolActivityState } from "../shared/contracts.js";

interface ProviderCommand {
  args: readonly string[];
  input: string;
  env?: NodeJS.ProcessEnv;
  /** Private, per-run config files. Arguments can reference their directory with {honeycombFiles}. */
  files?: Record<string, string>;
  /** For JS-only CLIs without stdin support: a Node preload adds stdin to argv in-process. */
  promptInArgvFromStdin?: boolean;
}

export type ProviderUsageEvent = { type: "usage" } & Partial<Record<keyof RunUsage, unknown>>;

export type ProviderEvent = ProviderUsageEvent
  | { type: "delta" | "message"; text: unknown }
  | { type: "tool_call" | "tool_result"; text: unknown; tool?: unknown; detail?: unknown; state?: ToolActivityState | unknown };

interface ProviderUpdate {
  completed?: boolean;
  failed?: string;
  diagnostic?: string;
  event?: ProviderEvent;
  /** Additional events, in order, for providers that report several items in one line. */
  events?: ProviderEvent[];
}

export interface ProviderAdapter {
  id: CliProviderId;
  name: string;
  executableName?: string;
  installDirectories?: readonly string[];
  npmLaunchers: ReadonlyArray<readonly string[]>;
  override: string;
  authEnvironment: readonly string[];
  /** Environment values that must never appear in displayed errors. */
  secretEnvironment?: readonly string[];
  probeEnvironment?: NodeJS.ProcessEnv;
  /** Flags that `--help` must list before the connector is usable. */
  requiredHelpFlags?: readonly string[];
  helpArgs?: readonly string[];
  headless?: boolean;
  editOnly?: boolean;
  jsonOutput?: boolean;
  /** ACP over JSON-RPC stdio, with saved-login authentication. */
  acp?: boolean;
  helpIssue?: string;
  parseVersion(output: string): string | undefined;
  versionIssue?(version: string): string | undefined;
  command(prompt: string, model?: string, version?: string, mode?: "review" | "edit" | "chat", effort?: string): ProviderCommand;
  decode(event: Record<string, unknown>): ProviderUpdate | undefined;
  diagnoseStderr?(stderr: string): string | undefined;
  diagnoseOutput?(stdout: string): string | undefined;
  /** Removes terminal chrome from a plain-text reply before Honeycomb shows it. */
  cleanOutput?(stdout: string): string;
}
