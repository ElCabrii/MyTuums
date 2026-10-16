import { ORPCError } from "@orpc/server";
import { and, eq, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import { pushDevice, pushSubscription, session } from "@my-tuums/db/schema";
import { DEFAULT_CLIENT_POLICY } from "./client.js";
import { protectedProcedure, rateLimit } from "./procedures.js";
import { RATE_LIMITS } from "./rate-limit.js";
import { pushEndpoint, webPushPublicKey } from "./web-push.js";

export const pushRouter = {
  status: protectedProcedure
    .use(rateLimit(RATE_LIMITS.read))
    .input(z.object({}))
    .output(z.object({ publicKey: z.string().nullable(), endpoint: z.string().nullable() }))
    .handler(async ({ context }) => {
      if (!context.session) throw new ORPCError("UNAUTHORIZED");
      const [subscription] = await context.db
        .select({ endpoint: pushSubscription.endpoint, key: pushSubscription.applicationServerKey })
        .from(pushSubscription)
        .where(eq(pushSubscription.sessionId, context.session.session.id));
      return {
        publicKey: context.webPushPublicKey ?? null,
        endpoint:
          subscription && subscription.key === context.webPushPublicKey
            ? subscription.endpoint
            : null,
      };
    }),
  subscribe: protectedProcedure
    .use(rateLimit(RATE_LIMITS.markRead))
    .input(
      z.object({
        endpoint: pushEndpoint,
        applicationServerKey: webPushPublicKey,
      }),
    )
    .output(z.object({ enabled: z.boolean() }))
    .handler(async ({ input, context }) => {
      if (!context.session) throw new ORPCError("UNAUTHORIZED");
      if (!context.webPushPublicKey || input.applicationServerKey !== context.webPushPublicKey)
        throw new ORPCError("PRECONDITION_FAILED");
      const sessionId = context.session.session.id;
      // A unique session bounds fan-out to one device per login. No old events are replayed.
      const [existing] = await context.db
        .select({ id: pushSubscription.id })
        .from(pushSubscription)
        .where(
          and(
            eq(pushSubscription.endpoint, input.endpoint),
            sql`${pushSubscription.sessionId} <> ${sessionId}`,
          ),
        );
      if (existing) throw new ORPCError("CONFLICT");
      const [active] = await context.db
        .select({ id: session.id })
        .from(session)
        .where(
          and(
            eq(session.id, sessionId),
            eq(session.userId, context.user.id),
            sql`${session.expiresAt} > cast(unixepoch('subsec') * 1000 as integer)`,
          ),
        );
      if (!active) throw new ORPCError("UNAUTHORIZED");
      // Replacing an endpoint discards its queued work; retrying the same opt-in preserves it.
      await context.db.batch([
        context.db
          .delete(pushSubscription)
          .where(
            and(
              eq(pushSubscription.sessionId, sessionId),
              or(
                ne(pushSubscription.endpoint, input.endpoint),
                ne(pushSubscription.applicationServerKey, input.applicationServerKey),
              ),
            ),
          ),
        context.db
          .insert(pushSubscription)
          .values({ id: crypto.randomUUID(), userId: context.user.id, sessionId, ...input })
          .onConflictDoNothing({ target: pushSubscription.sessionId }),
      ]);
      return { enabled: true };
    }),
  /**
   * Registers this session's app device token (the native client program).
   * One registration per session: re-registering replaces it, and a token
   * already registered for another session moves here. Revoking the session
   * removes it. Pushes carry a kind and opaque ids only.
   */
  registerDevice: protectedProcedure
    .use(rateLimit(RATE_LIMITS.markRead))
    .input(
      z
        .object({
          channel: z.enum(["fcm", "apns"]),
          token: z
            .string()
            .min(8)
            .max(4096)
            .regex(/^[A-Za-z0-9:_\-.]+$/),
          environment: z.enum(["production", "sandbox"]).optional(),
          appBuild: z.string().trim().min(1).max(64),
          locale: z.enum(["en", "fr"]),
        })
        .refine((value) => (value.channel === "apns") === (value.environment !== undefined), {
          message: "APNs registrations name their environment; FCM registrations do not.",
        }),
    )
    .output(z.object({ registered: z.boolean() }))
    .handler(async ({ input, context }) => {
      if (!context.session) throw new ORPCError("UNAUTHORIZED");
      const channels = (context.clientPolicy ?? DEFAULT_CLIENT_POLICY).pushChannels;
      if (!channels.includes(input.channel))
        throw new ORPCError("PRECONDITION_FAILED", {
          message: "This push channel is not available.",
          data: { code: "PUSH_CHANNEL_UNAVAILABLE" },
        });
      const sessionId = context.session.session.id;
      const [active] = await context.db
        .select({ id: session.id })
        .from(session)
        .where(
          and(
            eq(session.id, sessionId),
            eq(session.userId, context.user.id),
            sql`${session.expiresAt} > cast(unixepoch('subsec') * 1000 as integer)`,
          ),
        );
      if (!active) throw new ORPCError("UNAUTHORIZED");
      await context.db.batch([
        // Move the token off any other session, and replace this session's old token.
        context.db
          .delete(pushDevice)
          .where(or(eq(pushDevice.token, input.token), eq(pushDevice.sessionId, sessionId))),
        context.db.insert(pushDevice).values({
          id: crypto.randomUUID(),
          userId: context.user.id,
          sessionId,
          channel: input.channel,
          token: input.token,
          environment: input.channel === "apns" ? (input.environment ?? null) : null,
          appBuild: input.appBuild,
          locale: input.locale,
        }),
      ]);
      return { registered: true };
    }),
  /** Removes this session's app device token; idempotent. */
  unregisterDevice: protectedProcedure
    .use(rateLimit(RATE_LIMITS.markRead))
    .input(z.object({}).optional())
    .output(z.object({ registered: z.boolean() }))
    .handler(async ({ context }) => {
      if (!context.session) throw new ORPCError("UNAUTHORIZED");
      await context.db
        .delete(pushDevice)
        .where(eq(pushDevice.sessionId, context.session.session.id));
      return { registered: false };
    }),
  unsubscribe: protectedProcedure
    .use(rateLimit(RATE_LIMITS.markRead))
    .input(z.object({}))
    .output(z.object({ enabled: z.boolean() }))
    .handler(async ({ context }) => {
      if (!context.session) throw new ORPCError("UNAUTHORIZED");
      await context.db
        .delete(pushSubscription)
        .where(eq(pushSubscription.sessionId, context.session.session.id));
      return { enabled: false };
    }),
};
