import type { Connector, WorkspaceMode } from "./contracts.js";
import { isCliProvider } from "./editing.js";

/** Connectors ready to use in the sidebar. Others are available through Add connector. */
export function configuredConnectors(connectors: readonly Connector[]): Connector[] {
  return connectors.filter((connector) => connector.status === "detected" && !connector.hidden);
}

/** Connectors offered by the Chats composer: only connected connectors that work in this mode. */
export function composerConnectors(
  connectors: readonly Connector[],
  { mode, smart }: { mode: WorkspaceMode; smart: boolean },
): Connector[] {
  return configuredConnectors(connectors).filter((connector) =>
    connector.editOnly ? mode === "code" && !smart : connector.chatOnly ? mode === "chat" && !smart : isCliProvider(connector.id));
}
