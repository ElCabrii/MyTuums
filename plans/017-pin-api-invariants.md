# Plan 017: Pin three unguarded API invariants with tests

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving on. If a STOP condition occurs, stop and report — do
> not improvise.
>
> **Drift check (run first)**:
> `git diff --stat 0c17edd..HEAD -- packages/api/src/procedures.ts packages/api/src/router.int.test.ts packages/api/src/notifications.ts packages/db/src/schema/app.ts packages/db/src/promote.ts packages/api/src/roles.ts`
> Any change in these files is a STOP condition until compared with "Current state".

## Status

- **Priority**: P2 · **Effort**: S · **Risk**: LOW · **Depends on**: none · **Category**: tests
- **Findings**: F12, F21, F25 in `plans/README.md` · **Planned at**: commit `0c17edd`, 2026-11-10

## Why this matters

Three properties the repository calls critical have no test that would fail if they broke:

1. **Consent and onboarding gates on every procedure (F12).** `TESTING_STRATEGY.md` critical
   behaviour 7 says the gates "hold every procedure", but they are pinned only through
   `post.create`, and `publicReadProcedure` re-implements both checks in a second copy
   (`packages/api/src/procedures.ts:157-190` and `:209-220`). Deleting that copy leaves every test
   green while an account that never accepted the terms reads every feed.
2. **Audit rows survive account deletion (F21).** `moderation_action.actor_id` is
   `onDelete: "set null"` and `target_user_id` has no foreign key
   (`packages/db/src/schema/app.ts:850-885`); nothing tests it, so a future cascade would silently
   erase moderation evidence.
3. **SQL CHECK lists match their TypeScript constants (F25).** Lists such as `NOTIFICATION_TYPES`
   (`packages/api/src/notifications.ts:52-61`) are repeated as CHECK constraints in the schema and
   kept in step by memory; both comments already say "seven" notification types for eight.

## Current state

- `packages/api/src/router.int.test.ts:35-80` walks every leaf of `appRouter` and asserts an
  anonymous caller gets `UNAUTHORIZED`, except the `sessionless` set (`moderation.appealOpen`,
  `post.thread`, `post.list`, `post.linkCard`, `game.bySlug`, `game.list`). Reuse that walk.
- Gate fixtures already exist: `packages/api/src/onboarding-gate.int.test.ts` and
  `packages/api/src/procedures.int.test.ts:188-223` build sessions lacking legal consent or
  onboarding (look for `freshSessionFor` and the helpers those files use). The gate messages are
  `LEGAL_CONSENT_REQUIRED_MESSAGE` and `ONBOARDING_REQUIRED_MESSAGE` (exported where
  `procedures.ts` imports them).
- Account deletion in tests: find the deletion path the lifecycle tests use
  (`git grep -n "delete(user)" -- 'packages/api/src/*.int.test.ts'`); moderation helpers are in
  `packages/api/src/moderation.int.test.ts:57-76` (`moderatorUser`, `staffUser`).
- CHECK constraints are declared with Drizzle `check(...)` in `packages/db/src/schema/app.ts`
  (notification type near `:1076-1078`, video state `:334-336`, appeal status `:987-989`, report
  target `:735`, job intent kind `:35`, moderation action and badge lists near `:779-783`).
  `getTableConfig(table).checks` from `drizzle-orm/sqlite-core` exposes each check's SQL.
  `PROMOTABLE_ROLES` (`packages/db/src/promote.ts:5-6`) mirrors `USER_ROLES`
  (`packages/api/src/roles.ts:22`).

## Steps

### Step 1: Gate sweep (F12)

In `packages/api/src/router.int.test.ts`, add two tests that reuse the leaf walk: one with a
session lacking current legal consent, one with a session lacking onboarding (a missing date of
birth or handle, as the gate files do). Every leaf except `moderation.appealOpen` must reject with
`FORBIDDEN` and the matching message. Calling with `{}` input is fine: the gate middleware runs
before input validation for `protectedProcedure`; if a leaf instead fails validation first, assert
that the error is the gate's by checking the message, and STOP if a leaf's middleware order makes
that impossible.

**Verify**: `pnpm db:test:setup`, then
`pnpm --filter @my-tuums/api exec vitest run --project integration src/router.int.test.ts` → all
pass; temporarily delete the consent check in `publicReadProcedure`, rerun, see the new test fail,
restore (`git diff --stat -- packages/api/src/procedures.ts` prints nothing).

### Step 2: Audit survival (F21)

Create packages/api/src/audit-retention.int.test.ts: a moderator removes a post and suspends its
author; delete the target account, then the moderator's account, using the same deletion path the
lifecycle tests use; assert both `moderation_action` rows still exist, unchanged except
`actorId` null after the moderator's deletion.

**Verify**: `pnpm --filter @my-tuums/api exec vitest run --project integration src/audit-retention.int.test.ts`
→ passes.

### Step 3: CHECK lists (F25)

Export `PROMOTABLE_ROLES` from `packages/db/src/promote.ts` if it is not exported. Create
packages/api/src/check-constraints.test.ts (unit project; it imports `@my-tuums/db/schema`, which
opens no database): for each table listed in Current state, read the CHECK SQL through
`getTableConfig`, extract the quoted literals, and assert they equal the exported constant
(notification types, moderation actions, report reasons, badges, roles, video states, appeal
statuses — use whichever constants exist; skip a CHECK with no TypeScript counterpart and list it
in NOTES). Fix the two stale "seven" comments (`packages/api/src/notifications.ts:63` and the
comment above the notification CHECK in `packages/db/src/schema/app.ts`). Delete test-local copies
of these lists only if the new test covers them (`moderation-actions.test.ts:65-85` copies the
moderation action CHECK).

**Verify**: `pnpm --filter @my-tuums/api exec vitest run --project unit src/check-constraints.test.ts`
→ passes; `pnpm --filter @my-tuums/db db:check` → exit 0 (comment-only schema change).

## Scope

**In scope**: `packages/api/src/router.int.test.ts`, the two new test files,
`packages/api/src/notifications.ts` (comment), `packages/db/src/schema/app.ts` (comment only),
`packages/db/src/promote.ts` (export only), `packages/api/src/moderation-actions.test.ts` (only to
delete a duplicated list the new test covers).

**Out of scope**: any production behaviour; any migration.

## Done criteria

- [ ] The three test files pass; Step 1's temporary deletion made the sweep fail
- [ ] `pnpm --filter @my-tuums/db db:check` exits 0
- [ ] Lint, typecheck, format and docs checks pass; no files outside scope changed

## STOP conditions

- A procedure legitimately skips the gates (other than `moderation.appealOpen`): report its name.
- The deletion path cascades and removes an audit row: that is a live data-integrity bug; report
  it instead of changing the test.
- A CHECK list differs from its constant today: report the difference; do not change either side.
