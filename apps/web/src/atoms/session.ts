import { atom, type Getter } from "jotai";
import { atomEffect } from "jotai-effect";
import { selectAtom } from "jotai/utils";
import { roleAtLeast, USER_ROLES, type UserRole } from "@my-tuums/api/roles";
import { sessionStore } from "@/lib/auth-client";
import { handleOf } from "@/lib/user";
import { isReturningVisitor, stampReturningVisitor } from "@/lib/returning-visitor";

/**
 * The bridge from BetterAuth's nanostore into the atom graph. Seeded from
 * `.get()` — which nanostores guarantees is always initialized, subscribers
 * or not — so there is no `null`-then-real-value flash on first read.
 *
 * `onMount` runs once something actually reads this atom, mirroring the
 * nanostore's own lifecycle: `sessionStore.subscribe` calls its listener
 * immediately with the current value (unlike `.listen`, which only fires on
 * change), so re-`set`ting from it here can't reintroduce the gap `.get()`
 * already closed — it just keeps the atom in sync afterwards. Returning the
 * unsubscribe is what stops every mount from leaking another listener onto
 * the shared nanostore, the same reason `theme.ts`'s `systemThemeAtom` does.
 */
const sessionValueAtom = atom(sessionStore.get());

/** Whose caches and drafts this document may still hold; outlives the session itself. */
const lastViewerIdAtom = atom<string | undefined>(undefined);

/**
 * Every session value enters the app here, so this is where a different
 * account is stopped: caches, atom families and drafts carry no viewer in
 * their keys, and clearing them under a mounted page is unsafe (see
 * `atoms/session-teardown.ts`). The document reloads instead, and the new
 * session is not published, so nothing renders it over the previous viewer's
 * state. A fresh document has no last viewer, so this cannot loop.
 */
export const sessionAtom = atom(
  (get) => get(sessionValueAtom),
  (get, set, value: ReturnType<typeof sessionStore.get>) => {
    const viewerId = value.data?.user.id;
    const lastViewerId = get(lastViewerIdAtom);
    if (viewerId && lastViewerId && viewerId !== lastViewerId) {
      window.location.reload();
      return;
    }
    if (viewerId) set(lastViewerIdAtom, viewerId);
    set(sessionValueAtom, value);
  },
);

/** After an explicit sign-out has discarded the viewer's state, the next account needs no reload. */
export const forgetViewerAtom = atom(null, (get, set) => {
  set(lastViewerIdAtom, get(viewerIdAtom));
});

sessionAtom.onMount = (set) =>
  sessionStore.subscribe((value) => {
    // Every sign-in path — email/password, OAuth, passkey, One Tap — flows
    // through this store, so a session appearing here is the one place to
    // learn "this device has had a session". `lib/one-tap.ts` reads the flag
    // to decide whether to offer the prompt; the server's session cookie is
    // httpOnly and invisible to `document.cookie`, which is why the app has
    // to stamp its own. Guarded so the write happens once, not on every
    // `/get-session` refetch of a signed-in session.
    if (value.data?.user && !isReturningVisitor()) stampReturningVisitor();
    set(value);
  });

/**
 * The derived atoms below exist so a component reading one boolean re-renders
 * only when that boolean flips. `useSession()` hands back a new object
 * identity on every fetch/refetch — `PostCard` alone renders one per feed
 * item, so N cards means N nanostore subscriptions all firing on any session
 * change, even one that doesn't affect what they show.
 */

/**
 * The signed-in user, or null while signed out or still loading. Compared by
 * value: the client builds new `Date`s on every refetch (each focus, for one), so the object is always new even when nothing changed.
 */
export const viewerAtom = selectAtom(
  sessionAtom,
  (session) => session.data?.user ?? null,
  (a, b) => JSON.stringify(a) === JSON.stringify(b),
);

/** True once the session carries a user. */
export const isSignedInAtom = atom((get) => get(viewerAtom) !== null);

/** The signed-in user's id, or undefined while signed out. */
export const viewerIdAtom = atom((get) => get(viewerAtom)?.id);

/**
 * Whether a composer still holds what `authorId` published from it. Not once
 * the next account is signed in; with nobody signed in (an expired session) it
 * is still the author's.
 */
export const isStillAuthor = (get: Getter, authorId: string | undefined): boolean => {
  const viewerId = get(viewerIdAtom);
  return !viewerId || viewerId === authorId;
};

/** The signed-in user's URL handle (the normalised username, per `handleOf`), or null. */
export const viewerHandleAtom = atom((get) => handleOf(get(viewerAtom)));

/**
 * "Pending" also covers a refetch in flight over a null store, not just the
 * cold-load fetch. BetterAuth can transiently settle the store as
 * signed-out while a real session exists — an errored fetch keeps `data`
 * null (challenge 403, 5xx, network blips), a 401 blip clears it, a failed
 * refresh resettles the same shape — and reading that as resolved would
 * bounce the gate in `use-require-signed-in.ts` to /login. The
 * abort-clobber micro-state that would let a *successful* fetch read
 * signed-out is unreachable: in 1.7.30 a superseded fetch checks its abort
 * signal after every await and writes nothing, so every transient null arrives
 * through a settled error or a refetch — both absorbed here. Keep the
 * invariant: null data with a refetch in flight is pending, never resolved.
 */
export const sessionPendingAtom = atom((get) => {
  const session = get(sessionAtom);
  return session.isPending || (session.data === null && session.isRefetching);
});

