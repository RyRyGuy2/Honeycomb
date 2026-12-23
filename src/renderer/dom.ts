/** Marks the control a modal dialog focuses first. React's autoFocus would focus it on mount instead. */
export function focusFirst(node: HTMLElement | null) {
  node?.setAttribute("autofocus", "");
}

/** Strips Electron's IPC prefix so an error reads as the message Honeycomb wrote. */
export function messageOf(error: unknown, fallback: string) {
  if (!(error instanceof Error)) return fallback;
  return error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
}

export function errorText(error: unknown) {
  return messageOf(error, String(error));
}
