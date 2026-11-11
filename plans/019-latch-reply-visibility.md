# Plan 019: Latch reply and quote target visibility inside the publication batch

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving on. If a STOP condition occurs, stop and report — do
> not improvise.
>
> **Drift check (run first)**:
> `git diff --stat 0c17edd..HEAD -- packages/api/src/post-publication.ts packages/api/src/stream-publication.ts packages/api/src/post-publication.int.test.ts`
> Plan 005 changes the `linkCard` procedure in `packages/api/src/posts.ts`; that is expected. Any
> change to the three files above is a STOP condition until compared with "Current state".

## Status

- **Priority**: P3 · **Effort**: S · **Risk**: LOW · **Depends on**: none · **Category**: bug
- **Finding**: F31 in `plans/README.md` · **Planned at**: commit `0c17edd`, 2026-11-10

## Why this matters

`post.create` checks that the parent (reply) and quoted post exist and are visible to the author
as a stand-alone pre-read (`packages/api/src/posts.ts:1504-1542`, commented as a "courtesy"), then
uploads attachments and finally publishes with `postPublicationStatements(db, args)` and its
default `when` of SQL `true` (`packages/api/src/post-publication.ts:56`). If the target's author
blocks the replier, or makes the post or account private, during that window, the reply still
lands under the post and a notification row is addressed to the blocker. The delayed-video path
already does this correctly: `packages/api/src/stream-publication.ts:88-100` latches `exists(postTargetSelection(...))` for both
targets inside its batch and derives recipients in SQL.

## Current state

- Read `packages/api/src/post-publication.ts` in full (it is short): `postPublicationStatements`
  takes `when` and gates every insert on it; an empty post insert currently throws a bare `Error`.
- Read `packages/api/src/stream-publication.ts:80-110` for the latch pattern and the helper that
  builds the target-visibility predicate.
- Read `packages/api/src/posts.ts:1500-1660` for how `post.create` resolves targets and calls the
  publisher; the image-upload intent rollback at `post-publication.ts:61-67` must keep working.

## Steps

1. **Failing test** in `packages/api/src/post-publication.int.test.ts`: resolve a reply target,
   then insert a `user_block` row (target author blocks the replier) before publishing with the
   function `post.create` uses; expect no post row, no notification row, and the procedure-level
   error `NOT_FOUND` (the same error a stale target gets today). Add the quote case.
   **Verify**: `pnpm db:test:setup`, then
   `pnpm --filter @my-tuums/api exec vitest run --project integration src/post-publication.int.test.ts`
   → the new tests FAIL.
2. **Latch**: pass a `when` that requires the parent and quoted targets to still be visible to the
   author (reuse the predicate `stream-publication.ts` uses), and map an empty publication result to
   `ORPCError("NOT_FOUND", ...)` with the message `post.create` already uses for a missing target.
   **Verify**: the same command → all pass; then
   `pnpm --filter @my-tuums/api exec vitest run --project integration src/posts.int.test.ts` → all pass.

## Scope

**In scope**: `packages/api/src/post-publication.ts`, the `post.create` call site in
`packages/api/src/posts.ts` (only the publish call and its error mapping),
`packages/api/src/post-publication.int.test.ts`.

**Out of scope**: the pre-read itself (keep it; it gives the fast refusal), video publication,
notification fan-out rules.

## Done criteria

- [ ] Both integration files pass; lint, typecheck, format and docs checks pass
- [ ] No files outside scope changed

## STOP conditions

- The visibility predicate `stream-publication.ts` uses cannot be reused without changing its
  signature for the video path.
- The image-intent rollback test (search the file for the upload-intent case) fails after the change.
