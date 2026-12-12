import { localeFromRequest } from "@my-tuums/auth";
import { appealOpenInput, appealPreviewInput, appealReviewInput } from "../moderation-inputs.js";
import { RATE_LIMITS } from "../rate-limit.js";
import { openAppeal } from "../appeal-intake.js";
import { reviewAppeal } from "../appeal-review.js";
import { previewAppeal } from "../moderation-appeals.js";
import {
  guardedBaseProcedure,
  guardedModeratorProcedure,
  guardedProtectedProcedure,
  rateLimit,
  rateLimitCapability,
} from "../procedures.js";

/**
 * The three appeal procedures on Postgres. The public intake spends its
 * capability budget at the same two points D1 does; the preview is
 * author-gated; review applies the inverse under its locks.
 */
export const appealsRouter = {
  /** Opens an appeal — the app's one public surface, capability-gated. */
  appealOpen: guardedBaseProcedure.input(appealOpenInput).handler(({ input, context }) =>
    openAppeal(context.db, {
      ...input,
      sessionUserId: context.session?.user.id,
      appealToken: context.appealToken,
      charge: (key) => rateLimitCapability(context, RATE_LIMITS.report, key),
    }),
  ),

  /** The post an appeal is about, shown to its author alone. */
  appealPreview: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.read))
    .input(appealPreviewInput)
    .handler(({ input, context }) =>
      previewAppeal(context.db, context.appealToken, context.user.id, input),
    ),

  /** Reviews an open appeal: uphold keeps the action, overturn reverses it. */
  appealReview: guardedModeratorProcedure
    .use(rateLimit(RATE_LIMITS.moderate))
    .input(appealReviewInput)
    .handler(({ input, context }) =>
      reviewAppeal(context, {
        ...input,
        actorId: context.user.id,
        actorRole: context.user.role ?? "user",
        emailLocale: localeFromRequest(context.headers ?? new Headers()),
      }),
    ),
};
