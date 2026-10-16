import { z } from "zod";

/**
 * App sign-in (the native client program): the authorize page's parameters,
 * and the per-tab memory that brings someone back to it after sign-up.
 *
 * `/login` carries `?redirect=` back to `/authorize`, but an account that
 * still has to claim a handle passes through `/welcome`, which carries none.
 * The authorize page therefore remembers its own query in this tab's
 * `sessionStorage`; `useRedirectWhenSignedIn` sends a newly complete session
 * back to it. The entry holds only the app's public request parameters (no
 * code, no credential), expires after ten minutes and is cleared when the
 * person answers.
 */
export const AUTHORIZE_PARAMS = [
  "client_id",
  "redirect_uri",
  "code_challenge",
  "code_challenge_method",
  "state",
] as const;

export type AuthorizeParams = Partial<Record<(typeof AUTHORIZE_PARAMS)[number], string>>;

const PENDING_KEY = "mytuums.pending-app-authorization";
const PENDING_TTL_MS = 10 * 60_000;
const pendingEntry = z.object({ search: z.string().startsWith("?").max(4096), at: z.number() });

/** The canonical query string for a set of authorize parameters, in a fixed order. */
export function authorizeSearch(params: AuthorizeParams): string {
  const search = new URLSearchParams();
  for (const name of AUTHORIZE_PARAMS) search.set(name, params[name] ?? "");
  return `?${search.toString()}`;
}

export function rememberPendingAppAuthorization(search: string): void {
  try {
    globalThis.sessionStorage.setItem(PENDING_KEY, JSON.stringify({ search, at: Date.now() }));
  } catch {
    // Storage can be unavailable (private mode, tests); the `?redirect=` path still works.
  }
}

export function clearPendingAppAuthorization(): void {
  try {
    globalThis.sessionStorage.removeItem(PENDING_KEY);
  } catch {
    // Nothing to clear without storage.
  }
}

/** `/authorize?…` when this tab has an unanswered, recent app sign-in; otherwise null. */
export function pendingAppAuthorizationDestination(): string | null {
  try {
    const raw = globalThis.sessionStorage.getItem(PENDING_KEY);
    if (raw === null) return null;
    const entry = pendingEntry.safeParse(JSON.parse(raw));
    if (!entry.success || Date.now() - entry.data.at > PENDING_TTL_MS) {
      clearPendingAppAuthorization();
      return null;
    }
    return `/authorize${entry.data.search}`;
  } catch {
    return null;
  }
}
