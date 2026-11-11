# Plan 006: Keep what the person typed in the Discover search box

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving to the next step. If anything in the "STOP
> conditions" section occurs, stop and report — do not improvise. When done, update the status row
> for this plan in `plans/README.md` — unless a reviewer dispatched you and told you they maintain
> the index.
>
> **Drift check (run first)**:
> `git diff --stat 0c17edd..HEAD -- apps/web/src/components/discover-page.tsx apps/web/src/components/discover-page.test.tsx apps/web/src/routes/discover.tsx`
> If any of these changed since this plan was written, compare the "Current state" excerpts
> against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: bug
- **Planned at**: commit `0c17edd`, 2026-11-10

## Why this matters

The Discover search box writes its text to the URL 300 ms after the last keystroke, trimmed. When
the URL changes, the component copies the URL's value back into the input. So typing `elden `
(with the space) and pausing for 300 ms — exactly what a mobile keyboard's suggestion tap produces
— rewrites the input to `elden`, and the next word glues on: `eldenring`. The feed then filters on
the wrong text and the shareable URL carries it. The code comment claims this sync "never fights
the keystroke handler", which is the opposite of what happens. After this plan the input is reset
from the URL only when the URL's value differs from what the input already means (back/forward, a
hashtag click), never when the URL merely caught up with the person's own typing.

## Current state

- `apps/web/src/components/discover-page.tsx:57-73` — input state and the render-time URL sync:

```tsx
  const [qInput, setQInput] = useState(urlQ ?? "");
  ...
  // Back/forward and hashtag clicks rewrite the URL under the inputs — the
  // inputs follow it rather than own it. Adjusted during render (not in an
  // effect): when the URL's `q` moves under an editing input, the input
  // resets to it; typing itself never changes `urlQ` synchronously, so this
  // never fights the keystroke handler below.
  const [lastUrlQ, setLastUrlQ] = useState(urlQ);
  if (urlQ !== lastUrlQ) {
    setLastUrlQ(urlQ);
    setQInput(urlQ ?? "");
  }
```

- `apps/web/src/components/discover-page.tsx:94-102` — the debounced push writes the trimmed value:

```tsx
function onQChange(value: string) {
  setQInput(value);
  clearTimeout(qTimer.current);
  qTimer.current = setTimeout(() => {
    const nextQ = value.trim();
    if ((nextQ || undefined) === trimmedQ) return;
    pushSearch({ q: nextQ || undefined, game: trimmedGame });
  }, FILTER_DEBOUNCE_MS);
}
```

`FILTER_DEBOUNCE_MS` is 300 (line 32). `pushSearch` navigates to `/discover` with
`replace: true`.

- `apps/web/src/routes/discover.tsx:21-24` — the route schema trims `q` again, so `urlQ` is always
  trimmed.
- Exemplar test: `apps/web/src/components/discover-page.test.tsx` renders with
  `renderWithProviders(<DiscoverPage />, { queryClient, signedInAs: true, initialPath: "/discover" })`
  (seeding the feed with `queryFixtures(queryClient).postList.data(...)`), finds the input with
  `screen.getByRole("searchbox", { name: m.discover_search_aria() })` and drives it with
  `userEvent.setup()`. `renderWithProviders` returns `router` (`apps/web/src/test/render.tsx:120`),
  so a test can read `router.state.location.search` or call `router.navigate(...)`. Fake timers in a
  DOM test: `apps/web/src/components/profile-link.test.tsx:35-51`
  (`vi.useFakeTimers()`, `vi.advanceTimersByTime(...)`); with `userEvent`, pass
  `userEvent.setup({ advanceTimers: vi.advanceTimersByTime })`.
- The games directory (`apps/web/src/components/games-page.tsx:51`) debounces into local state, not
  the URL, and does not have this bug; leave it alone.

## Commands you will need

