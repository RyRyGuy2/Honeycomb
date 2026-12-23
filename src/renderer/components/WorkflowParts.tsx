import { useState } from "react";
import type { Run, WorkflowAgentStep, WorkflowGateStep, WorkflowRun } from "../../shared/contracts.js";
import { MAX_FREEBUFF_REPLY, MAX_GATE_FEEDBACK } from "../../shared/workflows.js";
import { Field } from "../fields.js";
import { providerNames, statusLabels, workflowAgentLabel, workflowStepLabels } from "../labels.js";
import { openTerminal } from "../smart/terminal.js";
import { showError } from "../workspace.js";
import {
  continueParkedWorkflow, copyFreebuffPrompt, decideGate, isWaitingForFreebuff, parkedRouteChoices, parkedStep, setFreebuffReply, setGateFeedback,
  submitFreebuffReply, workflowHandoff, workflowState,
} from "../workflows.js";
import { ActivityClock, AgentReply, RunActivity, RunTests } from "./Feed.js";

export function WorkflowMessages() {
  const { error, note } = workflowState;
  return (
    <>
      {error && <p className="workflow-error">{error}</p>}
      {note && <p className="workflow-note">{note}</p>}
    </>
  );
}

function GateControls({ run, gate }: { run: WorkflowRun; gate: WorkflowGateStep }) {
  const key = `${run.id}:${gate.id}`;
  const feedback = workflowState.gateFeedback.get(key) ?? "";
  const target = run.definition.steps.find((entry) => entry.id === gate.feedbackStepId);
  return (
    <div className="gate-controls">
      <h3>Review decision</h3>
      {target && <p className="workflow-field-hint">{`Rejecting sends your feedback to “${target.title}” and re-runs it.`}</p>}
      <textarea className="workflow-input" rows={3} maxLength={MAX_GATE_FEEDBACK} placeholder="What should change before this gate passes?"
        data-field="gate-feedback" data-gate-step={gate.id} value={feedback} onChange={(event) => setGateFeedback(key, event.target.value)} />
      <div className="workflow-actions">
        <button type="button" className="button button-primary" data-action="approve-gate" disabled={workflowState.busy}
          onClick={() => decideGate(run, gate, "approved")}>Approve and continue</button>
        <button type="button" className="button" data-action="reject-gate" disabled={workflowState.busy || !feedback.trim()}
          onClick={() => decideGate(run, gate, "rejected")}>Send feedback back</button>
      </div>
    </div>
  );
}

function FreebuffHandoff({ run, stepId }: { run: WorkflowRun; stepId: string }) {
  const key = `${run.id}:${stepId}`;
  const reply = workflowState.freebuffReplies.get(key) ?? "";
  const step = run.definition.steps.find((entry) => entry.id === stepId);
  return (
    <div className="gate-controls">
      <p className="workflow-note" role="status">
        Send the copied prompt in Freebuff. Honeycomb checks for a completed reply automatically; if it does not appear, paste it below and submit.
      </p>
      <ol className="handoff-steps">
        <li>Open Freebuff or choose Copy Freebuff prompt below to copy the task.</li>
        <li>Switch to Freebuff, paste the task and send it. Wait for the completed answer.</li>
        <li>Honeycomb looks for the completed answer. If it does not appear automatically, paste it below and choose Submit reply and continue.</li>
      </ol>
      <Field label="Freebuff reply">
        <textarea className="workflow-input" rows={4} maxLength={MAX_FREEBUFF_REPLY} placeholder="Paste Freebuff’s completed answer here…"
          value={reply} onChange={(event) => setFreebuffReply(key, event.target.value)} />
      </Field>
      <div className="workflow-actions">
        {step?.kind === "agent" && step.providerId === "freebuff" && (
          <button type="button" className="button" disabled={workflowState.busy}
            onClick={() => void openTerminal({ runId: run.id, stepId, model: step.model ?? "" }).catch(showError)}>Open Freebuff</button>
        )}
        <button type="button" className="button" data-action="copy-freebuff-prompt" data-step={stepId} disabled={workflowState.busy}
          onClick={() => copyFreebuffPrompt(run, stepId)}>Copy Freebuff prompt</button>
        <button type="button" className="button button-primary" data-action="submit-freebuff-reply" data-step={stepId}
          disabled={workflowState.busy || !reply.trim()} onClick={() => submitFreebuffReply(run, stepId)}>Submit reply and continue</button>
      </div>
    </div>
  );
}

