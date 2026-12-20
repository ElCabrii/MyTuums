# Plan 006: A Discord sign-in links to an existing account only when Discord says the email is verified

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `advisor-plans/README.md` — unless a reviewer dispatched you and told you
> they maintain the index.
>
> **Drift check (run first)**: `git diff --stat 132fd0b..HEAD -- packages/auth/src/social.ts packages/auth/src/index.ts packages/auth/CONTEXT.md docs/security.md apps/web/src/atoms/linked-accounts.ts pnpm-workspace.yaml`
> If any of these files changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition. A change to the `better-auth` version
> in `pnpm-workspace.yaml` is also a STOP condition (see below).

## Status

- **Priority**: P1
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: security
- **Planned at**: commit `132fd0b` (`origin/main`, release 0.10.2), 2026-12-20

## Why this matters

MyTuums lets a person who signs in with Google, Discord or Twitch be attached
automatically to an existing account that has the same email address. That is
safe only if the provider proves the person owns that address. Better Auth
checks the provider's "email verified" flag for every provider **except** the
ones listed in `trustedProviders`: for those it skips the check. Discord is on
that list, and Discord reports whether an email is verified (`verified` in its
profile), so today that flag is ignored. Someone who registers a Discord
account with another person's email address, without ever verifying it, could
sign in with Discord and be attached to that person's MyTuums account, provided
the MyTuums account's own email is verified. Removing Discord from the list
makes Better Auth enforce Discord's flag, exactly as it already does for Twitch.
People whose Discord email is verified notice no change.

## Current state

- `packages/auth/src/social.ts` — registers the OAuth providers and decides
  which are trusted. Lines 82–100 at the planned commit:

  ```ts
   * Google and Discord both expose a trustworthy verification signal. Twitch is
   * excluded on purpose: the exclusion makes a matching-email sign-in require
   * the provider's own email to be verified — when it is not, the attempt is
   * REFUSED ("account not linked" — better-auth's oauth2/link-account.mjs)
   * rather than silently linked. When BOTH the Twitch email and the local
   * account's email are verified, the link still happens silently, exactly as
   * it would for a trusted provider.
   * …
   */
  const trustedProviders = ["google", "discord"].filter((id) =>
    configuredSocialProviders.includes(id),
  );

  return { socialProviders, trustedProviders };
  ```

  The comment's first sentence is the mistake: being on the list means the
  signal is **not** consulted.

- `packages/auth/src/index.ts:264-268` — the only consumer:

  ```ts
      account: {
        accountLinking: {
          enabled: true,
          // See ./social.ts — this list is the security control, not a convenience.
          trustedProviders,
        },
      },
  ```

- The Better Auth behaviour this relies on, in the pinned version
  (`better-auth` 1.7.30, file `dist/oauth2/link-account.mjs` inside
  `node_modules`, line 172). Read it to confirm, do not edit it:

  ```js
  if (!opts.selectedUser && (!isTrustedProvider && !userInfo.emailVerified || requireLocalEmailVerified && !dbUser.user.emailVerified || …
  ```

  `!isTrustedProvider && !userInfo.emailVerified` is the refusal that a trusted
  provider bypasses. Better Auth's Discord provider sets
  `emailVerified: profile.verified`.

- Documents that restate the list:
  - `docs/security.md:148-153`:
    ```
    - **`trustedOrigins` is `[webOrigin]` only.** Automatic account linking is
      restricted to `trustedProviders` in `packages/auth/src/social.ts` — google
      and discord, intersected with the providers actually configured, and gated
      per account by a verified email. That list is the control deciding whether
      an OAuth identity may attach to an existing account; twitch is deliberately
      not on it.
    ```
  - `packages/auth/CONTEXT.md:176-178`:
    ```
    - **`trustedProviders` is the account-linking control**, not a convenience
      list: google and discord only, intersected with the providers actually
      configured, and gated per account by a verified email.
    ```
  - `apps/web/src/atoms/linked-accounts.ts:40-43` (a comment):
    ```ts
     * This is also the only route onto the account for a provider excluded from
     * `trustedProviders` server-side (Twitch — see packages/auth/src/social.ts):
     * automatic linking on an email match is refused for those, so the person
     * links deliberately from here instead.
    ```

- There is no test that pins the list today (`grep -rn trustedProviders packages apps e2e --include=*.test.ts` returns nothing).

