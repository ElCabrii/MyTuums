import { z } from "zod";
import { createTokenSigner } from "./signed-token.js";

/**
 * The payload an appeal token carries (issue #38).
 *
 * `actionId` is the `moderation_action` row the appeal contests, `userId` the
 * account the action happened to — the token binds the appeal to exactly one
 * action and one appellant, which is what stops a link shared onward from
 * appealing someone else's action. `nonce` is the replay-protection half: it
 * is stored on the `appeal` row (`tokenNonce`), so a used link cannot be
 * replayed — a new open of the same action mints a fresh nonce.
 */
const payloadSchema = z.object({
  purpose: z.literal("appeal"),
  actionId: z.uuid(),
  userId: z.string().min(1),
  nonce: z.string().min(1),
  /** Seconds since the epoch. A number, not a Date, so the token stays JSON. */
  iat: z.number().int().positive(),
});

export type AppealTokenPayload = z.infer<typeof payloadSchema>;

/**
 * How long an appeal link stays valid, in milliseconds.
 *
 * A week: long enough that the occasional email-reader who finds the notice
 * days later can still act, short enough that a leaked token is a window, not
 * a permanent key. The appeal page says the link expired when the check
 * fails; the action itself can still be appealed by a signed-in author
 * through the post-stub path.
 */
export const APPEAL_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Upper bound for the opaque token accepted by the appeal endpoint.
 *
 * A valid token produced by this module is only a few hundred bytes. Four KiB
 * leaves ample room for a future payload change while keeping an anonymous
 * caller from making the verifier allocate and MAC an arbitrarily large
 * string. The endpoint applies the same bound at its zod boundary; the
 * verifier repeats it because it is also exported as a direct function.
 */
export const APPEAL_TOKEN_MAX_LENGTH = 4 * 1024;

/** An appeal link's token, signed as every capability here is (`signed-token.ts`). */
export function createAppealTokenSigner(secret: string) {
  const { sign, open } = createTokenSigner(secret, {
    name: "Appeal",
    maxLength: APPEAL_TOKEN_MAX_LENGTH,
    schema: payloadSchema,
  });
  async function verify(raw: string, now: number = Date.now()): Promise<AppealTokenPayload | null> {
    const payload = await open(raw);
    return payload && payload.iat * 1000 + APPEAL_TOKEN_TTL_MS > now ? payload : null;
  }
  return { sign, verify };
}

export type AppealTokenSigner = ReturnType<typeof createAppealTokenSigner>;