function ParkedHandoff({ run, step }: { run: WorkflowRun; step: WorkflowAgentStep }) {
  const [chosen, setChosen] = useState("");
  const [model, setModel] = useState("");
  const choices = parkedRouteChoices(step);
  const provider = choices.find((entry) => entry.id === chosen)?.id ?? choices[0]?.id ?? "";
  const reason = workflowHandoff(run)?.reason ?? run.steps[run.currentIndex]?.detail;
  const disabled = workflowState.busy || !choices.length;
  return (
    <div className="gate-controls parked-continue">
      <h3>Continue on another route</h3>
      {reason && <p className="workflow-note">{reason}</p>}
      <p className="workflow-field-hint">
        The worktree is kept. Choose an available route to continue the remaining work; nothing restarts until you choose.
      </p>
      <select className="workflow-input" data-field="parked-provider" aria-label="Continue connector" disabled={disabled} value={provider}
        onChange={(event) => setChosen(event.target.value)}>
        {choices.length ? choices.map((entry) => <option key={entry.id} value={entry.id}>{providerNames[entry.id]}</option>)
          : <option value="">No suitable connector is installed</option>}
      </select>
      <input className="workflow-input" type="text" data-field="parked-model" placeholder="Model (optional)" maxLength={200} disabled={disabled}
        value={model} onChange={(event) => setModel(event.target.value)} />
      <div className="workflow-actions">
        <button type="button" className="button button-primary" data-action="continue-workflow" data-step={step.id} disabled={disabled}
          onClick={() => continueParkedWorkflow(run, provider, model.trim())}>Continue on route</button>
      </div>
    </div>
  );
}

/** What a waiting step of an ordinary workflow needs from the user, if anything. */
export function waitingControls(run: WorkflowRun) {
  const step = run.definition.steps[run.currentIndex];
  const parked = parkedStep(run);
  if (!step || run.status !== "waiting") return null;
  if (step.kind === "gate") return <GateControls run={run} gate={step} />;
  if (isWaitingForFreebuff(run)) return <FreebuffHandoff run={run} stepId={step.id} />;
  return parked ? <ParkedHandoff run={run} step={parked} /> : null;
}

/** One agent step in a workflow's chat, following its run while it works. */
export function WorkflowChatStep({ step, state, run }: { step: WorkflowAgentStep; state: WorkflowRun["steps"][number]; run?: Run }) {
  const status = run && state.status === "running" ? statusLabels[run.status] : workflowStepLabels[state.status];
  const author = run ? `${run.providerName} · ${run.model || run.modelOverride || step.model || "Connector default"}` : workflowAgentLabel(step);
  const active = state.status === "running" && (!run || run.status === "running");
  const events = run?.events ?? [];
  const updates = [Date.parse(run?.startedAt ?? state.startedAt ?? ""), ...events.filter((event) => event.type !== "started")
    .map((event) => Date.parse(event.type === "message" ? event.updatedAt ?? event.at : event.at))].filter(Number.isFinite);
  const lastTool = events.findLast((event) => event.type === "tool_call" || event.type === "tool_result");
  const lastError = events.findLast((event) => event.type === "error");
  const error = state.detail || (lastError?.type === "error" ? lastError.text : undefined);
  return (
    <section className="workflow-chat-step" data-worker-run-id={state.runId} aria-label={step.title}>
      <h2>{step.title}</h2>
      <p className="workflow-step-meta">{`${author} · ${status}`}</p>
      {active && updates.length > 0 && <ActivityClock at={updates.reduce((latest, at) => Math.max(latest, at))} />}
      {active && lastTool && "text" in lastTool && lastTool.text && <p className="workflow-step-meta">{lastTool.text.split("\n", 1)[0]}</p>}
      {state.freebuffReply && <AgentReply author="Freebuff" text={state.freebuffReply} />}
      {run && (
        <>
          {events.map((event, index) => event.type === "message" && event.text.trim()
            ? <AgentReply key={index} author={run.providerName} text={event.text} /> : null)}
          <RunTests run={run} />
          <RunActivity run={run} />
        </>
      )}
      {error && <p className={state.status === "failed" || run?.status === "failed" ? "workflow-error" : "workflow-note"}>{error}</p>}
    </section>
  );
}
