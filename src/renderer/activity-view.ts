import type { Run, RunEvent } from "../shared/contracts.js";
import { activityEntries, activityStateLabel, activitySupport, activityText, ACTIVITY_EVENT_LIMIT } from "../shared/activity.js";

/**
 * Read-only live activity for a Honeycomb run. It shows only events the connector reported:
 * start, tool calls and results, notices, errors, answer text, usage and finish. Provider text
 * is always written with textContent; it is never interpreted as HTML.
 */

export interface ActivityEntryView {
  kind: string;
  text: string;
  state?: string;
}

const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 4 });

const statusLabels: Record<Run["status"], string> = {
  running: "Running", stopping: "Stopping", completed: "Completed", failed: "Failed", cancelled: "Cancelled",
};

/** Turns one recorded run event into the honest, bounded line the panel shows. */
export function describeActivityEvent(event: RunEvent): ActivityEntryView {
  if (event.type === "tool_call" || event.type === "tool_result") {
    const fallback = event.type === "tool_call" ? "call" : "result";
    const state = event.state ?? (event.type === "tool_call" ? "started" : "completed");
    const label = activityStateLabel(event.state, fallback);
    const kind = `${event.tool ?? (event.type === "tool_call" ? "Tool call" : "Tool result")} · ${label}`;
    let text = activityText(event.text);
    const detail = activityText(event.detail);
    if (detail && !text.includes(detail)) text = text ? `${text}\n${detail}` : detail;
    return { kind, text, state };
  }
  if (event.type === "message") return { kind: "Answer", text: activityText(event.text) };
  if (event.type === "test_result") {
    return {
      kind: event.passed ? "Check passed" : "Check failed",
      text: activityText(event.text),
      state: event.passed ? "completed" : "failed",
    };
  }
  if (event.type === "usage") {
    const parts = [
      event.inputTokens === undefined ? "" : `${numberFormat.format(event.inputTokens)} input`,
      event.outputTokens === undefined ? "" : `${numberFormat.format(event.outputTokens)} output`,
      event.cachedTokens === undefined ? "" : `${numberFormat.format(event.cachedTokens)} cached`,
      event.costUsd === undefined ? "" : `$${numberFormat.format(event.costUsd)} reported cost`,
    ].filter(Boolean);
    return { kind: "Usage", text: parts.join(" · ") };
  }
  if (event.type === "finished") return { kind: `Finished · ${event.status}`, text: activityText(event.text), state: event.status };
  if (event.type === "error") return { kind: "Error", text: activityText(event.text), state: "failed" };
  if (event.type === "stopping") return { kind: "Stopping", text: activityText(event.text) };
  if (event.type === "started") return { kind: "Started", text: activityText(event.text) };
  return { kind: "Notice", text: activityText(event.text) };
}

export function activityStatusLabel(status: Run["status"]): string {
  return statusLabels[status] ?? status;
}

export interface ActivityViewSources {
  /** Root element that holds the activity panel controls and log. */
  container: HTMLElement;
  /** Reads the current snapshot of a run by its run ID. */
  getRun: (runId: string | undefined) => Run | undefined;
  /** Runs the user may follow; the view never reads runs outside this list. */
  listRuns: () => readonly Run[];
}

export interface ActivityView {
  /** Sets the run of the selected chat. A switch back to the chat default clears any pinned run. */
  followRun(runId: string | undefined): void;
  /** Re-renders after any run changed. */
  refresh(): void;
  /** The run ID currently displayed, or undefined when there is no run to follow. */
  selectedRunId(): string | undefined;
}

interface EntrySlot {
  li: HTMLLIElement;
  kind: HTMLSpanElement;
  body: HTMLSpanElement;
  key: string;
}

function shortPrompt(run: Run | undefined): string {
  if (!run) return "no run";
  const line = (run.prompt || "").replace(/\s+/g, " ").trim();
  const clipped = line.length > 64 ? `${line.slice(0, 64)}…` : line;
  return `${clipped || "Untitled run"} · ${run.providerName}`;
}

