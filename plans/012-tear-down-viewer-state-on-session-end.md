# Plan 012: Tear down viewer state whenever a session ends, not only on Sign out

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving to the next step. If anything in the "STOP
> conditions" section occurs, stop and report — do not improvise. When done, update the status row
> for this plan in `plans/README.md` — unless a reviewer dispatched you and told you they maintain
> the index.
>
> **Drift check (run first)**:
> `git diff --stat 0c17edd..HEAD -- apps/web/src/hooks/use-require-signed-in.ts apps/web/src/hooks/use-require-signed-in.test.tsx apps/web/src/atoms/session-teardown.ts apps/web/src/atoms/auth.ts apps/web/src/atoms/messages.ts apps/web/CONTEXT.md`
> If any of these changed since this plan was written, compare the "Current state" excerpts
> against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: MED
- **Depends on**: none
- **Category**: bug (privacy on shared browsers)
- **Planned at**: commit `0c17edd`, 2026-11-10

## Why this matters

The web app keeps viewer-relative data in one in-memory `QueryClient` (cached inbox previews,
notifications, `viewerHasLiked`/`viewerIsFollowing` flags under viewer-less keys), in atom families
(including per-entity like/follow intent) and in a module-level map of unsent message drafts. The
repository's invariant is that all of it is discarded when the session ends — but the only caller
of the teardown is this tab's own Sign out button. When a session ends any other way — it expires,
a moderator's ban or suspension deletes it, the password is reset, or the user signs out in another
tab — the sign-in gate only navigates to `/login`. The next account that signs in **in the same
tab** (the login form continues with an in-app navigation, not a reload) is then briefly shown the
previous account's cached inbox and notifications until each query refetches, and silently
inherits its message drafts and like/follow intent. On a shared computer that is a privacy leak;
for one person with two accounts a draft can cross accounts. After this plan the gate runs the
same teardown as Sign out as soon as it has moved a previously signed-in tab to `/login`.

## Current state

- `apps/web/src/atoms/auth.ts:485-511` — `signOutAtom` is the only production caller of
  `clearViewerState` (line 499):

```ts
// Clears the QueryClient synchronously, then schedules independent
// best-effort sweeps of the heavier family modules. No lazy chunk can
// block sign-out completion, while the signed-out UI never sees the old
// cache.
clearViewerState(get(queryClientAtom));
```

- `apps/web/src/atoms/session-teardown.ts:76` — `clearViewerState(queryClient)` clears the
  QueryClient synchronously, then sweeps each viewer-owned family through dynamic imports
  (best-effort, independent). Its doc comment (lines 48–75) requires that nothing is mounted
  against the families when it runs: "sign-out ... is the one moment the app renders nothing that
  reads them".
- `apps/web/src/hooks/use-require-signed-in.ts:41-70` — the gate, mounted once in
  `apps/web/src/routes/__root.tsx:62`:

```ts
export function useRequireSignedIn(): void {
  const navigate = useNavigate();
  const isSignedIn = useAtomValue(isSignedInAtom);
  const isSessionPending = useAtomValue(sessionPendingAtom);
  const sessionError = useAtomValue(sessionErrorAtom);
  const { pathname, href } = useLocation();

  useEffect(() => {
    if (isSessionPending) return;
    if (isSignedIn) return;
    if (sessionError && sessionError.status !== 401) return;
    if (isSignedOutPath(pathname)) return;

    const timeout = setTimeout(() => {
      void navigate({
        to: "/login",
        search: { redirect: sanitizeDestination(href) ?? undefined },
        replace: true,
      });
    }, GATE_CONFIRM_MS);
    return () => clearTimeout(timeout);
  }, [isSessionPending, isSignedIn, sessionError, pathname, href, navigate]);
}
```

`GATE_CONFIRM_MS` is 150 (line 15); the confirm window absorbs a transient signed-out settle.

- `apps/web/src/atoms/messages.ts:111-125` — `messageDrafts` is a module-level `Map` emptied only by
  `clearMessageDrafts()`, which `clearViewerState`'s inventory calls.
- `apps/web/src/lib/query-client.ts:10` — a bare `new QueryClient()` (inactive queries are kept for
  five minutes and shown to the next observer while refetching).
- `apps/web/CONTEXT.md:130-142` — "**Sign-out clears the QueryClient and sweeps every family.**"
- Test exemplar: `apps/web/src/hooks/use-require-signed-in.test.tsx` probes the hook through a
  `GateProbe` component, renders with `renderWithProviders(<GateProbe />, { initialPath, signedInAs })`
  and waits on `router.state.location.pathname` with real timers (`PAST_CONFIRM_WINDOW_MS = 300`).
  Session changes are driven with `setTestSession(...)` / `signedOutSession()` from
  `@/test/auth-fixture`. Drafts are observable with `messageDraftFor` / `setMessageDraft` from
  `@/atoms/messages` (see `apps/web/src/hooks/use-message-events.dom.test.tsx:4`).

## Commands you will need

| Purpose        | Command                                                                                | Expected on success |
| -------------- | -------------------------------------------------------------------------------------- | ------------------- |
| Install, build | `pnpm install` then `pnpm build`                                                       | exit 0              |
| Gate tests     | `pnpm --filter @my-tuums/web exec vitest run src/hooks/use-require-signed-in.test.tsx` | all pass            |
| Auth atoms     | `pnpm --filter @my-tuums/web exec vitest run src/atoms/auth.dom.test.ts`               | all pass            |
| Web suites     | `pnpm --filter @my-tuums/web test:unit`                                                | all pass            |
| Lint / types   | `pnpm lint` then `pnpm typecheck`                                                      | exit 0              |
| Format / gate  | `pnpm format` then `pnpm verify`                                                       | exit 0              |

