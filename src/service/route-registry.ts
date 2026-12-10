import type { ModelCatalog, ProviderId } from "../shared/contracts.js";
import {
  MODEL_ROUTE_CAPABILITIES, parseModelRoute, type ModelRoute, type ModelRouteCapabilities, type RouteBilling,
} from "../shared/model-routes.js";

/**
 * The route registry turns connector catalogs into stable route entries. A route is identified by
 * its connector, backend, account and model, so the same model label from two connectors stays two
 * routes. Nothing here decides equivalence: a canonical model is recorded only from evidence.
 */
export type RouteStatus = "available" | "unavailable" | "vanished";

export interface RegistryEntry {
  route: ModelRoute;
  /** The display name the catalog gave, kept for the UI. */
  name: string;
  status: RouteStatus;
  /** Catalog time at which this route was last seen. */
  lastSeen: string;
}

export interface SkippedRoute {
  connector: string;
  model: string;
  reason: string;
}

export interface RouteRegistry {
  entries: RegistryEntry[];
  skipped: SkippedRoute[];
}

export interface RouteCatalogSource {
  connector: ProviderId | "freebuff";
  backend?: string;
  account?: string;
  /** ISO time the catalog was read. */
  catalogAt: string;
  catalog: ModelCatalog;
  /** Model IDs that the connector reports as its own router, such as an automatic or mixed route. */
  dynamicModels?: readonly string[];
  capabilities?: Partial<ModelRouteCapabilities>;
}

function noCapabilities(): ModelRouteCapabilities {
  return Object.fromEntries(MODEL_ROUTE_CAPABILITIES.map((capability) => [capability, false])) as ModelRouteCapabilities;
}

/** Billing comes only from a published price. A model without one stays unknown, never free. */
function billingFor(price: { input: number; output: number } | undefined): RouteBilling {
  if (!price) return "unknown";
  return price.input + price.output === 0 ? "free" : "metered";
}

/**
 * Builds the registry from fresh catalogs. A route that an earlier build knew, on a connector that
 * was refreshed now, but that the catalog no longer lists, stays in the registry as vanished.
 * Routes of a connector that was not refreshed are carried over unchanged.
 */
export function buildRouteRegistry(sources: readonly RouteCatalogSource[], previous?: RouteRegistry): RouteRegistry {
  const entries = new Map<string, RegistryEntry>();
  const skipped: SkippedRoute[] = [];
  const refreshed = new Set(sources.map((source) => source.connector));

  for (const source of sources) {
    const dynamic = new Set(source.dynamicModels ?? []);
    const capabilities = { ...noCapabilities(), ...source.capabilities };
    for (const model of source.catalog.models) {
      if (!model.id) {
        skipped.push({ connector: source.connector, model: "", reason: "The catalog listed a model without an ID." });
        continue;
      }
      const kind = dynamic.has(model.id) ? "dynamic" : "exact";
      const idParts = [source.connector, source.backend, source.account, model.id].filter((part): part is string => Boolean(part));
      let route: ModelRoute;
      try {
        route = parseModelRoute({
          id: idParts.join("/"),
          connector: source.connector,
          ...(source.backend ? { backend: source.backend } : {}),
          ...(source.account ? { account: source.account } : {}),
          kind,
          model: model.id,
          capabilities,
          billing: billingFor(model.price),
          provenance: "catalog",
          catalogAt: source.catalogAt,
        });
      } catch (error) {
        skipped.push({ connector: source.connector, model: model.id, reason: error instanceof Error ? error.message : "The model could not be read." });
        continue;
      }
      if (entries.has(route.id)) {
        skipped.push({ connector: source.connector, model: model.id, reason: `Route ${route.id} is listed more than once.` });
        continue;
      }
      entries.set(route.id, {
        route,
        name: model.name || model.id,
        status: model.available ? "available" : "unavailable",
        lastSeen: source.catalogAt,
      });
    }
  }

  for (const old of previous?.entries ?? []) {
    if (entries.has(old.route.id)) continue;
    // Not refreshed this time: keep it as it was. Refreshed and absent: it has vanished, but stays visible.
    entries.set(old.route.id, refreshed.has(old.route.connector) ? { ...old, status: "vanished" } : old);
  }

  return { entries: [...entries.values()], skipped };
}
