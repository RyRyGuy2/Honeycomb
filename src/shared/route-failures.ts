import { classifyFailure, type FailureClass } from "./capacity-learning.js";

/**
 * What the owner's route chain may do after a failed attempt. The decision depends on the failure
 * class only, never on the text of an unknown error. Unknown failures do not rotate routes.
 *
 * - quota_exhausted: the shared pool is spent. Block every route that draws from it, then rotate.
 * - request_rate_limited: a temporary throttle. Retry the same route after bounded backoff, honoring
 *   retry-after when present; rotate only when the retry budget is spent.
 * - capacity_unavailable: the provider is busy. Retry the same route a bounded number of times.
 * - billing_or_auth: the connector needs reconnecting. Disable it until the owner reconnects.
 * - task_timeout: a runtime limit. It never consumes quota, so it does not rotate the chain.
 * - cancelled: the owner stopped the job. Never retry.
 * - unknown: a failure we cannot classify. Stop and show it; never rotate blindly.
 */
export type FailureAction =
  | { action: "rotate"; block: "pool" | "route" }
  | { action: "retry-same"; backoffMs: number }
  | { action: "reconnect" }
  | { action: "stop"; reason: string };

export interface RouteFailureInput {
  text?: string;
  status?: number;
  cancelled?: boolean;
  timedOut?: boolean;
  /** Seconds from a Retry-After header, when the provider sent one. */
  retryAfterSeconds?: number;
}

export interface RetryBudget {
  /** Retries already spent on this route for this logical step. */
  transientRetries: number;
  maxTransientRetries: number;
}

export const BASE_BACKOFF_MS = 2_000;
export const MAX_BACKOFF_MS = 120_000;
/** Retry-after values above this are treated as unusable and fall back to bounded backoff. */
export const MAX_RETRY_AFTER_MS = 15 * 60_000;

/** Bounded exponential backoff, honoring a sane retry-after. Never returns more than the cap. */
export function backoffFor(attempt: number, retryAfterSeconds?: number): number {
  if (retryAfterSeconds !== undefined && Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0) {
    const ms = retryAfterSeconds * 1000;
    if (ms <= MAX_RETRY_AFTER_MS) return Math.min(ms, MAX_BACKOFF_MS);
  }
  return Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** Math.max(0, attempt));
}

export function decideFailure(input: RouteFailureInput, budget: RetryBudget): FailureAction {
  const failure: FailureClass = classifyFailure(input);
  switch (failure) {
    case "cancelled":
      return { action: "stop", reason: "Stopped by the owner." };
    case "task_timeout":
      return { action: "stop", reason: "The worker reached its runtime limit. Runtime limits do not exhaust quota." };
    case "quota_exhausted":
      return { action: "rotate", block: "pool" };
    case "billing_or_auth":
      return { action: "reconnect" };
    case "request_rate_limited":
    case "capacity_unavailable":
      if (budget.transientRetries >= budget.maxTransientRetries) {
        return { action: "rotate", block: "route" };
      }
      return { action: "retry-same", backoffMs: backoffFor(budget.transientRetries, input.retryAfterSeconds) };
    case "unknown":
      return { action: "stop", reason: "The failure is not recognized. Review it before any route changes." };
  }
}
