import * as z from "zod/mini";
import { RestApiError } from "@/api/rest-client";
import { localizeApiError } from "@/lib/api-error-message";
import { m } from "@/paraglide/messages.js";

/**
 * Why the API refused a gaming request: `details.reason` in
 * `packages/api/src/rest/gaming/contract.ts`. The message and the code are the
 * same for several causes, so the reason picks the sentence.
 */
export const gamingReasons = new Map<string, () => string>([
  ["ALREADY_LINKED", () => m.gaming_error_already_linked()],
  ["LINK_LIMIT", () => m.gaming_error_link_limit()],
  ["REFRESH_COOLDOWN", () => m.gaming_error_refresh_cooldown()],
  ["GAMING_UNAVAILABLE", () => m.gaming_error_unavailable()],
  ["PROVIDER_UNAVAILABLE", () => m.gaming_error_provider_unavailable()],
  ["PROVIDER_DISABLED", () => m.gaming_error_provider_disabled()],
  ["LINK_ATTEMPT_INVALID", () => m.gaming_error_attempt_invalid()],
  ["PROOF_INVALID", () => m.gaming_error_proof_invalid()],
]);

const detailsSchema = z.object({
  reason: z.string(),
  retryAfterSeconds: z.optional(z.number().check(z.positive())),
});

const detailsOf = (error: Error | null | undefined) =>
  error instanceof RestApiError ? detailsSchema.safeParse(error.details).data : undefined;

/** A refused gaming request in the person's language. */
export function localizeGamingError(error: Error | null | undefined, fallback: string): string {
  const reason = detailsOf(error)?.reason;
  return (reason && gamingReasons.get(reason)?.()) || localizeApiError(error, fallback);
}

/** How long a refresh refused by the cooldown must wait; null for any other failure. */
export function refreshCooldownSeconds(error: Error): number | null {
  const details = detailsOf(error);
  return details?.reason === "REFRESH_COOLDOWN" ? (details.retryAfterSeconds ?? 60) : null;
}
