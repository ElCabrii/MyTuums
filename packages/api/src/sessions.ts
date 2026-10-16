/**
 * The caller's signed-in devices: list, revoke one, sign out this one.
 *
 * Built from `sessionProcedure`: an account that still owes consent or
 * onboarding must still be able to see and end its sessions. Revocation goes
 * through Better Auth's adapter, so it is immediate (there is no session
 * cache) and cascades the session's push registration; the session's live
 * event streams are closed too.
 */
import { ORPCError } from "@orpc/server";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { session } from "@my-tuums/db/schema";
import { APP_SESSION_REFRESH_MS, APP_SESSION_TTL_MS } from "@my-tuums/auth/app-sessions";
import type { Database } from "@my-tuums/db";
import { APP_CLIENT_PLATFORM, isAppClientId } from "./app-clients.js";
import type { Context } from "./context.js";
import { endSessionStreams } from "./message-events.js";
import { rateLimit, sessionProcedure } from "./procedures.js";
import { RATE_LIMITS } from "./rate-limit.js";

const now = sql`cast(unixepoch('subsec') * 1000 as integer)`;

/** The most sessions one list returns; older ones still exist and still expire. */
const SESSION_LIST_LIMIT = 100;

export const DeviceSession = z.object({
  id: z.string(),
  /** The app's device label, or the browser's user agent. */
  label: z.string().nullable(),
  /** `web`, or the app platform the session belongs to. */
  platform: z.enum(["web", "android", "ios", "desktop"]),
  createdAt: z.date(),
  /** When the session was last refreshed; Better Auth and the app slide write it at most daily. */
  lastActiveAt: z.date(),
  expiresAt: z.date(),
  /** Whether this is the session making the request. */
  current: z.boolean(),
});

function platformOf(clientId: string | null) {
  return clientId && isAppClientId(clientId) ? APP_CLIENT_PLATFORM[clientId] : "web";
}

/**
 * Slides an app session's expiry to thirty days from now, at most once a day.
 * Browser sessions keep Better Auth's own seven-day rule.
 */
export async function slideAppSession(db: Database, current: Context["session"]): Promise<void> {
  const active = current?.session;
  if (!active?.clientId) return;
  if (active.expiresAt.getTime() - Date.now() > APP_SESSION_TTL_MS - APP_SESSION_REFRESH_MS) return;
  await db
    .update(session)
    .set({ expiresAt: sql`${now} + ${APP_SESSION_TTL_MS}`, updatedAt: sql`${now}` })
    .where(and(eq(session.id, active.id), sql`${session.expiresAt} > ${now}`));
}

async function revoke(context: Context & { user: { id: string } }, sessionId: string) {
  const auth = context.auth;
  if (!auth) throw new ORPCError("SERVICE_UNAVAILABLE");
  const [target] = await context.db
    .select({ token: session.token })
    .from(session)
    .where(and(eq(session.id, sessionId), eq(session.userId, context.user.id)));
  if (!target) return false;
  await (await auth.$context).internalAdapter.deleteSession(target.token);
  await endSessionStreams(context.messageNotifier, context.user.id, sessionId);
  return true;
}

export const sessionRouter = {
  list: sessionProcedure
    .use(rateLimit(RATE_LIMITS.read))
    .input(z.object({}).optional())
    .output(z.object({ items: z.array(DeviceSession) }))
    .handler(async ({ context }) => {
      const rows = await context.db
        .select({
          id: session.id,
          userAgent: session.userAgent,
          clientId: session.clientId,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
          expiresAt: session.expiresAt,
        })
        .from(session)
        .where(and(eq(session.userId, context.user.id), sql`${session.expiresAt} > ${now}`))
        .orderBy(desc(session.updatedAt), desc(session.id))
        .limit(SESSION_LIST_LIMIT);
      return {
        items: rows.map((row) => ({
          id: row.id,
          label: row.userAgent || null,
          platform: platformOf(row.clientId),
          createdAt: row.createdAt,
          lastActiveAt: row.updatedAt,
          expiresAt: row.expiresAt,
          current: row.id === context.session?.session.id,
        })),
      };
    }),

  /** Ends one of the caller's sessions. Revoking an unknown or foreign id changes nothing. */
  revoke: sessionProcedure
    .use(rateLimit(RATE_LIMITS.write))
    .input(z.object({ sessionId: z.string().min(1).max(128) }))
    .output(z.object({ sessionId: z.string(), revoked: z.boolean() }))
    .handler(async ({ input, context }) => ({
      sessionId: input.sessionId,
      revoked: await revoke(context, input.sessionId),
    })),

  /** Ends the calling session: an app's sign-out. Its token stops working immediately. */
  signOut: sessionProcedure
    .use(rateLimit(RATE_LIMITS.write))
    .input(z.object({}).optional())
    .output(z.object({ signedOut: z.boolean() }))
    .handler(async ({ context }) => {
      const current = context.session?.session.id;
      return { signedOut: current ? await revoke(context, current) : false };
    }),
};
