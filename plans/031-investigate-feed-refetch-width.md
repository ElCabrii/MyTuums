# Plan 031: Investigate bounding how many pages a feed refetch requests

> **Executor instructions**: This is an investigation with one optional, contained change. Follow
> the steps, report measurements and options, and change code only where Step 3 allows it. If a
> STOP condition occurs, stop and report.

## Status

- **Priority**: P3 · **Effort**: M · **Risk**: MED · **Depends on**: plans 029 and 030 landed
- **Category**: perf · **Finding**: F37 in `plans/README.md` · **Planned at**: commit `0c17edd`, 2026-11-10

## Why this matters

Feeds are infinite queries on a bare `QueryClient` (`apps/web/src/lib/query-client.ts:10`: no
`staleTime`, refetch on window focus — the no-`staleTime` choice is recorded in
`apps/web/src/atoms/post-feed.ts:130-133`). Pages auto-load near the viewport
(`apps/web/src/components/paginated-state.tsx:118-139`), and repost, post and reply success
invalidate every loaded page of every mounted feed (`apps/web/src/atoms/repost.ts:92`,
`composer.ts:88`, `reply-composer.ts:61`). An infinite query refetches all its loaded pages in
sequence, so fifteen loaded pages cost fifteen sequential `post.list` RPCs on each focus and each
repost, all from the 300-per-minute `read` budget.

## Steps

1. **Measure**: in a DOM test or a small script against the existing fixtures, load N pages of the
   home feed and count `post.list` calls on (a) a window focus and (b) a repost success; report N
   versus calls.
2. **Options**: write up, in NOTES, the trade-offs of `maxPages` (needs a previous-page parameter;
   ranked feeds use offset cursors, chronological feeds keyset cursors), of refetching only the
   first page for "new item on top" cases, and of patching repost counts in place as likes already
   do (`apps/web/src/lib/post-cache.ts`).
3. **Optional contained change**: if, and only if, the repost success path can patch the reposted
   post's counts in the cache (as the like path does) and invalidate only the first page of the
   Following feed without breaking `apps/web/src/atoms/repost.test.ts`, make that change with a test.
   Otherwise change nothing.

## Scope

**In scope**: tests or scratch measurements; `apps/web/src/atoms/repost.ts` and its test only under
Step 3; `docs/architecture.md` or `apps/web/CONTEXT.md` (one sentence describing the measured
behaviour, if you changed code).

**Out of scope**: the QueryClient defaults, `staleTime`, feed paging contracts.

## Done criteria

- [ ] Measurements and options reported; any change has a test and passes web unit, lint,
      typecheck, format, docs

## STOP conditions

- Any change would alter scroll restoration or what a feed shows after navigation.
