import { CLI_PROVIDER_IDS, type ProviderId } from "./contracts.js";

/**
 * A model route is one way Honeycomb can run a worker or coordinator: a connector, the backend
 * behind it, an optional account reference and one model. An exact route names a model the
 * executor can pin. A dynamic route names a router that chooses its own model, so it never
 * satisfies an exact-model requirement. A canonical model is a verified equivalence recorded as
 * evidence; it is never inferred from similar names.
 */
export const MODEL_ROUTE_CAPABILITIES = [
  "chat", "review", "edit", "coordinator", "exactModel", "progress", "cancel", "quotaReport", "resume",
] as const;
export type ModelRouteCapability = typeof MODEL_ROUTE_CAPABILITIES[number];
export type ModelRouteCapabilities = Record<ModelRouteCapability, boolean>;

export const MODEL_ROUTE_KINDS = ["exact", "dynamic"] as const;
export type ModelRouteKind = typeof MODEL_ROUTE_KINDS[number];

export const ROUTE_BILLING = ["free", "included", "metered", "unknown"] as const;
export type RouteBilling = typeof ROUTE_BILLING[number];

export const ROUTE_PROVENANCE = ["catalog", "seed", "manual"] as const;
export type RouteProvenance = typeof ROUTE_PROVENANCE[number];

export interface ModelRoute {
  /** Stable identifier that policies refer to. */
  id: string;
  connector: ProviderId | "freebuff";
  backend?: string;
  /** Opaque reference to a saved credential. Never the secret itself. */
  account?: string;
  kind: ModelRouteKind;
  /** The exact model ID, or the dynamic router's ID. */
  model: string;
  /** A verified equivalent of `model`, recorded only with evidence. Not allowed on dynamic routes. */
  canonicalModel?: string;
  capabilities: ModelRouteCapabilities;
  billing: RouteBilling;
  provenance: RouteProvenance;
  catalogAt?: string;
}

/** Limits keep saved files and prompts bounded. */
export const MAX_ROUTES = 1000;
export const MAX_ROUTE_TEXT = 256;
const MAX_IDENTIFIER = 128;
const MAX_TIMESTAMP = 40;

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/;
const ACCOUNT_REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const SECRET_VALUE = /sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const SECRET_KEYS = new Set(["apikey", "token", "accesstoken", "refreshtoken", "secret", "clientsecret", "password", "authorization", "cookie", "sessiontoken"]);
const ROUTE_KEYS = ["id", "connector", "backend", "account", "kind", "model", "canonicalModel", "capabilities", "billing", "provenance", "catalogAt"];

export function isConnectorId(value: string): value is ProviderId | "freebuff" {
  return (CLI_PROVIDER_IDS as readonly string[]).includes(value) || value === "freebuff" || value === "windows-copilot"
    || value === "copilot-web" || /^chat:[A-Za-z0-9._-]{1,64}$/.test(value);
}

