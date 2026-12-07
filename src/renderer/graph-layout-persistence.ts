import type { HoneycombApi } from "../shared/contracts.js";
import type { GraphLayout } from "../shared/agent-graph.js";
import type { WorkflowGraphLayout, WorkflowGraphScope } from "../shared/workflow-graph.js";

/** A revision-checked layout store. Both workflow views and graph definitions use this contract. */
export interface LayoutPersistenceStore<T> {
  load: () => Promise<{ revision: number; data: T } | undefined>;
  save: (layout: T, expectedRevision: number) => Promise<{ revision: number }>;
}

/** Serialize debounced layout writes and never overwrite a concurrent edit. */
export function createLayoutPersistence<T>(options: {
  store: LayoutPersistenceStore<T>;
  restore: (layout: T) => boolean;
  status: (message: string) => void;
  initialRevision?: number;
}) {
  let revision = options.initialRevision ?? 0;
  let loaded = options.initialRevision !== undefined;
  let failed = false;
  let saving = false;
  let pending: T | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function schedule() {
    if (!loaded || failed || saving) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = undefined; void flush(); }, 250);
  }

  async function load() {
    try {
      const saved = await options.store.load();
      revision = saved?.revision ?? 0;
      loaded = true;
      if (saved && !pending) options.restore(saved.data);
      if (pending) schedule();
    } catch {
      failed = true;
      options.status("Could not load the saved layout. Reopen the graph to retry.");
    }
  }

  async function flush() {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (!loaded || failed || saving) return;
    saving = true;
    try {
      while (pending) {
        const layout = pending;
        pending = undefined;
        try {
          const saved = await options.store.save(layout, revision);
          revision = saved.revision;
        } catch {
          pending ??= layout;
          failed = true;
          options.status("Could not save the layout. Reopen the graph to reload it.");
          return;
        }
      }
      options.status("Layout saved.");
    } finally {
      saving = false;
    }
  }

  return {
    load,
    change(layout: T) {
      pending = layout;
      schedule();
    },
    flush,
    isFailed: () => failed,
    revision: () => revision,
  };
}

/** Serialize debounced layout writes for the read-only workflow graph. */
export function createGraphLayoutPersistence(options: {
  api: Pick<HoneycombApi, "readWorkflowGraphLayout" | "saveWorkflowGraphLayout">;
  scope: WorkflowGraphScope;
  restore: (layout: WorkflowGraphLayout) => boolean;
  status: (message: string) => void;
}) {
  return createLayoutPersistence<WorkflowGraphLayout>({
    restore: options.restore,
    status: options.status,
    store: {
      load: async () => {
        const saved = await options.api.readWorkflowGraphLayout(options.scope);
        return saved ? { revision: saved.revision, data: { positions: saved.data.positions, viewport: saved.data.viewport } } : undefined;
      },
      save: async (layout, expectedRevision) => {
        const saved = await options.api.saveWorkflowGraphLayout({
          scope: options.scope, layout, expectedRevision,
        });
        return { revision: saved.revision };
      },
    },
  });
}

/** Persist the layout of a graph definition, including a draft that was just saved. */
export function createAgentGraphLayoutPersistence(options: {
  api: Pick<HoneycombApi, "readAgentGraphLayout" | "saveAgentGraphLayout">;
  graphId: string;
  restore: (layout: GraphLayout) => boolean;
  status: (message: string) => void;
  initialRevision?: number;
}) {
  return createLayoutPersistence<GraphLayout>({
    restore: options.restore,
    status: options.status,
    initialRevision: options.initialRevision,
    store: {
      load: async () => {
        const saved = await options.api.readAgentGraphLayout(options.graphId);
        return saved ? { revision: saved.revision, data: saved.data } : undefined;
      },
      save: async (layout, expectedRevision) => {
        const saved = await options.api.saveAgentGraphLayout({ layout, expectedRevision });
        return { revision: saved.revision };
      },
    },
  });
}
