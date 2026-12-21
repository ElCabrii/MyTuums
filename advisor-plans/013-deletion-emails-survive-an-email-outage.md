# Plan 013: The account-deletion confirmation and reminder emails are not lost when email delivery is down for a day

> **Executor instructions**: Follow the steps in order and run every
> verification. If a STOP condition occurs, stop and report.
>
> **Depends on plan 008** (same file). Work on top of its branch.
>
> **Drift check (run first)**: `git diff --stat 132fd0b..HEAD -- packages/api/src/account-deletion.ts packages/api/src/moderation-email.ts`
> Plan 008's change to `purgeDeletedAccounts` is expected; anything else that
> contradicts the excerpts below is a STOP condition.

## Status

- **Priority**: P2 · **Effort**: S · **Risk**: LOW · **Depends on**: 008 · **Category**: bug
- **Planned at**: commit `132fd0b`, 2026-12-20

## Why this matters

When someone requests deletion of their account they are promised two emails:
a confirmation, and a reminder three days before the account is deleted for
good. Both are queued in the `moderation_email` outbox with a lifetime of one
day. The outbox deletes a row whose lifetime has passed and gives up after six
failed attempts. The reminder is marked as sent on the account
(`deletion_reminded_at`) at the moment it is queued, so if delivery is down for
more than a day the reminder is deleted unsent and never queued again: the
person gets no warning before an irreversible deletion.

## Current state

`packages/api/src/account-deletion.ts`:

- Confirmation, in `requestAccountDeletion` (lines 72-81): the insert ends with
  `0, ${clock}, null, null, null, ${clock}, ${clock} + interval '1 day'`
  (the last value is `expires_at`).
- Reminder, in `queueDeletionReminders` (lines 96-128): one statement marks
  `deletion_reminded_at` and inserts the email with
  `0, ${clock}, null, null, null, ${clock}, ${clock} + interval '1 day'`.
  The account's purge date is available there as `m.deletion_scheduled_for`.

`packages/api/src/moderation-email.ts`:

- `due` (lines 15-25) requires `expires_at > now` and `attempts < 6`.
- `cleanupModerationEmails` (line 135) deletes rows with `expires_at <= now`
  and marks rows with `attempts >= 6` as failed.

Cancelling a deletion (signing in) withdraws unsent deletion emails
(`packages/db/src/account-deletion.ts`), and purging the account deletes its
outbox rows by foreign key. So a deletion email may safely live until the
purge date: it can never be sent after the account is gone or the deletion
cancelled.

Vocabulary (`docs/product.md`, "Account deletion"): the **confirmation** email,
the **reminder** email, the **purge**, the **grace period**.

## Scope

**In scope**: `packages/api/src/account-deletion.ts`,
`packages/api/src/account-deletion.int.test.ts`, one sentence in
`docs/product.md` ("Account deletion", the Reminder paragraph).

**Out of scope**: `moderation-email.ts` (the outbox's rules and its six-attempt
limit apply to every notice and stay as they are), the email templates, the
schema, `purgeDeletedAccounts`.

## Steps

1. **Failing test first** in `account-deletion.int.test.ts` (use the file's
   `schedule` helper and the existing reminder tests as the pattern):
   "keeps the reminder deliverable until the purge date": schedule an account
   two days out, run `queueDeletionReminders(db)`, then read the queued
   `moderation_email` row and assert its `expires_at` equals the account's
   `deletion_scheduled_for`. Add the equivalent assertion for the confirmation
   email to the existing test that covers `POST /api/v1/me/deletion` in
   `packages/api/src/rest/rest-account-deletion.int.test.ts` only if that file
   already reads the outbox row; otherwise assert it through
   `requestAccountDeletion` in the same test file as the reminder.
   **Verify**: the new assertions FAIL (expiry is one day after queueing).
2. **Reminder**: set `expires_at` to `m.deletion_scheduled_for` in
   `queueDeletionReminders`.
3. **Confirmation**: set `expires_at` to the scheduled purge time in
   `requestAccountDeletion` (the value is already computed in that statement's
   transaction as `deletion_scheduled_for`; use the SQL value, not a JS date
   round-trip, so both columns agree to the millisecond).
   **Verify**: `pnpm --filter @my-tuums/api exec vitest run --project integration src/account-deletion.int.test.ts src/account-deletion.auth.int.test.ts src/rest/rest-account-deletion.int.test.ts src/moderation-email.int.test.ts` → all pass.
4. `docs/product.md`, Reminder paragraph: add that the confirmation and the
   reminder stay queued until the purge date, so a delivery outage delays them
   instead of dropping them (six failed attempts still give up).
5. `pnpm format`, then the repo gate your operator specified.

## Done criteria

- [ ] `grep -c "interval '1 day'" packages/api/src/account-deletion.ts` → 1 fewer per email than before (0 remaining for the two deletion emails; the reminder window arithmetic on line ~103 uses `ACCOUNT_DELETION_REMINDER_DAYS` and stays)
- [ ] the integration files in step 3 pass, with the new assertions
- [ ] `pnpm docs:check` exit 0
- [ ] only in-scope files changed

## STOP conditions

- Cancelling a deletion does NOT withdraw unsent deletion emails (check
  `packages/db/src/account-deletion.ts`): then a longer lifetime could send a
  stale email; report instead of proceeding.
- The fix seems to need a change to `moderation-email.ts` or the schema.

## Maintenance notes

- Known limit kept on purpose: six failed attempts still mark the row failed
  for good. Retrying a permanently refused address forever is worse.
- Reviewer: confirm a cancelled deletion leaves no deliverable deletion email
  (an existing test covers the withdrawal; make sure it still passes).
