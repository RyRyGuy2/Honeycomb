import type { ProjectFolder } from "../shared/contracts.js";
import { supportsWorktreeEditing } from "../shared/editing.js";
import type { ModelRouteCapability } from "../shared/model-routes.js";
import type { RoutingPolicy } from "../shared/routing-policy.js";
import type {
  McpFailureInput, McpRouteView, McpRunView, McpSelectRequest, McpServiceHost, McpStartInput,
} from "./mcpbridge.js";
import { buildRouteRegistry, type RegistryEntry } from "./route-registry.js";
import { resolveRoute } from "./route-selection.js";
import { blockedRoutesForCatalog } from "./smart-route-bridge.js";
import type { SmartCatalogEntry } from "./smart-routing.js";

/**
 * The service side of the MCP bridge. The app owns this host: it reads the live catalogs, asks the
 * one route resolver, launches a run through the run service and journals a reported failure. The
 * bridge never touches app data on its own.
 */

export interface McpHostLaunch {
  project: ProjectFolder;
  connector: string;
  model: string;
  prompt: string;
}

export interface McpHostFailure {
  runId: string;
  connector: string;
  model: string;
  text?: string;
  status?: number;
  cancelled?: boolean;
  timedOut?: boolean;
}

export interface McpHostActions {
  catalog(): Promise<readonly SmartCatalogEntry[]>;
  policy(): RoutingPolicy | undefined;
  launch(input: McpHostLaunch): string;
  recordFailure(input: McpHostFailure): void;
}

function view(entry: RegistryEntry, blocked: ReadonlyMap<string, string>): McpRouteView {
  const reason = blocked.get(entry.route.id);
  return {
    id: entry.route.id,
    connector: entry.route.connector,
    model: entry.route.model,
    kind: entry.route.kind,
    billing: entry.route.billing,
    status: reason ? "blocked" : entry.status,
    ...(reason ? { reason } : {}),
  };
}

function needsOf(request: McpSelectRequest): ModelRouteCapability[] {
  return [...(request.needs ?? [])];
}

export function createMcpHost(actions: McpHostActions): McpServiceHost {
  const launched = new Map<string, { connector: string; model: string }>();

  async function snapshot() {
    const catalog = [...await actions.catalog()];
    const at = new Date().toISOString();
    const registry = buildRouteRegistry(catalog.map((entry) => ({
      connector: entry.connector,
      catalogAt: at,
      catalog: entry.catalog,
      capabilities: {
        chat: true,
        edit: supportsWorktreeEditing(entry.connector) || entry.connector === "freebuff",
        coordinator: entry.connector !== "freebuff",
      },
    })));
    const blocked = new Map<string, string>(blockedRoutesForCatalog(catalog, {})
      .map((block) => [block.routeId, block.reason] as const));
    return { registry, blocked };
  }

  return {
    async listRoutes() {
      const { registry, blocked } = await snapshot();
      return registry.entries.map((entry) => view(entry, blocked));
    },
    async selectRoute(_ownerId, request) {
      const { registry, blocked } = await snapshot();
      const policy = actions.policy();
      if (!policy) {
        const live = registry.entries.filter((entry) => entry.status === "available" && !blocked.has(entry.route.id));
        const first = request.model ? live.find((entry) => entry.route.model === request.model) : live[0];
        return first ? view(first, blocked) : undefined;
      }
      const needs = needsOf(request);
      const selection = resolveRoute(policy, registry, {
        role: needs.includes("coordinator") ? "coordinator" : "worker",
        ...(request.model ? { model: request.model } : {}),
        ...(needs.length ? { needs } : {}),
        blocked: [...blocked].map(([routeId, reason]) => ({ routeId, reason })),
      });
      const entry = selection.selected
        ? registry.entries.find((item) => item.route.id === selection.selected)
        : undefined;
      return entry ? view(entry, blocked) : undefined;
    },
    async startRun(input: McpStartInput): Promise<McpRunView> {
      const { registry, blocked } = await snapshot();
      const entry = registry.entries.find((item) => item.route.id === input.routeId);
      if (!entry) throw new Error("The route is not in the registry. It may have been removed.");
      if (entry.status !== "available" || blocked.has(entry.route.id)) {
        throw new Error(`The route is not available: ${blocked.get(entry.route.id) ?? entry.status}.`);
      }
      const runId = actions.launch({
        project: { name: input.projectPath.split(/[\\/]/).filter(Boolean).at(-1) ?? "Project", path: input.projectPath },
        connector: entry.route.connector,
        model: entry.route.model,
        prompt: input.prompt,
      });
      launched.set(runId, { connector: entry.route.connector, model: entry.route.model });
      return { runId, routeId: entry.route.id, status: "running", startedAt: new Date().toISOString() };
    },
    async reportFailure(input: McpFailureInput) {
      const known = launched.get(input.runId);
      if (!known) return { recorded: false };
      actions.recordFailure({
        runId: input.runId,
        connector: known.connector,
        model: known.model,
        ...(input.text ? { text: input.text } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.cancelled ? { cancelled: true } : {}),
        ...(input.timedOut ? { timedOut: true } : {}),
      });
      return { recorded: true };
    },
  };
}
