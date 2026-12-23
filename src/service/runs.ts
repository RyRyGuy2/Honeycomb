import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isMissingClaudeSession, parseClaudeSessionId, streamClaude } from "../providers/claude.js";
import { parseCodexModel } from "../providers/codex.js";
import type { ChatMessage } from "../providers/http-chat.js";
import { checkProvider, providerEnvironment, providers } from "../providers/index.js";
import { parseEffort, streamCodexChat, streamCodexEdit, streamHeadlessCli, streamOpenCodeChat, streamOpenCodeEdit, streamProvider } from "../providers/stream.js";
import type { StreamEvent } from "../providers/stream.js";
import type { ProviderAdapter, ProviderUsageEvent } from "../providers/types.js";
import { isConcurrencyLimit } from "../shared/agent-runs.js";
import type {
  CliProviderId, FinishedRunStatus, FreebuffContext, ProjectFolder, Run, RunCapacity, RunEventData, RunUsage, WorktreeState,
} from "../shared/contracts.js";
import { compareTurns, conversationContext, conversationId, followUpPrompt, runMode } from "../shared/conversations.js";
import { isCliProvider, supportsWorktreeEditing } from "../shared/editing.js";
import { asRecord } from "../shared/records.js";
import { redactSecrets } from "../shared/secrets.js";
import { MAX_PLAN_PROMPT } from "./workflow-planner.js";
import { samePath } from "./worktree.js";
import type { WorktreeManager } from "./worktree.js";

const MAX_PROMPT_LENGTH = 8_000;
const MAX_MESSAGE_LENGTH = 16_000;
const TIMEOUT_MS = 5 * 60_000;
const MIN_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 30 * 60_000;
const USAGE_KEYS = ["inputTokens", "outputTokens", "cachedTokens", "costUsd"] as const;

interface ActiveRun {
  run: Run;
  controller: AbortController;
  parallelCodeSafe: boolean;
  done?: Promise<void>;
  releaseWorktree?: () => void;
}

interface PendingRun {
  folder: ProjectFolder | undefined;
  request: unknown;
  attachedFreebuff?: FreebuffContext;
  resolve: (runId: string) => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  cancel?: () => void;
}

function displayText(value: unknown, limit: number) {
  if (typeof value !== "string") return "";
  const text = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim();
  return text.length > limit ? `${text.slice(0, limit)}\n…` : text;
}

function usageFrom(event: ProviderUsageEvent): RunUsage {
  const usage: RunUsage = {};
  for (const key of USAGE_KEYS) {
    const value = event[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) usage[key] = value;
  }
  return usage;
}

function parseTimeout(value: unknown) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < MIN_TIMEOUT_MS || value > MAX_TIMEOUT_MS) {
    throw new Error("A step time limit must be between 30 seconds and 30 minutes.");
  }
  return value;
}

function failureText(value: unknown, env: NodeJS.ProcessEnv, secrets: readonly string[] = []) {
  if (typeof value !== "string") return "";
  let text = value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  for (const key of ["CODEX_API_KEY", "OPENAI_API_KEY", ...secrets]) {
    const secret = env[key];
    if (secret) text = text.replaceAll(secret, "[redacted]");
  }
  return displayText(redactSecrets(text), 1_000);
}

