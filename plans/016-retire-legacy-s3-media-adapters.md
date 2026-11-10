# Plan 016: Retire the legacy S3, presigned-redirect and sharp media adapters

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving to the next step. If anything in the "STOP
> conditions" section occurs, stop and report — do not improvise. When done, update the status row
> for this plan in `plans/README.md` — unless a reviewer dispatched you and told you they maintain
> the index.
>
> **Drift check (run first)**:
> `git diff --stat 0c17edd..HEAD -- packages/api/src packages/api/package.json packages/db/src packages/api/CONTEXT.md`
> Plans 002, 004, 005, 011 and 014 change other files under `packages/api/src`; those are expected.
> Any change to the files this plan deletes or edits (listed in Scope) is a STOP condition until
> you have compared it with "Current state".

## Status

- **Priority**: P3
- **Effort**: S–M
- **Risk**: LOW
- **Depends on**: `plans/015-retire-node-request-path.md` (the dead Node handler is the only code
  that wired these adapters; delete it first)
- **Category**: tech-debt
- **Planned at**: commit `0c17edd`, 2026-11-10

## Why this matters

Production stores media in R2 and serves it through the Worker (`createR2Storage`,
`apps/server/worker/media.ts`). The Railway-era path — an S3 client with presigned-URL redirects,
on-the-fly `sharp` variants, redirect cache-control helpers and a PostgreSQL TLS policy module —
is still in `packages/api` and `packages/db`, about 545 source lines plus 16 tests, and keeps three
production dependencies installed, audited and upgraded (`@aws-sdk/client-s3`,
`@aws-sdk/s3-request-presigner` and the native `sharp`). The package change map still routes
"Change media URLs or caching" to these files, so a maintainer or an agent can edit code that never
runs. A live module also imports a helper from the S3 module, which keeps it in the Worker's module
graph. The Railway retention window closed on 2026-09-26. This plan moves the few symbols live code
uses, deletes the rest, drops the dependencies and fixes the change map.

## Current state

- The legacy S3 module (path written without code formatting because this plan deletes it):
  packages/api/src/storage.ts exports `StorageConfig`, `Storage` (an `ObjectStorage` plus
  `signedGetUrl`), `DestructiveStorage`, `StorageDeleteFailure`, `StorageDeleteError`,
  `DEFAULT_SIGNED_URL_TTL`, `MEDIA_SIGNING_WINDOW_MS`, `secondsUntilWindowEnd` and the factories
  `createStorage` (line 136) and `createDestructiveStorage` (line 147). The factories are called only
  by its own test and `packages/api/src/media.test.ts:18`.
- The presigned resolver packages/api/src/media.ts (`createMediaResolver`, line 67) and the sharp
  variant generator packages/api/src/media-variants.ts (`import sharp from "sharp"`, line 28;
  `ensureMediaVariant`, line 45; it also re-exports `parseMediaVariantKey`, which lives in
  `packages/api/src/constants.ts:825`) are imported only by the root barrel
  `packages/api/src/index.ts:11-12` and by each other / `media.test.ts`.
- The barrel `packages/api/src/index.ts` has exactly one importer in the repository — the type-only
  `import type { AppRouter } from "@my-tuums/api";` at `apps/web/src/lib/orpc.ts:6`. Its media
  exports (`createMediaResolver`, `ensureMediaVariant`, `gameCoverRedirectCacheControl`,
  `profileDisplayRedirectCacheControl`, `type Storage`) have no live consumer.
- Live users of the S3 module's symbols:
  - `secondsUntilWindowEnd`: `packages/api/src/game-media.ts:18` and
    `packages/api/src/profile-media-authorization.ts:40`, only inside
    `gameCoverRedirectCacheControl` (`game-media.ts:52`) and `profileDisplayRedirectCacheControl`
    (`profile-media-authorization.ts:70`) — redirect cache policies for the presigned path, exported
    only through the barrel.
  - `type Storage`: `packages/api/src/post-media-upload.ts:5` and
    `packages/api/src/testing/harness.ts:38` (with `DestructiveStorage`).
  - `profile-media-authorization.test.ts:2` imports `MEDIA_SIGNING_WINDOW_MS` and
    `secondsUntilWindowEnd` for the redirect cache-control cases.
