import { configuredConnectors } from "../../shared/connectors.js";
import { about, aboutSignal, dismissWelcome, openLegal } from "../about.js";
import { focusPrompt } from "../composer.js";
import { openCatalog } from "../connectors.js";
import { app } from "../state.js";
import { browseForProject, showView, workspace } from "../workspace.js";

/** The first-run list. It goes away after the first message, or when it is closed. */
export function GettingStarted() {
  aboutSignal.use();
  if (!about.info || about.info.welcomed || app.runs.size || app.workflowRuns.size) return null;
  const connected = configuredConnectors(app.connectors).some((connector) => connector.status === "detected" && connector.signedIn !== false);
  const steps = [
    { done: connected, title: "Connect an agent", detail: "Install Claude Code, Codex or another connector, then sign in.",
      action: "Open Connectors", run: () => { showView("connectors"); openCatalog(); } },
    ...(workspace.mode === "code" ? [{ done: Boolean(workspace.folder), title: "Choose a project", detail: "Pick the folder the agent should look at.",
      action: "Choose folder", run: () => void browseForProject() }] : []),
    { done: false, title: "Send your first task", detail: "The agent only reads unless you allow editing.", action: "Write a task", run: focusPrompt },
  ];
  const next = steps.findIndex((step) => !step.done);
  return (
    <section id="getting-started" className="getting-started" aria-labelledby="getting-started-title">
      <h3 id="getting-started-title">Getting started</h3>
      <ol>
        {steps.map(({ done, title, detail, action, run }, index) => (
          <li key={title} data-done={done}>
            <span className="getting-started-mark" aria-hidden="true">{done ? "✓" : index + 1}</span>
            <span><strong>{title}</strong>{done && <span className="visually-hidden"> (done)</span>}<small>{detail}</small></span>
            {index === next && <button type="button" className="button button-small" onClick={run}>{action}</button>}
          </li>
        ))}
      </ol>
      <p>
        Your messages go to the connector you choose, and nowhere else.{" "}
        <button type="button" className="link-button" onClick={() => void openLegal("privacy")}>Privacy</button>{" · "}
        <button type="button" className="link-button" onClick={dismissWelcome}>Hide this list</button>
      </p>
    </section>
  );
}
