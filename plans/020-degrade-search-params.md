# Plan 020: Degrade numeric or boolean-looking search params instead of throwing

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving on. If a STOP condition occurs, stop and report — do
> not improvise.
>
> **Drift check (run first)**:
> `git diff --stat 0c17edd..HEAD -- apps/web/src/routes apps/web/src/main.tsx`
> Plan 006 changes `apps/web/src/components/discover-page.tsx` (not a route file); any change under
> `apps/web/src/routes` is a STOP condition until compared with "Current state".

## Status

- **Priority**: P3 · **Effort**: S · **Risk**: LOW · **Depends on**: none · **Category**: bug
- **Finding**: F32 in `plans/README.md` · **Planned at**: commit `0c17edd`, 2026-11-10

## Why this matters

TanStack Router's default search parser JSON-parses each value, so `?q=2077` arrives as the number
`2077` and `?q=true` as a boolean. The `/search` and `/discover` routes validate with
`z.string().trim().optional()` through `.parse(...)` (`apps/web/src/routes/search.tsx:16-22`,
`apps/web/src/routes/discover.tsx:18-24`), so such a URL — typed, pasted or shared from outside the
app — throws and lands on the router's default error panel, although the route comments promise
that "anything that is not a string is dropped" and the page "renders unfiltered instead of
erroring the route". In-app links are unaffected (the router quotes such strings).

## Current state

- `apps/web/src/routes/discover.tsx:11-24` and `apps/web/src/routes/search.tsx:10-22` (read both).
- Find every other route with free-text search params: `git grep -n "validateSearch" -- apps/web/src/routes`.
  `games.index.tsx` and the profile index route already degrade (per their own code); copy their
  approach if it fits.
- Route-level tests: `apps/web/src/test/route-tree.tsx` builds the router; existing route tests
  show how to load a raw href.
- The repository's Oxlint rules forbid runtime `typeof` checks (`anti-slop/no-runtime-typeof`);
  prefer zod: `z.coerce.string()` keeps a numeric query as text, `.catch(undefined)` drops a value
  that cannot be read.

## Steps

1. **Failing tests**: load `/search?q=2077`, `/discover?q=2077`, `/discover?game=2048` and
   `/search?q=true` as raw hrefs; expect the page to render with the value treated as the string
   (`"2077"`, `"2048"`, `"true"`), not the error panel.
   **Verify**: `pnpm build`, then the route test command you used → the new tests FAIL.
2. **Fix** each free-text schema so a JSON-parsed number or boolean becomes its string form and any
   other non-string is dropped (for example `z.coerce.string().trim().optional().catch(undefined)`
   — confirm `undefined` stays `undefined`, not `"undefined"`). Update the route comments to say
   what now happens. **Verify**: the tests pass; `pnpm --filter @my-tuums/web test:unit` → all pass.

## Scope

**In scope**: the route files with free-text search params under `apps/web/src/routes` and their
tests.

**Out of scope**: enum-like params (sorts, tabs) that already reject unknown values on purpose;
`apps/web/src/main.tsx` router options.

## Done criteria

- [ ] The new route tests pass; the web unit suite passes; lint, typecheck, format, docs pass
- [ ] No files outside scope changed

## STOP conditions

- `z.coerce.string()` turns an absent param into `"undefined"` in the installed zod version and no
  other zod-only form avoids it.
- A route test depends on the current throwing behaviour.
