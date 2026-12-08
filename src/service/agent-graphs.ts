import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GRAPH_VERSION, isGraphId, projectWorkflow, validateGraph, validateGraphExecution, validateGraphLayout } from "../shared/agent-graph.js";
import type { GraphDefinition, GraphExecution, GraphLayout, GraphMigrationReport, StoredGraph } from "../shared/agent-graph.js";
import type { WorkflowGraphScope } from "../shared/workflow-graph.js";
import { validateWorkflow } from "../shared/workflows.js";
import type { createWorkflowStore } from "./workflows.js";

const MAX_FILE_BYTES = 1_000_000;
const GRAPH_FILE = /^[a-z0-9][a-z0-9-]{0,63}\.json$/;

function legacyGraphId(workflowId: string) {
  return `legacy-${createHash("sha256").update(workflowId).digest("hex").slice(0, 32)}`;
}

function viewGraphId(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid graph view.");
  const scope = value as Record<string, unknown>;
  if (Object.keys(scope).some((key) => key !== "kind" && key !== "id") ||
      (scope.kind !== "workflow" && scope.kind !== "run") || typeof scope.id !== "string" ||
      !/^[a-z0-9][a-z0-9-]{0,127}$/i.test(scope.id)) throw new Error("Invalid graph view.");
  return `view-${createHash("sha256").update(`${scope.kind}:${scope.id}`).digest("hex").slice(0, 32)}`;
}

/** Scan the current workflow library and report malformed files as well as migration conflicts. */
export async function migrateSavedWorkflows(graphs: ReturnType<typeof createAgentGraphStore>,
  workflows: ReturnType<typeof createWorkflowStore>): Promise<GraphMigrationReport> {
  const scanned = await workflows.listWithIssues();
  const definitions = scanned.workflows.map(({ updatedAt: _updatedAt, ...definition }) => definition);
  const report = await graphs.migrateWorkflows(definitions);
  return { ...report, issues: [...scanned.issues.map(({ file, error }) => ({ source: file, error })), ...report.issues] };
}

