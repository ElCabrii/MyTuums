# Plan 019: A Discord or Twitch sign-up never claims an email address the provider has not verified

> **Executor instructions**: Follow the steps in order and run every
> verification. If a STOP condition occurs, stop and report.
>
> **Depends on plan 006** (same file). Work on top of its branch.
>
> **Drift check (run first)**: `git diff --stat 132fd0b..HEAD -- packages/auth/src/social.ts`
> Plan 006's change to `trustedProviders` and its comment is expected.
>
> **Needs the owner's approval before merge**: this changes what happens to a
> group of sign-ups (see "Behaviour change"). The PR must say so.

## Status

- **Priority**: P1 · **Effort**: S · **Risk**: LOW–MED (sign-up behaviour for unverified provider emails) · **Depends on**: 006 · **Category**: security
- **Planned at**: commit `132fd0b`, 2026-12-20 (found by the security review of plan 006)

## Why this matters

When someone signs up with Discord or Twitch, MyTuums creates the account with
the email address the provider reports, even when the provider says that
address is **not verified**, and gives a session at once (deliberate: see
`docs/security.md`, "it would lock out OAuth accounts whose provider reports an
unverified address, a flow this app deliberately keeps"). It then sends a
verification email to that address.

So a person can sign up with a Discord account that carries **someone else's**
address. The real owner of the address receives "verify your email for
MyTuums". If they click, the account becomes verified and they are signed in
to it, but the Discord identity that created it stays linked, so the other
person keeps access to whatever the owner does there. The owner is also unable
to register normally, because the address is taken. This is the
"pre-hijacking" pattern; plan 006 closed the linking variant, this closes the
sign-up variant.

The repo already has the right tool: when Discord or Twitch reports no email at
all, the account is created with a placeholder address under the reserved
`.invalid` domain. An unverified address deserves the same treatment: the
provider has not shown the person owns it, so it must not become the account's
address.

## Current state

`packages/auth/src/social.ts`, lines 45-66 at the planned commit:

```ts
if (discord) {
  socialProviders.discord = {
    ...discord,
    // Discord accounts verified by phone alone return no email, and
    // Better Auth requires one on every user row — without this the flow
    // dies with `error=email_not_found` after the person has already
    // consented. `.invalid` is reserved by RFC 2606 precisely so it can
    // never route, which keeps a placeholder from being mistaken for a
    // contact address by anything that later sends mail.
    mapProfileToUser: (profile) => ({
      email: profile.email ?? `${profile.id}@discord.invalid`,
    }),
  };
}

if (twitch) {
  socialProviders.twitch = {
    ...twitch,
    mapProfileToUser: (profile) => ({
      email: profile.email ?? `${profile.sub}@twitch.invalid`,
    }),
  };
}
```

How Better Auth 1.7.30 uses it (read these in `node_modules`, do not edit):

- Discord provider (`@better-auth/core`, `dist/social-providers/discord.mjs`):
  builds the user as `{ id, name, email: profile.email, emailVerified: profile.verified, ...userMap }`
  where `userMap` is our `mapProfileToUser` result, spread last. Twitch
  (`twitch.mjs`) does the same with `emailVerified: profile.email_verified`.
- `better-auth` `dist/oauth2/link-account.mjs`: an existing link (same provider
  and provider account id) is looked up first, so a returning person signs in
  to their account whatever its email is. Only a first sign-up reaches
  `createUser({ …, email: userInfo.email.toLowerCase(), emailVerified: userInfo.emailVerified })`
  (around line 317), and then
  `if (isRegister && !user.emailVerified && sendOnSignUp) dispatchVerificationEmail(…)`
  (around line 364).

How the app treats a placeholder address today: find every use with
`grep -rn "\.invalid" packages apps docs --include=*.ts --include=*.tsx --include=*.md | grep -v node_modules`
and read how email sending, the settings page and the welcome flow behave for
phone-only Discord accounts. That existing behaviour is what unverified-address
sign-ups will now get.

## Behaviour change (state this in the PR)

- A **first** sign-up through Discord or Twitch whose provider email is
  unverified gets the placeholder address instead of the reported one, exactly
  like an account whose provider reports no email. No verification email goes
  to the reported address.
- Unchanged: provider-verified emails; Google; every existing account (the
  mapping runs only when a user row is created; confirm in step 1 that Better
  Auth does not rewrite the email of an existing user on sign-in:
  `overrideUserInfoOnSignIn` is not set in `packages/auth/src/index.ts`).

## Scope

**In scope**: `packages/auth/src/social.ts`, `packages/auth/src/social.test.ts`
(created by plan 006; extend), `docs/security.md` (the paragraph quoted above
and the account-linking bullet), `packages/auth/CONTEXT.md` if it describes the
placeholder, `docs/product.md` only if it describes sign-up emails for social
accounts, `TRD.md` (one Decisions log entry).

**Out of scope**: `trustedProviders`; Google; the email-verification settings
in `packages/auth/src/index.ts`; any migration or change to existing accounts;
the web UI.

## Steps

1. **Confirm the premises.** Read the three installed files named above and
   confirm: (a) `userMap` is spread last for Discord and Twitch; (b) the profile
   fields are `profile.verified` (Discord) and `profile.email_verified`
   (Twitch); (c) an existing user's email is not overwritten on sign-in.
   **Verify**: all three hold. Any that does not is a STOP condition.
2. **Failing tests first.** In `social.test.ts` add tests that call the
   configured providers' `mapProfileToUser` directly (it is on the object
   `createSocialProviders` returns): for Discord, a profile with
   `{ id: "42", email: "a@example.com", verified: false }` maps to the
   placeholder `42@discord.invalid`; with `verified: true` it maps to
   `a@example.com`; with no email it maps to the placeholder. The same three
   for Twitch with `sub` and `email_verified`.
   **Verify**: `pnpm --filter @my-tuums/auth exec vitest run src/social.test.ts` → the two "unverified" cases FAIL.
3. **Fix.** Make each mapping return the reported email only when the provider
   says it is verified, the placeholder otherwise. Extend the existing comment
   with one or two lines on why (an unverified address is not proof of
   ownership; claiming it would let a stranger's sign-up send mail to, and
   occupy, someone else's address).
   **Verify**: the test file passes entirely.
4. **Docs.** `docs/security.md`: where it says OAuth accounts with an
   unverified provider address are deliberately kept, add that such an account
   is created with a placeholder address, never the unverified one. `TRD.md`:
   one Decisions log entry (today's date; decision, reason, rejected
   alternatives: refusing such sign-ups outright; suppressing only the
   verification email, which would still leave the address occupied).
5. `pnpm format`, `pnpm docs:check`, then the repo gate your operator specified.

## Done criteria

- [ ] `pnpm --filter @my-tuums/auth exec vitest run src/social.test.ts` → all pass, 6 new cases
- [ ] `grep -n "verified" packages/auth/src/social.ts` shows both mappings reading the provider's flag
- [ ] `pnpm docs:check` exit 0
- [ ] the PR body has "Behaviour change", "Needs the owner's approval" and `TRD.md changes (needs approval)` sections
- [ ] only in-scope files changed

## STOP conditions

- A premise in step 1 does not hold.
- The app does something harmful with a placeholder address that phone-only
  accounts already suffer from (for example it tries to deliver mail to it and
  fails the sign-up): report it instead of proceeding.
- The TypeScript type of the provider profile lacks the verified field.

## Maintenance notes

- Needs a security review and the owner's approval before merge.
- Not handled here: a password account pre-registered with someone else's
  address becomes usable if that person clicks the verification link. That is
  the email-verification flow itself; it needs its own decision.
