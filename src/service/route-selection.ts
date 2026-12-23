import type { ModelRoute, ModelRouteCapability } from "../shared/model-routes.js";
import type { PolicyFallbackMode, RoutingPolicy } from "../shared/routing-policy.js";
import type { RegistryEntry, RouteRegistry } from "./route-registry.js";

/**
 * One pure resolver decides which saved route runs. Previews and execution call the same function,
 * so the preview cannot explain a different decision than the one that runs. Priority is the saved
 * order. Hard constraints (availability, billing, exact model, capabilities, blocks) are checked
 * first and never reorder the chain.
 */
export type RouteRole = "worker" | "coordinator";

export interface RouteBlock {
  routeId: string;
  /** Why the route cannot run now, such as a cooldown, an exhausted pool or a failed sign-in. */
  reason: string;
}

export interface RouteSelectionRequest {
  role: RouteRole;
  /** A model the owner asked for. Binding unless grantFallback is true; dynamic routers never satisfy it. */
  model?: string;
  /** The owner explicitly allowed this job to continue on other routes. The policy order then decides. */
  grantFallback?: boolean;
  /** Capabilities the step needs, such as "edit" for a writer. */
  needs?: readonly ModelRouteCapability[];
  blocked?: readonly RouteBlock[];
}

/** selected: run now. fallback: eligible if the selected route fails. skipped: not usable, with the reason. */
export type RouteOutcome = "selected" | "fallback" | "skipped";

export interface RouteDecision {
  routeId: string;
  outcome: RouteOutcome;
  reason: string;
}

export interface RouteSelection {
  mode: PolicyFallbackMode;
  /** Smart mode is ranked by the existing Smart logic, which needs its live catalogs. This resolver does not rank it. */
  deferredToSmart: boolean;
  selected?: string;
  decisions: RouteDecision[];
}

/** Two exact routes serve one model when either's model or verified canonical ID matches the other's. */
function servesSameModel(route: ModelRoute, anchor: ModelRoute): boolean {
  if (route.kind === "dynamic" || anchor.kind === "dynamic") return false;
  const anchorIds = [anchor.model, anchor.canonicalModel];
  return [route.model, route.canonicalModel].some((id) => id !== undefined && anchorIds.includes(id));
}

function skipReason(
  routeId: string,
  entry: RegistryEntry | undefined,
  policy: RoutingPolicy,
  request: RouteSelectionRequest,
  blocked: ReadonlyMap<string, string>,
  anchor: ModelRoute | undefined,
): string | undefined {
  if (!entry) return "Not in the route registry. It may have been removed.";
  if (entry.status === "vanished") return "The catalog no longer lists this route.";
  if (entry.status === "unavailable") return "The model is currently unavailable.";
  const blockedBy = blocked.get(routeId);
  if (blockedBy !== undefined) return blockedBy;
  const { route } = entry;
  if (!policy.allowedBilling.includes(route.billing)) return `Billing ${route.billing} is not allowed by this policy.`;
  if (request.model !== undefined) {
    if (route.kind === "dynamic") return "A dynamic router cannot satisfy a request for an exact model.";
    if (route.model !== request.model && route.canonicalModel !== request.model && !request.grantFallback) {
      return `Not the requested model ${request.model}.`;
    }
  }
  for (const capability of request.needs ?? []) {
    if (!route.capabilities[capability]) return `Does not support ${capability}.`;
  }
  if (request.role === "coordinator" && !route.capabilities.coordinator) return "Does not support coordinator use.";
  if (anchor && !servesSameModel(route, anchor)) {
    return anchor.kind === "dynamic" || route.kind === "dynamic"
      ? "Same-model fallback needs verified exact models; a dynamic router has no verified model."
      : "Not the same model as the selected route, and this policy allows same-model fallback only.";
  }
  return undefined;
}

/**
 * Walks the saved chain in order. The first eligible route is selected. Later routes are reported
 * as fallbacks when they remain eligible, or skipped with a reason. Same-model policies only accept
 * fallbacks that serve the selected route's model. Smart mode is returned as deferred, unranked.
 */
export function resolveRoute(policy: RoutingPolicy, registry: RouteRegistry, request: RouteSelectionRequest): RouteSelection {
  if (policy.fallback === "smart") return { mode: "smart", deferredToSmart: true, decisions: [] };
  const chain = request.role === "worker" ? policy.workerRoutes : policy.coordinatorRoutes;
  const entries = new Map<string, RegistryEntry>(registry.entries.map((item) => [item.route.id, item] as const));
  const blocked = new Map<string, string>((request.blocked ?? []).map((block) => [block.routeId, block.reason] as const));
  const decisions: RouteDecision[] = [];
  let selected: RegistryEntry | undefined;

  for (const routeId of chain) {
    const entry = entries.get(routeId);
    if (!selected) {
      const reason = skipReason(routeId, entry, policy, request, blocked, undefined);
      if (reason || !entry) {
        decisions.push({ routeId, outcome: "skipped", reason: reason ?? "Not in the route registry. It may have been removed." });
      } else {
        selected = entry;
        decisions.push({ routeId, outcome: "selected", reason: "First eligible route in priority order." });
      }
      continue;
    }
    const anchor = policy.fallback === "same-model" ? selected.route : undefined;
    const reason = skipReason(routeId, entry, policy, request, blocked, anchor);
    decisions.push(reason === undefined
      ? { routeId, outcome: "fallback", reason: "Eligible if the selected route fails." }
      : { routeId, outcome: "skipped", reason });
  }

  return {
    mode: policy.fallback,
    deferredToSmart: false,
    ...(selected ? { selected: selected.route.id } : {}),
    decisions,
  };
}
