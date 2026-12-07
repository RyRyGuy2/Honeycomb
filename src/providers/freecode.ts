import type { ProviderAdapter } from "./types.js";

export const FREECODE_INTERACTIVE_ONLY = "Freecode currently supports interactive terminals only. Run freecode login, then freecode in your project folder. Automated Chat and Code runs are not supported by this CLI. Honeycomb can open it in an editing worktree for you to drive.";

export const freecode: ProviderAdapter = {
  id: "freecode",
  name: "Freecode",
  npmLaunchers: [["freecode-sh", "scripts", "terminal-npm", "bootstrap.mjs"]],
  override: "HONEYCOMB_FREECODE_PATH",
  authEnvironment: [],
  parseVersion(output) {
    return output.match(/(?:^|\s)v?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)(?=\s|$)/i)?.[1];
  },
  // The published CLI rejects `run` and non-TTY execution. Keep it out of
  // runnable connectors until Freecode provides a supported automation API.
  versionIssue() { return FREECODE_INTERACTIVE_ONLY; },
  command() { throw new Error(FREECODE_INTERACTIVE_ONLY); },
  decode() { return undefined; },
};
