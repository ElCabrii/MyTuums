import * as z from "zod/mini";
import { RestApiError } from "@/api/rest-client";
import { localizeApiError } from "@/lib/api-error-message";
import { PROVIDER_NAMES, type GamingProvider } from "@/lib/gaming-providers";
import { m } from "@/paraglide/messages.js";

/**
 * Why the API refused a gaming request: `details.reason` in
 * `packages/api/src/rest/gaming/contract.ts`. The message and the code are the
 * same for several causes, so the reason picks the sentence.
 */
export const gamingReasons = new Map<string, (provider: string) => string>([
  ["ALREADY_LINKED", (provider) => m.gaming_error_already_linked({ provider })],
  ["LINK_LIMIT", () => m.gaming_error_link_limit()],
  ["REFRESH_COOLDOWN", () => m.gaming_error_refresh_cooldown()],
  ["GAMING_UNAVAILABLE", () => m.gaming_error_unavailable()],
  ["PROVIDER_UNAVAILABLE", (provider) => m.gaming_error_provider_unavailable({ provider })],
  ["PROVIDER_DISABLED", (provider) => m.gaming_error_provider_disabled({ provider })],
  ["LINK_ATTEMPT_INVALID", () => m.gaming_error_attempt_invalid()],
  ["PROOF_INVALID", (provider) => m.gaming_error_proof_invalid({ provider })],
]);

const detailsSchema = z.object({
  reason: z.string(),
  retryAfterSeconds: z.optional(z.number().check(z.positive())),
});

const detailsOf = (error: Error | null | undefined) =>
  error instanceof RestApiError ? detailsSchema.safeParse(error.details).data : undefined;

/** A refused gaming request in the person's language. */
export function localizeGamingError(
  error: Error | null | undefined,
  provider: GamingProvider,
  fallback: string,
): string {
  const reason = detailsOf(error)?.reason;
  const message = reason && gamingReasons.get(reason)?.(PROVIDER_NAMES[provider]);
  return message || localizeApiError(error, fallback);
}

const POST_CARD_REASONS = new Set(["MATCH_CARD_INVALID", "STEAM_GAME_CARD_INVALID"]);

/** Whether a post was refused for its match or its game only, so a new token can still save it. */
export const isPostCardRefused = (error: Error) =>
  POST_CARD_REASONS.has(detailsOf(error)?.reason ?? "");

/**
 * What an outage becomes when the API answers it as an empty page. An error, not a
 * page, so that a list keeps what it holds and offers to try again from there.
 */
export class GamingOutageError extends RestApiError {
  constructor() {
    super(503, {
      code: "SERVICE_UNAVAILABLE",
      message: "Gaming accounts are unavailable right now. Try again later.",
      details: { reason: "GAMING_UNAVAILABLE" },
    });
  }
}

/** How long a refresh refused by the cooldown must wait; null for any other failure. */
export function refreshCooldownSeconds(error: Error): number | null {
  const details = detailsOf(error);
  return details?.reason === "REFRESH_COOLDOWN" ? (details.retryAfterSeconds ?? 60) : null;
}