## Scope

**In scope** (the only files you should modify):

- `apps/web/src/hooks/use-require-signed-in.ts`
- `apps/web/src/hooks/use-require-signed-in.test.tsx`
- `apps/web/src/atoms/session-teardown.ts` (doc comment only: name the second safe moment)
- `apps/web/CONTEXT.md` (the sign-out bullet)

**Out of scope** (do NOT touch, even though they look related):

- `signOutAtom` — its ordering stays as is.
- The family modules and their `clear*` helpers.
- A viewer switching directly from account A to account B without this tab ever observing a
  signed-out session (another tab signs out and back in before this tab refetches). Recorded in
  Maintenance notes; not solved here.

## Git workflow

- Branch: `advisor/012-tear-down-viewer-state-on-session-end`
- Commit style: conventional, e.g. `fix(web): tear down viewer state when the gate ends a session`.
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Write the failing test

Add to `apps/web/src/hooks/use-require-signed-in.test.tsx`
`it("discards the previous viewer's cache and drafts once the gate moves a lapsed session to /login", ...)`:

1. Render `GateProbe` signed in at `/`; seed one query
   (`queryClient.setQueryData(["viewer-probe"], { secret: "A" })`) and a draft
   (`setMessageDraft("recipient", "unsent")`).
2. `act(() => setTestSession(signedOutSession()))`.
3. `await waitFor(...)` until `router.state.location.pathname` is `/login`.
4. `await waitFor(...)` until `queryClient.getQueryData(["viewer-probe"])` is `undefined` and
   `messageDraftFor("recipient")` is `""` (the family sweeps are asynchronous).

And a guard test: a visitor who was **never** signed in in this document (render signed out at
`/`) keeps a seeded query after the redirect — wait `PAST_CONFIRM_WINDOW_MS`, then expect the
seeded value to still be there.

**Verify**: `pnpm build`, then
`pnpm --filter @my-tuums/web exec vitest run src/hooks/use-require-signed-in.test.tsx` → the first
new test FAILS; the guard test and all existing tests pass.

### Step 2: Run the teardown after the gate's redirect

In `use-require-signed-in.ts`:

1. Read the client: `const queryClient = useAtomValue(queryClientAtom);` (import `queryClientAtom`
   from `jotai-tanstack-query`, as `apps/web/src/hooks/use-message-events.ts` does) and
   `clearViewerState` from `@/atoms/session-teardown`.
2. Add `useRef` to the existing `react` import (the file imports only `useEffect` today), then
   remember whether this document had a viewer:
   `const hadViewer = useRef(false); if (isSignedIn) hadViewer.current = true;` (a ref, so it
   survives re-renders without retriggering the effect).
3. In the timeout, chain the teardown after the navigation resolves:

```ts
      void navigate({ ... }).then(() => {
        // The session ended without this tab's Sign out (expiry, a ban, a
        // password reset, another tab): discard the previous viewer's state
        // now that the signed-in tree is no longer mounted (see
        // atoms/session-teardown.ts).
        if (!hadViewer.current) return;
        hadViewer.current = false;
        clearViewerState(queryClient);
      });
```

Add `queryClient` to the effect's dependency list.

**Verify**: the gate test command → all tests pass, including both new ones; then
`pnpm --filter @my-tuums/web exec vitest run src/atoms/auth.dom.test.ts` → all pass.

### Step 3: Document the second safe moment

- In `session-teardown.ts`, extend the "Callers must run this only when nothing is mounted" comment:
  sign-out, and the sign-in gate right after it has navigated a lapsed session to `/login`.
- In `apps/web/CONTEXT.md`, extend the sign-out bullet: the gate runs the same teardown when a
  session ends any other way (expiry, revocation, another tab), after redirecting to `/login`.

**Verify**: `pnpm --filter @my-tuums/web test:unit` → all pass; `pnpm docs:check` → no new
problem.

### Step 4: Full gate

**Verify**: `pnpm format` then `pnpm verify` → exit 0.

## Test plan

- Two DOM tests in `use-require-signed-in.test.tsx`: a lapsed session's cache and drafts are gone
  after the gate's redirect; a never-signed-in visitor's cache is untouched.
- The existing confirm-window tests ("absorbs a transient signed-out settle ...", "holds the bounce
  on a settled error that is not a 401") prove that a transient blip still causes no redirect and
  therefore no teardown.

## Done criteria

- [ ] `pnpm --filter @my-tuums/web exec vitest run src/hooks/use-require-signed-in.test.tsx` exits 0
      with both new tests listed
- [ ] `git grep -n "clearViewerState" -- apps/web/src/hooks/use-require-signed-in.ts` prints at
      least one line
- [ ] `pnpm verify` exits 0
- [ ] No files outside the in-scope list are modified (`git status`)
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- Any component that reads a viewer-owned atom family stays mounted on `/login` (for example in
  `__root.tsx` or the header) — then the sweep is not safe there and the plan needs a different
  moment.
- An E2E spec that signs one account out by expiry or revocation and then signs another in
  (`e2e/tests/specs/auth.spec.ts`, `moderation.spec.ts`) fails after the change.
- A step's verification fails twice after a reasonable fix attempt.

## Maintenance notes

- Residual case, not solved: if another tab signs account A out and account B in before this tab
  ever refetches, this tab's session can switch from A to B without passing through signed-out, so
  the gate never fires. A follow-up could hard-reload the document when the session bridge in
  `apps/web/src/atoms/session.ts` sees the viewer id change from one non-null value to another.
- Reviewers: the teardown must run only after a real redirect (never inside the confirm window) and
  only for a document that had a viewer; check the ref is reset so a later sign-in and lapse tears
  down again.
