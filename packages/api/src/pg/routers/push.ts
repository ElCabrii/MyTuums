import { ORPCError } from "@orpc/server";
import { z } from "zod";
import { RATE_LIMITS } from "../../rate-limit.js";
import { pushEndpoint, webPushPublicKey } from "../../web-push.js";
import { pushStatus, subscribePush, unsubscribePush } from "../push.js";
import { guardedProtectedProcedure, rateLimit } from "../procedures.js";

/** The browser-push opt-in on Postgres: one subscription per login session. */
export const pushRouter = {
  status: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.read))
    .input(z.object({}))
    .handler(({ context }) => {
      if (!context.session) throw new ORPCError("UNAUTHORIZED");
      return pushStatus(context.db, {
        viewerId: context.user.id,
        sessionId: context.session.session.id,
        publicKey: context.webPushPublicKey ?? null,
      });
    }),

  subscribe: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.markRead))
    .input(
      z.object({
        endpoint: pushEndpoint,
        applicationServerKey: webPushPublicKey,
      }),
    )
    .handler(async ({ input, context }) => {
      if (!context.session) throw new ORPCError("UNAUTHORIZED");
      return subscribePush(context.db, {
        userId: context.user.id,
        sessionId: context.session.session.id,
        publicKey: context.webPushPublicKey ?? null,
        endpoint: input.endpoint,
        applicationServerKey: input.applicationServerKey,
      });
    }),

  unsubscribe: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.markRead))
    .input(z.object({}))
    .handler(async ({ context }) => {
      if (!context.session) throw new ORPCError("UNAUTHORIZED");
      return unsubscribePush(context.db, context.session.session.id);
    }),
};
