import type { ProviderId } from "../shared/contracts.js";
import { isCliProvider } from "../shared/editing.js";
import { composer } from "./composer.js";
import { app } from "./state.js";

/** The connector a send would use. Manual handoffs have no runnable connector of their own. */
export function chatProviderId(): ProviderId {
  const value = composer.provider;
  return value.startsWith("chat:") || isCliProvider(value) ? value as ProviderId : "codex";
}

export function isFreecodeHidden() {
  return app.connectors.some((connector) => connector.id === "freecode" && connector.hidden);
}

/** Freebuff and Freecode are manual terminal handoffs rather than runs Honeycomb starts. */
export function handoffProvider(): "freebuff" | "freecode" | undefined {
  if (composer.provider === "freebuff") return "freebuff";
  return composer.provider === "freecode" && !isFreecodeHidden() ? "freecode" : undefined;
}
