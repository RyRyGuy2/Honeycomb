import type { IPty } from "node-pty";
import type { FreebuffTerminalEvent } from "../shared/contracts.js";
import { randomUUID } from "node:crypto";
import { readSavedFreebuffExchange } from "./freebuff.js";

export function normalizeFreebuffInput(text: string) {
  return text.replaceAll("\x1b[200~", "").replaceAll("\x1b[201~", "").replace(/\r\n?/g, "\n").trim();
}

export function isFreshFreebuffReply(prompt: string, baseline: { historyId?: string } | undefined, exchange: { prompt?: string; historyId?: string } | undefined) {
  return Boolean(exchange?.historyId && exchange.historyId !== baseline?.historyId && normalizeFreebuffInput(exchange.prompt ?? "") === normalizeFreebuffInput(prompt));
}

export function createModelSubmissionDetector() {
  let line = "";
  let valid = true;
  let submitted = false;
  return (value: string, enter: boolean) => {
    if (submitted) return false;
    const input = value.replaceAll("\x1b[200~", "").replaceAll("\x1b[201~", "");
    if (enter && input === "\r" && valid && line.trim() === "/model") {
      submitted = true;
      return true;
    }
    for (const char of input) {
      if (char === "\r" || char === "\n" || char === "\u0003" || char === "\u0015") {
        valid = true;
        line = "";
      } else if (char === "\x7f" || char === "\b") {
        line = line.slice(0, -1);
      } else if (char < " " || line.length >= 32) {
        valid = false;
      } else if (valid) {
        line += char;
      }
    }
    return false;
  };
}

export function createFreebuffSessions(options: {
  copy: (text: string) => void;
  send: (event: FreebuffTerminalEvent) => void;
}, dependencies?: {
  spawn: typeof import("node-pty").spawn;
  readHistory: (cwd: string) => ReturnType<typeof readSavedFreebuffExchange>;
}) {
  const readHistory = dependencies?.readHistory ?? ((cwd: string) => readSavedFreebuffExchange(cwd, undefined, true));
  const terminals = new Map<string, { runId: string; pty: IPty; directoryKey: string; isPending: () => boolean; input: (text: string, enter: boolean) => void; stopPolling: () => void }>();
  const opening = new Set<string>();
  const activeDirectories = new Map<string, number>();
  const ambiguousDirectories = new Set<string>();

  function close(id: unknown) {
    if (typeof id !== "string") return;
    const session = terminals.get(id);
    if (!session) return;
    terminals.delete(id);
    session.stopPolling();
    try { session.pty.kill(); } catch { /* The CLI can exit while the panel closes. */ }
    options.send({ id, state: "closed" });
  }

  return {
    async open(runId: string, target: [string, ...string[]], cwd: string, prompt: string, isPending: () => boolean, onExit: () => void, onReply?: (reply: string) => Promise<void>) {
      if (opening.has(runId) || [...terminals.values()].some((session) => session.runId === runId && session.isPending())) {
        throw new Error("This Freebuff handoff already has an open terminal.");
      }
      opening.add(runId);
      try {
        const directoryKey = process.platform === "win32" ? cwd.toLowerCase() : cwd;
        const baseline = await readHistory(cwd);
        const spawn = dependencies?.spawn ?? (await import("node-pty")).spawn;
        if (!isPending()) throw new Error("This Freebuff handoff is no longer pending.");
        const id = randomUUID();
        const [file, ...args] = target;
        options.copy("/model");
        const pty = spawn(file, args, { name: "xterm-256color", cwd, cols: 90, rows: 24, useConptyDll: true });
        const count = activeDirectories.get(directoryKey) ?? 0;
        if (count) ambiguousDirectories.add(directoryKey);
        activeDirectories.set(directoryKey, count + 1);
        const submitted = createModelSubmissionDetector();
        let checking = false;
        let delivered = false;
        const timer = setInterval(() => {
          if (ambiguousDirectories.has(directoryKey) || checking || delivered || !isPending() || !onReply) return;
          checking = true;
          void readHistory(cwd).then(async (exchange) => {
            if (!exchange || !isPending() || !terminals.has(id) || delivered ||
                !isFreshFreebuffReply(prompt, baseline, exchange) || ambiguousDirectories.has(directoryKey)) return;
            delivered = true;
            try { await onReply(exchange.reply); options.send({ id, state: "reply" }); }
            catch (error) { delivered = false; console.error("Could not submit saved Freebuff reply", error); }
          }).finally(() => { checking = false; });
        }, 2_000);
        timer.unref();
        let stopped = false;
        const stopPolling = () => {
          if (stopped) return;
          stopped = true;
          clearInterval(timer);
          const remaining = (activeDirectories.get(directoryKey) ?? 1) - 1;
          if (remaining) activeDirectories.set(directoryKey, remaining);
          else { activeDirectories.delete(directoryKey); ambiguousDirectories.delete(directoryKey); }
        };
        const input = (data: string, enter: boolean) => {
          pty.write(data);
          if (!submitted(data, enter)) return;
          try {
            options.copy(prompt);
            options.send({ id, state: "copied" });
          } catch {
            options.send({ id, state: "clipboard-error" });
          }
        };
        terminals.set(id, { runId, pty, directoryKey, isPending, input, stopPolling });
        if (ambiguousDirectories.has(directoryKey)) {
          for (const [otherId, other] of terminals) if (other.directoryKey === directoryKey) options.send({ id: otherId, state: "history-unavailable" });
        }
        pty.onData((data) => { if (terminals.has(id)) options.send({ id, data }); });
        pty.onExit(() => {
          stopPolling();
          onExit();
          if (terminals.delete(id)) options.send({ id, state: "closed" });
        });
        return id;
      } finally {
        opening.delete(runId);
      }
    },
    input(id: unknown, data: unknown, enter: unknown) {
      const session = typeof id === "string" ? terminals.get(id) : undefined;
      if (!session) return;
      if (typeof data !== "string" || data.length > 32_000) throw new Error("Freebuff terminal input is too large.");
      session.input(data, enter === true);
    },
    resize(id: unknown, cols: unknown, rows: unknown) {
      const session = typeof id === "string" ? terminals.get(id) : undefined;
      if (!session) return;
      if (!Number.isInteger(cols) || !Number.isInteger(rows) || (cols as number) < 20 || (cols as number) > 240 || (rows as number) < 5 || (rows as number) > 100) throw new Error("Invalid terminal size.");
      session.pty.resize(cols as number, rows as number);
    },
    closeFromUser(id: unknown) {
      const session = typeof id === "string" ? terminals.get(id) : undefined;
      if (session?.isPending()) throw new Error("This Freebuff handoff is still active. Keep it visible while it runs. You can minimize Honeycomb.");
      close(id);
    },
    close,
    closeRun(runId: unknown) {
      for (const [id, session] of terminals) if (session.runId === runId) close(id);
    },
    closeAll() {
      for (const id of terminals.keys()) close(id);
    },
  };
}
