import {
  oneOf, parseIdentifier, parseText, plainRecord, rejectUnknownKeys, ROUTE_BILLING, type RouteBilling,
} from "./model-routes.js";

/**
 * A routing policy is the owner's saved order of routes for workers and for the coordinator.
 * Lists hold route IDs in priority order. Eligibility (access, quota, availability, billing)
 * is decided later by the resolver, never by the policy itself.
 */
export const ROUTING_POLICY_SCHEMA_VERSION = 1;

/**
 * same-model: a fallback must serve the same verified model.
 * cross-model: an explicit chain may move to a different model, in list order.
 * smart: the existing Smart preference ranking, unchanged.
 */
export const POLICY_FALLBACK_MODES = ["same-model", "cross-model", "smart"] as const;
export type PolicyFallbackMode = typeof POLICY_FALLBACK_MODES[number];

export const MAX_POLICY_ROUTES = 50;
const MAX_POLICY_NAME = 80;
const MAX_ROUTE_CHANGES = 50;
const MAX_TRANSIENT_RETRIES = 10;

export interface RoutingPolicyBudgets {
  /** Route changes allowed for one logical step. */
  maxRouteChanges: number;
  /** Transient retries allowed per route for one logical step. */
  maxTransientRetries: number;
}

export const DEFAULT_ROUTING_BUDGETS: RoutingPolicyBudgets = { maxRouteChanges: 8, maxTransientRetries: 2 };
/** Free and included entitlements only. Metered and unknown billing require an explicit owner choice. */
export const DEFAULT_ALLOWED_BILLING: RouteBilling[] = ["free", "included"];

export interface RoutingPolicy {
  schemaVersion: typeof ROUTING_POLICY_SCHEMA_VERSION;
  id: string;
  /** Increases on every saved edit. Running jobs pin the revision they started with. */
  revision: number;
  name: string;
  workerRoutes: string[];
  coordinatorRoutes: string[];
  fallback: PolicyFallbackMode;
  allowedBilling: RouteBilling[];
  budgets: RoutingPolicyBudgets;
}

const POLICY_KEYS = ["schemaVersion", "id", "revision", "name", "workerRoutes", "coordinatorRoutes", "fallback", "allowedBilling", "budgets"];
const BUDGET_KEYS = ["maxRouteChanges", "maxTransientRetries"];

/** A new policy is opt-in: same-model fallback, free and included routes only. */
export function newRoutingPolicy(id: string, name: string): RoutingPolicy {
  return {
    schemaVersion: ROUTING_POLICY_SCHEMA_VERSION,
    id: parseIdentifier(id, "Policy ID"),
    revision: 1,
    name: parseText(name, "Policy name", MAX_POLICY_NAME),
    workerRoutes: [],
    coordinatorRoutes: [],
    fallback: "same-model",
    allowedBilling: [...DEFAULT_ALLOWED_BILLING],
    budgets: { ...DEFAULT_ROUTING_BUDGETS },
  };
}

/** Route IDs in priority order. Duplicates are rejected, never silently dropped. */
export function parseRouteIdList(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be a list of route IDs.`);
  if (value.length > MAX_POLICY_ROUTES) throw new Error(`${label} can hold at most ${MAX_POLICY_ROUTES} routes.`);
  const seen = new Set<string>();
  return value.map((entry) => {
    const id = parseIdentifier(entry, `Route ID in ${label.toLowerCase()}`);
    if (seen.has(id)) throw new Error(`Route ${id} appears more than once in ${label.toLowerCase()}.`);
    seen.add(id);
    return id;
  });
}

function parseBillingList(value: unknown): RouteBilling[] {
  if (!Array.isArray(value)) throw new Error("Allowed billing must be a list.");
  const seen = new Set<RouteBilling>();
  return value.map((entry) => {
    const billing = oneOf(entry, ROUTE_BILLING, "Allowed billing");
    if (seen.has(billing)) throw new Error(`Billing ${billing} is listed more than once.`);
    seen.add(billing);
    return billing;
  });
}

function parseBudgetCount(value: unknown, label: string, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new Error(`${label} must be a whole number from 0 to ${max}.`);
  }
  return value;
}

function parseBudgets(value: unknown): RoutingPolicyBudgets {
  const record = plainRecord(value, "Policy budgets");
  rejectUnknownKeys(record, BUDGET_KEYS, "Policy budgets");
  return {
    maxRouteChanges: parseBudgetCount(record.maxRouteChanges ?? DEFAULT_ROUTING_BUDGETS.maxRouteChanges, "Route changes", MAX_ROUTE_CHANGES),
    maxTransientRetries: parseBudgetCount(record.maxTransientRetries ?? DEFAULT_ROUTING_BUDGETS.maxTransientRetries, "Transient retries", MAX_TRANSIENT_RETRIES),
  };
}

/** Rejects unknown schema versions, so an older build never rewrites a newer policy. */
export function parseRoutingPolicy(value: unknown): RoutingPolicy {
  const record = plainRecord(value, "A routing policy");
  rejectUnknownKeys(record, POLICY_KEYS, "A routing policy");
  if (record.schemaVersion !== ROUTING_POLICY_SCHEMA_VERSION) {
    throw new Error(`Routing policy schema ${String(record.schemaVersion)} is not supported by this version.`);
  }
  const revision = record.revision;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) {
    throw new Error("A routing policy revision must be a whole number of 1 or more.");
  }
  const id = parseIdentifier(record.id, "Policy ID");
  return {
    schemaVersion: ROUTING_POLICY_SCHEMA_VERSION,
    id,
    revision,
    name: parseText(record.name, "Policy name", MAX_POLICY_NAME),
    workerRoutes: parseRouteIdList(record.workerRoutes, "Worker routes"),
    coordinatorRoutes: parseRouteIdList(record.coordinatorRoutes, "Coordinator routes"),
    fallback: oneOf(record.fallback, POLICY_FALLBACK_MODES, "Fallback mode"),
    allowedBilling: parseBillingList(record.allowedBilling ?? DEFAULT_ALLOWED_BILLING),
    budgets: parseBudgets(record.budgets ?? {}),
  };
}