export function createActivityView(sources: ActivityViewSources): ActivityView {
  const select = sources.container.querySelector<HTMLSelectElement>("#activity-run-select");
  const status = sources.container.querySelector<HTMLElement>("#activity-status");
  const meta = sources.container.querySelector<HTMLElement>("#activity-meta");
  const capability = sources.container.querySelector<HTMLElement>("#activity-capability");
  const empty = sources.container.querySelector<HTMLElement>("#activity-empty");
  const log = sources.container.querySelector<HTMLElement>("#activity-log");
  const trimmed = sources.container.querySelector<HTMLElement>("#activity-trimmed");

  let chatRunId: string | undefined;
  let pinnedRunId: string | undefined;
  let renderedRunId: string | undefined;
  const slots = new Map<number, EntrySlot>();

  select?.addEventListener("change", () => {
    pinnedRunId = select.value || undefined;
    render();
  });

  function renderOptions() {
    if (!select) return;
    const runs = sources.listRuns().filter((run) => !run.connectorTest);
    const active = runs.filter((run) => run.status === "running" || run.status === "stopping")
      .sort((left, right) => right.startedAt.localeCompare(left.startedAt));
    const recent = runs.filter((run) => !active.includes(run))
      .sort((left, right) => right.startedAt.localeCompare(left.startedAt))
      .slice(0, 12);
    const ordered = [...active, ...recent];
    if (pinnedRunId && !ordered.some((run) => run.id === pinnedRunId)) {
      const pinned = sources.getRun(pinnedRunId);
      if (pinned) ordered.push(pinned);
    }
    const followLabel = chatRunId ? `Follow selected chat — ${shortPrompt(sources.getRun(chatRunId))}` : "Follow selected chat";
    const follow = document.createElement("option");
    follow.value = "";
    follow.textContent = followLabel;
    const options = [follow, ...ordered.map((run) => {
      const option = document.createElement("option");
      option.value = run.id;
      option.textContent = `${activityStatusLabel(run.status)} · ${shortPrompt(run)}${run.model ? ` · ${run.model}` : ""}`;
      return option;
    })];
    select.replaceChildren(...options);
    select.value = pinnedRunId ?? "";
  }

  function clearLog() {
    slots.clear();
    log?.replaceChildren();
  }

  function render() {
    if (!log || !status || !meta || !capability || !empty || !trimmed) return;
    renderOptions();
    const run = sources.getRun(pinnedRunId ?? chatRunId);
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 24;
    if (renderedRunId !== run?.id) {
      clearLog();
      renderedRunId = run?.id;
    }
    if (!run) {
      status.textContent = "No run selected";
      delete status.dataset.status;
      meta.textContent = "";
      capability.textContent = "";
      empty.hidden = false;
      empty.textContent = "Choose a chat or a run. Live activity shows only events that the connector reports.";
      trimmed.hidden = true;
      return;
    }
    const support = activitySupport(run.providerId);
    status.textContent = activityStatusLabel(run.status);
    status.dataset.status = run.status;
    meta.textContent = [
      run.providerName,
      run.model || "default model",
      run.mode === "chat" ? "Chat" : run.edit ? "Edit in worktree" : "Read-only",
    ].filter(Boolean).join(" · ");
    capability.textContent = support.note;

    const events = activityEntries(run);
    const hiddenCount = Math.max(0, run.events.length - events.length);
    trimmed.hidden = hiddenCount === 0;
    trimmed.textContent = hiddenCount
      ? `Showing the newest ${events.length} of ${run.events.length} events. ${hiddenCount} older events are not shown.`
      : "";

    const seen = new Set<number>();
    for (const event of events) {
      seen.add(event.sequence);
      const entry = describeActivityEvent(event);
      const key = `${event.type}|${entry.kind}|${entry.state ?? ""}|${entry.text}`;
      let slot = slots.get(event.sequence);
      if (!slot) {
        const li = document.createElement("li");
        li.className = "activity-entry";
        li.dataset.sequence = String(event.sequence);
        li.dataset.type = event.type;
        if (entry.state) li.dataset.state = entry.state;
        const kind = document.createElement("span");
        kind.className = "activity-kind";
        const body = document.createElement("span");
        body.className = "activity-text";
        li.append(kind, body);
        log.append(li);
        slot = { li, kind, body, key: "" };
        slots.set(event.sequence, slot);
      }
      if (slot.key !== key) {
        slot.key = key;
        slot.li.dataset.type = event.type;
        if (entry.state) slot.li.dataset.state = entry.state;
        else delete slot.li.dataset.state;
        slot.kind.textContent = entry.kind;
        slot.body.textContent = entry.text;
        slot.body.hidden = !entry.text;
      }
    }
    for (const [sequence, slot] of [...slots]) {
      if (seen.has(sequence)) continue;
      slot.li.remove();
      slots.delete(sequence);
    }

    const meaningful = events.some((event) => !["started", "finished", "usage", "stopping"].includes(event.type));
    empty.hidden = meaningful;
    if (!meaningful) {
      empty.textContent = run.status === "running" || run.status === "stopping"
        ? `Waiting for ${run.providerName} to report activity. ${support.detail === "tools" ? "" : support.note}`.trim()
        : `This run recorded no detailed activity. ${support.note}`;
    }
    if (atBottom) log.scrollTop = log.scrollHeight;
  }

  return {
    followRun(runId: string | undefined) {
      const changed = runId !== chatRunId;
      chatRunId = runId;
      if (changed) pinnedRunId = undefined;
      render();
    },
    refresh() {
      render();
    },
    selectedRunId() {
      return pinnedRunId ?? chatRunId;
    },
  };
}

export { ACTIVITY_EVENT_LIMIT };
