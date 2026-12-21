# Plan 017: Every database-backed API test file is named `*.int.test.ts`, each subject has one such file, and the hand-kept `DB_TESTS` list is gone

> **Executor instructions**: Follow the steps in order and run every
> verification. This plan deletes and moves tests: the inventory in step 1 and
> the mapping table in step 3 are the safety net, do not skip them. If a STOP
> condition occurs, stop and report.
>
> **Depends on plan 009** (same config file). Work on top of its branch.
>
> **Drift check (run first)**: `git diff --stat 132fd0b..HEAD -- packages/api/vitest.config.ts`
> Plan 009 removing four entries is expected.

## Status

- **Priority**: P2 · **Effort**: M · **Risk**: LOW–MED (test-only, but tests are deleted and moved) · **Depends on**: 009 · **Category**: tests
- **Planned at**: commit `132fd0b`, 2026-12-20

## Why this matters

`TESTING_STRATEGY.md:94` and `packages/api/CONTEXT.md` state the rule: "The
`*.int.test.ts` file name is what moves a test into the integration project".
The code does something else: `packages/api/vitest.config.ts:10-76` keeps a
hand-written list, `DB_TESTS`, of about 60 database-backed files named plain
`*.test.ts`. A new database test that is not added to the list lands in the
no-database unit project.

The list exists because of the finished D1 → Postgres migration: for many
subjects there are two files, `X.int.test.ts` (the original, formerly on D1)
and `X.test.ts` (its "Postgres twin", formerly under `src/pg/`). Both now run
on the same Postgres. Plan 009 removed the first such pair (`games-sync`).
This plan resolves the rest and makes the file name the only rule.

## Current state

- `packages/api/vitest.config.ts`: `DB_TESTS` array (lines 10-76); the `unit`
  project has `exclude: ["src/**/*.int.test.ts", ...DB_TESTS]`, the
  `integration` project has `include: ["src/**/*.int.test.ts", ...DB_TESTS]`.
  The header comment (lines 3-8) still explains the D1 history.
- Subjects that have BOTH files at the planned commit (`X.test.ts` is in
  `DB_TESTS`, `X.int.test.ts` also exists): `auth`, `badges`,
  `follow-lifecycle`, `games`, `game-translations`, `jobs`, `link-card`,
  `privacy`, `profile-media-authorization`, `profile-media`, `push`,
  `search-text`, `users`, `video-media`, `visibility`. Regenerate this list
  yourself in step 1; do not trust it blindly.
- Known overlap (identical test titles in both files, counted at the planned
  commit): `profile-media` 11 of 13, `jobs` 4, `badges` 2, `game-translations`
  2, `push` 2, `search-text` 1, and 1 each in `follow-lifecycle`,
  `profile-media-authorization`, `video-media`. Other twins reword their
  titles, so equal titles undercount the overlap.
- The twin files open their own database with `createPgTestDatabase()` from
  `@my-tuums/db/testing`; the `.int` files use the shared per-file database
  from `packages/api/src/testing/runtime.ts` and the helpers in `packages/api/src/testing/harness.ts`
  (`createTestUser`, `truncateAll`, …). `feed-rank.test.ts` is a true unit test
  (not in `DB_TESTS`) beside `feed-rank.int.test.ts`: leave it alone.
- Test policy (`TESTING_STRATEGY.md`, `AGENTS.md`): "Do not restate an
  assertion at a second layer"; a test must protect "an invariant, a contract,
  a boundary, a security or data-integrity property, or a regression that
  actually happened"; "no new fixture or factory until repeated setup
  justifies one".

## Scope

**In scope**: `packages/api/vitest.config.ts`; every file listed in `DB_TESTS`
and its `.int` twin, under `packages/api/src/`; documentation lines that name a
renamed or deleted test file (`grep -rn` over `*.md`, plus what
`pnpm docs:check` reports).

**Out of scope**: product code; `packages/api/src/testing/**`; the content of
any test that is only renamed; the suites plan 018 owns (do not rewrite
`*.explain.test.ts`, `*.trips.test.ts`, `posts.ranked.correctness.test.ts`,
`posts.ranked.cases.test.ts` or `trips*.test.ts` — only rename them);
`fileParallelism` and timeouts; other packages.

