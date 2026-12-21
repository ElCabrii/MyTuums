# Plan 011: An open thread marks its newest message read when the tab becomes visible again, and retries a failed mark-read

> **Executor instructions**: Follow the steps in order and run every
> verification. If a STOP condition occurs, stop and report.
>
> **Drift check (run first)**: `git diff --stat 132fd0b..HEAD -- apps/web/src/components/message-thread.tsx apps/web/src/atoms/messages.ts`
> On any change, compare the excerpts below with the live code; a mismatch is a STOP condition.

## Status

- **Priority**: P2 · **Effort**: S · **Risk**: LOW · **Depends on**: none · **Category**: bug
- **Planned at**: commit `132fd0b`, 2026-12-20

## Why this matters

A message thread that is open marks its newest message as read, but only while
the browser tab is in the foreground ("a background tab must not burn the
reader's unread state"). If a message arrives while the tab is hidden, nothing
re-runs that check when the person comes back: the conversation and the header
badge stay unread until another message arrives or the thread is reopened. A
mark-read request that fails is also never retried, because the "already
acknowledged" guard is set before the request is sent.

## Current state

`apps/web/src/components/message-thread.tsx` (component `MessageThreadPane`):

```tsx
// lines 101-104
// The newest message this view has acknowledged — the loop guard for the
// effect below, which otherwise re-fires on every refetch.
const acknowledged = useRef<string | null>(null);

// lines 106-110
const messages: ThreadItem[] = useMemo(
  () => thread.data?.pages.flatMap((page) => page.items) ?? [],
  [thread.data],
);
const oldestFirst = [...messages].reverse();

// lines 147-160
useEffect(() => {
  const newest = messages[0];
  if (
    !newest ||
    newest.pending ||
    document.visibilityState !== "visible" ||
    acknowledged.current === newest.id ||
    (lastReadAt !== null && newest.createdAt <= lastReadAt)
  ) {
    return;
  }
  acknowledged.current = newest.id;
  markRead.mutate({ conversationId, lastSeenMessageId: newest.id });
}, [messages, lastReadAt, markRead, conversationId]);
```

- `document.visibilityState` is read once per effect run; no dependency changes
  when the tab becomes visible, and a focus refetch that returns identical data
  keeps the same `thread.data` reference.
- `oldestFirst` is a new array on every render, and the scroll effect further
  down (`useEffect(..., [items])`, around lines 367-374) therefore runs on every
  render.
- `markThreadReadAtom` (`apps/web/src/atoms/messages.ts:469-504`) has
  `onMutate` and `onSuccess`, no `onError`.
- The only `visibilitychange` listener in the app is
  `apps/web/src/hooks/use-video-visibility.ts` (video playback). Use it only as
  a pattern for adding and removing the listener.
- Repo rule (`AGENTS.md`): shared client state lives in Jotai atoms; "hooks are
  for behavior that has no useful atom-shaped representation". A document
  visibility subscription local to this one effect is such behaviour: keep it
  in the component (`useSyncExternalStore` or a `useEffect` listener), do not
  add an atom for it.

## Scope

**In scope**: `apps/web/src/components/message-thread.tsx`, its existing test
file apps/web/src/components/message-thread.test.tsx (extend), and
`apps/web/src/atoms/messages.ts` only if the retry needs it.

**Out of scope**: the server's read-cursor route, the SSE hook
(`apps/web/src/hooks/use-message-events.ts`), the composer code in the same file (lines
~550-770), any new atom, any new dependency.

## Steps

1. **Failing test first.** In `message-thread.test.tsx`, following the file's
   existing setup helpers, add two tests:
   - "marks the newest message read when the tab becomes visible again": render
     with `document.visibilityState` stubbed to `"hidden"` and one unread
     incoming message; assert no mark-read call; flip the stub to `"visible"`,
     dispatch `visibilitychange` on `document`; assert exactly one mark-read
     call with that message's id.
   - "retries a failed mark-read": make the first mark-read call reject; then
     trigger a re-evaluation (a new render or a `visibilitychange`); assert a
     second call for the same message id.
     **Verify**: `pnpm --filter @my-tuums/web exec vitest run src/components/message-thread.test.tsx` → the two new tests FAIL.
2. **Re-evaluate on visibility.** Make the mark-read effect re-run when the
   document becomes visible (subscribe to `visibilitychange`, clean up on
   unmount). Keep every existing condition and the comment block above it.
3. **Allow a retry.** When the mutation fails for message X, clear
   `acknowledged.current` if it still equals X (pass `onError` in the
   `markRead.mutate(vars, { onError })` call options), so the next evaluation
   sends it again. Do not add an automatic retry loop or timer.
4. **Stable list.** Wrap `oldestFirst` in `useMemo` keyed on `messages`.
   **Verify**: the test file passes entirely, including the two new tests.
5. `pnpm format`, then the repo gate your operator specified.

## Done criteria

- [ ] `pnpm --filter @my-tuums/web exec vitest run src/components/message-thread.test.tsx` → all pass, 2 new tests
- [ ] `grep -c "visibilitychange" apps/web/src/components/message-thread.tsx` ≥ 1
- [ ] `pnpm --filter @my-tuums/web lint && pnpm --filter @my-tuums/web typecheck` exit 0
- [ ] Only in-scope files changed

## STOP conditions

- The excerpts above do not match the live code.
- A hidden tab starts marking messages read in any test (the foreground rule must hold).
- The fix seems to need a new atom, a timer or a server change.

## Maintenance notes

- Reviewer: check the foreground rule still holds, and that a failing mark-read
  cannot loop (it retries only on the next visibility change or data change).
- Browser check: with two accounts, leave a thread open in a hidden tab, send a
  message from the other account, return to the tab: the unread badge clears.
