# Plan 003: Poll `video.pending` only while a video is actually pending

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving to the next step. If anything in the "STOP
> conditions" section occurs, stop and report — do not improvise. When done, update the status row
> for this plan in `plans/README.md` — unless a reviewer dispatched you and told you they maintain
> the index.
>
> **Drift check (run first)**:
> `git diff --stat 0c17edd..HEAD -- apps/web/src/atoms/pending-videos.ts apps/web/src/components/pending-videos.tsx apps/web/src/atoms/composer.ts apps/web/src/atoms/reply-composer.ts apps/web/src/atoms/quote-composer.ts apps/web/CONTEXT.md`
> If any of these changed since this plan was written, compare the "Current state" excerpts
> against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: perf
- **Planned at**: commit `0c17edd`, 2026-11-10

## Why this matters

The pending-videos query refetches every 5 seconds, unconditionally, in every visible signed-in
tab that shows a composer: the home page, the viewer's own profile and every thread page. For
almost every user the list is empty. Each refetch is a full RPC: a Worker invocation, a D1 session
lookup (there is deliberately no session cookie cache), a rate-limit Durable Object call and a D1
query — 12 per minute, 720 per hour per tab, and 4% of the shared 300-per-minute `read` budget.
For a reader who loads a feed page every few minutes this poll is most of the traffic their session
generates. Polling is only useful while a submission is processing; every code path that creates a
pending submission already invalidates this query, which restarts it. After this plan the interval
runs only while the last result is non-empty.

## Current state

- `apps/web/src/atoms/pending-videos.ts:6-30` — the query atom:

```ts
export const pendingVideosAtom = atomWithQuery((get) => {
  const queryClient = get(queryClientAtom);
  const options = orpc.video.pending.queryOptions({ input: {} });
  return {
    ...options,
    enabled: get(protectedProductReadyAtom),
    retry: retryUnlessClientError,
    refetchInterval: 5000,
    queryFn: async (context: QueryFunctionContext<typeof options.queryKey>) => {
      const previous = queryClient.getQueryData(options.queryKey);
      const pending = await options.queryFn(context);
      if (previous?.some((item) => !pending.some((next) => next.videoId === item.videoId))) {
        await Promise.all([
          // Ranked feeds pin a snapshot. Invalidation would fetch that old
          // snapshot again and make the just-published pending card disappear.
          queryClient.resetQueries({ queryKey: orpc.post.list.key() }),
          queryClient.invalidateQueries({ queryKey: orpc.post.thread.key() }),
          queryClient.invalidateQueries({ queryKey: orpc.notification.key() }),
        ]);
      }
      return pending;
    },
  };
});
```

The `queryFn` body detects publication (an item disappearing) and must keep working: it only
runs while the list was non-empty, which is exactly when polling continues under this plan.

- Mounted through `apps/web/src/components/pending-videos.tsx:9`
  (`useAtomValue(pendingVideosAtom)`), rendered by `post-composer.tsx:105` and
  `reply-composer.tsx:70`.
- Every submit path already restarts the query after success:
  `apps/web/src/atoms/composer.ts:89`, `apps/web/src/atoms/reply-composer.ts:63` and
  `apps/web/src/atoms/quote-composer.ts:49` each call
  `queryClient.invalidateQueries({ queryKey: orpc.video.pending.key() })`; cancelling does too
  (`pending-videos.ts:34`).
- `apps/web/CONTEXT.md:77-79` records: "**Pending videos are server state.**
  `apps/web/src/atoms/pending-videos.ts` polls author-only submissions. When a pending item disappears,
  ranked feeds need a new snapshot (`resetQueries`), not a refetch of the old pinned snapshot."
- TanStack Query (`@tanstack/react-query` 5.101) accepts `refetchInterval` as a function of the
  query: `refetchInterval: (query) => number | false`.
- There is no test file for this atom yet. Exemplar for an atom test with a fake oRPC client,
  a fresh store and QueryClient: `apps/web/src/atoms/notifications.test.ts:1-40` and its first
  test (lines 52–90): `installTestOrpc(createTanstackQueryUtils(fakeClient))` before importing
  the atom, `setTestSession(signedInSession())`, `createStore()`, `createTestQueryClient()`,
  `queryClient.mount()`, `store.set(queryClientAtom, queryClient)`. A `*.test.ts` file under
  `apps/web/src` runs in the Node project.

## Commands you will need

| Purpose        | Command                                                                        | Expected on success |
| -------------- | ------------------------------------------------------------------------------ | ------------------- |
| Install        | `pnpm install`                                                                 | exit 0              |
| Build          | `pnpm build`                                                                   | exit 0              |
| One web test   | `pnpm --filter @my-tuums/web exec vitest run src/atoms/pending-videos.test.ts` | all pass            |
| Web Node tests | `pnpm --filter @my-tuums/web test:node`                                        | all pass            |
| Lint / types   | `pnpm lint` then `pnpm typecheck`                                              | exit 0              |
| Format         | `pnpm format` then `pnpm format:check`                                         | exit 0              |
| Full gate      | `pnpm verify`                                                                  | exit 0              |

