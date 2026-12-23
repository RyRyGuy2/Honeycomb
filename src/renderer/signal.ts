import { useSyncExternalStore } from "react";
import { flushSync } from "react-dom";

/**
 * A change counter for module state. Views keep their state in plain variables, call `changed()`
 * after updating it, and components call `use()` to render again.
 */
export function createSignal() {
  let version = 0;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  return {
    changed() {
      version++;
      for (const listener of [...listeners]) listener();
    },
    use: () => useSyncExternalStore(subscribe, () => version),
  };
}

/** Applies pending changes to the page now, for code that measures or focuses what it just showed. */
export function flushChanges() {
  flushSync(() => {});
}
