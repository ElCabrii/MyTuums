# Plan 014: A native sign-in that races an account deletion or a ban never leaves a live login behind

> **Executor instructions**: Follow the steps in order and run every
> verification. If a STOP condition occurs, stop and report.
>
> **Drift check (run first)**: `git diff --stat 132fd0b..HEAD -- packages/api/src/native-auth.ts packages/api/src/rest/native/routes.ts packages/auth/src/native-session.ts`

## Status

- **Priority**: P2 · **Effort**: S · **Risk**: LOW · **Depends on**: none · **Category**: security
- **Planned at**: commit `132fd0b`, 2026-12-20

## Why this matters

Requesting account deletion, and banning an account, both end every login of
that account. A native app exchanging its sign-in code at the same moment can
slip through: the exchange checks "is this account deactivated or banned?",
then creates the session in a later, separate step. If the deletion request or
ban commits between the two, its "delete every session" has already run and the
new 30-day login survives on a hidden or banned account. The window is
milliseconds, but the result is a login that the product promises cannot exist.

## Current state

- `packages/api/src/native-auth.ts`, `redeemAuthorizationCode` (lines ~107-125):
  a plain `select` of `banned`, `banExpires` and
  `deletionRequestedAt is not null` from `user`, outside any transaction, then
  refusals with `AppError("BAD_REQUEST", { message: INVALID_CODE })`.
- `packages/api/src/rest/native/routes.ts:60-73`:

  ```ts
      const redeemed = await redeemAuthorizationCode(c.get("services").db, { … });
      const headers = c.req.raw.headers;
      const session = await c.env.createNativeSession({ ...redeemed, ipAddress: …, userAgent: … });
      // After the insert, so two parallel exchanges still converge on ten.
      await pruneNativeSessions(c.get("services").db, redeemed.userId);
      await notifyNativeSignIn(c.get("services"), redeemed, c.get("requestId"));
      return c.json({ token: session.token, expiresAt: session.expiresAt.toISOString() }, 200);
  ```

- `createNativeSession` (`packages/auth/src/native-session.ts`) inserts the
  session through Better Auth's internal adapter, on its own connection; it
  cannot join a transaction opened in `packages/api`.
- `requestAccountDeletion` (`packages/api/src/account-deletion.ts`) locks the
  user row, sets `deletion_requested_at` and runs
  `delete from session where user_id = …` in one transaction. A ban revokes
  sessions the same way (see `packages/api/src/moderation-user.ts`).
- `pruneNativeSessions` in `native-auth.ts` is the existing "after the insert"
  step and the pattern for a post-insert statement.

**Why a re-check after the insert is sufficient**: once the new session row is
committed, any deletion request or ban that commits later deletes it with all
the others. The only gap is a request or ban that committed before the insert
and after the first check; one statement after the insert sees that state.

## Scope

**In scope**: `packages/api/src/native-auth.ts`,
`packages/api/src/rest/native/routes.ts`,
`packages/api/src/rest/rest-native.int.test.ts`, one sentence in
`docs/native-auth.md` or `docs/security.md` where the exchange's checks are
listed.

**Out of scope**: `packages/auth/src/native-session.ts`, the bearer plugin
configuration, the code-issuing route, `requireSignedIn` (adding a deactivated
check to every request is a different decision), the web login.

## Steps

1. **Failing test first** in `rest-native.int.test.ts`, modelled on the file's
   existing exchange tests: "an exchange that races a deletion request leaves
   no login". Issue a code, then make the deactivation land between the check
   and the insert. The route's seam for this is `createNativeSession` (the
   test wiring passes it in; see how the file builds its app): wrap the real
   one so that, just before delegating, it marks the account deactivated and
   deletes its sessions the way `requestAccountDeletion` does (or simply calls
   `requestAccountDeletion`). Assert: the response is the generic invalid-code
   refusal (400) and `select count(*) from session where user_id = …` is 0.
   Add the same test for a ban landing in the gap (set `banned = true` and
   delete the sessions).
   **Verify**: `pnpm --filter @my-tuums/api exec vitest run --project integration src/rest/rest-native.int.test.ts` → the two new tests FAIL (200, one session).
2. **Re-check after the insert.** In `native-auth.ts` add one exported function
   (name it for what it guarantees, e.g. `revokeIfAccountClosed`) that runs one
   statement: delete this user's native sessions when the user row is
   deactivated or has a ban in force, returning whether anything was deleted.
   Reuse the ban-in-force condition already used in this package
   (`effectivelyBanned` / `bannedOf` in `packages/api/src/visibility.ts`) so
   the rule is not restated. Call it in the route right after
   `createNativeSession` and before `pruneNativeSessions`; when it reports a
   revocation, throw the same `AppError("BAD_REQUEST", { message: INVALID_CODE })`
   the first check throws, and do not send the new-login email.
   **Verify**: the test file passes entirely, including both new tests.
3. Document the second check in one sentence where the exchange's refusals are
   described.
4. `pnpm format`, then the repo gate your operator specified.

## Done criteria

- [ ] `pnpm --filter @my-tuums/api exec vitest run --project integration src/rest/rest-native.int.test.ts` → all pass, 2 new tests
- [ ] the refusal uses the existing `INVALID_CODE` message (no new error code or text)
- [ ] `pnpm openapi:check` exit 0 (the contract is unchanged)
- [ ] only in-scope files changed

## STOP conditions

- The route no longer has the shape quoted above.
- The test cannot interpose between the check and the insert without changing
  production code beyond step 2.
- The fix seems to need a transaction spanning Better Auth's adapter.

## Maintenance notes

- Needs a security review before merge (login change).
- Reviewer: the response for the raced exchange must be indistinguishable from
  any other invalid code, and no token may be returned or emailed.
