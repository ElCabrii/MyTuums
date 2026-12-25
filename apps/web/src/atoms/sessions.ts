import { atom } from "jotai";
import * as z from "zod/mini";
import { atomWithQuery, queryClientAtom } from "jotai-tanstack-query";
import { authClient } from "@/lib/auth-client";
import { authErrorAtom } from "@/atoms/auth";
import { reportClientError } from "@/lib/monitoring";
import { m } from "@/paraglide/messages.js";

/** One login of this account: a browser, or a native app (which carries a platform and device name). */
export interface LoginSession {
  id: string;
  token: string;
  createdAt: Date;
  userAgent: string | null;
  clientPlatform: string | null;
  deviceName: string | null;
  current: boolean;
}

const nativeColumns = z.object({
  clientPlatform: z.nullish(z.string()),
  deviceName: z.nullish(z.string()),
});

export const sessionsQueryKey = ["login-sessions"] as const;

/**
 * Better Auth refuses `list-sessions` (403 `SESSION_NOT_FRESH`) once this
 * browser's login is older than its fresh age. That is an answer, not a
 * failure: only signing in again fixes it, so it is data, never retried.
 */
export const NEEDS_FRESH_LOGIN = "needs-fresh-login";

/**
 * Better Auth's `listSessions`, with the two columns `createNativeSession`
 * adds. Its client types never surface server-side additional fields, so the
 * rows are read once here instead of being cast at each use.
 */
export const sessionsAtom = atomWithQuery(() => ({
  queryKey: sessionsQueryKey,
  queryFn: async (): Promise<LoginSession[] | typeof NEEDS_FRESH_LOGIN> => {
    const [list, current] = await Promise.all([authClient.listSessions(), authClient.getSession()]);
    if (list.error) {
      if (list.error.code === "SESSION_NOT_FRESH") return NEEDS_FRESH_LOGIN;
      throw Object.assign(new Error(list.error.message ?? "Failed to load logins"), {
        status: list.error.status,
      });
    }
    const currentId = current.data?.session.id;
    return list.data.map((entry) => {
      const extra = nativeColumns.parse(entry);
      return {
        id: entry.id,
        token: entry.token,
        createdAt: new Date(entry.createdAt),
        userAgent: entry.userAgent ?? null,
        clientPlatform: extra.clientPlatform ?? null,
        deviceName: extra.deviceName ?? null,
        current: entry.id === currentId,
      };
    });
  },
  staleTime: 30_000,
}));

/** Ends one login; the app or browser holding it is signed out at its next request. */
export const revokeSessionAtom = atom(null, async (get, set, token: string): Promise<boolean> => {
  set(authErrorAtom, null);
  try {
    const res = await authClient.revokeSession({ token });
    if (res.error) {
      set(authErrorAtom, res.error.message || m.common_something_went_wrong());
      return false;
    }
    await get(queryClientAtom).invalidateQueries({ queryKey: sessionsQueryKey });
    return true;
  } catch (err) {
    reportClientError({ area: "auth", action: "session_revoke_failed", error: err });
    set(authErrorAtom, m.common_something_went_wrong());
    return false;
  }
});