## Steps

1. **Inventory before.** From `packages/api`, save the list of every
   integration test with its file:
   `pnpm exec vitest list --project integration > <your temp dir>/before.txt`
   (if `vitest list` is unavailable in this version, run the project with
   `--reporter=json --outputFile=<temp>/before.json` instead). Record the
   total number of tests and files. Then compute the twin pairs:
   for each src/X.test.ts in `DB_TESTS`, does src/X.int.test.ts exist?
2. **Rename the files that have no twin**: `git mv src/X.test.ts src/X.int.test.ts`
   for every `DB_TESTS` entry without an existing `.int` file. No content
   change. Fix relative imports between test files if any import a renamed
   file.
3. **Resolve each twin pair**, one pair per commit. For every test in
   `X.test.ts` decide, by reading both tests:
   - **covered**: `X.int.test.ts` has a test that sets up the same situation
     and asserts the same observable outcome → drop the twin's test;
   - **unique**: no such test → move it into `X.int.test.ts`, adapted to that
     file's harness (shared `db`, existing helpers), in a `describe` named for
     the behaviour. Do not change what it asserts.
     Then delete `X.test.ts`. Keep a table for the PR body with one row per
     twin test: pair, test title, `covered by "<title in .int>"` or `moved`.
     When unsure whether a test is covered, move it.
     **Verify after each pair**: `pnpm exec vitest run --project integration src/X.int.test.ts` passes.
4. **Delete the list.** Remove `DB_TESTS` and both spreads from
   `vitest.config.ts`; the unit project keeps
   `exclude: ["src/**/*.int.test.ts"]` and the integration project
   `include: ["src/**/*.int.test.ts"]`. Rewrite the header comment to state
   the rule in two lines, without the D1 history.
   **Verify**: `grep -c "DB_TESTS" packages/api/vitest.config.ts` → 0.
5. **Prove the unit project needs no database.** Run
   `PG_TEST_ADMIN_URL=postgres://invalid:invalid@127.0.0.1:1/postgres pnpm --filter @my-tuums/api test:unit`.
   **Verify**: all pass. A failure names a database-backed file that is still
   called `*.test.ts`: rename it too.
6. **Inventory after.** Produce the same list as step 1. **Verify**:
   `tests after = tests before − rows marked "covered" in the step 3 table`,
   and every "moved" title is present under its `.int` file.
7. Update every document that names a renamed or deleted file
   (`grep -rn "<old name>" --include=*.md . | grep -v node_modules | grep -v advisor-plans`),
   and the sentences in `TESTING_STRATEGY.md` / `packages/api/CONTEXT.md` only
   if they describe the list (the rule they state is now simply true).
8. Full run: `pnpm --filter @my-tuums/api test:integration`, `pnpm format`, then
   the repo gate your operator specified.

## Done criteria

- [ ] `grep -c "DB_TESTS" packages/api/vitest.config.ts` → 0
- [ ] `grep -rln "createPgTestDatabase\|testing/runtime\|testing/harness" packages/api/src --include=*.test.ts | grep -v "\.int\.test\.ts$"` → no output
- [ ] step 5's unit run passes with an unreachable database URL
- [ ] `pnpm --filter @my-tuums/api test:integration` passes; test count matches step 6's equation
- [ ] the PR body contains the step 3 mapping table and the before/after counts
- [ ] `pnpm docs:check` exit 0; no product file changed

## STOP conditions

- A twin test fails after being moved and the cause is not the harness
  difference (it may be exposing a real bug: report it, keep the twin file).
- The step 6 equation does not hold.
- A pair's two files test different subjects despite the shared name (then
  rename the twin to a descriptive `*.int.test.ts` name instead of merging).

## Maintenance notes

- Reviewer: sample at least ten "covered" rows of the mapping table and read
  both tests; that judgement is the only place this plan can lose protection.
- After this lands the rule is mechanical: a test that needs Postgres is named
  `*.int.test.ts`, and nothing else is.
