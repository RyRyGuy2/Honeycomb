import type { HoneycombApi } from "../shared/contracts.js";
import type { RuntimeApplyView, RuntimeRunView } from "../shared/runtime.js";

/**
 * The canonical MCP run view. It reads the background runtime through the desktop IPC bridge, so a
 * deep link or notification opens the same durable run every client sees.
 */

const MAX_APPLY_PATCH_PREVIEW = 20_000;

function item(tag: keyof HTMLElementTagNameMap, className: string, text?: string): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function eventText(event: RuntimeRunView["events"][number]): string {
  const text = event.data.text;
  return typeof text === "string" ? text : "";
}

function value(data: Record<string, unknown>, key: string): string {
  const entry = data[key];
  return typeof entry === "string" ? entry : "";
}

/** Live connector activity stored for this run, bounded and displayed as plain text. */
function renderActivity(section: HTMLElement, run: RuntimeRunView): void {
  const activities = run.events.filter((event) => event.type === "activity");
  const truncated = run.events.some((event) => event.type === "activity-truncated");
  if (!activities.length && !truncated) return;
  section.append(item("h3", "", "Live activity"));
  if (truncated) {
    section.append(item("p", "runtime-run-detail", "Older connector activity was dropped to keep the stored activity bounded."));
  }
  if (!activities.length) {
    section.append(item("p", "runtime-run-detail", "No connector activity has been reported yet."));
  } else {
    const list = item("ol", "runtime-activity-list");
    for (const event of activities) {
      const data = event.data;
      const phase = value(data, "phase") === "planning" ? "Planning" : "Attempt";
      const route = [value(data, "connector"), value(data, "model")].filter(Boolean).join("/");
      const kind = value(data, "kind") || "activity";
      const state = value(data, "state");
      const tool = value(data, "tool");
      const text = value(data, "text");
      const detail = value(data, "detail");
      const entry = item("li", "runtime-run-detail");
      entry.dataset.kind = kind;
      const label = [phase, route, tool || kind, state].filter(Boolean).join(" · ");
      entry.append(item("span", "runtime-activity-label", label));
      if (text) entry.append(item("span", "runtime-activity-text", ` ${text}`));
      if (detail) entry.append(item("pre", "runtime-run-result", detail));
      list.append(entry);
    }
    section.append(list);
  }
}

