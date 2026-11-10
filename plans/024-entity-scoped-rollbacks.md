# Plan 024: Roll back message and notification optimistic writes per entity

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving on. If a STOP condition occurs, stop and report — do
> not improvise.
>
> **Drift check (run first)**:
> `git diff --stat 0c17edd..HEAD -- apps/web/src/atoms/messages.ts apps/web/src/atoms/notifications.ts apps/web/src/atoms/games.ts apps/web/src/lib/post-cache.ts`
> Any change in these files is a STOP condition until compared with "Current state".

## Status

- **Priority**: P2 · **Effort**: M · **Risk**: MED · **Depends on**: none · **Category**: bug
- **Finding**: F18 in `plans/README.md` · **Planned at**: commit `0c17edd`, 2026-11-10

## Why this matters

`apps/web/CONTEXT.md:27` prescribes entity-scoped rollback for optimistic mutations: helpers own
their cache inventory, cancellation and snapshot, and roll back only what the mutation changed into
whatever the cache holds now (`apps/web/src/lib/post-cache.ts:265-280`, `:350-355`). The message and
notification mutations instead snapshot whole cached values and write them back on error:

- `apps/web/src/atoms/messages.ts:160-175` (`snapshotOf` / `restoreSnapshot`), used by send
  (`:242-284`), delete (`:334-364`, every cached thread), and the request mutations (`:456`, `:486`).
  A message received while a slow send is in flight disappears from the open thread when the send
  fails; a failed delete rolls every cached conversation back.
- `apps/web/src/atoms/notifications.ts:122-151` and `:177-193`: overlapping deletes restore
  whole-list snapshots, resurrecting rows that were deleted or dropping rows that exist.

## Current state

Read the whole of `apps/web/src/atoms/messages.ts` and `apps/web/src/atoms/notifications.ts`, and
`apps/web/src/lib/post-cache.ts` for the house pattern. Keep the existing guards: message mutations
record their viewer and a generation counter so a late callback cannot restore a previous viewer's
private pages (`apps/web/CONTEXT.md:139-144`, `atoms/messages.ts:168-172`). Tests:
`apps/web/src/atoms/messages.test.ts` (rollback at `:101`, `:243`, `:469`; reconciliation at `:140`)
and `apps/web/src/atoms/notifications.test.ts` (rollback at `:270`).

## Steps

1. **Failing tests**: (a) messages — seed a thread, start a send, write a newer server row into the
   cache, reject the send: the newer row survives and only the optimistic row is gone; (b) a failed
   delete in thread A leaves thread B's cache untouched; (c) notifications — two overlapping
   deletes, the first rejected and the second resolved: the list holds exactly the first row.
   **Verify**: `pnpm build`, then
   `pnpm --filter @my-tuums/web exec vitest run src/atoms/messages.test.ts src/atoms/notifications.test.ts`
   → the new tests FAIL.
2. **Implement** small helpers beside the atoms (or in `apps/web/src/lib`, shaped like
   `post-cache.ts`): the send rollback removes only its temporary item (by temp id) from current
   pages; the delete rollback re-inserts only the removed message in its own conversation at its
   position; the notification delete rollback re-inserts only its row, ordered as the list orders
   it. Keep viewer and generation checks at the call sites. Convert `atoms/games.ts:169-178` only if
   it has the same whole-value restore and the change is mechanical; otherwise note it.
   **Verify**: the same command → all tests pass, including the existing rollback, revocation and
   reconciliation tests.

## Scope

**In scope**: `apps/web/src/atoms/messages.ts`, `apps/web/src/atoms/notifications.ts`,
optionally `apps/web/src/atoms/games.ts`, new helper files under `apps/web/src/lib` or
`apps/web/src/atoms`, and the two (three) test files.

**Out of scope**: like/repost/bookmark/follow atoms (already entity-scoped), the message event hook.

## Done criteria

- [ ] The new tests pass with every existing message and notification atom test
- [ ] `pnpm --filter @my-tuums/web test:unit`, lint, typecheck, format, docs pass
- [ ] No files outside scope changed

## STOP conditions

- An existing test pins the whole-snapshot behaviour as intended.
- The viewer or generation guard cannot be preserved with entity-scoped rollback.
