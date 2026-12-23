import { useState } from "react";
import type { ReactNode } from "react";
import type { QuotaWindow, WorkflowRun } from "../../shared/contracts.js";
import { continuousBudgetText } from "../../shared/continuous.js";
import { groupWorkerOptions, quotaApplies } from "../../shared/provider-usage.js";
import { errorText } from "../dom.js";
import { ModelField } from "../fields.js";
import { createSignal } from "../signal.js";
import { api } from "../state.js";
import { connectorNames, formatNumber } from "./labels.js";
import { openTerminal } from "./terminal.js";

type SmartState = NonNullable<WorkflowRun["smart"]>;
type WorkerGroup = ReturnType<typeof groupWorkerOptions>[number];

/** Replies and messages outlive the component: the same run is shown in Chats and in Workflows. */
const signal = createSignal();
const drafts = new Map<string, { reply: string; model: string; error: string; notice: string }>();
const working = new Set<string>();

function draftFor(runId: string) {
  let draft = drafts.get(runId);
  if (!draft) drafts.set(runId, draft = { reply: "", model: "", error: "", notice: "" });
  return draft;
}

async function execute(runId: string, call: () => Promise<unknown>, clear = false) {
  if (working.has(runId)) return;
  const draft = draftFor(runId);
  working.add(runId);
  draft.error = "";
  draft.notice = "";
  signal.changed();
  try {
    await call();
    if (clear) drafts.delete(runId);
  } catch (error) {
    draft.error = errorText(error);
  } finally {
    working.delete(runId);
    signal.changed();
  }
}

/** Compact read-only summary of a continuous job, shared by the outline and the waiting controls. */
export function ContinuousSummary({ run }: { run: WorkflowRun }) {
  const job = run.smart?.continuous;
  if (!job) return null;
  const current = run.definition.steps[run.currentIndex];
  return (
    <section className="continuous-job">
      <h4>{`Continuous job · ${job.status.replace("-", " ")}`}</h4>
      <p className="workflow-note">{job.goal}</p>
      <p className="workflow-note">{`Acceptance: ${job.acceptance}`}</p>
      <ol className="continuous-milestones">
        {job.milestones.map((milestone) => (
          <li key={milestone.id}>
            <strong>{`${milestone.id} · ${milestone.title}`}</strong>
            <span className="workflow-note">{` — ${milestone.state} · ${milestone.attempts} ${milestone.attempts === 1 ? "attempt" : "attempts"}`}</span>
            {milestone.evidence && <details><summary>Evidence</summary><p className="workflow-note">{milestone.evidence}</p></details>}
          </li>
        ))}
      </ol>
      <p className="workflow-note">{continuousBudgetText(job)}</p>
      {current && <p className="workflow-note">{`Current step: ${current.title}`}</p>}
      {job.waitingReason && <p className="workflow-note">{`Waiting: ${job.waitingReason}`}</p>}
      {job.stopReason && <p className="workflow-note">{job.stopReason}</p>}
    </section>
  );
}

function meterText(window: QuotaWindow) {
  const remaining = window.incomplete ? "usage unknown (missing reports)"
    : `${formatNumber.format(window.remaining)}${window.unit === "percent" ? "%" : ` ${window.unit}`} remaining`;
  return `${window.label} · ${remaining}${window.source === "estimated" ? " (estimated)" : ""}${window.soft ? " (soft budget)" : ""}`
    + (window.resetsAt ? `; resets ${new Date(window.resetsAt).toLocaleString()}` : "; reset unknown");
}

function groupName(group: WorkerGroup) {
  return `${connectorNames[group.connector]}${group.connector === "opencode" ? ` · ${group.provider}` : ""}`;
}