export function initRuntimeView(api: HoneycombApi): void {
  let dialog: HTMLDialogElement | undefined;
  let currentRunId: string | undefined;
  let refresh: ReturnType<typeof setInterval> | undefined;

  function close(): void {
    if (refresh) clearInterval(refresh);
    refresh = undefined;
    dialog?.close();
  }

  function shell(): HTMLDialogElement {
    if (dialog) return dialog;
    dialog = document.createElement("dialog");
    dialog.className = "runtime-run-dialog";
    dialog.setAttribute("aria-labelledby", "runtime-run-title");
    const header = item("header", "runtime-run-header");
    const title = item("h2", "", "Honeycomb run");
    title.id = "runtime-run-title";
    const status = item("span", "runtime-run-status");
    status.id = "runtime-run-status";
    const closeButton = item("button", "button", "Close") as HTMLButtonElement;
    closeButton.type = "button";
    closeButton.addEventListener("click", close);
    header.append(title, status, closeButton);
    const body = item("div", "runtime-run-body");
    body.id = "runtime-run-body";
    const footer = item("footer", "runtime-run-footer");
    const refreshButton = item("button", "button", "Refresh") as HTMLButtonElement;
    refreshButton.type = "button";
    refreshButton.addEventListener("click", () => void fetchAndRender(false));
    const cancelButton = item("button", "button", "Cancel run") as HTMLButtonElement;
    cancelButton.type = "button";
    cancelButton.id = "runtime-run-cancel";
    cancelButton.addEventListener("click", async () => {
      if (!currentRunId) return;
      cancelButton.disabled = true;
      try {
        await api.runtimeCancel(currentRunId);
        await fetchAndRender(false);
      } catch (error) {
        const body = document.getElementById("runtime-run-body");
        if (body) body.prepend(item("p", "runtime-run-error", error instanceof Error ? error.message : "Cancel failed."));
      } finally {
        cancelButton.disabled = false;
      }
    });
    footer.append(refreshButton, cancelButton);
    dialog.append(header, body, footer);
    dialog.addEventListener("close", () => {
      if (refresh) clearInterval(refresh);
      refresh = undefined;
    });
    document.body.append(dialog);
    return dialog;
  }

  async function decideApply(apply: RuntimeApplyView, approve: boolean, buttons: HTMLButtonElement[],
    notice: HTMLElement): Promise<void> {
    for (const button of buttons) button.disabled = true;
    notice.textContent = approve ? "Applying…" : "Rejecting…";
    try {
      const result = await api.runtimeDecideApply({ applyId: apply.applyId, approve });
      notice.textContent = result.status === "applied"
        ? `Applied as commit ${(result.commit ?? "").slice(0, 12)} on ${result.branch}.`
        : result.status === "rejected"
          ? "The apply request was rejected."
          : result.reason || `The apply ended as ${result.status}.`;
      await fetchAndRender(true);
    } catch (error) {
      notice.textContent = error instanceof Error ? error.message : "The apply decision failed.";
      for (const button of buttons) button.disabled = false;
    }
  }

  function renderApplies(body: HTMLElement, applies: RuntimeApplyView[]): void {
    if (!applies.length) return;
    const section = item("section", "runtime-run-applies");
    section.append(item("h3", "", "Apply requests"));
    for (const apply of applies) {
      const card = item("article", "runtime-apply");
      card.dataset.status = apply.status;
      const heading = apply.status === "pending" ? "Pending apply" : `Apply ${apply.status}`;
      card.append(item("h4", "", `${heading} · ${apply.branch}`));
      card.append(item("p", "runtime-run-detail",
        `Attempt ${apply.attemptId} · target ${apply.targetCommit.slice(0, 12)}` +
        (apply.commit ? ` · commit ${apply.commit.slice(0, 12)}` : "")));
      if (apply.status === "pending") {
        card.append(item("p", "runtime-run-detail",
          "A client requested this apply. Nothing changes in the project until you approve it."));
        if (apply.patch) {
          const preview = item("pre", "runtime-run-result");
          const clipped = apply.patch.length > MAX_APPLY_PATCH_PREVIEW;
          preview.textContent = clipped
            ? `${apply.patch.slice(0, MAX_APPLY_PATCH_PREVIEW)}\n… [patch preview truncated]`
            : apply.patch;
          card.append(preview);
          if (apply.patchTruncated || clipped) {
            card.append(item("p", "runtime-run-detail",
              "The patch preview is shortened. Honeycomb applies the complete reviewed change."));
          }
        }
        const actions = item("div", "runtime-apply-actions");
        const approveButton = item("button", "button button-primary", "Approve and apply") as HTMLButtonElement;
        approveButton.type = "button";
        const rejectButton = item("button", "button", "Reject") as HTMLButtonElement;
        rejectButton.type = "button";
        const notice = item("p", "runtime-apply-status");
        notice.setAttribute("aria-live", "polite");
        approveButton.addEventListener("click", () => {
          void decideApply(apply, true, [approveButton, rejectButton], notice);
        });
        rejectButton.addEventListener("click", () => {
          void decideApply(apply, false, [approveButton, rejectButton], notice);
        });
        actions.append(approveButton, rejectButton);
        card.append(actions, notice);
      } else if (apply.status === "applied") {
        card.append(item("p", "runtime-run-detail",
          `Applied as commit ${(apply.commit ?? "").slice(0, 12)} on ${apply.branch}.`));
      } else if (apply.reason) {
        card.append(item("p", apply.status === "failed" || apply.status === "stale" ? "runtime-run-error" : "runtime-run-detail",
          apply.reason));
      }
      section.append(card);
    }
    body.append(section);
  }

  function render(run: RuntimeRunView | undefined, applies: RuntimeApplyView[] = []): void {
    const body = document.getElementById("runtime-run-body");
    const status = document.getElementById("runtime-run-status");
    const cancel = document.getElementById("runtime-run-cancel") as HTMLButtonElement | null;
    if (!body || !status) return;
    body.replaceChildren();
    if (!run) {
      status.textContent = "Not found";
      status.dataset.status = "failed";
      body.append(item("p", "", "No accessible run was found for this link."));
      if (cancel) cancel.hidden = true;
      return;
    }
    status.textContent = run.status;
    status.dataset.status = run.status;
    if (cancel) cancel.hidden = ["completed", "failed", "cancelled", "interrupted"].includes(run.status);
    const meta = item("section", "runtime-run-meta");
    meta.append(
      item("p", "runtime-run-goal", run.goal),
      item("p", "runtime-run-detail", `${run.projectPath} · ${run.runUrl}`),
    );
    if (run.access) {
      meta.append(item("p", "runtime-run-detail",
        run.access === "edit" ? "Access: edit in a Git worktree" : "Access: read-only"));
    }
    if (run.plan) meta.append(item("p", "runtime-run-detail", `Plan: ${run.plan.summary}`));
    if (run.reason) meta.append(item("p", "runtime-run-detail", `Reason: ${run.reason}`));
    if (run.error) meta.append(item("p", "runtime-run-error", `Observed: ${run.error}`));
    if (run.waitingReason) meta.append(item("p", "runtime-run-detail", `Waiting for: ${run.waitingReason}`));
    if (run.summary) meta.append(item("p", "runtime-run-detail", run.summary));
    body.append(meta);

    if (run.assignments.length) {
      const section = item("section", "runtime-run-assignments");
      section.append(item("h3", "", "Assignments"));
      for (const assignment of run.assignments) {
        const card = item("article", "runtime-run-assignment");
        card.dataset.status = assignment.status;
        const heading = item("h4", "", `${assignment.title} · ${assignment.status}`);
        const route = [assignment.connector, assignment.model].filter(Boolean).join("/");
        card.append(heading);
        if (route) card.append(item("p", "runtime-run-detail", route));
        for (const attempt of assignment.attempts) {
          const line = item("p", "runtime-run-attempt",
            `Attempt ${attempt.generation} · ${attempt.workerKind} · ${attempt.status}` +
            (attempt.worktree ? ` · ${attempt.worktree.path}` : ""));
          card.append(line);
          if (attempt.result) card.append(item("pre", "runtime-run-result", attempt.result.slice(0, 2_000)));
        }
        if (assignment.result) card.append(item("pre", "runtime-run-result", assignment.result.slice(0, 4_000)));
        section.append(card);
      }
      body.append(section);
    }

    if (run.result) {
      const section = item("section", "runtime-run-result-section");
      section.append(item("h3", "", "Result"), item("pre", "runtime-run-result", run.result.slice(0, 20_000)));
      body.append(section);
    }

    renderApplies(body, applies);

    if (run.artifacts.length) {
      const section = item("section", "runtime-run-artifacts");
      section.append(item("h3", "", "Artifacts"));
      const list = item("ul", "");
      for (const artifact of run.artifacts) {
        list.append(item("li", "", `${artifact.kind}${artifact.path ? ` · ${artifact.path}` : ""}${artifact.sha256 ? ` · ${artifact.sha256.slice(0, 12)}` : ""}`));
      }
      section.append(list);
      body.append(section);
    }

    const activitySection = item("section", "runtime-run-activity");
    renderActivity(activitySection, run);
    if (activitySection.childNodes.length) body.append(activitySection);

    const events = run.events.filter((event) => event.type !== "activity" && event.type !== "activity-truncated").slice(-25);
    if (events.length) {
      const section = item("section", "runtime-run-events");
      section.append(item("h3", "", "History"));
      const list = item("ol", "");
      for (const event of events) {
        const text = eventText(event);
        list.append(item("li", "", `${event.type}${text ? ` · ${text}` : ""}`));
      }
      section.append(list);
      body.append(section);
    }
  }

  async function fetchAndRender(silent: boolean): Promise<void> {
    try {
      const run = await api.runtimeRun(currentRunId);
      const applies = run ? await api.runtimeApplies(run.runId) : [];
      render(run, applies);
    } catch (error) {
      if (silent) return;
      render(undefined, []);
      const body = document.getElementById("runtime-run-body");
      if (body) body.prepend(item("p", "runtime-run-error", error instanceof Error ? error.message : "The runtime did not answer."));
    }
  }

  async function load(runId?: string): Promise<void> {
    currentRunId = runId;
    shell().showModal();
    await fetchAndRender(false);
    if (refresh) clearInterval(refresh);
    refresh = setInterval(() => { void fetchAndRender(true); }, 2_500);
  }

  api.onRuntimeRun(({ runId }) => void load(runId));
}
