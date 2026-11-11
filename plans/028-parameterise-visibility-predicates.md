# Plan 028: Give the visibility predicates a table parameter instead of six hand-kept twins

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving on. If a STOP condition occurs, stop and report — do
> not improvise.

## Status

- **Priority**: P3 · **Effort**: S–M · **Risk**: MED · **Depends on**: plan 026 landed (both edit
  `packages/api/src/posts.ts`) · **Category**: tech-debt
- **Finding**: F23 in `plans/README.md` · **Planned at**: commit `0c17edd`, 2026-11-10

## Why this matters

The rules that hide banned, blocked and private content live in `packages/api/src/visibility.ts`
(`effectivelyBanned` `:31-33`, `invisibleAuthor` `:46-58`, `privatePostHidden` `:108-122`,
`privateUserHidden` `:133-145`), bound to the un-aliased `user` and `post` tables. Queries with two
user rows (repost arms, reply and quote previews) restate them over aliases:
`packages/api/src/posts.ts` around `:300`, `:439`, `:807-862` (`aliasVisibleTo`,
`aliasPrivateUserHidden`, `aliasPrivatePostHidden`) and `packages/api/src/feed-rank.ts:362-382`
(`aliasHiddenFromViewer`), each commented "Must stay in step with it". A change to ban expiry or a
new visibility rule must be made in up to seven places, and a missed twin leaks hidden content
silently. `posts.ts` imports `feed-rank.ts`, which is why feed-rank cannot import the posts copy.

## Steps

1. In `visibility.ts`, add builders that take the table columns (or an aliased table) and return
   the same SQL; redefine the existing exported helpers as calls with the default tables, so their
   output is unchanged. Write a unit test that renders each existing helper's SQL text before and
   after the refactor for the default tables (record the "before" strings in the test from the
   current helpers in a first commit, then refactor) and asserts equality.
2. Replace each alias twin in `posts.ts` and `feed-rank.ts` with a builder call; delete the twins
   and their "must stay in step" comments.

**Verify** after each step: `pnpm --filter @my-tuums/api exec vitest run --project unit` → all pass;
`pnpm db:test:setup` once, then
`pnpm --filter @my-tuums/api exec vitest run --project integration src/posts.int.test.ts src/feed-rank.int.test.ts src/feed-continuation.int.test.ts src/search.int.test.ts src/visibility.int.test.ts`
(drop any file that does not exist) → all pass.

## Scope

**In scope**: `packages/api/src/visibility.ts`, `packages/api/src/posts.ts`,
`packages/api/src/feed-rank.ts`, one new unit test file.

**Out of scope**: any change to which rows are visible.

## Done criteria

- [ ] `git grep -n "Must stay in step" -- packages/api/src/posts.ts packages/api/src/feed-rank.ts` prints nothing
- [ ] Unit and the listed integration suites pass; lint, typecheck, format, docs pass

## STOP conditions

- The default-table SQL text changes after the refactor and the difference is not purely
  cosmetic (parenthesisation or whitespace).
- An alias twin turns out to differ from the shared rule on purpose.