| Purpose        | Command                                                                             | Expected on success |
| -------------- | ----------------------------------------------------------------------------------- | ------------------- |
| Install, build | `pnpm install` then `pnpm build`                                                    | exit 0              |
| This test file | `pnpm --filter @my-tuums/web exec vitest run src/components/discover-page.test.tsx` | all pass            |
| Lint / types   | `pnpm lint` then `pnpm typecheck`                                                   | exit 0              |
| Format / gate  | `pnpm format` then `pnpm verify`                                                    | exit 0              |

## Scope

**In scope** (the only files you should modify):

- `apps/web/src/components/discover-page.tsx`
- `apps/web/src/components/discover-page.test.tsx`

**Out of scope** (do NOT touch, even though they look related):

- `apps/web/src/routes/discover.tsx` — the schema's trimming is correct; numeric-looking values are
  a separate finding (F32 in `plans/README.md`).
- The game filter's own debounce and sync (lines 74–82) — no reported bug.
- `apps/web/src/components/games-page.tsx`.

## Git workflow

- Branch: `advisor/006-keep-discover-trailing-space`
- Commit style: conventional, e.g. `fix(web): keep the trailing space in Discover search`.
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Write the failing test

Add to `apps/web/src/components/discover-page.test.tsx`:

1. `it("keeps a trailing space when the debounced search lands in the URL", ...)`: render at
   `/discover`, type `elden ` into the search box, advance timers by 300 ms (and let the router
   settle: `await vi.runOnlyPendingTimersAsync()` or `await waitFor(...)`), then expect the input's
   value to be exactly `"elden "` and `router.state.location.search` to have `q: "elden"`; type
   `ring` and expect `"elden ring"`.
2. `it("still follows the URL when it changes underneath the input", ...)`: render at
   `/discover?q=first`, call `await router.navigate({ to: "/discover", search: { q: "second" } })`,
   expect the input value `"second"`.

Restore real timers in an `afterEach` (`vi.useRealTimers()`), as the exemplar does.

**Verify**: `pnpm build`, then
`pnpm --filter @my-tuums/web exec vitest run src/components/discover-page.test.tsx` → test 1
FAILS (the value is `"elden"`), test 2 passes, every existing test passes.

### Step 2: Only reset the input when the URL means something else

Replace the render-time sync with:

```tsx
const [lastUrlQ, setLastUrlQ] = useState(urlQ);
if (urlQ !== lastUrlQ) {
  setLastUrlQ(urlQ);
  // The debounced push below writes the trimmed input, so a URL that merely
  // caught up with the person's own typing must not overwrite what they
  // typed (a trailing space included). Back/forward and hashtag clicks
  // carry a different value and still reset the input.
  if ((urlQ ?? "") !== qInput.trim()) setQInput(urlQ ?? "");
}
```

Update the comment above it so it no longer claims the sync "never fights the keystroke handler".

**Verify**: the command from Step 1 → all tests pass.

### Step 3: Full gate

**Verify**: `pnpm format` then `pnpm verify` → exit 0.

## Test plan

- Two DOM tests in `apps/web/src/components/discover-page.test.tsx`: the trailing space survives
  its own debounce round trip; an external URL change still resets the input.

## Done criteria

- [ ] `pnpm --filter @my-tuums/web exec vitest run src/components/discover-page.test.tsx` exits 0
      with both new tests listed
- [ ] `grep -n "never fights the keystroke handler" apps/web/src/components/discover-page.tsx`
      prints nothing
- [ ] `pnpm verify` exits 0
- [ ] No files outside the in-scope list are modified (`git status`)
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- The input is reset from somewhere other than the render-time sync (for example a `key` that
  remounts the input when `urlQ` changes) — the fix would need a different shape.
- The router does not reflect `q: "elden"` after the debounce in the test environment even with
  timers advanced; report rather than weakening the assertion.
- A step's verification fails twice after a reasonable fix attempt.

## Maintenance notes

- Any future URL-synced text input should compare the incoming value with its own normalized
  draft before overwriting it; this component is now the pattern.
- Reviewers: check the clear-filters control still empties the input (it navigates to a URL
  without `q`, which differs from a non-empty draft).
