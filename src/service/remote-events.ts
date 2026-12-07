import type { RemoteErrorCode, RemoteEventEnvelope, RemoteOperation } from "../shared/remote-contracts.js";
import { REMOTE_PROTOCOL_VERSION, RemoteRequestError } from "../shared/remote-contracts.js";

const MAX_REPLAY_BUFFER = 500;

/**
 * Sanitized, ordered event fan-out with a bounded replay buffer.
 *
 * A reconnect from a cursor inside the buffer replays only what was missed. An
 * unknown or expired cursor asks the phone for a fresh authorized snapshot, so a
 * revoked grant can never be papered over with replayed history.
 */
export function createRemoteEvents(options: { serverEpoch: string }) {
  let sequence = 0;
  let buffer: RemoteEvent[] = [];

  return {
    get serverEpoch() {
      return options.serverEpoch;
    },
    watermark() {
      return sequence;
    },
    /** Records one sanitized event for every authorized subscriber. */
    publish(event: Omit<RemoteEvent, "sequence" | "protocolVersion" | "serverEpoch">) {
      sequence++;
      const envelope: RemoteEvent = {
        protocolVersion: REMOTE_PROTOCOL_VERSION,
        serverEpoch: options.serverEpoch,
        sequence,
        ...event,
      };
      buffer.push(envelope);
      if (buffer.length > MAX_REPLAY_BUFFER) buffer = buffer.slice(-MAX_REPLAY_BUFFER);
      return envelope;
    },
    /** Events after a cursor, or undefined when that cursor is no longer serviceable. */
    replay(since: number): RemoteEvent[] | undefined {
      if (!Number.isSafeInteger(since) || since < 0) return undefined;
      if (since > sequence) return undefined;
      // A cursor older than the retained window cannot be replayed safely.
      const oldest = buffer[0]?.sequence;
      if (oldest !== undefined && since + 1 < oldest) return undefined;
      if (oldest === undefined) return since === sequence ? [] : undefined;
      return buffer.filter((event) => event.sequence > since);
    },
    reset() {
      sequence = 0;
      buffer = [];
    },
  };
}

/** One event on the wire; the same shape the phone decodes. */
export type RemoteEvent = RemoteEventEnvelope;

/** Maps a command failure onto the stable wire error shape. */
export function remoteErrorBody(error: unknown, requestId?: string) {
  if (error instanceof RemoteRequestError) {
    return {
      code: error.code,
      message: error.message,
      ...(requestId ? { requestId } : {}),
      retryable: error.retryable,
      ...(error.currentRevision === undefined ? {} : { currentRevision: error.currentRevision }),
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  // Messages written for the desktop already explain what to do; anything else stays generic.
  const known = KNOWN_FAILURES.find(([, pattern]) => pattern.test(message));
  return {
    code: known?.[0] ?? ("internal" as const),
    message: known ? message : "Honeycomb could not complete this action.",
    ...(requestId ? { requestId } : {}),
    retryable: false,
  };
}

/** The desktop's own wording, mapped onto a code the phone can branch on. */
const KNOWN_FAILURES: ReadonlyArray<readonly [RemoteErrorCode, RegExp]> = [
  ["host_busy", /finish or stop|already has an active run|active run|in progress|is stopping|wait for/i],
  ["stale_state", /changed|expired|no longer|already reviewed|reload/i],
  ["provider_restricted", /not available|supports editing|choose a connector|was not found|unavailable/i],
  ["not_found", /not found|no longer recorded/i],
  ["invalid_input", /^(?:enter|choose|invalid|give|keep|describe|that )/i],
];

export type { RemoteOperation };
