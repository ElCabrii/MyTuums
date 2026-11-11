# Plan 029: Cut a ranked feed page's database cost

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving on. If a STOP condition occurs, stop and report — do
> not improvise.

## Status

- **Priority**: P3 · **Effort**: M · **Risk**: LOW–MED · **Depends on**: plan 028 landed (same files)
- **Category**: perf · **Findings**: F22, F26 in `plans/README.md` · **Planned at**: commit `0c17edd`, 2026-11-10

## Why this matters

- **F26**: the repost candidate arm computes like, repost and reply counts as correlated subqueries
  inside the window subquery that picks each original's latest repost
  (`packages/api/src/feed-rank.ts:341-357`, `:518-555`), i.e. once per repost event rather than once
  per surviving candidate — superlinear for exactly the viral posts that dedupe exists for.
- **F22**: a For you or Discover page awaits up to eight sequential D1 round trips
  (`packages/api/src/posts.ts:1270-1320` hydration, `:2085-2098` suggestions and game mentions);
  three rebuild follow suggestions that the web reads only from the first page
  (`apps/web/src/lib/ranking.ts:23-30`, `apps/web/src/components/who-to-follow.tsx:28`).

## Steps

1. **F26**: keep only keys, the event time and the row number in the window subquery; select the
   three counts in the outer query over the deduplicated rows (at most the pool limit).
   **Verify**: `pnpm db:test:setup`, then
   `pnpm --filter @my-tuums/api exec vitest run --project integration src/feed-rank.int.test.ts` → all pass.
2. **F22**: start the slice-only reads in `hydrateRankedSlice` together with the rows query, run the
   suggestion chain concurrently with hydration, and compute suggestions only when the request has
   no cursor (cursor pages return the same shape with an empty `suggestions` array — check the
   output type and keep it valid). Update `docs/architecture.md` ("Serving (frozen snapshot)": the
   first page carries the suggestions) and any test that expects suggestions on later pages.
   **Verify**: `pnpm --filter @my-tuums/api exec vitest run --project integration src/posts.int.test.ts src/feed-rank.int.test.ts src/feed-continuation.int.test.ts`
   → all pass; `pnpm --filter @my-tuums/web exec vitest run src/lib/ranking.test.ts` (if it exists)
   and the who-to-follow component test → pass.

## Scope

**In scope**: `packages/api/src/feed-rank.ts`, `packages/api/src/posts.ts` (ranked branch only),
their tests, `docs/architecture.md` (one sentence).

**Out of scope**: scoring weights, snapshot semantics, continuation (plan 030).

## Done criteria

- [ ] Integration suites above pass; web ranking tests pass; lint, typecheck, format, docs pass

## STOP conditions

- Moving the counts changes any ranked order in the existing tests.
- A web component reads suggestions from a page after the first.
