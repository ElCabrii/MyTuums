import { localeFromRequest } from "@my-tuums/auth";
import { caseTargetInput, queueInput, resolveInput } from "../moderation-inputs.js";
import { RATE_LIMITS } from "../rate-limit.js";
import { guardedModeratorProcedure, rateLimit } from "../procedures.js";
import {
  getModerationCase,
  listModerationQueue,
  resolveModerationCase,
} from "../moderation-queue.js";

/** The Postgres triage procedures: queue, case, resolve. */
export const queueRouter = {
  /** The moderation queue: unresolved reports merged with open appeals. */
  queue: guardedModeratorProcedure
    .use(rateLimit(RATE_LIMITS.moderate))
    .input(queueInput)
    .handler(({ input, context }) =>
      listModerationQueue(context.db, {
        viewerId: context.user.id,
        cursor: input.cursor,
        limit: input.limit,
      }),
    ),

  /** One moderation case: report history, open appeals and the target projection. */
  case: guardedModeratorProcedure
    .use(rateLimit(RATE_LIMITS.moderate))
    .input(caseTargetInput)
    .handler(({ input, context }) => getModerationCase(context.db, input, context.user.id)),

  /** Resolve a case without acting on the target: stamp reports and log it. */
  resolve: guardedModeratorProcedure
    .use(rateLimit(RATE_LIMITS.moderate))
    .input(resolveInput)
    .handler(({ input, context }) =>
      resolveModerationCase(context, {
        ...input,
        actorId: context.user.id,
        emailLocale: localeFromRequest(context.headers ?? new Headers()),
      }),
    ),
};
