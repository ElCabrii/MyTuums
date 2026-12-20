# Plan 023: Seven web flows no longer strand the person, lose their input, or keep the previous person's state

> **Executor instructions**: Seven independent small fixes in `apps/web`, one
> commit each, test-first where a test is named. Confirm each bug from the code
> before fixing it; if an item is not a bug as described, skip it and report.
>
> **Depends on plan 012** (item 6 edits `apps/web/src/lib/query-definitions.ts` next to
> lines that plan removes). Work on top of its branch.

## Status

- **Priority**: P2 · **Effort**: M (seven S items) · **Risk**: LOW · **Depends on**: 012 · **Category**: bug
- **Planned at**: the release branch with plans 006–021 merged, 2026-12-20 (second audit pass)

## Why this matters

Each item is a place where an ordinary failure (a network error, a slow
request, an expired login) leaves the person stuck, drops what they typed, or
leaves state from one signed-in person visible to the next on the same browser.

## Items

Paths are under `apps/web/src/`.

1. **Native-app consent page stays on "Sign in again" after signing in again.**
   `atoms/native-authorize.ts:19-25`: `nativeAuthorizeStateAtom` is a plain
   atom that nothing resets. When the server refuses an approval because the
   login is too old, it becomes `{ status: "needs-fresh-login" }`
   (`:58-60`); `components/native-authorize-page.tsx:56` then shows only "Sign
   in again". Signing in again is an in-app navigation, so the atom survives
   and the Allow button never returns until a full reload. A `failed` or
   `redirecting` state lingers the same way.
   **Fix**: reset the atom to `{ status: "idle" }` when the consent page mounts
   (and include it in the sign-out teardown inventory in
   `apps/web/src/atoms/session-teardown.ts` if that file lists per-session atoms).
   **Test** (in the page's or atom's existing test file): after a
   `needs-fresh-login` refusal, a remount with a fresh session shows Allow.
2. **A failed appeal replaces the form with a dead end.**
   `components/moderation/appeal-page.tsx:103-129`: on `appealOpen.isError` the
   card shows a title and a message, with no button and no form; the typed
   reason is hidden. This page is used signed out, by someone who may be
   banned, from an emailed link.
   **Fix**: keep the full-card replacement only for an invalid link (the
   existing `BAD_REQUEST` title) and the sign-in case; for any other error keep
   the form on screen with the error above it, so the person can submit again.
   Use existing message keys.
   **Test**: a rejected submission with a non-`BAD_REQUEST` error leaves the
   textarea with its text and the submit button enabled.
3. **Sign-out ignores a failed server sign-out.**
   `atoms/auth.ts:493-500` (`signOutAtom`): `await authClient.signOut();` — the
   result is not read. Better Auth's client resolves with `{ error }` on a
   failed request instead of throwing (confirm in the installed client; the
   repo's other calls read `res.error`). On failure the code still waits,
   clears caches and push, and navigates to `/login`, while the cookie session
   is still valid: on a shared device the person believes they signed out.
   **Fix**: when the result carries an error, throw before any teardown so the
   caller's existing error path (`apps/web/src/hooks/use-sign-out.ts`) shows it and nothing
   is cleared.
   **Test** (the atom's existing test file): a sign-out that resolves with an
   error clears nothing and surfaces the error.
4. **A failed passkey rename closes the editor and drops the name.**
   `components/settings/passkey-section.tsx:58-60`:
   `void renamePasskey({ … }).then(() => startRenaming(null));` — the atom
   returns `false` on failure (`apps/web/src/atoms/passkey.ts`), which is ignored.
   **Fix**: close only on success, as `handleAdd` in the same file does.
5. **The delete-account dialog can be dismissed while the request runs.**
   `components/settings/delete-account-section.tsx:78-89`: `close` resets the
   mutation whenever the dialog closes; the "Keep" button and Escape/backdrop
   are live while `deletion.isPending`. If the server accepts the deletion
   after the dialog was dismissed, the person never sees the "scheduled for
   <date>" confirmation and is silently signed out later.
   **Fix**: ignore close requests while the mutation is pending and disable the
   Keep button meanwhile.
   **Test**: with the request pending, Escape leaves the dialog open.
6. **The favorites-rail invalidation matches nothing.**
   `lib/query-definitions.ts:422`:
   `profileFavoritesQueryKeyPrefix = ["/api/v1/users"]`, used by
   `atoms/games.ts:165` after favoriting a game. The generated key for the rail
   is one path string, `` `/api/v1/users/${username}/favorite-games` ``
   (`apps/web/src/api/generated/api.ts`, `getGetApiV1UsersUsernameFavoriteGamesQueryKey` or
   the name the generator gave it), and TanStack Query matches key elements
   whole, so the prefix matches no entry.
   **Fix**: invalidate with a `predicate` that matches the favorites-rail key
   (first element starts with `/api/v1/users/` and ends with `/favorite-games`),
   defined once beside the other key helpers; remove the misleading constant
   and its comment.
   **Test**: a cached favorites rail is marked stale after the favorite write
   (extend `apps/web/src/atoms/games.test.ts`).
7. **Moderation dialog state survives sign-out.**
   `apps/web/src/atoms/moderation.ts`: `caseDialogAtom` (`:218`), `setRoleDialogAtom`
   (`:221-225`), the team search and the reason/note draft atoms are plain
   atoms; `clearModerationFamilies` (`:585-589`) sweeps only three families.
   If a session ends with a case open, the next staff member on that browser
   gets the previous moderator's dialog and half-typed reasons.
   **Fix**: reset those atoms inside `clearModerationFamilies` (it already runs
   in the sign-out sweep). **Test**: after the sweep, the dialog atom is null
   and the drafts are empty.

## Scope

**In scope**: the files named in each item and their existing test files.

**Out of scope**: `components/ui`; new message keys unless an item truly has
no existing key to use (then add it to both `en.json` and `fr.json` and say
so); server code; `apps/web/src/components/message-thread.tsx`, `composer-form.tsx`,
`apps/web/src/components/moderation/case-dialog.tsx`, `apps/web/src/api/rest-dates.ts`, `api/generated/**` (other
open changes own them); the image-crop dialog's keyboard support (its own plan).

## Done criteria

- [ ] one commit per item; each named test fails before its fix and passes after
- [ ] `grep -n "profileFavoritesQueryKeyPrefix" -r apps/web/src` → no output
- [ ] web lint, typecheck and unit tests pass
- [ ] only in-scope files changed

## STOP conditions

- Item 3: the installed auth client throws on failure after all (then the bug
  is elsewhere or absent: report what happens on a failed sign-out).
- An item needs a server change.

## Maintenance notes

- Browser check before merge for items 1, 2 and 5 (they are flow changes):
  consent page after a forced re-sign-in; a failed appeal submission (block
  the route); Escape during a slow deletion request.
