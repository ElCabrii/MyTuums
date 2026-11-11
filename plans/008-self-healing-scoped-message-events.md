# Plan 008: Make the message event stream self-healing and event-scoped

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving to the next step. If anything in the "STOP
> conditions" section occurs, stop and report — do not improvise. When done, update the status row
> for this plan in `plans/README.md` — unless a reviewer dispatched you and told you they maintain
> the index.
>
> **Drift check (run first)**:
> `git diff --stat 0c17edd..HEAD -- apps/web/src/hooks/use-message-events.ts apps/web/src/hooks/use-message-events.dom.test.tsx packages/api/src/message-events.ts apps/server/worker/message-hub.ts apps/web/CONTEXT.md`
> If any of these changed since this plan was written, compare the "Current state" excerpts
> against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: M
- **Risk**: LOW–MED
- **Depends on**: none
- **Category**: bug + perf
- **Planned at**: commit `0c17edd`, 2026-11-10

## Why this matters

Live private messages reach the browser through one `EventSource` on `/events/messages`. Two
problems sit in the hook that owns it:

1. **It never recovers from an HTTP error.** The server closes every stream after 10 minutes so the
   session is re-checked, and the browser reconnects. If that reconnect is answered with anything
   but 200 — the route returns 503 when the session store cannot be read, and any 5xx during an
   incident — the browser's `EventSource` closes for good (per the HTML standard it only retries
   after network errors, not after an HTTP error status). The hook has no `onerror` and never
   creates a new source, so that tab silently stops receiving messages, badge updates and group
   revocations for the rest of its life. With every open tab reconnecting at least six times an
   hour, a short database blip is enough.
2. **Every event refetches everything.** Each `message`, `read` and `conversation` event — including
   the echo of the user's own send and the `read` event their own open thread triggers — invalidates
   the inbox, the requests list, the unread count **and every cached thread**, although each event
   carries the `conversationId` it is about. Each refetch is a session lookup, a rate-limit call
   and D1 work, all drawn from the same 300-per-minute `read` budget as feeds and notifications; a
   busy group chat can push a user over that budget, at which point their feed reads start failing.

After this plan the hook recreates a closed stream with capped exponential backoff, keeps the full
refresh on every (re)connection, and scopes each event to the keys it can affect.

## Current state

- `apps/web/src/hooks/use-message-events.ts:30-67` — the whole effect:

```ts
export function useMessageEvents(): void {
  const ready = useAtomValue(protectedProductReadyAtom);
  const queryClient = useAtomValue(queryClientAtom);

  useEffect(() => {
    if (!ready) return;
    const source = new EventSource("/events/messages");

    const refreshLists = () => {
      void queryClient.invalidateQueries({ queryKey: orpc.message.conversations.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.message.requests.key() });
      void queryClient.invalidateQueries({ queryKey: messagesUnreadQueryOptions().queryKey });
      void queryClient.invalidateQueries({ queryKey: orpc.message.thread.key() });
    };

    source.addEventListener("revoked", (event: MessageEvent<string>) => {
      try {
        const payload = z.object({ conversationId: z.uuid() }).parse(JSON.parse(event.data));
        clearGroupDraft(payload.conversationId);
        void queryClient.resetQueries({
          queryKey: orpc.message.thread.key({ input: { conversationId: payload.conversationId } }),
        });
      } catch {
        // Ignore malformed transport frames; reconnect/focus still reconciles.
        return;
      }
      refreshLists();
    });
    source.onopen = refreshLists;
    // The hub names every frame (`event: message|read|conversation|unread`);
    // each kind invalidates the same bounded key set, so one handler serves
    // all four — the payloads are ids, never patchable state.
    for (const kind of ["message", "read", "conversation", "unread"] as const) {
      source.addEventListener(kind, refreshLists);
    }

    return () => source.close();
  }, [ready, queryClient]);
}
```

Its doc comment (lines 10–29) already says each event should invalidate "the affected thread",
and that `onopen` "is the recovery path" on every reconnect.

- `packages/api/src/message-events.ts:17-23` — the payloads:

```ts
export type MessagePushEvent =
  | { kind: "message"; conversationId: string }
  | { kind: "revoked"; conversationId: string }
  | { kind: "read"; conversationId: string }
  | { kind: "conversation"; conversationId: string }
  | { kind: "unread" };
```

Publishers: a sent or deleted message publishes `message` to every joined participant, the
sender included (`packages/api/src/messages.ts:647`, `:1227`); `markRead` publishes `read` to the
reader (`:1157-1164`); accept/decline/hide and group changes publish `conversation`
(`messages.ts:969`, `:1006`, `:1054`; `packages/api/src/message-groups.ts:43-62`). `unread` is
declared but not published today.

- `apps/server/worker/message-hub.ts:31-34` — `MAX_STREAM_MS = 10 * 60_000` and
  `RETRY_FRAME = "retry: 5000\n\n"`; `apps/server/src/worker-request-handler.ts:286-291` answers a
  reconnect 503 when the session store is unavailable and 401 when unauthenticated.
