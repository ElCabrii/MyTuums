# Plan 030: Stop duplicate cards in ranked continuation, and measure the continuation query

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving on. If a STOP condition occurs, stop and report — do
> not improvise.

## Status

- **Priority**: P3 · **Effort**: M · **Risk**: LOW (client half), investigation for the query
- **Depends on**: plan 029 landed · **Category**: bug + perf
- **Findings**: F35, F36 in `plans/README.md` · **Planned at**: commit `0c17edd`, 2026-11-10

## Why this matters

- **F35**: after the frozen ranked selection is exhausted, `rankContinuation`
  (`packages/api/src/feed-rank.ts:592-641`) recomputes each original's latest eligible event on
  every page before applying the `(event_at, post_id)` keyset. When a repost of an older post is
  undone between two page fetches, that post's latest event moves below the cursor and it is served
  again, unattributed. The server cannot prevent this statelessly (the withdrawn repost row is
  deleted), so the robust, contained fix is on the client: a post already shown in an earlier page
  of the same ranked feed is dropped from later pages.
- **F36**: each continuation page scans all visible history before the keyset applies, so its cost
  grows with content, not page size. Whether SQLite pushes any bound below the window is unknown;
  measure before changing the query.

## Steps

1. **Client dedupe (F35)**: in the ranked feed's page flattening (find where `post.list` pages are
   flattened for ranked feeds: `apps/web/src/atoms/post-feed.ts`, `apps/web/src/components/ranked-feed.tsx`),
   drop an item whose post id already appeared in an earlier page, keeping the first occurrence.
   Add an atom or component test with two pages sharing one post id. **Verify**: `pnpm build`, then
   the web test file(s) you changed → pass; `pnpm --filter @my-tuums/web test:unit` → all pass.
2. **Server regression note (F35)**: add an integration test to
   `packages/api/src/feed-continuation.int.test.ts` that reproduces the repeat (continuation page,
   delete the `post_repost` row, next page) and asserts the current, documented behaviour — the
   post may reappear — with a comment pointing at the client dedupe. Do not change the query in
   this step.
3. **Measure (F36)**: add a query-plan integration test (pattern:
   `packages/api/src/moderation-query-plan.int.test.ts`) that runs `explain query plan` on the
   continuation query and records which indexes each arm uses; seed a few thousand posts and reposts
   and time one continuation page. Report the plan and timings in NOTES. Change the query only if
   the plan shows a full scan **and** a bounded form keeps every test in `feed-continuation.int.test.ts`
   green; otherwise leave it and say so.

## Scope

**In scope**: the web ranked-feed flattening and its test; `packages/api/src/feed-continuation.int.test.ts`;
a new query-plan test file; `packages/api/src/feed-rank.ts` only under Step 3's condition;
`docs/architecture.md` ("Ranked feeds" — one sentence on the client dedupe and, if measured, the
continuation cost).

**Out of scope**: snapshot building, scoring, chronological feeds.

## Done criteria

- [ ] The dedupe test passes; the server tests pass; measurements reported
- [ ] Web unit, lint, typecheck, format, docs pass

## STOP conditions

- The ranked list is rendered from more than one flattening path and they cannot share the dedupe.
- A query change would alter which posts appear (beyond removing duplicates).

## Outcome (executed 2026-11-10)

- **Client dedupe**: `flattenFeedPages` in `apps/web/src/lib/ranking.ts` (used by
  `apps/web/src/components/post-feed.tsx`) keeps the first occurrence of a post id across pages of
  a ranked feed; chronological feeds keep every event.
- **Repeat reproduced**: a following feed paged with limit 1 (post P, post Q, a followed account's
  repost of P) served P, Q, P after the repost was deleted between page fetches — the re-served P
  carries the same post id, which is what the client dedupe relies on. No test pins the duplicate.
- **Query plan**: the authored arm searches `post_parent_created_idx` bounded by the snapshot
  time; the repost arm searches `post_parent_created_idx` joined to the `post_repost` primary key,
  with no time bound; the outer window over the merged events scans and sorts in a temporary
  B-tree. The committed query-plan test pins both index searches.
- **Timings** (scratch run, deleted; following feed, limit 20, every post reposted once): 1 000
  posts and reposts — pages of 244, 95, 100 and 99 ms; 4 000 — 310, 149, 129 and 144 ms. The query
  was left unchanged: bounding it would need a correlated per-post rewrite for a small gain.
