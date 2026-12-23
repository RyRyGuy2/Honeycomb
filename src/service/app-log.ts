import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { inspect } from "node:util";
import { redactSecrets } from "../shared/secrets.js";

const MAX_LOG = 1024 * 1024;
const MAX_ENTRY = 8_000;

/** Error text without credentials or the user's account name. */
export function cleanLogText(text: string, home = homedir()) {
  let value = redactSecrets(text);
  for (const path of new Set([home, home.replaceAll("\\", "/"), home.replaceAll("\\", "\\\\")])) {
    if (path.length > 3) value = value.replaceAll(path, "~");
  }
  return value.length > MAX_ENTRY ? `${value.slice(0, MAX_ENTRY)}…` : value;
}

/** A local error log. It is never sent anywhere. Writes are synchronous so a crash is still recorded. */
export function createAppLog(filename: () => string) {
  return {
    error(...parts: unknown[]) {
      try {
        const file = filename();
        const text = parts.map((part) => typeof part === "string" ? part : inspect(part, { depth: 3 })).join(" ");
        mkdirSync(dirname(file), { recursive: true });
        if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) > MAX_LOG) renameSync(file, `${file}.1`);
        appendFileSync(file, `${new Date().toISOString()} ${cleanLogText(text)}\n`, { mode: 0o600 });
      } catch { /* A full disk must not turn one error into another. */ }
    },
    tail(characters = 6_000) {
      try { return readFileSync(filename(), "utf8").slice(-characters); } catch { return ""; }
    },
  };
}
