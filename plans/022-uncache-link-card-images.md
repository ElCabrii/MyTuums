# Plan 022: Keep link-card images out of the Worker media cache so a purge is immediate

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving on. If a STOP condition occurs, stop and report — do
> not improvise.
>
> **Drift check (run first)**:
> `git diff --stat 0c17edd..HEAD -- apps/server/worker/media.ts apps/server/src/native-media.test.ts`
> Any change in these files is a STOP condition until compared with "Current state".

## Status

- **Priority**: P3 · **Effort**: S · **Risk**: LOW · **Depends on**: none · **Category**: security
- **Finding**: F27 in `plans/README.md` · **Planned at**: commit `0c17edd`, 2026-11-10

## Why this matters

`moderation.purgeLinkCard` is the lever for a hostile preview image: it nulls the card row and
deletes the stored image. But link-card images are authorized by a constant `true`
(`packages/api/src/link-card.ts:66-68`) and are eligible for the Worker's six-hour internal cache
(`apps/server/worker/media.ts:66`, `:77-79` — every key except `.orig` is eligible), and the second
authorization after a cache hit cannot refuse them (`:193-227`). So anyone holding the direct
`/media/link-cards/...` URL can still fetch a purged image from a warm datacenter for up to six
hours, which is weaker than the purge `docs/security.md` documents. Excluding `link-cards/` keys
from the cache makes every request read R2, where the purge has already deleted the object.

## Current state

- `apps/server/worker/media.ts:71-79`:

```ts
/**
 * Profile originals (`.orig`) are owner-only source material with little
 * repeat-view value; they stay out of the cache. Everything else the resolver
 * serves — post images, profile displays, link-card and game-cover images,
 * plus derived variants — lives under immutable UUID keys.
 */
function cacheEligible(key: string): boolean {
  return !key.includes(".orig");
}
```

- `apps/server/src/native-media.test.ts` runs the media resolver in workerd; read it for how it
  stores an object, requests it and observes `media_cache_hit` / `media_cache_miss` events.
- Documents: `docs/security.md` ("Retrieval" bullets and the Workers Cache API paragraph) and
  `docs/architecture.md` (Media → Retrieval) say profile originals are excluded from the cache.

## Steps

1. **Failing test** in `apps/server/src/native-media.test.ts`: store a `link-cards/<uuid>.png`
   object, request it twice (expect a cache hit event today), delete it from R2, request again and
   expect 404. **Verify**: `pnpm build`, then
   `pnpm --filter @my-tuums/server exec vitest run src/native-media.test.ts` → the new test FAILS
   (the cached copy is served).
2. **Fix**: `return !key.includes(".orig") && !key.startsWith("link-cards/");` and update the doc
   comment (link-card images are purgeable, so they always read R2). **Verify**: the same command →
   all pass.
3. **Docs**: add link-card images next to profile originals as excluded from the cache in
   `docs/security.md` and `docs/architecture.md`. **Verify**: `pnpm docs:check` → no new problem.

## Scope

**In scope**: `apps/server/worker/media.ts`, `apps/server/src/native-media.test.ts`, the two
document sentences.

**Out of scope**: game covers (public catalog images, reaped by cleanup), the authorizers in
`packages/api`, cache TTL.

## Done criteria

- [ ] The native media suite passes with the new test; lint, typecheck, format, docs pass
- [ ] No files outside scope changed

## STOP conditions

- The native test cannot observe the cache in workerd (for example the Cache API is unavailable
  locally and the resolver always misses): then test the exclusion through the resolver's
  observed events or a unit test of `cacheEligible`, and say so.