/**
 * The error the session store last settled on, if any. The gate reads it to
 * tell "transiently couldn't reach the server" (hold the bounce) from
 * "genuinely signed out" (a 401 — bounce).
 */
export const sessionErrorAtom = atom((get) => get(sessionAtom).error);

/**
 * The latch behind the app's splash screen: "the first `/get-session` has
 * landed". `false` exactly while the cold-load fetch is in flight, `true`
 * from then on — and it never flips back.
 *
 * The latch exists because `sessionPendingAtom` is the wrong key for a
 * splash, even though it reads "pending" at cold load. `fetchSession` sets
 * `isPending: current.data === null` on EVERY fetch (better-auth's
 * client/session-atom.mjs), and a successful `/sign-in/email` flips the
 * `$sessionSignal` → a refetch while `data` is still null → `isPending` true
 * again. Keying a full-screen splash on the raw flag would drop it over the
 * login form mid-sign-in. So this latches on the *first* resolution and
 * stays put; it is not reset on sign-out, because one splash per document
 * load is the whole point.
 *
 * A failed fetch is safe either way: the client only flips `$sessionSignal`
 * from `onSuccess` (client/proxy.mjs), and an errored cold load settles the
 * latch through the `catch` path that still clears `isPending`.
 *
 * A latch is state, and in this app state that outlives a render lives in an
 * atom — but it cannot be a plain derived atom (nothing would ever set it
 * true), so it is an `atomEffect` per the codebase rule that reactions to
 * atom changes belong in effects, not `useState`.
 */
const sessionSettledStateAtom = atom(false);

export const sessionSettledEffect = atomEffect((get, set) => {
  if (get(sessionPendingAtom)) return;
  set(sessionSettledStateAtom, true);
  // The splash is static markup in index.html so it paints before the bundle
  // loads; this is what removes it the moment the first session lands. `?.`
  // — nothing to remove in tests, or on a second run of the effect.
  document.getElementById("app-splash")?.remove();
});

/** The latch value itself — true once the first `/get-session` has settled. */
export const sessionSettledAtom = atom((get) => get(sessionSettledStateAtom));

/**
 * A signed-in account that has no handle yet — the state an OAuth sign-up
 * lands in, and the one this app cannot render.
 *
 * The `username` plugin leaves `user.username` null on social sign-up and
 * offers no way to generate one, but every profile URL, follow list and
 * `user.byUsername` lookup keys on that column. Such an account has no profile
 * page, cannot be followed, and used to fall through `header.tsx`'s
 * `user && handle` branch into rendering "Log in"/"Register" *while signed in*.
 *
 * So it is treated as an incomplete sign-up rather than a valid state:
 * `use-require-handle.ts` sends these sessions to `/welcome` until they claim
 * one. Reading it as a derived atom rather than re-deriving `!handle` at each
 * call site is what keeps the header, the redirect and the gate from
 * disagreeing about what "incomplete" means.
 */
export const needsHandleAtom = atom((get) => get(isSignedInAtom) && !get(viewerHandleAtom));

/**
 * A signed-in account that has never declared a date of birth — a social
 * sign-up that skipped it, or an account that predates the 15+ rule.
 *
 * The rule itself lives in `@my-tuums/auth/rules`; the server hook and client
 * form adapt it. This atom exists because the *absence* of a declaration is a
 * completeness state, exactly like a missing handle:
 * the app holds such sessions at `/welcome` until they declare one. Sharing
 * the definition through one derived atom is what keeps the gate, the header
 * and the redirect from disagreeing about what "complete" means.
 */
export const viewerDateOfBirthAtom = atom((get) => get(viewerAtom)?.dateOfBirth ?? null);

/** Whether this session still needs a date of birth declared (see the note above). */
export const needsDobAtom = atom((get) => get(isSignedInAtom) && !get(viewerDateOfBirthAtom));

/**
 * The whole definition of an incomplete sign-up, so the gate and the `/welcome`
 * page check the same thing. `use-require-handle.ts` gates on this rather than
 * `needsHandleAtom` directly.
 */
export const needsCompletionAtom = atom((get) => get(needsHandleAtom) || get(needsDobAtom));

/**
 * The signed-in viewer's role, sanitised on read like theme/locale: an
 * unknown string off the wire (a future deployment's role, say) reads as
 * `user`, the weakest. Signed-out reads `user` too — the header that would
 * show a Moderation link only renders for a real session, so there is
 * nothing for a signed-out default to hide behind. The accepted set is
 * `USER_ROLES` from `@my-tuums/api/roles`, the same source the server's
 * checks read.
 */
export const viewerRoleAtom = atom((get): UserRole => {
  const role = get(viewerAtom)?.role;
  // SAFETY: `USER_ROLES.includes` has just confirmed `role` is a member of the
  // tuple, so the cast narrows a checked string to the union it was tested
  // against; anything else falls through to the "user" literal.
  return USER_ROLES.includes(role as UserRole) ? (role as UserRole) : "user";
});

/** Moderator and above (moderator, staff, admin) — the client half of the `/moderation` route's gate. */
export const isModeratorAtom = atom((get) => roleAtLeast(get(viewerRoleAtom), "moderator"));

/** Staff and above (staff, admin). */
export const isStaffAtom = atom((get) => roleAtLeast(get(viewerRoleAtom), "staff"));
