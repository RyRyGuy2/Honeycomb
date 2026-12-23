import { focusFirst } from "../dom.js";
import { providerNames } from "../labels.js";
import {
  apply, closeApplyReview, closeContinuation, continuation, continuationPreview, continuationProviders, editContinuation, loadApplyReview, setPreviewOpen,
  startContinuation,
} from "../reviews.js";
import { appSignal } from "../state.js";

function ContextOption({ field, children }: { field: "includeResult" | "includeFiles" | "includeTests"; children: string }) {
  return (
    <label>
      <input type="checkbox" id={`continue-${field.replace("include", "include-").toLowerCase()}`} checked={continuation[field]}
        onChange={(event) => editContinuation({ [field]: event.target.checked })} />
      {" "}{children}
    </label>
  );
}

export function ContinueDialog() {
  appSignal.use();
  const { provider, model, effort, brief, starting } = continuation;
  const { continuous, label, packet, status, ready } = continuationPreview();
  const providers = continuationProviders();
  return (
    <dialog id="continue-dialog" className="apply-dialog continue-dialog" aria-labelledby="continue-title"
      onCancel={(event) => { if (starting) event.preventDefault(); }}>
      <h2 id="continue-title">{continuous ? "Resume continuous job" : "Continue with another connector"}</h2>
      <p id="continue-source" className="diff-meta">{label}</p>
      <div id="continue-fields" className="workflow-field-row" hidden={continuous}>
        <label className="model-field">
          Connector{" "}
          <select id="continue-provider" className="connector-input" disabled={continuous || !providers.length} value={provider}
            onChange={(event) => editContinuation({ provider: event.target.value })}>
            {providers.length ? providers.map((entry) => <option key={entry.id} value={entry.id}>{providerNames[entry.id]}</option>)
              : <option value="">No editing connector is installed</option>}
          </select>
        </label>
        <label className="model-field">
          Model{" "}
          <input id="continue-model" className="connector-input" maxLength={200} placeholder="Connector default" value={model}
            onChange={(event) => editContinuation({ model: event.target.value })} />
        </label>
        <label className="model-field">
          Thinking level{" "}
          <input id="continue-effort" className="connector-input" maxLength={40} placeholder="Connector default" value={effort}
            onChange={(event) => editContinuation({ effort: event.target.value })} />
        </label>
      </div>
      <label id="continue-brief-field" className="model-field" htmlFor="continue-brief" hidden={continuous}>
        Instructions for the next connector{" "}
        <textarea id="continue-brief" className="workflow-input" rows={3} maxLength={4000} value={brief}
          placeholder="Continue the remaining work. Verify the current state before editing."
          onChange={(event) => editContinuation({ brief: event.target.value })} />
      </label>
      <fieldset id="continue-context" className="continue-context" hidden={continuous}>
        <legend>Context to send</legend>
        <ContextOption field="includeResult">Previous result</ContextOption>
        <ContextOption field="includeFiles">Changed files</ContextOption>
        <ContextOption field="includeTests">Recorded tests</ContextOption>
      </fieldset>
      <p id="continue-status" className="diff-note" role="status">{status}</p>
      <details id="continue-packet-details" className="tool-activity" hidden={continuous} open={continuation.previewOpen}
        onToggle={(event) => setPreviewOpen(event.currentTarget.open)}>
        <summary>Preview task packet</summary>
        <pre id="continue-packet" className="diff-patch" tabIndex={0} aria-label="Task packet preview">{packet}</pre>
      </details>
      <div className="workflow-actions">
        <button type="button" id="continue-close" className="button" ref={focusFirst} onClick={closeContinuation}>Cancel</button>
        <button type="button" id="continue-start" className="button button-primary" disabled={!ready || starting} onClick={() => void startContinuation()}>
          {continuous ? "Resume continuous job" : "Start in this worktree"}
        </button>
      </div>
    </dialog>
  );
}

export function ApplyDialog() {
  appSignal.use();
  const { busy, done } = apply;
  return (
    <dialog id="apply-dialog" className="apply-dialog" aria-labelledby="apply-title" onCancel={(event) => { if (busy) event.preventDefault(); }}>
      <h2 id="apply-title">Apply reviewed changes</h2>
      <p id="apply-target" className="diff-meta">{apply.target}</p>
      <pre id="apply-patch" className="diff-patch" tabIndex={0} aria-label="Proposed changes">{apply.patch}</pre>
      {apply.foundKey && !done && (
        <p id="apply-key-warning" className="key-warning" role="alert">
          <strong>These changes add {apply.foundKey}.</strong> Once committed, it stays in the project’s history and is shared when you push. Cancel and take it out unless it is meant to be there.
        </p>
      )}
      <p id="apply-status" role="status">{apply.status}</p>
      <div className="workflow-actions">
        <button type="button" id="apply-close" className="button" ref={focusFirst} disabled={busy} onClick={closeApplyReview}>{done ? "Close" : "Cancel"}</button>
        <button type="button" id="apply-refresh" className="button" hidden={done} disabled={busy} onClick={() => void loadApplyReview()}>Refresh review</button>
        <button type="button" id="apply-confirm" className="button button-primary" hidden={done} disabled={busy || !apply.token}
          onClick={() => void loadApplyReview(true)}>{apply.foundKey ? "Apply anyway" : "Apply reviewed changes"}</button>
      </div>
    </dialog>
  );
}
