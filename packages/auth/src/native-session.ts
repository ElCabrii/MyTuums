import { makeSignature } from "better-auth/crypto";
import type { Auth } from "./index.js";
import type { NativePlatform } from "./native.js";

const USER_AGENT_MAX_LENGTH = 256;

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
  const session = await context.internalAdapter.createSession(input.userId, false, {
    clientPlatform: input.platform,
    deviceName: input.deviceName,
    ipAddress: input.ipAddress ?? "",
    userAgent: (input.userAgent ?? "").slice(0, USER_AGENT_MAX_LENGTH),
  });
  const signature = await makeSignature(session.token, context.secret);
  return { token: `${session.token}.${signature}`, expiresAt: session.expiresAt };
}
