import { freecode } from "../providers/freecode.js";
import { resolveExecutable } from "../providers/index.js";
import { findWindowsTerminal } from "./freebuff.js";

/**
 * Freecode has no headless mode, so Honeycomb only opens its interactive terminal UI in a worktree.
 * The user pastes and sends the prompt themselves; nothing is typed into the session for them.
 */
export async function findFreecodeTerminal() {
  if (process.platform !== "win32") throw new Error("Freecode handoff currently requires Windows Terminal.");
  const executable = await resolveExecutable(freecode);
  if (!executable) throw new Error("Install Freecode with npm install -g freecode-sh, then restart Honeycomb.");
  const command: [string, ...string[]] = [executable.file, ...executable.args];
  return { terminal: await findWindowsTerminal(), command };
}