/** One provider account with every model it offers for this task. */
function ProviderChoice({ run, group, proposal, busy, hidden }: {
  run: WorkflowRun; group: WorkerGroup; proposal: NonNullable<SmartState["proposedTask"]>; busy: boolean; hidden: boolean;
}) {
  const { options } = group;
  const preferred = options.find((choice) => choice.available && choice.connector === proposal.connector && (!proposal.model || choice.model === proposal.model))
    ?? options.find((choice) => choice.available && choice.self) ?? options.find((choice) => choice.available) ?? options[0]!;
  const [model, setModel] = useState(preferred.model);
  const choice = options.find((entry) => entry.model === model) ?? preferred;
  const name = groupName(group);
  const quota = options[0]?.quota;
  const shared = quota?.windows.filter((window) => !window.models && options.some((entry) => quotaApplies(window, entry.connector, entry.model))) ?? [];
  const specific = choice.quota?.windows.filter((window) => window.models && quotaApplies(window, choice.connector, choice.model)) ?? [];
  return (
    <article className="smart-provider-choice" hidden={hidden}>
      <h3>{name}</h3>
      <p className="connector-note">{shared.length ? shared.map(meterText).join(" · ") : "Provider usage unknown"}</p>
      {quota?.status === "stale" && <p className="connector-note">Usage data is stale. Refresh before relying on it.</p>}
      <ModelField label="Model">
        <select className="connector-input" aria-label={`${name} model`} value={choice.model} disabled={busy || !options.some((entry) => entry.available)}
          onChange={(event) => setModel(event.target.value)}>
          {options.map((entry) => (
            <option key={entry.model} value={entry.model} disabled={!entry.available}>
              {`${entry.model || "CLI default"}${entry.self ? " (current model)" : ""}${entry.available ? "" : " — unavailable"}`}
            </option>
          ))}
        </select>
      </ModelField>
      <p className="connector-note" hidden={!specific.length}>{specific.map(meterText).join(" · ")}</p>
      <button type="button" className="button" disabled={busy || !choice.available} title={choice.reason}
        onClick={() => void execute(run.id, () => api.selectSmartWorker({
          runId: run.id, connector: choice.connector, model: choice.model, revision: run.revision,
        }), true)}>
        {choice.self ? "Do it myself" : `Delegate to ${connectorNames[choice.connector]}`}
      </button>
    </article>
  );
}

function WorkerChoices({ run, smart, busy }: { run: WorkflowRun; smart: SmartState; busy: boolean }) {
  const [filter, setFilter] = useState("");
  return (
    <>
      <ModelField label="Find a provider">
        <input className="connector-input" type="search" placeholder="Filter providers or models" value={filter} onChange={(event) => setFilter(event.target.value)} />
      </ModelField>
      <div className="workflow-actions">
        {groupWorkerOptions(smart.workerOptions!).map((group) => (
          <ProviderChoice key={`${group.connector}/${group.provider}`} run={run} group={group} proposal={smart.proposedTask!} busy={busy}
            hidden={!`${groupName(group)} ${group.options.map((choice) => choice.model).join(" ")}`.toLowerCase().includes(filter.toLowerCase())} />
        ))}
        <button type="button" className="button"
          onClick={() => void execute(run.id, () => api.answerSmart({ runId: run.id, answer: "Refresh worker options" }), true)}>Refresh provider choices</button>
      </div>
    </>
  );
}

function Proposal({ run, smart, question, busy }: { run: WorkflowRun; smart: SmartState; question: string; busy: boolean }) {
  const proposal = smart.proposedTask!;
  const access = proposal.edit ? " · Edit in worktree" : " · Read-only";
  const answer = (text: string) => void execute(run.id, () => api.answerSmart({ runId: run.id, answer: text }), true);
  const isWorking = working.has(run.id);
  return (
    <>
      <p className="workflow-note">{question}</p>
      <p className="workflow-note">
        {smart.workerOptions ? `${proposal.mode === "code" ? "Project task" : "Chat task"}${access}`
          : `${proposal.connector ?? "Suggested connector"} · ${proposal.model || "default model"} · ${proposal.mode}${access}`}
      </p>
      <details><summary>Agent task</summary><p className="workflow-note">{proposal.prompt}</p></details>
      {smart.workerOptions ? <WorkerChoices run={run} smart={smart} busy={busy} /> : (
        <div className="workflow-actions">
          <button type="button" className="button button-primary" disabled={busy || isWorking} onClick={() => answer("Approve agent")}>Approve agent</button>
          <button type="button" className="button" disabled={isWorking}
            onClick={() => answer("Do not launch this agent. Answer directly or ask me what to do next.")}>Decline</button>
        </div>
      )}
    </>
  );
}

function ActionButton({ runId, primary, disabled, clear, call, children }: {
  runId: string; primary?: boolean; disabled?: boolean; clear?: boolean; call: () => Promise<unknown>; children: ReactNode;
}) {
  return (
    <button type="button" className={`button${primary ? " button-primary" : ""}`} disabled={disabled || working.has(runId)}
      onClick={() => void execute(runId, call, clear)}>{children}</button>
  );
}