- Repo conventions that apply:
  - `packages/auth` unit tests are plain Vitest files next to the source and
    must not touch a database. Use `packages/auth/src/native.test.ts` as the
    structural pattern (`import { describe, expect, it } from "vitest";`,
    relative import with a `.js` suffix).
  - `TESTING_STRATEGY.md`: a test must protect "an invariant, a contract, a
    boundary, a security or data-integrity property". This one protects a
    security property; do not add any other test.
  - `AGENTS.md`: never hand-format; run `pnpm format`. Changes to login need a
    security review before merge (`plans/README.md`, "Rules for every plan").
  - `TRD.md` is the decision record. A change to a documented security decision
    gets a dated entry in its "Decisions log" section.

## Commands you will need

| Purpose             | Command                                                                       | Expected on success |
| ------------------- | ----------------------------------------------------------------------------- | ------------------- |
| Install             | `pnpm install --frozen-lockfile`                                              | exit 0              |
| The new test        | `pnpm --filter @my-tuums/auth exec vitest run src/social.test.ts`             | 2 tests pass        |
| Auth package checks | `pnpm --filter @my-tuums/auth lint && pnpm --filter @my-tuums/auth typecheck` | exit 0              |
| Formatting          | `pnpm format`                                                                 | exit 0              |
| Docs check          | `pnpm docs:check`                                                             | exit 0              |
| Full gate           | `pnpm verify` (needs Docker for the local Postgres)                           | exit 0              |

`pnpm lint` and `pnpm typecheck` need one `pnpm build` first on a fresh clone
(the web build generates files they read).

## Scope

**In scope** (the only files you should modify):

- `packages/auth/src/social.ts`
- `packages/auth/src/social.test.ts` (create)
- `packages/auth/CONTEXT.md`
- `docs/security.md`
- `apps/web/src/atoms/linked-accounts.ts` (comment only)
- `TRD.md` (one Decisions log entry)
- `advisor-plans/README.md` (status row)

**Out of scope** (do NOT touch, even though they look related):

- `packages/auth/src/index.ts` — it only passes the list through.
- `mapProfileToUser` for Discord and Twitch in `social.ts` — the placeholder
  `…@discord.invalid` address for phone-only accounts is a separate, deliberate
  behaviour.
- `accountLinking.requireLocalEmailVerified` and `emailVerification` settings.
- Anything in `node_modules` or `patches/`.
- The web UI and its messages: the refusal already has a translated message
  (`auth_oauth_account_not_linked`), the one Twitch uses today.

## Git workflow

- Branch: `agent/discord-untrusted-linking`, created from the current release
  branch (`release/<version>`); if no release branch is open, from `origin/main`.
- One commit is enough. Message style in this repo is a plain imperative
  sentence, for example `Refuse self-deletion while the account holds a staff role; drop DELETE /me/deletion`.
- PRs target the release branch, never `main`. Do NOT push or open a PR unless
  the operator told you to.

## Steps

### Step 1: Confirm the upstream behaviour in the installed version

Run:

```
grep -n "isTrustedProvider && !userInfo.emailVerified" $(find node_modules/.pnpm -path '*better-auth@1.7.30*/node_modules/better-auth/dist/oauth2/link-account.mjs' | head -1)
```

**Verify**: one matching line is printed. If nothing is printed, STOP (the
Better Auth version or its logic changed, and this plan's premise must be
re-checked).

### Step 2: Write the failing test

Create `packages/auth/src/social.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { createSocialProviders } from "./social.js";

const pair = { clientId: "test-client-id", clientSecret: "test-client-secret" };

describe("trustedProviders", () => {
  it("lets only Google skip the provider's email-verified check", () => {
    const { trustedProviders } = createSocialProviders({
      google: pair,
      discord: pair,
      twitch: pair,
    });
    expect(trustedProviders).toEqual(["google"]);
  });

  it("trusts no provider when Google is not configured", () => {
    const { trustedProviders } = createSocialProviders({ discord: pair, twitch: pair });
    expect(trustedProviders).toEqual([]);
  });
});
```

**Verify**: `pnpm --filter @my-tuums/auth exec vitest run src/social.test.ts` →
the first test FAILS (received `["google", "discord"]`), the second FAILS
(received `["discord"]`).

### Step 3: Remove Discord from the list and correct the comment

In `packages/auth/src/social.ts`:

1. Change the list to `["google"]`:

   ```ts
   const trustedProviders = ["google"].filter((id) => configuredSocialProviders.includes(id));
   ```

