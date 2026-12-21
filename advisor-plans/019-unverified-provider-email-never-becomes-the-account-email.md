# Plan 019: A first sign-up through Discord or Twitch is refused while the provider's email address is unverified

> **Executor instructions**: Investigate first (step 1), then implement the
> smallest change that holds. If a STOP condition occurs, stop and report.
>
> **Depends on plan 006** (same files): work on top of its change.
>
> **Owner decision (2026-12-21)**: option 1. Refuse such a sign-up and tell the
> person to verify their email with Discord or Twitch first. Do NOT build a
> change-email flow. (An earlier version of this plan gave such accounts a
> placeholder address; it was dropped because a placeholder account can never
> set a real address.)

## Status

- **Priority**: P1 · **Effort**: S · **Risk**: LOW–MED (sign-up for one group of people) · **Depends on**: 006 · **Category**: security
- **Planned at**: the release branch with plan 006 applied, 2026-12-21

## Why this matters

When someone signs up with Discord or Twitch, MyTuums creates the account with
the email address the provider reports, even when the provider says that
address is not verified, gives a session at once, and sends that address a
verification email. So a person can sign up with a Discord account carrying
someone else's address. If the real owner clicks "verify your email for
MyTuums", the account becomes verified and they are signed in to it, while the
Discord identity that created it stays linked: the other person keeps access.
The real owner also cannot register normally, because the address is taken.
Plan 006 closed the linking variant of this; this closes the sign-up variant.

## Current state

- `packages/auth/src/social.ts`: provider registration. Discord and Twitch map
  only `email` (a placeholder under the reserved `.invalid` domain when the
  provider reports no email at all, which happens for phone-only Discord
  accounts). Since plan 006, only Google is a trusted provider.
- How Better Auth 1.7.30 creates the account (read in `node_modules`, do not
  edit): the Discord provider builds the user with
  `emailVerified: profile.verified` and Twitch with
  `emailVerified: profile.email_verified`; the file dist/oauth2/link-account.mjs
  looks up an existing link first (a returning person signs in whatever their
  email's state), and only for a first sign-up calls
  `createUser({ …, email, emailVerified: userInfo.emailVerified })`, then sends
  the verification email when `sendOnSignUp` is on.
- Better Auth's own per-provider option `requireEmailVerification` is NOT
  enough: it refuses the session only after the user row and the linked
  account have been created, so the address is still occupied and the
  verification email still goes out. The refusal must happen before any row is
  written.
- `packages/auth/src/index.ts`: `databaseHooks.user.create.before` is
  `validateUserCreate`, which already rejects invalid sign-ups with English
  strings from `packages/auth/src/rules.ts` (the single home of every
  rejection string; the web maps them in `apps/web/src/lib/auth-error-message.ts`).
- `apps/web/src/lib/auth-error-message.ts`: `oauthErrorMessages` maps the
  `?error=<code>` values that come back on the OAuth redirect to translated
  messages (for example `account_not_linked`). An unmapped code renders raw.
- `docs/security.md` says OAuth accounts whose provider reports an unverified
  address are "a flow this app deliberately keeps": that sentence changes.

## Behaviour to deliver

- A FIRST sign-up through Discord or Twitch whose provider email is present
  but unverified is refused: no `user` row, no `account` row, no session, no
  verification email. The person lands back on the sign-in page with a
  translated message telling them to verify their email address with Discord
  or Twitch and try again.
- Unchanged: a provider-verified email; Google; a RETURNING person whose
  provider account is already linked (whatever the email's state today);
  a Discord or Twitch account with NO email (still created with the
  placeholder address, as today; that case has no stranger's address to
  protect, and changing it is outside this decision).

## Steps

1. **Find where to refuse.** Trace a first social sign-up through
   `link-account.mjs` and decide the earliest clean point that (a) runs only
   when a user row is about to be created, (b) knows the provider and its
   verified flag, and (c) produces an error code that reaches the browser's
   `?error=` redirect. Candidates: the existing
   `databaseHooks.user.create.before` (`validateUserCreate`: does it receive a
   context that identifies an OAuth callback and the provider? `emailVerified`
   is on the data); or wrapping the provider's `getUserInfo`/`mapProfileToUser`
   (runs for returning people too, so it cannot refuse there without also
   knowing whether the link exists). Check exactly what the browser receives
   when the hook throws: read how `handleOAuthUserInfo`'s caller turns a thrown
   `APIError` or a returned `error` into the redirect, and what code string
   arrives.
2. **Tests first.** Extend the test file packages/api/src/auth-linking.int.test.ts (added by plan 006) (it
   already drives `handleOAuthUserInfo` against the real database): a first
   Discord sign-up with `emailVerified: false` and a real-looking address is
   refused, and afterwards there is no `user` row with that email, no `account`
   row for that provider account, and no email was sent (the test runtime
   collects mail in `authEmails`); the same with `emailVerified: true` creates
   the account; a placeholder (`…@discord.invalid`) with `emailVerified: false`
   still creates the account; a returning person whose link exists signs in
   although the profile now says unverified. Same pair for Twitch if the code
   path differs. **Verify**: the refusal case fails before the change.
3. **Implement** at the point chosen in step 1, with the rejection string
   defined once in `packages/auth/src/rules.ts` beside the others.
4. **Web**: map the new error code in `oauthErrorMessages` to a new message
   key present in both `apps/web/messages/en.json` and `fr.json`, saying what
   to do: verify the email address with Discord or Twitch, then sign in again.
   Add the code to whatever test pins that mapping.
5. **Docs**: `docs/security.md` (the paragraph quoted above and the
   account-linking bullet), `packages/auth/CONTEXT.md`, `docs/product.md`
   ("Accounts and authentication") in one sentence; one `TRD.md` Decisions log
   entry recording the owner's choice and the rejected alternatives (a
   placeholder address: strands the account; a change-email flow: a new feature
   and auth endpoint, not now; Better Auth's `requireEmailVerification`: refuses
   after the rows exist).
6. Browser check of the message on the sign-in page (load the page with the
   error code in the query string, both languages), then the repo gate.

## Scope

**In scope**: `packages/auth/src/` (`index.ts`, `social.ts`, `rules.ts` and
the file that holds `validateUserCreate`), the test file packages/api/src/auth-linking.int.test.ts (added by plan 006),
`apps/web/src/lib/auth-error-message.ts` and its test, the two message files,
the docs above, `TRD.md`.

**Out of scope**: a change-email flow; existing accounts (no migration, no
clean-up of accounts created earlier); phone-only placeholder accounts;
Google; password sign-up; `trustedProviders`.

## Done criteria

- [ ] the integration tests in step 2 pass and the refusal case failed before the change
- [ ] no row and no email after a refused sign-up (asserted)
- [ ] the new code is mapped to a message in English and French
- [ ] the PR body has "Behaviour change", the owner decision, `TRD.md changes (needs approval)` and a note that a security review is required

## STOP conditions

- No point exists that can refuse before the user row is written without
  patching Better Auth.
- The refusal cannot be told apart from a returning person's sign-in.
- The error does not reach the browser as a code the web can map.

## Maintenance notes

- The integration test is the guard against a Better Auth upgrade changing
  the order of account creation; re-read `link-account.mjs` on every upgrade.
- Not handled: a password account pre-registered with someone else's address
  becomes usable if that person clicks the verification link. That is the
  email-verification flow itself and needs its own decision.
- Not handled: Discord accounts with no email still get a placeholder address
  and can never set a real one (no password reset, no moderation or new-login
  email). The owner chose not to build a change-email flow now.
