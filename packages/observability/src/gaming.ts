import { emitStructuredEvent, type EventSink } from "./events.js";

/**
 * The MyTuums-Gaming events. Their fields are closed on purpose: a user, a link
 * ID, a display name or a sign-in proof has no field to go in.
 */
export interface GamingCallFailure {
  method: string;
  outcome:
    | "timeout"
    | "threw"
    | "invalid_output"
    | "unbound"
    | "unavailable"
    | "maintenance"
    | "invalid_argument";
  durationMs: number;
}

export interface GamingDeliveryCounts {
  attempted: number;
  delivered: number;
  failed: number;
  stuckAttemptsCleaned: number;
  oldestPendingHours: number;
}

/** One call that got no usable answer. A refusal such as ALREADY_LINKED is an answer. */
export function reportGamingCallFailed(
  service: "server" | "jobs",
  { method, outcome, durationMs }: GamingCallFailure,
  sink?: EventSink,
): void {
  emitStructuredEvent(
    { event: "gaming_call_failed", level: "warn", service, method, outcome, durationMs },
    sink,
  );
}

/** One run of the jobs Worker's `deliver-gaming-intents` duty. */
export function reportGamingIntentsDelivered(counts: GamingDeliveryCounts, sink?: EventSink): void {
  const { attempted, delivered, failed, stuckAttemptsCleaned, oldestPendingHours } = counts;
  emitStructuredEvent(
    {
      event: "gaming_intents_delivered",
      level: failed > 0 ? "warn" : "info",
      service: "jobs",
      attempted,
      delivered,
      failed,
      stuckAttemptsCleaned,
      oldestPendingHours,
    },
    sink,
  );
}