export function plainRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object.`);
  return value as Record<string, unknown>;
}

/** Unknown fields are refused, so a misspelled or unsupported flag never saves silently. */
export function rejectUnknownKeys(record: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(record)) {
    if (SECRET_KEYS.has(key.toLowerCase().replace(/[-_]/g, ""))) throw new Error(`${label} must not contain a secret field.`);
    if (!allowed.includes(key)) throw new Error(`${label} has an unsupported field: ${key.slice(0, 40)}.`);
  }
}

export function oneOf<T extends string>(value: unknown, options: readonly T[], label: string): T {
  if (typeof value !== "string" || !(options as readonly string[]).includes(value)) {
    throw new Error(`${label} must be one of ${options.join(", ")}.`);
  }
  return value as T;
}

export function parseIdentifier(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length > MAX_IDENTIFIER || !IDENTIFIER.test(value)) {
    throw new Error(`${label} must be 1 to ${MAX_IDENTIFIER} letters, digits or . _ : / @ + -, starting with a letter or digit.`);
  }
  if (SECRET_VALUE.test(value)) throw new Error(`${label} looks like a secret and cannot be saved.`);
  return value;
}

export function parseText(value: unknown, label: string, max = MAX_ROUTE_TEXT): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > max) {
    throw new Error(`${label} must be text of 1 to ${max} characters.`);
  }
  if (SECRET_VALUE.test(value)) throw new Error(`${label} looks like a secret and cannot be saved.`);
  return value;
}

function parseAccountReference(value: unknown, label: string): string {
  if (typeof value !== "string" || !ACCOUNT_REFERENCE.test(value) || SECRET_VALUE.test(value)) {
    throw new Error(`${label} account must be an opaque credential reference of letters, digits or . _ : -, never a secret.`);
  }
  return value;
}

function parseTimestamp(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length > MAX_TIMESTAMP || Number.isNaN(Date.parse(value))) {
    throw new Error(`${label} catalog time must be an ISO date.`);
  }
  return value;
}

export function parseCapabilities(value: unknown, label: string): ModelRouteCapabilities {
  const record = plainRecord(value, `${label} capabilities`);
  rejectUnknownKeys(record, MODEL_ROUTE_CAPABILITIES, `${label} capabilities`);
  const capabilities = {} as ModelRouteCapabilities;
  for (const capability of MODEL_ROUTE_CAPABILITIES) {
    const flag = record[capability] ?? false;
    if (typeof flag !== "boolean") throw new Error(`${label} capability ${capability} must be true or false.`);
    capabilities[capability] = flag;
  }
  return capabilities;
}

/** Missing capabilities count as unsupported, and missing billing counts as unknown. */
export function parseModelRoute(value: unknown): ModelRoute {
  const record = plainRecord(value, "A model route");
  rejectUnknownKeys(record, ROUTE_KEYS, "A model route");
  const id = parseIdentifier(record.id, "Route ID");
  const label = `Route ${id}`;
  const connector = record.connector;
  if (typeof connector !== "string" || !isConnectorId(connector)) throw new Error(`${label} needs a known connector.`);
  const kind = oneOf(record.kind, MODEL_ROUTE_KINDS, `${label} kind`);
  const model = parseIdentifier(record.model, `${label} model`);
  const canonicalModel = record.canonicalModel === undefined ? undefined : parseIdentifier(record.canonicalModel, `${label} canonical model`);
  if (canonicalModel !== undefined && kind === "dynamic") {
    throw new Error(`${label} is a dynamic router and cannot name a canonical model.`);
  }
  const backend = record.backend === undefined ? undefined : parseIdentifier(record.backend, `${label} backend`);
  const account = record.account === undefined ? undefined : parseAccountReference(record.account, label);
  const catalogAt = record.catalogAt === undefined ? undefined : parseTimestamp(record.catalogAt, label);
  return {
    id,
    connector,
    ...(backend === undefined ? {} : { backend }),
    ...(account === undefined ? {} : { account }),
    kind,
    model,
    ...(canonicalModel === undefined ? {} : { canonicalModel }),
    capabilities: parseCapabilities(record.capabilities, label),
    billing: oneOf(record.billing ?? "unknown", ROUTE_BILLING, `${label} billing`),
    provenance: oneOf(record.provenance, ROUTE_PROVENANCE, `${label} provenance`),
    ...(catalogAt === undefined ? {} : { catalogAt }),
  };
}

/** Parses a saved route list. Route IDs must be unique across the list. */
export function parseModelRoutes(value: unknown): ModelRoute[] {
  if (!Array.isArray(value)) throw new Error("Model routes must be a list.");
  if (value.length > MAX_ROUTES) throw new Error(`A route list can hold at most ${MAX_ROUTES} routes.`);
  const seen = new Set<string>();
  return value.map((entry) => {
    const route = parseModelRoute(entry);
    if (seen.has(route.id)) throw new Error(`Route ${route.id} is listed more than once.`);
    seen.add(route.id);
    return route;
  });
}