## Scope

**In scope** (the only files you should modify or create):

- `apps/web/src/atoms/pending-videos.ts`
- apps/web/src/atoms/pending-videos.test.ts (create)
- `apps/web/CONTEXT.md` (the one "Pending videos are server state" bullet)

**Out of scope** (do NOT touch, even though they look related):

- The publication-detection block inside `queryFn` — keep it byte-for-byte.
- `packages/api/src/videos.ts` and the server-side `video.pending` procedure.
- Any QueryClient default (`apps/web/src/lib/query-client.ts`).

## Git workflow

- Branch: `advisor/003-poll-pending-videos-only-when-pending`
- Commit style: conventional, e.g. `perf(web): poll pending videos only while one is pending`.
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Write the failing test first

Create apps/web/src/atoms/pending-videos.test.ts following the notifications exemplar:
a `fakeClient = { video: { pending: vi.fn(), cancel: vi.fn() } }`, installed with
`installTestOrpc(createTanstackQueryUtils(fakeClient))` before importing `pendingVideosAtom`.
Use `vi.useFakeTimers()` and subscribe with `store.sub(pendingVideosAtom, () => {})`. Three tests:

1. "does not poll while nothing is pending": `pending` resolves `[]`; flush the first fetch, then
   `await vi.advanceTimersByTimeAsync(30_000)`; expect exactly one call.
2. "polls every five seconds while a video is pending, and stops once it publishes": the first
   two calls resolve one item `{ videoId: "v1", ... }` (shape: whatever the procedure's output type
   requires — read the `video.pending` output type through `@/lib/orpc`), later calls resolve
   `[]`; advance 5 s twice and expect a call each time; then advance 30 s more and expect no further
   calls.
3. "restarts polling when a submit invalidates the query": start empty (one call), make the fake
   return one item, call
   `queryClient.invalidateQueries({ queryKey: orpc.video.pending.key() })`, expect a second
   call, then advance 5 s and expect a third.

**Verify**: `pnpm build` (generates the route tree and messages the web tests import), then
`pnpm --filter @my-tuums/web exec vitest run src/atoms/pending-videos.test.ts` → test 1 FAILS
(it sees six or more calls); tests 2 and 3 may pass.

### Step 2: Make the interval depend on the data

In `apps/web/src/atoms/pending-videos.ts`, replace `refetchInterval: 5000,` with:

```ts
    // Poll only while something is processing; every submit and cancel path
    // invalidates this key, which restarts the poll (see atoms/composer.ts).
    refetchInterval: (query) => (query.state.data?.length ? 5000 : false),
```

Nothing else in the file changes.

**Verify**: `pnpm --filter @my-tuums/web exec vitest run src/atoms/pending-videos.test.ts` → all
three pass; `pnpm --filter @my-tuums/web test:node` → all pass.

### Step 3: Record the rule

In `apps/web/CONTEXT.md`, extend the "Pending videos are server state" bullet with one sentence:
"It polls every five seconds only while the last result is non-empty; submit and cancel paths
invalidate the key, which starts the poll again."

**Verify**: `pnpm docs:check` → no new problem mentions `apps/web/CONTEXT.md`.

### Step 4: Full gate

**Verify**: `pnpm format` then `pnpm verify` → exit 0.

## Test plan

- New: apps/web/src/atoms/pending-videos.test.ts with the three cases above (idle tab makes one
  request; a pending item polls and stops after publication; invalidation restarts polling).
- Existing composer and publication behaviour is covered by the current composer tests and the
  `video-upload` browser spec; this plan does not change them.

## Done criteria

- [ ] `pnpm --filter @my-tuums/web exec vitest run src/atoms/pending-videos.test.ts` passes 3 tests
- [ ] `grep -n "refetchInterval: 5000" apps/web/src/atoms/pending-videos.ts` prints nothing
- [ ] `pnpm verify` exits 0
- [ ] No files outside the in-scope list are modified (`git status`)
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- Some submit path that creates a pending video does **not** invalidate `orpc.video.pending.key()`
  (search `git grep -n "video.pending" apps/web/src`); without that trigger the poll would never
  start for it.
- Fake timers do not drive TanStack's interval in the Node project (test 2 never sees a second
  call even with the old constant interval): report instead of switching to real timers.
- A step's verification fails twice after a reasonable fix attempt.

## Maintenance notes

- A video submitted from another device or tab now appears on the next focus, mount or
  invalidation rather than within five seconds; that is the intended trade.
- Any new code path that creates a pending submission must invalidate `orpc.video.pending.key()`.
  Reviewers should look for that line.
- If the team later wants cross-device freshness, an SSE notice (like the message stream) is the
  cheap trigger — not a shorter interval.