export function createRunService(
  publish: (run: Run) => void,
  optionsForProvider: (provider: CliProviderId) => { executable?: string; model?: string } = () => ({}),
  worktrees?: WorktreeManager,
  chatOnly?: (id: unknown, model: unknown) => {
    id: Run["providerId"]; name: string;
    stream(run: Run, messages: ChatMessage[], signal: AbortSignal, receive: (event: StreamEvent) => void, update: () => void): Promise<void>;
  } | undefined,
  /**
   * Internal test and scheduler limit. The app keeps its single-run default; `parallelRuns`
   * reads the owner's run limit from Settings and is shared by every caller.
   */
  options: {
    maxActiveRuns?: number; maxRunsPerProvider?: number; parallelCode?: boolean; parallelRuns?: () => number;
    /** Read-only Code runs may overlap. Only a caller that schedules them itself, such as the runtime, sets this. */
    parallelReads?: boolean;
    /** A connector removed from Honeycomb cannot start new runs, including saved workflow and graph steps. */
    isProviderAvailable?: (id: CliProviderId) => boolean;
  } = {},
) {
  const history: Run[] = [];
  const waiters = new Map<string, Array<(run: Run) => void>>();
  const active = new Map<string, ActiveRun>();
  const maxActiveRuns = options.maxActiveRuns ?? 1;
  if (!Number.isSafeInteger(maxActiveRuns) || maxActiveRuns < 1) throw new Error("Invalid active run limit.");
  const maxRunsPerProvider = options.maxRunsPerProvider ?? maxActiveRuns;
  if (!Number.isSafeInteger(maxRunsPerProvider) || maxRunsPerProvider < 1) throw new Error("Invalid provider run limit.");
  const queue: PendingRun[] = [];
  let dispatching = false;
  let closing = false;

  /** The owner's limit counts only when it is a positive safe integer; anything else keeps one turn. */
  function parallelLimit() {
    const configured = options.parallelRuns?.() ?? 1;
    return isConcurrencyLimit(configured) ? configured : 1;
  }

  /** Every caller shares the owner's limit: ordinary chats, graph agents and workflow steps alike. */
  function limitFor() {
    return Math.max(maxActiveRuns, parallelLimit());
  }

  /** An explicit per-connector limit is a provider restriction, so the owner's limit never raises it. */
  function providerLimitFor() {
    return options.maxRunsPerProvider !== undefined ? maxRunsPerProvider : limitFor();
  }

  /**
   * Code runs share the scheduler only when the app allows parallel Code, and only when each
   * one writes in its own worktree: an editing run creates one, and a workflow step brings a lease.
   * A plain read of the project checkout stays exclusive unless the caller schedules read-only
   * work itself, as the background runtime does.
   */
  function canShareActiveRuns(payload: Record<string, unknown> | undefined) {
    if (!active.size) return true;
    if ((payload?.mode ?? "code") === "code") {
      if (options.parallelCode !== true) return false;
      if (payload?.edit !== true && typeof payload?.worktreeId !== "string" && options.parallelReads !== true) return false;
    }
    return ![...active.values()].some((activity) => !activity.parallelCodeSafe);
  }

  function available(request: unknown) {
    const payload = asRecord(request);
    if (active.size >= limitFor()) return false;
    if ([...active.values()].filter(({ run }) => run.providerId === payload?.providerId).length >= providerLimitFor()) return false;
    if (typeof payload?.conversationId === "string" && [...active.values()].some(({ run }) => conversationId(run) === payload.conversationId)) return false;
    if (!canShareActiveRuns(payload)) return false;
    if (typeof payload?.worktreeId === "string" && [...active.values()].some(({ run }) =>
      run.worktree?.id === payload.worktreeId && (run.edit || payload.edit === true))) return false;
    if (typeof payload?.worktreeId === "string" && worktrees) {
      const record = worktrees.find(payload.worktreeId);
      if (record && record.state !== "applied" && record.state !== "discarded" &&
          !worktrees.canAcquireRun(record.id, payload.edit === true ? "write" : "read")) return false;
    }
    return true;
  }

  function drain() {
    if (closing || dispatching) return;
    dispatching = true;
    try {
      // Strict FIFO ensures a blocked request cannot be indefinitely bypassed.
      while (queue.length && available(queue[0]!.request)) {
        const next = queue.shift()!;
        if (next.cancel) next.signal?.removeEventListener("abort", next.cancel);
        try {
          next.resolve(service.start(next.folder, next.request, next.attachedFreebuff));
        } catch (error) {
          next.reject(error instanceof Error ? error : new Error(String(error)));
        }
      }
    } finally {
      dispatching = false;
    }
  }
  const stopWatchingWorktrees = worktrees?.onAvailabilityChange(drain);

  function conversation(id: string) {
    return history.filter((run) => conversationId(run) === id).sort(compareTurns);
  }

  function append(run: Run, event: RunEventData) {
    run.events.push({ ...event, runId: run.id, sequence: ++run.revision, at: new Date().toISOString() });
    publish(run);
  }

  function finish(run: Run, status: FinishedRunStatus, text: string) {
    active.get(run.id)?.releaseWorktree?.();
    active.delete(run.id);
    run.status = status;
    run.finishedAt = new Date().toISOString();
    append(run, { type: "finished", status, text });
    const pending = waiters.get(run.id);
    if (pending) {
      waiters.delete(run.id);
      for (const resolve of pending) resolve(run);
    }
    drain();
  }

  async function execute(run: Run, provider: ProviderAdapter | undefined, prompt: string, signal: AbortSignal, effort?: string, chatModel?: string,
    saved?: { keep: boolean; previous?: Run["session"]; prompt: string },
    direct?: (receive: (event: StreamEvent) => void, update: () => void) => Promise<void>) {
    const env = providerEnvironment(provider);
    let worktreePath: string | undefined;
    const codexChat = run.mode === "chat" && provider?.id === "codex";
    if (codexChat) {
      delete env.CODEX_API_KEY;
      delete env.OPENAI_API_KEY;
    }
    let providerNotice: string | undefined;
    const replies = new Map<string, Extract<Run["events"][number], { type: "message" }>>();
    let pendingUpdate: ReturnType<typeof setTimeout> | undefined;
    let isolatedDirectory: string | undefined;

    async function prepareWorktree() {
      if (!run.edit && !run.worktree) return;
      if (!worktrees) throw new Error("Editing in a worktree is not available in this build.");
      const project = run.folder?.path;
      if (!project) throw new Error("Choose a project folder first.");
      const existing = run.worktree;
      if (existing) {
        if (!(await worktrees.exists(existing))) {
          throw new Error("The worktree for this run is no longer available. Start a new run to create another.");
        }
        worktreePath = existing.path;
        const label = run.edit ? "Editing" : "Working";
        append(run, { type: "notice", text: `${label} in ${existing.branch} from ${existing.baseCommit.slice(0, 10)}.` });
        return;
      }
      if (!run.edit) return;
      append(run, { type: "notice", text: "Creating an editing branch and Git worktree…" });
      const created = await worktrees.create(project);
      const activity = active.get(run.id);
      if (!activity) throw new Error("The run is no longer active.");
      activity.releaseWorktree = worktrees.acquireRun(created.id, "write");
      run.worktree = { ...created };
      worktreePath = created.path;
      append(run, {
        type: "notice",
        text: `Created ${created.branch} from ${created.baseCommit.slice(0, 10)}.\nWorktree: ${created.path}`,
      });
    }

    async function attachDiff() {
      const worktree = run.worktree;
      if (!worktree || !worktreePath || !worktrees) return;
      try {
        const diff = await worktrees.diff(worktree);
        run.diff = diff;
        const count = diff.files.length;
        append(run, {
          type: "notice",
          text: count ? `Review ${count} changed ${count === 1 ? "file" : "files"} in ${worktree.branch}.`
            : "No file changes were recorded in the worktree.",
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        append(run, { type: "error", text: failureText(message, env) || "Honeycomb could not read the worktree changes." });
      }
    }

    function receive(event: StreamEvent) {
        if (signal.aborted) return;
        if (event.type === "usage") {
          const usage = usageFrom(event);
          if (Object.keys(usage).length) {
            Object.assign(run.usage, usage);
            append(run, { type: "usage", ...usage });
          }
        } else if (event.type === "test_result") {
          const text = displayText(event.text, MAX_MESSAGE_LENGTH);
          if (text) append(run, { type: "test_result", text, passed: event.passed });
        } else if ("id" in event) {
          const existing = replies.get(event.id);
          const text = event.text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
          if (!text) return;
          const value = (event.type === "delta" ? (existing?.text ?? "") + text : text).slice(0, 1_000_000);
          if (existing) {
            if (existing.text === value) return;
            existing.text = value;
            existing.updatedAt = new Date().toISOString();
            run.revision++;
          } else {
            const message: Extract<Run["events"][number], { type: "message" }> = {
              type: "message" as const, text: value, runId: run.id, sequence: ++run.revision, at: new Date().toISOString(),
            };
            replies.set(event.id, message);
            run.events.push(message);
          }
          pendingUpdate ??= setTimeout(() => {
            pendingUpdate = undefined;
            publish(run);
          }, 40);
        } else {
          const text = displayText(event.text, MAX_MESSAGE_LENGTH);
          if (text) append(run, { type: event.type, text });
        }
    }
    try {
      if (direct) {
        await direct(receive, () => {
          run.revision++;
          publish(run);
        });
        if (signal.aborted) return { status: "cancelled" as const, text: "Run stopped." };
        return { status: "completed" as const, text: "Run completed." };
      }
      if (!provider) throw new Error("Choose a connector.");
      const options = optionsForProvider(provider.id);
      const model = run.model ?? options.model;
      const { connector, executable } = await checkProvider(provider, signal, options.executable);
      if (signal.aborted) {
        await attachDiff();
        return { status: "cancelled" as const, text: "Run stopped." };
      }
      if (!executable) throw new Error(connector.detail ?? provider.name + " was not found on PATH.");
      await prepareWorktree();
      if (run.mode === "chat") {
        // Claude ties a session to its folder, so a resumable chat gets the same empty folder each turn.
        const stable = saved?.keep ? parseClaudeSessionId(conversationId(run)) : undefined;
        if (stable) {
          isolatedDirectory = join(tmpdir(), `honeycomb-chat-${stable}`);
          await mkdir(isolatedDirectory, { recursive: true, mode: 0o700 });
        } else {
          isolatedDirectory = await mkdtemp(join(tmpdir(), "honeycomb-chat-"));
        }
      }
      const transport = {
        ...executable, cwd: worktreePath ?? run.folder?.path ?? isolatedDirectory, env, timeoutMs: run.timeoutMs ?? TIMEOUT_MS, signal,
        onStderr(tail: string) {
          if (providerNotice || signal.aborted) return;
          providerNotice = provider.diagnoseStderr?.(tail);
          if (providerNotice) append(run, { type: "notice", text: providerNotice });
        },
      };
      if (codexChat) {
        await streamCodexChat(transport, prompt, run.modelOverride ?? chatModel, receive, effort);
      } else if (provider.id === "codex" && run.edit) {
        if (!worktreePath) throw new Error("Codex editing requires a Git worktree.");
        await streamCodexEdit({ ...transport, cwd: worktreePath }, prompt, model, receive, effort);
      } else if (provider.id === "opencode" && run.edit) {
        if (!worktreePath) throw new Error("OpenCode editing requires a Git worktree.");
        await streamOpenCodeEdit({ ...transport, cwd: worktreePath }, prompt, model, connector.version, receive, effort);
      } else if (provider.id === "claude") {
        const cwd = transport.cwd;
        const claudeOptions = {
          model, effort, chat: run.mode === "chat", edit: run.edit === true, keepSession: saved?.keep === true,
          onSession(id: string) {
            if (saved?.keep && cwd) run.session = { id, cwd };
          },
        };
        const previous = saved?.keep && saved.previous && cwd && samePath(saved.previous.cwd, cwd) ? saved.previous : undefined;
        const resume = parseClaudeSessionId(previous?.id);
        if (saved && resume) {
          const transcript = run.context;
          run.context = { includedTurns: run.turnIndex ?? 0, omittedTurns: 0, shortenedTurns: 0, resumed: true };
          try {
            await streamClaude(transport, saved.prompt, { ...claudeOptions, resume }, receive);
          } catch (error) {
            if (signal.aborted || !isMissingClaudeSession(error)) throw error;
            run.context = transcript;
            run.session = undefined;
            append(run, { type: "notice", text: "Claude Code no longer has this chat's session. Continuing from Honeycomb's saved history." });
            await streamClaude(transport, prompt, claudeOptions, receive);
          }
        } else {
          await streamClaude(transport, prompt, claudeOptions, receive);
        }
      } else if (run.connectorTest && provider.editOnly) {
        await streamHeadlessCli(provider, transport, prompt, model, "edit", receive, effort);
      } else if (provider.headless) {
        if (run.edit && !worktreePath) throw new Error(`${provider.name} editing requires a Git worktree.`);
        await streamHeadlessCli(provider, transport, prompt, model, run.edit ? "edit" : run.mode === "chat" ? "chat" : "review", receive, effort);
      } else if (provider.id === "github-copilot" && run.edit) {
        if (!worktreePath) throw new Error("GitHub Copilot editing requires a Git worktree.");
        await streamHeadlessCli(provider, transport, prompt, model, "edit", receive, effort);
      } else if (provider.id === "antigravity" || provider.id === "github-copilot") {
        await streamHeadlessCli(provider, transport, prompt, model, run.mode === "chat" ? "chat" : "review", receive, effort);
      } else if (run.mode === "chat") {
        await streamOpenCodeChat(transport, prompt, model, connector.version, receive, effort);
      } else {
        await streamProvider(provider.id, transport, prompt, model, connector.version, receive, effort);
      }
      if (signal.aborted) {
        await attachDiff();
        return { status: "cancelled" as const, text: "Run stopped." };
      }
      await attachDiff();
      return { status: "completed" as const, text: "Run completed." };
    } catch (error) {
      if (signal.aborted) {
        await attachDiff();
        return { status: "cancelled" as const, text: "Run stopped." };
      }
      const message = error instanceof Error ? error.message : error;
      append(run, { type: "error", text: failureText(providerNotice ?? message, env, provider?.secretEnvironment) || "The provider could not complete the run." });
      await attachDiff();
      return { status: "failed" as const, text: "Run failed." };
    } finally {
      clearTimeout(pendingUpdate);
      if (isolatedDirectory) await rm(isolatedDirectory, { recursive: true, force: true }).catch(console.error);
    }
  }

  const service = {
    runById(runId: string) {
      return history.find((run) => run.id === runId);
    },
    /** Resolves when the run reaches a finished status. */
    async waitForRun(runId: string) {
      const run = history.find((entry) => entry.id === runId);
      if (!run) throw new Error("This run is no longer recorded.");
      if (run.status !== "running" && run.status !== "stopping") return run;
      return new Promise<Run>((resolve) => {
        const pending = waiters.get(runId) ?? [];
        pending.push(resolve);
        waiters.set(runId, pending);
      });
    },
    restore(saved: Run[]) {
      for (const run of saved) {
        if (run.status === "running" || run.status === "stopping") {
          run.status = "failed";
          run.finishedAt = new Date().toISOString();
          run.events.push({
            type: "finished", status: "failed", text: "The app closed before the response finished.",
            at: run.finishedAt, runId: run.id, sequence: ++run.revision,
          });
        }
        history.push(run);
      }
    },
    history() {
      return history;
    },
    conversation,
    async deleteChat(id: string, save: () => Promise<boolean>) {
      const turns = conversation(id);
      if (!turns.length) return false;
      if ([...active.values()].some(({ run }) => conversationId(run) === id)) {
        throw new Error("Stop the run before deleting this chat.");
      }
      for (let index = history.length - 1; index >= 0; index--) {
        const run = history[index];
        if (run && conversationId(run) === id) history.splice(index, 1);
      }
      if (await save()) return true;

      history.push(...turns);
      history.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
      await save();
      throw new Error("Could not save chat history. The chat was kept.");
    },
    start(folder: ProjectFolder | undefined, request: unknown, attachedFreebuff?: FreebuffContext) {
      if (closing) throw new Error("Honeycomb is closing.");
      if (queue.length && !dispatching) throw new Error("Wait for queued runs before starting another.");
      const payload = asRecord(request);
      if (active.size >= limitFor()) throw new Error("Stop or finish the active run before starting another.");
      const mode = payload?.mode ?? "code";
      if (mode !== "code" && mode !== "chat") throw new Error("Choose Code or Chat.");
      if (mode === "code" && !folder) throw new Error("Choose a project folder first.");
      const providerId = payload?.providerId;
      if (isCliProvider(providerId) && options.isProviderAvailable?.(providerId) === false) {
        throw new Error("This connector is removed from Honeycomb. Add it again in Connectors.");
      }
      if ([...active.values()].filter(({ run }) => run.providerId === providerId).length >= providerLimitFor()) {
        throw new Error("Stop or finish the active run for this connector before starting another.");
      }
      const provider = typeof providerId === "string" ? providers.get(providerId) : undefined;
      const direct = !provider && mode === "chat" ? chatOnly?.(providerId, payload?.model) : undefined;
      const connector = provider ?? direct;
      if (!connector) throw new Error(mode === "code" ? "Choose an available Code connector." : "Choose an available Chat connector.");
      const effort = provider ? parseEffort(payload?.effort, provider.id) : undefined;
      const chatModel = mode === "chat" && provider?.id === "codex" ? parseCodexModel(payload?.model ?? "") || undefined : undefined;
      const prompt = typeof payload?.prompt === "string" ? payload.prompt.trim() : "";
      const workflowPlanner = payload?.workflowPlanner === true && mode === "chat";
      const maxPrompt = workflowPlanner ? MAX_PLAN_PROMPT : MAX_PROMPT_LENGTH;
      if (!prompt || prompt.length > maxPrompt || prompt.includes("\0")) {
        throw new Error(`Enter a task of 1 to ${maxPrompt.toLocaleString("en-US")} characters.`);
      }

      const edit = payload?.edit === true;
      const connectorTest = payload?.connectorTest === true;
      if (provider?.editOnly && !edit && !connectorTest) throw new Error(`${provider.name} is available for editing tasks only. Enable Edit access or choose another connector.`);
      const thread = payload?.conversationId;
      if (thread !== undefined && typeof thread !== "string") throw new Error("Invalid chat.");
      if (thread !== undefined && [...active.values()].some(({ run }) => conversationId(run) === thread)) {
        throw new Error("This chat already has an active run.");
      }
      // Parallel Code is internal and requires a known, leased worktree. The product
      // default continues to keep Code runs exclusive.
      if (!canShareActiveRuns(payload)) {
        throw new Error("Stop or finish the active run before starting another Code run.");
      }
      if (edit && mode !== "code") throw new Error("Switch to Code to edit in a Git worktree.");
      if (edit && !supportsWorktreeEditing(connector.id)) {
        throw new Error("Choose a connector that supports editing in a Git worktree.");
      }
      const sharedWorktreeId = payload?.worktreeId;
      if (sharedWorktreeId !== undefined && typeof sharedWorktreeId !== "string") throw new Error("Invalid worktree.");
      const continuationValue = payload?.continuedFrom;
      let continuedFrom;
      if (continuationValue !== undefined) {
        const entry = asRecord(continuationValue);
        if (!entry || typeof entry.runId !== "string" || typeof entry.providerId !== "string" ||
            typeof entry.providerName !== "string" || typeof entry.worktreeId !== "string" ||
            entry.runId.length > 100 || entry.providerName.length > 100) {
          throw new Error("Invalid continuation.");
        }
        continuedFrom = {
          runId: entry.runId, providerId: entry.providerId as Run["providerId"],
          providerName: entry.providerName, worktreeId: entry.worktreeId,
        };
      }
      const workflowRunId = payload?.workflowRunId;
      if (workflowRunId !== undefined && typeof workflowRunId !== "string") throw new Error("Invalid workflow run.");
      const graphExecutionId = payload?.graphExecutionId;
      if (graphExecutionId !== undefined && (typeof graphExecutionId !== "string" || graphExecutionId.length > 100 || graphExecutionId.includes("\0"))) {
        throw new Error("Invalid graph execution.");
      }
      const graphAgentId = payload?.graphAgentId;
      if (graphAgentId !== undefined && (typeof graphAgentId !== "string" || graphAgentId.length > 100 || graphAgentId.includes("\0"))) {
        throw new Error("Invalid graph agent.");
      }
      const modelValue = payload?.modelOverride;
      if (modelValue !== undefined && (typeof modelValue !== "string" || modelValue.length > 200 || modelValue.includes("\0"))) {
        throw new Error("Invalid model.");
      }
      const modelOverride = typeof modelValue === "string" ? modelValue.trim() : "";
      const effectiveModel = modelOverride || chatModel || (provider ? optionsForProvider(provider.id).model
        : typeof payload?.model === "string" ? payload.model : undefined);
      const timeoutValue = payload?.timeoutMs;
      const timeoutMs = timeoutValue === undefined ? undefined : parseTimeout(timeoutValue);
      const turns = thread === undefined ? [] : conversation(thread);
      const first = turns[0];
      if (thread !== undefined && !first) throw new Error("This chat is no longer saved.");
      if (turns.some((turn) => runMode(turn) !== mode || turn.folder?.path !== (mode === "code" ? folder?.path : undefined))) {
        throw new Error("Open this chat in its original workspace before continuing.");
      }
      if (first && turns.some((turn) => turn.providerId !== connector.id)) throw new Error(`Continue this chat with ${first.providerName}.`);
      const context = first ? conversationContext(turns) : undefined;
      const freebuffContext = attachedFreebuff ?? turns.reduce<FreebuffContext | undefined>(
        (latest, turn) => turn.freebuffContext ?? latest, undefined,
      );
      // A shared worktree lets workflow steps with different connectors work in one checkout.
      // Otherwise a follow-up edit continues in the worktree its chat already opened, if it still exists.
      let worktree;
      if (sharedWorktreeId !== undefined) {
        if (mode !== "code") throw new Error("Switch to Code to work in a Git worktree.");
        const record = worktrees?.find(sharedWorktreeId);
        if (!record || record.state === "discarded" || record.state === "applied") throw new Error("The workflow worktree is no longer available.");
        if (!folder || !samePath(record.repository, folder.path)) throw new Error("This worktree belongs to a different project.");
        worktree = { id: record.id, branch: record.branch, path: record.path, baseCommit: record.baseCommit, state: record.state };
      } else if (edit) {
        worktree = turns.find((turn) => turn.worktree && (turn.worktree.state === "active" || turn.worktree.state === "kept"))?.worktree;
      }
      if (worktree && worktrees?.isChanging(worktree.id)) throw new Error("Wait for the worktree action to finish.");
      if (continuedFrom && worktree?.id !== continuedFrom.worktreeId) {
        throw new Error("Continue with a run that used this worktree.");
      }
      const releaseWorktree = worktree && worktrees?.acquireRun(worktree.id, edit ? "write" : "read");
      const run: Run = {
        id: randomUUID(),
        ...(thread === undefined ? {} : { conversationId: thread, turnIndex: turns.length, context: context?.summary }),
        ...(attachedFreebuff ? { freebuffContext: attachedFreebuff } : {}),
        providerId: connector.id,
        providerName: connector.name,
        mode,
        folder: mode === "code" ? folder : undefined,
        ...(edit ? { edit: true } : {}),
        ...(connectorTest ? { connectorTest: true as const } : {}),
        ...(worktree ? { worktree: { ...worktree } } : {}),
        ...(workflowRunId === undefined ? {} : { workflowRunId }),
        ...(graphExecutionId === undefined ? {} : { graphExecutionId }),
        ...(graphAgentId === undefined ? {} : { graphAgentId }),
        ...(continuedFrom ? { continuedFrom } : {}),
        ...(workflowPlanner ? { workflowPlanner: true as const } : {}),
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(modelOverride ? { modelOverride } : {}),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        prompt,
        startedAt: new Date().toISOString(),
        status: "running",
        events: [],
        usage: {},
        revision: 0,
      };
      const controller = new AbortController();
      const activity: ActiveRun = {
        run, controller, releaseWorktree,
        parallelCodeSafe: mode !== "code" || options.parallelCode === true,
      };
      try {
        history.unshift(run);
        active.set(run.id, activity);
        append(run, { type: "started", text: `Starting ${connector.name}.` });
      } catch (error) {
        // A launch that fails before the turn is admitted releases only its own capacity and worktree lease.
        active.delete(run.id);
        releaseWorktree?.();
        const index = history.indexOf(run);
        if (index >= 0) history.splice(index, 1);
        throw error;
      }
      const previousTurns = context?.summary.includedTurns ? context.transcript : undefined;
      const messages: ChatMessage[] = [];
      if (direct) {
        for (const entry of context?.messages ?? []) {
          if (entry.status !== "completed" || !entry.assistant) continue;
          messages.push({ role: "user", content: entry.user }, { role: "assistant", content: entry.assistant });
        }
        messages.push({ role: "user", content: prompt });
      }
      // Only the latest turn's session holds the whole chat; an earlier one would miss what came after it.
      const saved = provider?.id === "claude" && payload?.keepSession === true ? {
        keep: true, previous: turns.at(-1)?.session, prompt: followUpPrompt(prompt, undefined, attachedFreebuff),
      } : undefined;
      activity.done = execute(run, provider, followUpPrompt(prompt, previousTurns, freebuffContext),
        controller.signal, effort, chatModel, saved,
        direct && ((receive, update) => direct.stream(run, messages, controller.signal, receive, update)))
        .then(({ status, text }) => {
          if (controller.signal.aborted && status === "completed") return finish(run, "cancelled", "Run stopped.");
          finish(run, status, text);
        }, (error: unknown) => {
          append(run, { type: "error", text: failureText(error instanceof Error ? error.message : error, providerEnvironment(provider), provider?.secretEnvironment) || "The provider could not complete the run." });
          finish(run, "failed", "Run failed.");
        });
      return run.id;
    },
    stop(runId: string) {
      const activity = active.get(runId);
      if (!activity || activity.controller.signal.aborted) return;
      activity.run.status = "stopping";
      append(activity.run, { type: "stopping", text: "Stopping the provider." });
      activity.controller.abort();
    },
    setWorktreeState(worktreeId: string, state: WorktreeState) {
      let changed = 0;
      for (const run of history) {
        if (run.worktree?.id !== worktreeId) continue;
        run.worktree = { ...run.worktree, state };
        run.revision++;
        publish(run);
        changed++;
      }
      return changed;
    },
    /** Adds a notice to a turn that is still running, for warnings the app raises itself. */
    notice(runId: string, text: string) {
      const activity = active.get(runId);
      if (!activity) return false;
      append(activity.run, { type: "notice", text });
      return true;
    },
    hasActiveRun() {
      return active.size > 0;
    },
    /** The scheduler's admission state, so a composer can say why sending waits. */
    capacity(): RunCapacity {
      return { active: active.size, limit: limitFor() };
    },
    /** Admits queued requests that now fit, for example after the owner raises the agent run limit. */
    wake() {
      drain();
    },
    /** Internal admission queue; a resolved ID has started, while an aborted request never starts. */
    schedule(folder: ProjectFolder | undefined, request: unknown, signal?: AbortSignal, attachedFreebuff?: FreebuffContext): Promise<string> {
      if (closing) return Promise.reject(new Error("Honeycomb is closing."));
      if (signal?.aborted) return Promise.reject(new Error("The queued run was cancelled."));
      if (queue.length >= 100) return Promise.reject(new Error("Too many runs are queued."));
      let snapshot: { folder: ProjectFolder | undefined; request: unknown; attachedFreebuff?: FreebuffContext };
      try {
        snapshot = structuredClone({ folder, request, attachedFreebuff });
      } catch {
        return Promise.reject(new Error("Invalid queued run."));
      }
      return new Promise((resolve, reject) => {
        const entry: PendingRun = { ...snapshot, signal, resolve, reject };
        entry.cancel = () => {
          const index = queue.indexOf(entry);
          if (index < 0) return;
          queue.splice(index, 1);
          reject(new Error("The queued run was cancelled."));
          drain();
        };
        signal?.addEventListener("abort", entry.cancel, { once: true });
        queue.push(entry);
        drain();
      });
    },
    async shutdown() {
      closing = true;
      stopWatchingWorktrees?.();
      for (const entry of queue.splice(0)) {
        if (entry.cancel) entry.signal?.removeEventListener("abort", entry.cancel);
        entry.reject(new Error("Honeycomb is closing."));
      }
      const activities = [...active.values()];
      for (const activity of activities) activity.controller.abort();
      await Promise.all(activities.map((activity) => activity.done));
    },
  };
  return service;
}