/** Definitions and layouts are independent, versioned app-data records. */
export function createAgentGraphStore(userData: () => string) {
  const root = () => join(userData(), "agent-graphs");
  type Kind = "definitions" | "layouts" | "views" | "executions";
  const directory = (kind: Kind) => join(root(), kind);
  async function checkDirectory(path: string) {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Graph storage must be a regular directory.");
  }
  let pending: Promise<unknown> = Promise.resolve();
  function mutate<T>(operation: () => Promise<T>): Promise<T> {
    const result = pending.then(operation);
    pending = result.catch(() => {});
    return result;
  }

  async function read<T>(kind: Kind, graphId: string, parse: (value: unknown) => T): Promise<StoredGraph<T> | undefined> {
    if (!isGraphId(graphId)) throw new Error("Invalid graph id.");
    const path = join(directory(kind), `${graphId}.json`);
    try {
      await checkDirectory(root());
      await checkDirectory(directory(kind));
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink()) throw new Error("Graph file must be a regular file.");
      if (info.size > MAX_FILE_BYTES) throw new Error("Graph file is too large.");
      const value: unknown = JSON.parse(await readFile(path, "utf8"));
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid graph file.");
      const raw = value as Record<string, unknown>;
      if (Object.keys(raw).some((key) => !["version", "revision", "data"].includes(key)) || raw.version !== GRAPH_VERSION ||
          typeof raw.revision !== "number" || !Number.isSafeInteger(raw.revision) || raw.revision < 1) {
        throw new Error("Unsupported or invalid graph file.");
      }
      const data = parse(raw.data);
      const storedId = kind === "definitions" ? (data as GraphDefinition).id
        : kind === "executions" ? (data as GraphExecution).id : (data as GraphLayout).graphId;
      if (storedId !== graphId) throw new Error("Graph file id does not match its name.");
      return { version: GRAPH_VERSION, revision: raw.revision, data };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  const readGraph = (graphId: string) => read("definitions", graphId, validateGraph);
  const readLayout = (graphId: string) => read("layouts", graphId, validateGraphLayout);
  const readExecution = (executionId: string) => read("executions", executionId, validateGraphExecution);

  async function write<T>(kind: Kind, graphId: string, revision: number, data: T): Promise<StoredGraph<T>> {
    const value = { version: GRAPH_VERSION, revision, data } satisfies StoredGraph<T>;
    const contents = `${JSON.stringify(value, null, 2)}\n`;
    if (Buffer.byteLength(contents, "utf8") > MAX_FILE_BYTES) throw new Error("Graph file is too large.");
    await mkdir(root(), { recursive: true });
    await checkDirectory(root());
    await mkdir(directory(kind), { recursive: true });
    await checkDirectory(directory(kind));
    const path = join(directory(kind), `${graphId}.json`);
    const temporary = `${path}.${randomUUID()}.tmp`;
    let created = false;
    try {
      await writeFile(temporary, contents, { mode: 0o600, flag: "wx" });
      created = true;
      await rename(temporary, path);
      created = false;
    } finally {
      if (created) await rm(temporary, { force: true });
    }
    return value;
  }

  function revision(current: StoredGraph<unknown> | undefined, expected: number) {
    if (!Number.isSafeInteger(expected) || expected < 0 || (current?.revision ?? 0) !== expected) {
      throw new Error("The graph changed. Reload it before saving.");
    }
    return expected + 1;
  }

  return {
    readGraph,
    readLayout,
    readExecution,
    async listExecutions() {
      let entries;
      try {
        await checkDirectory(root());
        await checkDirectory(directory("executions"));
        entries = await readdir(directory("executions"), { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return { executions: [], issues: [] };
        throw error;
      }
      const executions: StoredGraph<GraphExecution>[] = [];
      const issues: Array<{ file: string; error: string }> = [];
      for (const entry of entries) {
        if (!GRAPH_FILE.test(entry.name)) continue;
        if (!entry.isFile()) { issues.push({ file: entry.name, error: "Not a regular graph execution file." }); continue; }
        try {
          const execution = await readExecution(entry.name.slice(0, -5));
          if (execution) executions.push(execution);
        } catch (error) {
          issues.push({ file: entry.name, error: error instanceof Error ? error.message : "Invalid graph execution file." });
        }
      }
      executions.sort((a, b) => b.data.startedAt.localeCompare(a.data.startedAt));
      return { executions, issues };
    },
    saveExecution(value: unknown) {
      return mutate(async () => {
        const execution = validateGraphExecution(value);
        const current = await readExecution(execution.id);
        if (current && execution.revision <= current.revision) {
          throw new Error("The graph execution changed. Reload it before saving.");
        }
        if (!current && execution.revision !== 1) throw new Error("A new graph execution must start at revision 1.");
        return write("executions", execution.id, execution.revision, execution);
      });
    },
    async readViewLayout(scope: WorkflowGraphScope) {
      return read("views", viewGraphId(scope), validateGraphLayout);
    },
    saveViewLayout(scope: WorkflowGraphScope, value: unknown, expectedRevision: number, allowedAgentIds: readonly string[]) {
      return mutate(async () => {
        const graphId = viewGraphId(scope);
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid graph view layout.");
        const raw = value as Record<string, unknown>;
        if (Object.keys(raw).some((key) => key !== "positions" && key !== "viewport")) throw new Error("Invalid graph view layout.");
        const layout = validateGraphLayout({ version: GRAPH_VERSION, graphId, positions: raw.positions, viewport: raw.viewport });
        const ids = new Set(allowedAgentIds);
        if (layout.positions.some((position) => !ids.has(position.agentId))) throw new Error("Layout references a missing agent.");
        return write("views", graphId, revision(await read("views", graphId, validateGraphLayout), expectedRevision), layout);
      });
    },
    async list() {
      let entries;
      try {
        await checkDirectory(root());
        await checkDirectory(directory("definitions"));
        entries = await readdir(directory("definitions"), { withFileTypes: true });
      }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return { graphs: [], issues: [] };
        throw error;
      }
      const graphs: StoredGraph<GraphDefinition>[] = [];
      const issues: Array<{ file: string; error: string }> = [];
      for (const entry of entries) {
        if (!GRAPH_FILE.test(entry.name)) continue;
        if (!entry.isFile()) { issues.push({ file: entry.name, error: "Not a regular graph file." }); continue; }
        try {
          const graph = await readGraph(entry.name.slice(0, -5));
          if (graph) graphs.push(graph);
        } catch (error) {
          issues.push({ file: entry.name, error: error instanceof Error ? error.message : "Invalid graph file." });
        }
      }
      graphs.sort((a, b) => a.data.name.localeCompare(b.data.name));
      return { graphs, issues };
    },
    saveGraph(value: unknown, expectedRevision: number) {
      return mutate(async () => {
        const graph = validateGraph(value);
        if (graph.legacy) throw new Error("Legacy workflow projections are read-only.");
        const current = await readGraph(graph.id);
        if (current?.data.legacy) throw new Error("Legacy workflow projections are read-only.");
        return write("definitions", graph.id, revision(current, expectedRevision), graph);
      });
    },
    saveLayout(value: unknown, expectedRevision: number) {
      return mutate(async () => {
        const layout = validateGraphLayout(value);
        const graph = await readGraph(layout.graphId);
        if (!graph) throw new Error("This graph is no longer saved.");
        const ids = new Set(graph.data.agents.map((agent) => agent.id));
        if (layout.positions.some((position) => !ids.has(position.agentId))) throw new Error("Layout references a missing agent.");
        return write("layouts", layout.graphId, revision(await readLayout(layout.graphId), expectedRevision), layout);
      });
    },
    remove(graphId: string, expectedRevision: number) {
      return mutate(async () => {
        const graph = await readGraph(graphId);
        if (!graph) return false;
        revision(graph, expectedRevision);
        if (graph.data.legacy) throw new Error("Legacy workflow projections cannot be deleted here.");
        await rm(join(directory("definitions"), `${graphId}.json`));
        await rm(join(directory("layouts"), `${graphId}.json`), { force: true });
        return true;
      });
    },
    removeExecution(executionId: string) {
      return mutate(async () => {
        if (!isGraphId(executionId)) throw new Error("Invalid graph execution id.");
        try {
          await checkDirectory(root());
          await checkDirectory(directory("executions"));
          await rm(join(directory("executions"), `${executionId}.json`));
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
          throw error;
        }
      });
    },
    /** Explicit, repeatable migration; originals are never modified or removed. */
    migrateWorkflows(values: readonly unknown[]) {
      return mutate(async () => {
        const migrated: string[] = [];
        const existing: string[] = [];
        const stale: string[] = [];
        const issues: Array<{ source: string; error: string }> = [];
        for (const [index, value] of values.entries()) {
          let source = `item ${index + 1}`;
          try {
            const workflow = validateWorkflow(value);
            source = workflow.id;
            const graphId = legacyGraphId(workflow.id);
            const projection = projectWorkflow(workflow, graphId);
            const current = await readGraph(graphId);
            if (current && current.data.legacy?.workflow.id !== workflow.id) throw new Error("Graph id collision.");
            if (!current) await write("definitions", graphId, 1, projection.definition);
            // A crash after the definition write can be repaired by retrying.
            const savedWorkflow = current?.data.legacy?.workflow;
            if (!await readLayout(graphId)) await write("layouts", graphId, 1,
              savedWorkflow ? projectWorkflow(savedWorkflow, graphId).layout : projection.layout);
            if (!current) migrated.push(workflow.id);
            else if (JSON.stringify(savedWorkflow) !== JSON.stringify(workflow)) stale.push(workflow.id);
            else existing.push(workflow.id);
          } catch (error) {
            issues.push({ source, error: error instanceof Error ? error.message : "Invalid workflow." });
          }
        }
        return { migrated, existing, stale, issues };
      });
    },
  };
}
