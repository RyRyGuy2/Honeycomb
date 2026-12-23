import { useEffect } from "react";
import type { ComponentProps } from "react";
import type { WorkflowAgentStep, WorkflowDefinition, WorkflowGateStep, WorkflowProviderId, WorkflowStep } from "../../shared/contracts.js";
import { supportsWorktreeEditing } from "../../shared/editing.js";
import {
  MAX_GATE_REVISIONS, MAX_STEP_INPUTS, MAX_STEP_PROMPT, MAX_STEP_TIMEOUT_MS, MAX_WORKFLOW_STEPS, MIN_STEP_TIMEOUT_MS,
} from "../../shared/workflows.js";
import { catalogs } from "../connectors.js";
import { Field, NumberField } from "../fields.js";
import {
  addAgentStep, addGateStep, cancelEdit, changeDraft, changeStep, changeStepProvider, loadStepModels, moveStep, removeStep, saveWorkflow,
  workflowProviderOptions, workflowState,
} from "../workflows.js";
import { WorkflowMessages } from "./WorkflowParts.js";

function TextInput({ field, step, onText, ...input }: Omit<ComponentProps<"input">, "onChange"> & {
  field: string; step?: string; onText: (text: string) => void;
}) {
  return (
    <input {...input} className="workflow-input" type="text" autoComplete="off" data-field={field} data-step={step}
      onChange={(event) => onText(event.target.value)} />
  );
}

function Select<Value extends string>({ field, step, value, options, onSelect }: {
  field: string; step: string; value: Value; options: ReadonlyArray<readonly [Value, string]>; onSelect: (value: Value) => void;
}) {
  return (
    <select className="workflow-input" data-field={field} data-step={step} value={value} onChange={(event) => onSelect(event.target.value as Value)}>
      {options.map(([option, label]) => <option key={option} value={option}>{label}</option>)}
    </select>
  );
}

function AgentFields({ step, earlier }: { step: WorkflowAgentStep; earlier: WorkflowAgentStep[] }) {
  const { id, providerId } = step;
  const models = providerId === "freebuff" ? [] : catalogs[providerId]?.models ?? [];
  const connector = (
    <Field label="Connector">
      <Select<WorkflowProviderId> field="providerId" step={id} value={providerId} options={workflowProviderOptions(providerId)}
        onSelect={(value) => changeStepProvider(step, value)} />
    </Field>
  );
  return (
    <>
      {providerId === "freebuff" ? (
        <>
          {connector}
          <p className="workflow-note">
            Honeycomb copies the prompt when this step starts. Send it in Freebuff, then paste the reply into the workflow.
          </p>
        </>
      ) : (
        <>
          <div className="workflow-field-row">
            {connector}
            <Field label="Model">
              <TextInput field="model" step={id} maxLength={200} placeholder="Connector default" list={`workflow-models-${id}`} value={step.model}
                onText={(model) => changeStep(step, { model })} />
            </Field>
            <Field label="Thinking effort">
              <TextInput field="effort" step={id} maxLength={40} placeholder="Connector default" value={step.effort}
                onText={(effort) => changeStep(step, { effort })} />
            </Field>
          </div>
          <div className="workflow-field-row">
            <Field label="Mode" hint="Code uses the selected project. Chat has no project access.">
              <Select field="mode" step={id} value={step.mode} options={[["code", "Code"], ["chat", "Chat"]]}
                onSelect={(mode) => changeStep(step, mode === "chat" ? { mode, edit: false } : { mode })} />
            </Field>
            <Field label="Time limit (seconds)">
              <NumberField className="workflow-input workflow-number" data-field="timeoutSeconds" data-step={id} value={step.timeoutMs / 1000}
                min={MIN_STEP_TIMEOUT_MS / 1000} max={MAX_STEP_TIMEOUT_MS / 1000}
                onChange={(seconds) => changeStep(step, { timeoutMs: seconds * 1000 })} />
            </Field>
          </div>
          <datalist id={`workflow-models-${id}`} data-subagent-models={providerId}>
            {models.filter((model) => model.available).map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}
          </datalist>
          <label className="workflow-check">
            <input type="checkbox" data-field="edit" data-step={id} checked={step.edit}
              disabled={step.mode !== "code" || !supportsWorktreeEditing(providerId)}
              onChange={(event) => changeStep(step, event.target.checked ? { edit: true, mode: "code" } : { edit: false })} />
            <span>Edit in the workflow worktree</span>
          </label>
        </>
      )}
      <div className="workflow-inputs">
        <span className="workflow-field-label">Inputs</span>
        {!earlier.length && <span className="workflow-field-hint">No earlier step results to use.</span>}
        {earlier.map((candidate) => {
          const checked = step.inputs.includes(candidate.id);
          return (
            <label key={candidate.id} className="workflow-check">
              <input type="checkbox" data-field="input" data-step={id} data-input={candidate.id} checked={checked}
                disabled={!checked && step.inputs.length >= MAX_STEP_INPUTS}
                onChange={() => changeStep(step, {
                  inputs: checked ? step.inputs.filter((input) => input !== candidate.id) : [...step.inputs, candidate.id],
                })} />
              <span>{candidate.title}</span>
            </label>
          );
        })}
      </div>
      <Field label="Prompt"
        hint={`Up to ${MAX_STEP_PROMPT.toLocaleString("en-US")} characters. Earlier results and gate feedback are added automatically.`}>
        <textarea className="workflow-input" rows={4} maxLength={MAX_STEP_PROMPT} placeholder="What should this step do?" data-field="prompt" data-step={id}
          value={step.prompt} onChange={(event) => changeStep(step, { prompt: event.target.value })} />
      </Field>
      <Field label="Output name">
        <TextInput field="output" step={id} maxLength={60} placeholder="Optional, for example plan" value={step.output}
          onText={(output) => changeStep(step, { output })} />
      </Field>
    </>
  );
}

