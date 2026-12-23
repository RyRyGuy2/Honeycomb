import type { SmartConnector } from "../shared/contracts.js";
import { supportsWorktreeEditing } from "../shared/editing.js";
import type { ModelRouteCapability } from "../shared/model-routes.js";
import { resolveAccount } from "../shared/quota-registry.js";
import type { RoutingPolicy } from "../shared/routing-policy.js";
import { remainingPercent } from "./connector-quota.js";
import type { RegistryEntry, RouteRegistry } from "./route-registry.js";
import { buildRouteRegistry } from "./route-registry.js";
import { resolveRoute, type RouteBlock, type RouteSelection } from "./route-selection.js";
import { isAutomaticSmartConnector, type SmartCatalogEntry } from "./smart-routing.js";
import type { SmartChoice } from "../shared/contracts.js";

/**
 * The bridge between Smart's live connector catalogs and the ranked route resolver. It turns each
 * catalog into registry entries, reports pool-wide exhaustion as route blocks, and asks the one
 * resolver which saved route runs. Preview and execution use the same functions.
 */

/** One shared reason per exhausted pool, so sibling routes explain the same balance. */
export const EXHAUSTED_POOL_REASON = "Included allowance is exhausted.";
export const EXCLUDED_ROUTE_REASON = "Skipped earlier in this job.";

export interface RouteSelectionResult {
  selection: RouteSelection;
  /** The runnable choice, present only when the resolver selected a route. */
  choice?: SmartChoice;
}

/** Builds route entries from the live catalogs, with the capabilities Smart already assumes. */
export function routeRegistryFromCatalog(catalog: readonly SmartCatalogEntry[], at: string): RouteRegistry {
  return buildRouteRegistry(catalog.map((entry) => ({
    connector: entry.connector,
    catalogAt: at,
    catalog: entry.catalog,
    capabilities: {
      chat: true,
      edit: supportsWorktreeEditing(entry.connector) || entry.connector === "freebuff",
      coordinator: entry.connector !== "freebuff" && isAutomaticSmartConnector(entry.connector),
      exactModel: true,
    },
  })));
}

/**
 * Routes whose shared allowance is spent. One pool is one balance: when every route that draws from
 * it is spent, they all carry the same reason. Unknown remaining never blocks.
 */
export function blockedRoutesForCatalog(
  catalog: readonly SmartCatalogEntry[], options: { allowOverage?: boolean } = {},
): RouteBlock[] {
  if (options.allowOverage === true) return [];
  const pools = new Map<string, Array<{ routeId: string; remaining: number | undefined }>>();
  for (const entry of catalog) {
    for (const model of entry.catalog.models) {
      if (!model.id || !model.available) continue;
      const poolId = resolveAccount(entry.connector, model.id).poolId;
      const routeId = `${entry.connector}/${model.id}`;
      const remaining = remainingPercent(entry.quota, model.id || entry.catalog.selected);
      pools.set(poolId, [...(pools.get(poolId) ?? []), { routeId, remaining }]);
    }
  }
  const blocked: RouteBlock[] = [];
  for (const routes of pools.values()) {
    const exhaustedPool = routes.every((route) => route.remaining === 0);
    for (const route of routes) {
      if (exhaustedPool || route.remaining === 0) blocked.push({ routeId: route.routeId, reason: EXHAUSTED_POOL_REASON });
    }
  }
  return blocked;
}

/**
 * Asks the resolver which saved route runs for this step. The saved order decides; availability,
 * billing, capability, exact-model and block checks only remove routes. A missing registry entry
 * returns no choice instead of throwing, so a stale policy parks the step instead of crashing it.
 */
export function selectRouteForSmart(
  policy: RoutingPolicy,
  catalog: readonly SmartCatalogEntry[],
  request: {
    role: "worker" | "coordinator";
    model?: string;
    grantFallback?: boolean;
    needs?: ModelRouteCapability[];
    excluded?: readonly string[];
    allowOverage?: boolean;
  },
): RouteSelectionResult {
  const registry = routeRegistryFromCatalog(catalog, new Date().toISOString());
  const blocked = blockedRoutesForCatalog(catalog, { allowOverage: request.allowOverage });
  for (const entry of registry.entries) {
    const excluded = request.excluded?.includes(entry.route.connector) ||
      request.excluded?.includes(`${entry.route.connector}:${entry.route.model}`);
    if (excluded) blocked.push({ routeId: entry.route.id, reason: EXCLUDED_ROUTE_REASON });
  }
  const selection = resolveRoute(policy, registry, {
    role: request.role,
    ...(request.model ? { model: request.model } : {}),
    ...(request.grantFallback ? { grantFallback: true } : {}),
    ...(request.needs ? { needs: request.needs } : {}),
    blocked,
  });
  const entry: RegistryEntry | undefined = selection.selected
    ? registry.entries.find((item) => item.route.id === selection.selected)
    : undefined;
  if (!entry) return { selection };
  const reason = selection.decisions.find((decision) => decision.routeId === selection.selected)?.reason ?? "";
  return {
    selection,
    choice: {
      connector: entry.route.connector as SmartConnector,
      model: entry.route.model,
      effort: "",
      reason,
    },
  };
}
