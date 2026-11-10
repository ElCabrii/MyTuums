# Plan 027: Run the pure server tests in the fast gate that admits preview deployments

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving on. If a STOP condition occurs, stop and report — do
> not improvise.

## Status

- **Priority**: P3 · **Effort**: S–M · **Risk**: LOW–MED · **Depends on**: plan 015 landed
- **Category**: tests · **Finding**: F24 in `plans/README.md` · **Planned at**: commit `0c17edd`, 2026-11-10

## Why this matters

Preview deploys after `Fast checks` (`.github/workflows/ci-fast.yml`), which runs `pnpm verify:fast`
→ `pnpm test:fast` (`package.json:25`): API, auth, db and link-fetcher unit suites plus web's Node
project — but no server test, so a regression in the admin 404, the body caps or the page gate is
green on release branches and reaches preview. The pure server tests (no workerd) are excluded only
because `apps/server/vitest.config.ts` has one project for all files. After plan 015 removed the
dead Node suites, the pure ones left are the Worker handler's.

## Steps

1. Read `apps/server/vitest.config.ts`, `apps/server/package.json` and `apps/web/vitest.config.ts`
   (its `projects` split is the pattern). Classify every `apps/server/src/*.test.ts`: files that
   start workerd, Miniflare or the native platform (`native-*.test.ts`,
   `development-platform.test.ts` if it starts one) are `native`; the rest are `pure`.
2. Split the server config into `pure` and `native` projects; keep `test:unit` running both; add a
   `test:pure` script that runs only `pure`, and add a call to that new script (pnpm --filter @my-tuums/server test:pure) to
   the root `test:fast` script. Do not change `turbo.json`'s `@my-tuums/server#test:unit`
   dependency on the builds (the native project needs them).
3. Measure: time the new script (pnpm --filter @my-tuums/server test:pure) and `time pnpm test:fast` before and
   after; report both in NOTES (the fast gate has a five-minute budget including setup on CI).
4. Update every document that lists what `test:fast` runs: `.github/CONTEXT.md` (Change map),
   `TESTING_STRATEGY.md` (Verification levels), `CONTEXT.md` (Verification matrix),
   `docs/operations.md` (CI checks), `README.md` if it lists it.

**Verify**: `pnpm --filter @my-tuums/server test:unit` → all pass; `pnpm test:fast` → passes;
`pnpm docs:check` → no new problem.

## Scope

**In scope**: `apps/server/vitest.config.ts`, `apps/server/package.json`, root `package.json`
(`test:fast` only), the documents listed in Step 4.

**Out of scope**: `verify`, `verify:fast` shape beyond `test:fast`, CI workflow files, any test body.

## Done criteria

- [ ] `pnpm test:fast` includes the pure server project and passes
- [ ] Timings reported; lint, typecheck, format, docs pass; no files outside scope changed

## STOP conditions

- The pure project adds more than 60 seconds to `pnpm test:fast` locally — report the numbers and
  let the owner decide against the five-minute CI budget.
- A "pure" file turns out to need build output or workerd.
