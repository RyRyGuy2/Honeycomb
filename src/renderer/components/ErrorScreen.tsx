import { Component } from "react";
import type { ReactNode } from "react";
import { api } from "../state.js";

function report(error: unknown) {
  const { message, stack } = error instanceof Error ? error : { message: String(error), stack: undefined };
  void api.reportError({ message, ...(stack && { stack }) }).catch(() => {});
}

/** Records errors from events and promises, which React does not catch. */
export function reportErrors() {
  window.addEventListener("error", (event) => report(event.error ?? event.message));
  window.addEventListener("unhandledrejection", (event) => report(event.reason));
}

/** Replaces a broken screen with a way back, instead of leaving an empty window. */
export class ErrorScreen extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(error: unknown) {
    report(error);
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main className="error-screen" role="alert">
        <h1>Something went wrong</h1>
        <p>Your chats are saved, and running tasks continue. Reload to carry on.</p>
        <button type="button" className="button button-primary" onClick={() => void api.reloadWindow()}>Reload Honeycomb</button>
      </main>
    );
  }
}