- `packages/api/src/object-storage.ts` defines the live interfaces `ObjectStorage` (line 2) and
  `ObjectStorageMaintenance` (line 11) that `createR2Storage` (`packages/api/src/r2-storage.ts`)
  implements.
- The PostgreSQL TLS policy module packages/db/src/connection.ts has no importer
  (`git grep -n "connection" -- packages/db/src` matches only a comment in `index.ts`).
- Dependencies: `packages/api/package.json:98-99` (`@aws-sdk/client-s3`,
  `@aws-sdk/s3-request-presigner`), `:104` (`sharp`); the export map's `"./storage"` entry
  (`packages/api/package.json:19-22`) has no importer. `apps/server` keeps `sharp` for its own
  native tests (`apps/server/src/native-media.test.ts`, `native-rpc-media.test.ts`); leave it.
- Change map: `packages/api/CONTEXT.md:305` routes "Change media URLs or caching" to the presigned resolver and
  the S3 module; `:306` lists the sharp variant module for variant widths; `:762-764` keeps an
  invariant for "the retained Node adapter".

## Commands you will need

| Purpose           | Command                                           | Expected on success     |
| ----------------- | ------------------------------------------------- | ----------------------- |
| Install           | `pnpm install`                                    | exit 0                  |
| API types         | `pnpm --filter @my-tuums/api typecheck`           | exit 0                  |
| API unit tests    | `pnpm --filter @my-tuums/api test:unit`           | all pass                |
| Integration       | `pnpm db:test:setup` then `pnpm test:integration` | all pass                |
| Worker bundles    | `pnpm build`                                      | exit 0                  |
| Server unit tests | `pnpm --filter @my-tuums/server test:unit`        | all pass                |
| Lint / docs       | `pnpm lint` then `pnpm docs:check`                | exit 0 / no new problem |
| Format / gate     | `pnpm format` then `pnpm verify`                  | exit 0                  |

## Scope

**In scope** (the only files you should modify or delete):

- Delete: the S3 module and its test, the presigned resolver and its test, the sharp variant
  module, and the PostgreSQL connection module (the four source files named in Current state plus
  their two test files).
- Modify: `packages/api/src/index.ts`, `packages/api/src/game-media.ts`,
  `packages/api/src/profile-media-authorization.ts`, packages/api/src/profile-media-authorization.test.ts
  (deleted on execution: it held only the redirect cache-control cases),
  `packages/api/src/post-media-upload.ts`, `packages/api/src/testing/harness.ts`,
  `packages/api/src/object-storage.ts` (only if a moved type needs a home),
  `packages/api/package.json`, `packages/api/CONTEXT.md`, and comments that name the deleted files
  (`apps/web/src/components/post-attachment-grid.tsx:14`, `apps/web/src/components/user-avatar.tsx:35`,
  `packages/api/src/constants.ts:762`, `packages/api/src/post-media.ts:317`,
  `packages/api/src/reconcile-media.ts:48`).
- The lockfile, only through `pnpm install` (never edit pnpm-lock.yaml by hand).

**Out of scope** (do NOT touch, even though they look related):

- `packages/api/src/r2-storage.ts`, `apps/server/worker/media.ts` and the live variant generation
  with Cloudflare Images.
- `sharp` in `apps/server/package.json`.
- `parseMediaVariantKey` / `mediaVariantKey` in `packages/api/src/constants.ts` (live).

## Git workflow

- Branch: `advisor/016-retire-legacy-s3-media-adapters`
- Commit per step, conventional style, e.g. `refactor(api): remove the legacy S3 media adapters`.
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Re-confirm the dead set

**Verify**: `git grep -n "createStorage\b\|createDestructiveStorage\|createMediaResolver\|ensureMediaVariant\|gameCoverRedirectCacheControl\|profileDisplayRedirectCacheControl" -- apps packages e2e scripts`
→ matches only the files this plan deletes, the barrel `packages/api/src/index.ts`, their own
tests and comments; `git grep -n "@my-tuums/api/storage" -- apps packages e2e scripts` → prints
nothing; `git grep -n "aws-sdk\|from \"sharp\"" -- packages/api/src` → only the files this plan
deletes.

