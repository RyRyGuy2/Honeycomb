import { Fragment, useEffect, useRef, useState } from "react";
import type { RuntimeRunView } from "../../shared/runtime.js";
import { messageOf } from "../dom.js";

const api = window.honeycomb;
const FINISHED = ["completed", "failed", "cancelled", "interrupted"];

function RunBody({ run }: { run: RuntimeRunView }) {
  return (
    <>
      <section className="runtime-run-meta">
        <p className="runtime-run-goal">{run.goal}</p>
        <p className="runtime-run-detail">{`${run.projectPath} · ${run.runUrl}`}</p>
        {run.plan && <p className="runtime-run-detail">{`Plan: ${run.plan.summary}`}</p>}
        {run.reason && <p className="runtime-run-detail">{`Reason: ${run.reason}`}</p>}
        {run.error && <p className="runtime-run-error">{`Observed: ${run.error}`}</p>}
        {run.waitingReason && <p className="runtime-run-detail">{`Waiting for: ${run.waitingReason}`}</p>}
        {run.summary && <p className="runtime-run-detail">{run.summary}</p>}
      </section>
      {run.assignments.length > 0 && (
        <section className="runtime-run-assignments">
          <h3>Assignments</h3>
          {run.assignments.map((assignment, index) => {
            const route = [assignment.connector, assignment.model].filter(Boolean).join("/");
            return (
              <article key={index} className="runtime-run-assignment" data-status={assignment.status}>
                <h4>{`${assignment.title} · ${assignment.status}`}</h4>
                {route && <p className="runtime-run-detail">{route}</p>}
                {assignment.attempts.map((attempt) => (
                  <Fragment key={attempt.id}>
                    <p className="runtime-run-attempt">
                      {`Attempt ${attempt.generation} · ${attempt.workerKind} · ${attempt.status}${attempt.worktree ? ` · ${attempt.worktree.path}` : ""}`}
                    </p>
                    {attempt.result && <pre className="runtime-run-result">{attempt.result.slice(0, 2_000)}</pre>}
                  </Fragment>
                ))}
                {assignment.result && <pre className="runtime-run-result">{assignment.result.slice(0, 4_000)}</pre>}
              </article>
            );
          })}
        </section>
      )}
      {run.result && (
        <section className="runtime-run-result-section">
          <h3>Result</h3>
          <pre className="runtime-run-result">{run.result.slice(0, 20_000)}</pre>
        </section>
      )}
      {run.artifacts.length > 0 && (
        <section className="runtime-run-artifacts">
          <h3>Artifacts</h3>
          <ul>
            {run.artifacts.map((artifact, index) => (
              <li key={index}>{[artifact.kind, artifact.path, artifact.sha256?.slice(0, 12)].filter(Boolean).join(" · ")}</li>
            ))}
          </ul>
        </section>
      )}
      {run.events.length > 0 && (
        <section className="runtime-run-events">
          <h3>History</h3>
          <ol>
            {run.events.slice(-25).map((event, index) => (
              <li key={index}>{[event.type, typeof event.data.text === "string" ? event.data.text : ""].filter(Boolean).join(" · ")}</li>
            ))}
          </ol>
        </section>
      )}
    </>
  );
}

/**
 * The canonical MCP run view. It reads the background runtime through the desktop IPC bridge, so a
 * deep link or notification opens the same durable run every client sees.
 */
export function RuntimeRunDialog() {
  const dialog = useRef<HTMLDialogElement>(null);
  /** Each link opens a new request, even for the run already shown. */
  const [target, setTarget] = useState<{ runId?: string }>();
  const [run, setRun] = useState<RuntimeRunView>();
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [cancelling, setCancelling] = useState(false);

  useEffect(() => api.onRuntimeRun(({ runId }) => setTarget({ runId })), []);
  useEffect(() => {
    if (!target) return;
    if (!dialog.current?.open) dialog.current?.showModal();
    let current = true;
    async function load(first: boolean) {
      try {
        const next = await api.runtimeRun(target?.runId);
        if (!current) return;
        setRun(next);
        setError("");
      } catch (reason) {
        // A failed refresh keeps the last known run on screen.
        if (!current || !first) return;
        setRun(undefined);
        setError(messageOf(reason, "The runtime did not answer."));
      }
      setLoaded(true);
    }
    void load(true);
    const refresh = setInterval(() => void load(false), 2_500);
    return () => { current = false; clearInterval(refresh); };
  }, [target]);

  async function cancel() {
    if (!target?.runId) return;
    setCancelling(true);
    try {
      await api.runtimeCancel(target.runId);
      setTarget({ runId: target.runId });
    } catch (reason) {
      setError(messageOf(reason, "Cancel failed."));
    } finally {
      setCancelling(false);
    }
  }

  const status = run?.status ?? (loaded ? "failed" : undefined);
  return (
    <dialog ref={dialog} className="runtime-run-dialog" aria-labelledby="runtime-run-title" onClose={() => setTarget(undefined)}>
      <header className="runtime-run-header">
        <h2 id="runtime-run-title">Honeycomb run</h2>
        <span id="runtime-run-status" className="runtime-run-status" data-status={status}>{run?.status ?? (loaded ? "Not found" : "")}</span>
        <button type="button" className="button" onClick={() => dialog.current?.close()}>Close</button>
      </header>
      <div id="runtime-run-body" className="runtime-run-body">
        {error && <p className="runtime-run-error">{error}</p>}
        {run ? <RunBody run={run} /> : loaded && <p>No accessible run was found for this link.</p>}
      </div>
      <footer className="runtime-run-footer">
        <button type="button" className="button" onClick={() => setTarget({ ...target })}>Refresh</button>
        <button type="button" id="runtime-run-cancel" className="button" disabled={cancelling}
          hidden={loaded && (!run || FINISHED.includes(run.status))} onClick={() => void cancel()}>Cancel run</button>
      </footer>
    </dialog>
  );
}
