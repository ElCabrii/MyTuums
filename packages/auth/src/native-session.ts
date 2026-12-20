import { makeSignature } from "better-auth/crypto";
import type { Auth } from "./index.js";
import {
  NATIVE_SESSION_REFRESH_SECONDS,
  NATIVE_SESSION_SECONDS,
  type NativePlatform,
} from "./native.js";

const USER_AGENT_MAX_LENGTH = 256;

const nativeExpiry = () => new Date(Date.now() + NATIVE_SESSION_SECONDS * 1000);

/**
 * Mints a login for a native app: a new session row, separate from any browser
 * cookie session, labelled with its platform and device name. The returned
 * token is the signed form (`<session token>.<signature>`) that the `bearer`
 * plugin accepts; the bare token in the row is never enough to sign in.
 */
export async function createNativeSession(
  auth: Pick<Auth, "$context">,
  input: {
    userId: string;
    platform: NativePlatform;
    deviceName: string | null;
    ipAddress: string | null;
    userAgent: string | null;
  },
): Promise<{ token: string; expiresAt: Date }> {
  const context = await auth.$context;
  // `overrideAll` is what lets `expiresAt` replace Better Auth's 7-day default.
  const session = await context.internalAdapter.createSession(
    input.userId,
    false,
    {
      clientPlatform: input.platform,
      deviceName: input.deviceName,
      ipAddress: input.ipAddress ?? "",
      userAgent: (input.userAgent ?? "").slice(0, USER_AGENT_MAX_LENGTH),
      expiresAt: nativeExpiry(),
    },
    true,
  );
  const signature = await makeSignature(session.token, context.secret);
  return { token: `${session.token}.${signature}`, expiresAt: session.expiresAt };
}

/**
 * Better Auth's own refresh only runs in the last 6 days of its 7-day window,
 * so a 30-day login would otherwise slide only after day 24. This extends a
 * native login to 30 days from now once a day. Run it after every session
 * read except while writes are blocked; browser sessions pass through.
 */
export async function slideNativeSession<
  T extends { session: { token: string; expiresAt: Date; clientPlatform?: string | null } },
>(auth: Pick<Auth, "$context">, found: T | null): Promise<T | null> {
  if (!found?.session.clientPlatform) return found;
  const limit = Date.now() + (NATIVE_SESSION_SECONDS - NATIVE_SESSION_REFRESH_SECONDS) * 1000;
  if (found.session.expiresAt.getTime() > limit) return found;
  const context = await auth.$context;
  const expiresAt = nativeExpiry();
  const updated = await context.internalAdapter.updateSession(found.session.token, {
    expiresAt,
    updatedAt: new Date(),
  });
  // Deleted between the read and the write: the login is gone.
  return updated ? { ...found, session: { ...found.session, expiresAt } } : null;
}
