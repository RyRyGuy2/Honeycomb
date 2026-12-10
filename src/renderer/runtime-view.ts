import type { HoneycombApi } from "../shared/contracts.js";
import type { RuntimeRunView } from "../shared/runtime.js";

/**
 * The canonical MCP run view. It reads the background runtime through the desktop IPC bridge, so a
 * deep link or notification opens the same durable run every client sees.
 */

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
    refreshButton.addEventListener("click", () => void load(currentRunId));
    const cancelButton = item("button", "button", "Cancel run") as HTMLButtonElement;
    cancelButton.type = "button";
    cancelButton.id = "runtime-run-cancel";
    cancelButton.addEventListener("click", async () => {
      if (!currentRunId) return;
      cancelButton.disabled = true;
      try {
        await api.runtimeCancel(currentRunId);
        await load(currentRunId);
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

  function render(run: RuntimeRunView | undefined): void {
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

    const events = run.events.slice(-25);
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

  async function load(runId?: string): Promise<void> {
    currentRunId = runId;
    shell().showModal();
    try {
      render(await api.runtimeRun(runId));
    } catch (error) {
      render(undefined);
      const body = document.getElementById("runtime-run-body");
      if (body) body.prepend(item("p", "runtime-run-error", error instanceof Error ? error.message : "The runtime did not answer."));
    }
    if (refresh) clearInterval(refresh);
    refresh = setInterval(() => { void api.runtimeRun(currentRunId).then(render).catch(() => undefined); }, 2_500);
  }

  api.onRuntimeRun(({ runId }) => void load(runId));
}