- Query keys: the thread is an infinite query whose input carries `conversationId`
  (`apps/web/src/lib/query-definitions.ts:475-490`); a partial key
  `orpc.message.thread.key({ input: { conversationId } })` matches every page of that one thread —
  the `revoked` branch above already relies on it, and the test at
  `apps/web/src/hooks/use-message-events.dom.test.tsx:101-113` pins that it leaves another thread
  alone.
- The test file `apps/web/src/hooks/use-message-events.dom.test.tsx` stubs `EventSource` with a
  `FakeEventSourceInstance` (lines 17–46) that records constructions in `constructors`, supports
  `onopen`, `addEventListener`, `emit(kind, data)` and `close()`. It has no `onerror` and no
  `readyState`. The test at lines 67–99 pins the **old** behaviour ("refreshes the message queries
  on connection and on every event kind") and must be rewritten on purpose.
- `apps/web/CONTEXT.md` describes the message stream; search it for `use-message-events` to find
  the bullet to update.

## Commands you will need

| Purpose        | Command                                                                                 | Expected on success |
| -------------- | --------------------------------------------------------------------------------------- | ------------------- |
| Install, build | `pnpm install` then `pnpm build`                                                        | exit 0              |
| This test file | `pnpm --filter @my-tuums/web exec vitest run src/hooks/use-message-events.dom.test.tsx` | all pass            |
| Message atoms  | `pnpm --filter @my-tuums/web exec vitest run src/atoms/messages.test.ts`                | all pass            |
| Lint / types   | `pnpm lint` then `pnpm typecheck`                                                       | exit 0              |
| Format / gate  | `pnpm format` then `pnpm verify`                                                        | exit 0              |

## Scope

**In scope** (the only files you should modify):

- `apps/web/src/hooks/use-message-events.ts`
- `apps/web/src/hooks/use-message-events.dom.test.tsx`
- `apps/web/CONTEXT.md` (the message-stream bullet only)

**Out of scope** (do NOT touch, even though they look related):

- `apps/server/worker/message-hub.ts` and the worker route — the server contract stays as is.
  (More than three open tabs evict each other in a reconnect cycle; see Maintenance notes.)
- `packages/api/src/message-events.ts` and every publisher — payloads already carry what the client
  needs.
- The optimistic message mutations in `apps/web/src/atoms/messages.ts`.

## Git workflow

- Branch: `advisor/008-self-healing-scoped-message-events`
- Commit per step, conventional style, e.g. `fix(web): reopen the message stream after an error`,
  `perf(web): scope message event invalidation to the conversation`.
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Teach the fake about errors

In `use-message-events.dom.test.tsx`, extend `FakeEventSourceInstance` with
`static readonly CLOSED = 2;`, a `readyState = 0` field (set to `1` when `emit("open")` runs),
`onerror: (() => void) | null = null`, and a `fail(closed: boolean)` method that sets
`readyState` to `2` when `closed` (else `0`) and calls `onerror`. Keep every existing method.

**Verify**: `pnpm build`, then
`pnpm --filter @my-tuums/web exec vitest run src/hooks/use-message-events.dom.test.tsx` → all
existing tests still pass.

### Step 2: Write the failing reconnect test

Add `it("recreates the stream with backoff after the browser closes it on an HTTP error", ...)`
using `vi.useFakeTimers()` (restore in `afterEach`): render the probe, wait for one construction,
call `constructors[0].fail(true)`, advance timers by 5 000 ms and expect a second construction to
`/events/messages`; emit `open` on it and expect the full refresh (the conversations key appears
in the invalidation spy, as in the existing test). Then fail the second source twice in a row
without an `open` in between and expect the next construction to wait 10 000 ms, then 20 000 ms
(no construction at 9 999 ms). Finally unmount and expect no construction after a further 60 s.

Also add: `fail(false)` (the browser is already retrying, `readyState` 0) creates **no** new source.

**Verify**: the test command → the new reconnect tests FAIL (no second construction).

### Step 3: Recreate closed streams with capped backoff

Restructure the effect so one closure owns the current source, a retry timer and an attempt
counter:

```ts
useEffect(() => {
  if (!ready) return;
  let source: EventSource | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  let disposed = false;

  const connect = () => {
    const current = new EventSource("/events/messages");
    source = current;
    current.onopen = () => {
      attempt = 0;
      refreshEverything();
    };
    current.onerror = () => {
      // The browser retries network drops itself (readyState CONNECTING).
      // An HTTP error status closes the source for good: replace it.
      if (disposed || current.readyState !== EventSource.CLOSED) return;
      current.close();
      const delay = Math.min(300_000, 5_000 * 2 ** attempt);
      attempt += 1;
      retry = setTimeout(connect, delay);
    };
    // Register today's listeners on `current` here — the `revoked`
    // listener and the loop over the four kinds — so every new source has
    // them. Step 4 replaces the loop with per-kind handlers.
  };

  connect();
  return () => {
    disposed = true;
    clearTimeout(retry);
    source?.close();
  };
}, [ready, queryClient]);
```

`refreshEverything` is today's `refreshLists` (all four keys, every thread) and stays the
reconnection recovery path. Keep the `revoked` listener's body unchanged for now.

**Verify**: the test command → the reconnect tests pass; the revocation and readiness tests pass.

### Step 4: Scope each event to the keys it can affect (rewrite the old test first)

Replace the old test "opens one stream, refreshes the message queries on connection and on every
event kind, and closes on unmount" with one that pins the new contract. Seed two thread caches
(conversation ids `A` and `B`, as the revocation test does), then:

- `emit("open")` → conversations, requests, unread count and **both** threads are invalidated;
- `emit("message", JSON.stringify({ conversationId: A }))` → thread `A`, conversations, requests and
  the unread count are invalidated; thread `B` is **not**;
- `emit("read", JSON.stringify({ conversationId: A }))` → only conversations and the unread count;
  no thread;
- `emit("conversation", JSON.stringify({ conversationId: A }))` → conversations, requests, unread
  count and thread `A`; not thread `B`;
- a malformed payload (`emit("message", "not json")`) falls back to `refreshEverything`.

Assert "invalidated" by checking which seeded caches became `isInvalidated` in
`queryClient.getQueryState(key)`, rather than by counting spy calls.

Then implement it in the hook: parse `{ conversationId }` with the same zod schema the `revoked`
branch uses (`z.object({ conversationId: z.uuid() })`), and register one handler per kind:

```ts
const lists = () => {
  void queryClient.invalidateQueries({ queryKey: orpc.message.conversations.key() });
  void queryClient.invalidateQueries({ queryKey: messagesUnreadQueryOptions().queryKey });
};
const thread = (conversationId: string) =>
  void queryClient.invalidateQueries({
    queryKey: orpc.message.thread.key({ input: { conversationId } }),
  });
const requests = () =>
  void queryClient.invalidateQueries({ queryKey: orpc.message.requests.key() });
```

`message` and `conversation` → `lists()`, `requests()`, `thread(id)`; `read` → `lists()`; `unread`
(no payload) → `lists()`; an unparseable payload → `refreshEverything()`. Use real uuids in the
test payloads (the schema requires them). Update the hook's doc comment so it describes the
per-kind mapping and the reconnect backoff.

**Verify**: the test command → all tests pass; then
`pnpm --filter @my-tuums/web exec vitest run src/atoms/messages.test.ts` → all pass.

### Step 5: Document and run the full gate

Update the message-stream bullet in `apps/web/CONTEXT.md`: every (re)connection refreshes all
message queries; each event refreshes only its conversation's thread plus the lists it can change;
a stream closed by an HTTP error is recreated after 5 s, doubling to at most 5 minutes, and the
backoff resets on a successful open.

**Verify**: `pnpm format` then `pnpm verify` → exit 0.

## Test plan

- Rewritten contract test for per-kind scoping (open refreshes everything; `message` and
  `conversation` touch one thread; `read` touches no thread; malformed frames fall back).
- New reconnect tests: a closed source is replaced after 5 s, then 10 s, then 20 s; a
  still-retrying source is left alone; nothing reconnects after unmount.
- Existing revocation and readiness tests stay green unchanged.

## Done criteria

- [ ] `pnpm --filter @my-tuums/web exec vitest run src/hooks/use-message-events.dom.test.tsx`
      exits 0 with the new tests listed
- [ ] `grep -n "onerror" apps/web/src/hooks/use-message-events.ts` prints at least one line
- [ ] `grep -n 'for (const kind of \["message", "read", "conversation", "unread"\]' apps/web/src/hooks/use-message-events.ts`
      prints nothing
- [ ] `pnpm verify` exits 0
- [ ] No files outside the in-scope list are modified (`git status`)
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- Any message UI relies on a thread refetch triggered by an event about a **different**
  conversation (for example a group header derived from the thread query that changes on another
  conversation's event) — a browser spec under `e2e/tests/specs/message*.spec.ts` failing after
  Step 4 is the signal.
- A 401 reconnect loops visibly in the browser (repeated failed constructions every backoff step
  while the app still shows the user signed in) — report it; the gate should unmount the hook when
  the session ends.
- A step's verification fails twice after a reasonable fix attempt.

## Maintenance notes

- Not fixed here: the hub keeps at most three streams per user and evicts the oldest when a fourth
  arrives (`apps/server/worker/message-hub.ts:85-89`); with four or more tabs open the evicted tab
  reconnects after 5 s and evicts another, forever. A follow-up could send a named `evicted` frame
  before closing so the client waits for the tab to become visible again.
- Not done here: skipping the refresh for events that echo this tab's own send or mark-read; the
  scoping above already removes the all-threads refetch, which was most of the cost.
- Reviewers: check the backoff resets on `onopen`, that `disposed` stops a pending retry after
  unmount, and that `refreshEverything` still runs on every successful (re)connection.