2. Rewrite the paragraph of the doc comment that begins "Google and Discord
   both expose a trustworthy verification signal." so that it says, in your own
   words and in the file's existing tone:
   - Being on the list makes Better Auth **skip** the provider's own
     "email verified" flag, so only a provider that never returns an unverified
     address belongs on it. Google is the only one.
   - Discord and Twitch both report whether the address is verified. Leaving
     them off the list is what makes Better Auth read that flag: an unverified
     provider address that matches an existing account is refused ("account not
     linked"), and when both the provider's address and the local account's
     address are verified the link still happens silently.

   Keep the last paragraph of the comment (about `requireLocalEmailVerified`).

**Verify**: `pnpm --filter @my-tuums/auth exec vitest run src/social.test.ts` →
2 tests pass.

### Step 4: Update the documents that restate the list

- `docs/security.md:148-153`: say the list is **google only**, and that discord
  and twitch are deliberately not on it, so a matching-email sign-in through
  them needs the provider's own email to be verified.
- `packages/auth/CONTEXT.md:176-178`: same correction ("google only").
- `apps/web/src/atoms/linked-accounts.ts:41`: change `(Twitch — see …)` to
  `(Discord and Twitch — see …)`.
- `TRD.md`, section "Decisions log": add one entry at the top of the log, dated
  with today's date, in the log's existing one-paragraph style. Content:
  Discord removed from `trustedProviders`; reason — a trusted provider's
  "email verified" flag is skipped by Better Auth, and Discord can report an
  unverified address; effect — a Discord sign-in whose address matches an
  existing account is linked only when Discord reports the address verified,
  as Twitch already behaves; rejected — keeping Discord trusted and checking
  `profile.verified` in our own `mapProfileToUser` (two places would decide the
  same thing).

**Verify**: `grep -rn "google and discord\|google\s*and discord" docs/security.md packages/auth/CONTEXT.md` → no matches; `pnpm docs:check` → exit 0.

### Step 5: Format and run the full gate

Run `pnpm format`, then `pnpm verify`.

**Verify**: both exit 0. `git status --short` lists only the in-scope files.

## Test plan

- New: `packages/auth/src/social.test.ts`, the two cases in Step 2. They pin
  the list, which is the control; the refusal itself is Better Auth's code and
  is not re-tested here.
- No integration or browser test: there is no local Discord provider to drive,
  and the repo's testing rules forbid restating a rule at a second layer.
- Verification: `pnpm --filter @my-tuums/auth exec vitest run src/social.test.ts` → 2 pass.

## Done criteria

Machine-checkable. ALL must hold:

- [ ] `grep -n '"discord"' packages/auth/src/social.ts` shows no line containing `trustedProviders`
- [ ] `pnpm --filter @my-tuums/auth exec vitest run src/social.test.ts` → 2 tests pass
- [ ] `pnpm docs:check` exits 0
- [ ] `pnpm format:check` exits 0
- [ ] `pnpm verify` exits 0
- [ ] `git status --short` shows only files from the in-scope list
- [ ] `TRD.md` has a new Decisions log entry naming `trustedProviders`
- [ ] `advisor-plans/README.md` status row for 006 updated

## STOP conditions

Stop and report back (do not improvise) if:

- Step 1 prints nothing, or `pnpm-workspace.yaml` no longer pins `better-auth: 1.7.30`
  (re-check the linking logic in the new version before changing the list).
- `social.ts` no longer contains `["google", "discord"]`.
- Any existing test fails after Step 3 (a test depending on Discord being
  trusted means a product expectation this plan did not foresee).
- You find yourself wanting to edit `packages/auth/src/index.ts` or the web UI.

## Maintenance notes

- **For the reviewer**: this changes sign-in behaviour for one group: people
  whose Discord email is unverified and matches an existing MyTuums account.
  They now see the existing "An account with this email address already
  exists…" message and link from Settings after signing in another way (which
  also needs a verified Discord email). Everyone else is unaffected. A security
  review is required before merge (`plans/README.md`).
- The test pins our list, not Better Auth's check. When Better Auth is upgraded,
  re-run Step 1's grep against the new version; if the condition moved or
  changed, re-read `oauth2/link-account.mjs` before trusting this control.
- If a provider is ever added, default to leaving it off `trustedProviders`.
- Not done here, on purpose: a check for accounts that may already have been
  linked through an unverified Discord address. With no users yet (the owner
  waived earlier date gates for that reason) there is nothing to review; if
  that changes before this lands, list `account` rows with `provider_id = 'discord'`
  created by an email-match link and review them.