### Step 2: Retarget the live type users

- In `packages/api/src/post-media-upload.ts`, replace `import type { Storage } from "./storage.js"`
  with `ObjectStorage` from `"./object-storage.js"` (it uses only `put`/`remove`/`get`/`head`; if it
  calls `signedGetUrl`, STOP).
- In `packages/api/src/testing/harness.ts`, type `testStorage` as `ObjectStorageMaintenance` and
  delete its `signedGetUrl` method.

**Verify**: `pnpm --filter @my-tuums/api typecheck` → only errors that point at files this plan
deletes or at the barrel.

### Step 3: Remove the presigned-redirect cache helpers

Delete `gameCoverRedirectCacheControl` (`game-media.ts`) and `profileDisplayRedirectCacheControl`
(`profile-media-authorization.ts`) with their `secondsUntilWindowEnd` imports, and the test cases
in `profile-media-authorization.test.ts` that exercise them (keep every authorization case).

**Verify**: `pnpm --filter @my-tuums/api exec vitest run --project unit src/profile-media-authorization.test.ts`
→ all remaining tests pass.

### Step 4: Delete the modules, the barrel exports and the dependencies

1. Delete the four source files and two test files named in Scope.
2. Reduce `packages/api/src/index.ts` to the exports still used by something (at minimum
   `appRouter` and `type AppRouter`; keep any other export that `git grep` shows a consumer for).
3. In `packages/api/package.json`, remove `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`,
   `sharp` and the `"./storage"` export entry; run `pnpm install`.

**Verify**: `pnpm --filter @my-tuums/api typecheck` → exit 0; `pnpm --filter @my-tuums/api test:unit`
→ all pass; `pnpm build` → exit 0 (all Worker dry-run bundles still build);
`pnpm --filter @my-tuums/server test:unit` → all pass.

### Step 5: Repoint the change map and comments

- `packages/api/CONTEXT.md:305`: route "Change media URLs or caching" to `apps/server/worker/media.ts`
  and `packages/api/src/r2-storage.ts`; `:306`: drop the deleted variant module (variants are generated by
  Cloudflare Images in `apps/server/worker/media.ts`); `:762-764`: delete the retained-adapter
  invariant; search the file for other mentions of the deleted modules and correct them.
- Rewrite the comments listed in Scope so they point at `apps/server/worker/media.ts` instead of the
  deleted variant module.

**Verify**: `git grep -n "media-variants\|createMediaResolver\|presigned" -- packages apps docs` →
no reference to the deleted code remains (historical `docs/cloudflare-*.md` records may keep
theirs); `pnpm docs:check` → no new problem.

### Step 6: Full gate

**Verify**: `pnpm db:test:setup`, `pnpm test:integration`, then `pnpm format` and `pnpm verify` →
exit 0.

## Test plan

- No new tests; this removes code nothing runs. The regression net is the type checker, the API
  unit and integration suites, the server's native media suites and the Worker dry-run bundles.

## Done criteria

- [ ] `git grep -n "aws-sdk" -- packages/api` prints nothing
- [ ] `git grep -n "\"sharp\"" -- packages/api/package.json` prints nothing
- [ ] `git grep -n "createMediaResolver\|ensureMediaVariant" -- apps packages` prints nothing
- [ ] `pnpm verify` exits 0
- [ ] No files outside the in-scope list are modified (`git status`)
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- Step 1 finds a consumer outside the dead set — including an operator script or a document that
  describes a procedure still in use against the retained Railway bucket.
- A live module needs `signedGetUrl` or any other S3-only capability.
- `pnpm build` fails after the deletion (a Worker bundle still referenced a deleted module).

## Maintenance notes

- Worth measuring once, before and after: the application Worker's dry-run bundle size (`pnpm build`
  prints it). If the S3 client was being bundled through `game-media.ts`, this change also shrinks
  the Worker's cold start.
- Reviewers: check the barrel still exports `AppRouter` for the web client's type import and that
  `apps/server` keeps its own `sharp` for its native tests.