function Reply({ run, smart, pending }: { run: WorkflowRun; smart: SmartState; pending: NonNullable<SmartState["pending"]> }) {
  const draft = draftFor(run.id);
  const runId = run.id;
  const question = pending.kind === "question";
  const change = (next: Partial<typeof draft>) => {
    Object.assign(draft, next);
    signal.changed();
  };
  const field = (
    <textarea className="workflow-input" rows={4} maxLength={question ? 2_000 : 16_000} value={draft.reply}
      placeholder={question ? undefined : "Paste Freebuff’s completed answer here…"} onChange={(event) => change({ reply: event.target.value })} />
  );
  const submit = (
    <ActionButton runId={runId} primary clear disabled={!draft.reply.trim()} call={() => question
      ? api.answerSmart({ runId, answer: draft.reply })
      : api.replySmartFreebuff({ runId, reply: draft.reply, model: draft.model })}>
      {question ? "Submit answer" : "Submit reply"}
    </ActionButton>
  );
  if (pending.kind === "question") return (
    <>
      <p className="workflow-note">{pending.question}</p>
      <ModelField label="Your answer">{field}</ModelField>
      <div className="workflow-actions">{submit}</div>
    </>
  );
  const model = smart.selection[pending.stepId]?.model ?? "";
  const copy = async (item: "model" | "task") => {
    await api.copySmartFreebuff({ runId, item });
    draft.notice = item === "model" ? "/model copied. Paste it in Freebuff, select the model, then use Copy task." : "Task copied. Paste and send it in Freebuff.";
  };
  return (
    <>
      <p className="workflow-note">{`Freebuff is ready when you are. Recommended model: ${model || "Freebuff default"}.`}</p>
      <ol className="handoff-steps">
        <li>Open Freebuff, paste /model and press Enter.</li>
        <li>Choose the recommended model. The task is copied when you submit /model in the embedded terminal; paste and send it after selecting the model.</li>
        <li>Wait for the saved reply to be picked up, or paste it below and submit manually.</li>
      </ol>
      <ModelField label="Model used (optional)">
        <input className="workflow-input" maxLength={200} value={draft.model} onChange={(event) => change({ model: event.target.value })} />
      </ModelField>
      <ModelField label="Freebuff reply">{field}</ModelField>
      <div className="workflow-actions">
        <ActionButton runId={runId} call={() => api.freebuffUsageTimer({ runId, active: true })}>Start task timer</ActionButton>
        <ActionButton runId={runId} call={() => api.freebuffUsageTimer({ runId, active: false })}>Pause task timer</ActionButton>
        <ActionButton runId={runId} call={() => openTerminal({ runId, model, smartStepId: pending.stepId })}>Open Freebuff</ActionButton>
        <ActionButton runId={runId} call={() => copy("model")}>Copy /model</ActionButton>
        <ActionButton runId={runId} call={() => copy("task")}>Copy task</ActionButton>
        <ActionButton runId={runId} clear call={() => api.rerouteSmart(runId)}>Use another connector</ActionButton>
        {submit}
      </div>
    </>
  );
}

/** What a waiting Smart run needs from the user: an answer, a worker, a Freebuff reply, or a resume. */
export function SmartControls({ run, busy }: { run: WorkflowRun; busy: boolean }) {
  signal.use();
  const { smart } = run;
  if (!smart || run.status !== "waiting") return null;
  const draft = draftFor(run.id);
  const { pending } = smart;
  return (
    <section className="gate-controls">
      <ContinuousSummary run={run} />
      {!pending ? (
        <>
          <p className="workflow-note">{busy ? "Ready to resume when the active run finishes." : "Ready to resume."}</p>
          <div className="workflow-actions">
            <ActionButton runId={run.id} clear disabled={busy} call={() => api.resumeSmart(run.id)}>Resume</ActionButton>
          </div>
        </>
      ) : smart.proposedTask && pending.kind === "question"
        ? <Proposal run={run} smart={smart} question={pending.question} busy={busy} />
        : <Reply run={run} smart={smart} pending={pending} />}
      <p className="workflow-note" role="status">{draft.notice}</p>
      <p className="workflow-error" role="status">{draft.error}</p>
    </section>
  );
}