function GateFields({ step, earlier, preceding }: { step: WorkflowGateStep; earlier: WorkflowAgentStep[]; preceding?: WorkflowStep }) {
  const reviewers: Array<[string, string]> = [["", "Human review"]];
  if (preceding?.kind === "agent" && preceding.providerId !== "freebuff" && !preceding.edit) reviewers.push([preceding.id, preceding.title]);
  if (step.judgeStepId && !reviewers.some(([id]) => id === step.judgeStepId)) reviewers.push([step.judgeStepId, "Reviewer unavailable"]);
  return (
    <>
      <div className="workflow-field-row">
        <Field label="Feedback goes to">
          <Select field="feedbackStepId" step={step.id} value={step.feedbackStepId} options={earlier.map((entry) => [entry.id, entry.title] as const)}
            onSelect={(feedbackStepId) => changeStep(step, { feedbackStepId })} />
        </Field>
        <Field label="Allowed revisions">
          <NumberField className="workflow-input workflow-number" data-field="maxRevisions" data-step={step.id} value={step.maxRevisions}
            min={0} max={MAX_GATE_REVISIONS} onChange={(maxRevisions) => changeStep(step, { maxRevisions })} />
        </Field>
      </div>
      <Field label="Reviewer" hint="An automatic reviewer runs immediately before the gate and takes the worker’s result as input.">
        <Select field="judgeStepId" step={step.id} value={step.judgeStepId ?? ""} options={reviewers}
          onSelect={(judge) => changeStep(step, { judgeStepId: judge || undefined })} />
      </Field>
    </>
  );
}

function StepCard({ draft, step, index }: { draft: WorkflowDefinition; step: WorkflowStep; index: number }) {
  const { id, title } = step;
  const earlier = draft.steps.slice(0, index).filter((entry) => entry.kind === "agent");
  return (
    <section className="workflow-step-editor" data-step-id={id}>
      <div className="workflow-step-head">
        <span className="workflow-step-index">{index + 1}</span>
        <TextInput field="title" step={id} maxLength={80} value={title} onText={(text) => changeStep(step, { title: text })} />
        <span className="workflow-step-kind">{step.kind === "agent" ? "Subagent" : "Review gate"}</span>
        <div className="workflow-step-controls">
          <button type="button" className="button button-small" data-action="step-up" data-step={id} aria-label={`Move up ${title}`}
            disabled={index === 0} onClick={() => moveStep(draft, index, -1)}>Move up</button>
          <button type="button" className="button button-small" data-action="step-down" data-step={id} aria-label={`Move down ${title}`}
            disabled={index === draft.steps.length - 1} onClick={() => moveStep(draft, index, 1)}>Move down</button>
          <button type="button" className="button button-small" data-action="step-remove" data-step={id} aria-label={`Remove ${title}`}
            onClick={() => removeStep(draft, id)}>Remove</button>
        </div>
      </div>
      {step.kind === "agent" ? <AgentFields step={step} earlier={earlier} />
        : <GateFields step={step} earlier={earlier} preceding={draft.steps[index - 1]} />}
    </section>
  );
}

export function WorkflowEditor({ draft, existing }: { draft: WorkflowDefinition; existing: boolean }) {
  useEffect(() => loadStepModels(draft));
  const { busy } = workflowState;
  const full = draft.steps.length >= MAX_WORKFLOW_STEPS;
  return (
    <>
      <div className="library-header">
        <h1 tabIndex={-1}>{existing ? "Edit workflow" : "New workflow"}</h1>
        <p>Steps run in order. Human review gates pause the run for your decision.</p>
      </div>
      <WorkflowMessages />
      <Field label="Name">
        <TextInput field="workflow-name" maxLength={80} value={draft.name} onText={(name) => changeDraft(draft, { name })} />
      </Field>
      <Field label="Description">
        <TextInput field="workflow-description" maxLength={400} value={draft.description} onText={(description) => changeDraft(draft, { description })} />
      </Field>
      {draft.steps.map((step, index) => <StepCard key={step.id} draft={draft} step={step} index={index} />)}
      <div className="workflow-actions">
        <button type="button" className="button" data-action="add-agent" disabled={full} onClick={() => addAgentStep(draft)}>Add subagent</button>
        <button type="button" className="button" data-action="add-gate" disabled={full || !draft.steps.some((step) => step.kind === "agent")}
          onClick={() => addGateStep(draft)}>Add review gate</button>
        <button type="button" className="button button-primary" data-action="save-workflow" disabled={busy} onClick={() => void saveWorkflow(draft)}>
          {busy ? "Saving…" : "Save workflow"}
        </button>
        <button type="button" className="button" data-action="cancel-edit" disabled={busy} onClick={() => cancelEdit(draft)}>Cancel</button>
      </div>
      <p className="workflow-note">Workflow files are data: no shell commands, environment variables, paths or secrets.</p>
    </>
  );
}
