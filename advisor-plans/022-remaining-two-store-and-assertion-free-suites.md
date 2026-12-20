# Plan 022: No API test seeds two databases to compare a function with itself, and no test only prints

> **Executor instructions**: Follow the steps in order and run every
> verification. Tests are rewritten and some deleted: each file gets its own
> commit, and the per-file "kept assertions" list in step 2 is the safety net.
> If a STOP condition occurs, stop and report.
>
> **Depends on plan 017** (same files, renamed there). Work on top of its branch.
> File names below are the names AFTER plan 017 (`*.int.test.ts`).

## Status

- **Priority**: P2 · **Effort**: M · **Risk**: LOW–MED (test-only; real assertions must survive) · **Depends on**: 017 · **Category**: tests
- **Planned at**: commit `132fd0b`, 2026-12-20 (file names as of plan 017's branch)

## Why this matters

Plans 009 and 017 removed the duplicate files left by the finished D1 →
Postgres migration. A last group of suites still carries the migration's
shape: they open a second Postgres database, seed every row twice and compare
the two (both sides now run the same code), or they print a query plan or a
statement count and assert nothing about it. They are the slowest files left
in the API integration suite, which runs about four times per change on one CI
runner, and they look like protection they do not give.

CI timings at the planned commit (run 50636277780):

| File (`packages/api/src/`)                                                                | Time        | What it does today                                                                                                                                                               |
| ----------------------------------------------------------------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `posts.ranked.correctness.int.test.ts`                                                    | 75.0 s      | seeds two databases with ~1,200–2,300 rows per case; real assertions exist (`toBe(30)`, `toBe(26)`, `toBe(500)`, "no repeats", `replyCount` 2) beside "pg equals d1" comparisons |
| `messages.explain.int.test.ts`                                                            | 18.1 s      | prints plans; asserts only that the text contains "Execution Time"                                                                                                               |
| `posts.ranked.explain.int.test.ts`                                                        | 14.5 s      | prints plans                                                                                                                                                                     |
| `moderation.explain.int.test.ts`                                                          | 7.7 s       | prints plans; asserts only that a page has items                                                                                                                                 |
| `posts.ranked.cases.int.test.ts`                                                          | 1.0 s       | mostly real assertions; two cases compare two stores                                                                                                                             |
| `posts.trips.int.test.ts`, `posts.ranked.trips.int.test.ts`, `messages.trips.int.test.ts` | <0.5 s each | assert ceilings on database round-trips (real), titled "on both implementations"                                                                                                 |
| `trips.report.int.test.ts`, `trips.int.test.ts`                                           | <0.3 s each | print counts; `trips.report` asserts nothing                                                                                                                                     |

Model to follow: `videos.explain.int.test.ts` asserts on the plan through a
helper (`assertIndexed`): an explain test that names the index it expects.

Test policy (`TESTING_STRATEGY.md`): a test "earns its place by protecting an
invariant, a contract, a boundary, a security or data-integrity property, or a
regression that actually happened"; "do not restate an assertion at a second
layer"; "no retry to hide a flake".

## Scope

**In scope**: the files in the table, under `packages/api/src/`; documentation
lines that name a deleted file.

**Out of scope**: product code; `packages/api/src/testing/**` (do not add
helpers; if a deleted file was a helper's last user, leave the helper and list
it); `videos.explain.int.test.ts`; `*.concurrent`, `*.races`, `*.safety`
suites; `fileParallelism` and timeouts; other packages.

## Steps

1. Baseline: run the files in the table and record tests and duration per file:
   `pnpm --filter @my-tuums/api exec vitest run --project integration <files>`.
2. For EACH file, before editing, write down (for the PR body) every assertion
   that is independent of the second store: an exact value, a count, an
   invariant ("no repeats", "sorted", "at most N trips"). Those must all
   survive. An assertion of the form "store B equals store A" is not
   independent.
3. `posts.ranked.correctness.int.test.ts` and `posts.ranked.cases.int.test.ts`:
   rewrite against ONE store (the shared `db` from `packages/api/src/testing/runtime.ts`).
   Remove the second database, the `copyUser` helper, the `d1*`/`pg*` import
   aliases of the same function, and every "equals the other store" assertion.
   Keep every independent assertion from step 2 and the seeded scale each case
   needs to mean something (a "behind 1,200 newer posts" case must still seed
   them). Where a case's ONLY assertion was the store comparison, give it the
   independent expectation its title promises (for example the exact ids or
   count the title names) or delete the case and say why.
4. Explain suites (`messages.explain`, `posts.ranked.explain`,
   `moderation.explain`): for each printed plan decide: (a) there is an index
   the query is meant to use at the seeded scale → assert it the way
   `videos.explain.int.test.ts` does, and keep the seed only as large as that
   assertion needs; (b) the file itself says a sequential scan is expected at
   this scale ("the planner's sequential scans are faster than an index walk")
   or no index is promised → delete the test. Do not force a plan with
   `set enable_seqscan` unless the neighbouring model test does. A file left
   with no test is deleted.
5. Trips suites: keep the round-trip ceilings (they are real regression
   guards), remove the second store and rename titles that say "both
   implementations". Delete `trips.report.int.test.ts` if, after reading it,
   it asserts nothing; keep any test in `trips.int.test.ts` that asserts a
   value.
6. Run the files again and record tests and duration per file.
   **Verify**: all pass; every assertion listed in step 2 is still present
   (grep each).
7. Full run: `pnpm --filter @my-tuums/api test:integration`; then
   `grep -rn "<deleted file names>" --include=*.md --include=*.ts . | grep -v node_modules | grep -v advisor-plans`
   and fix real references. `pnpm format`, then the repo gate your operator
   specified.

## Done criteria

- [ ] `grep -rln "createPgTestDatabase" packages/api/src --include=*.int.test.ts | xargs grep -l "testing/runtime"` → no file (no suite opens a second database beside the shared one), or each remaining file is listed in the PR body with the reason it needs two real connections
- [ ] `grep -rn "as d1\|d1[A-Z][a-zA-Z]* *=" packages/api/src --include=*.int.test.ts` → no output
- [ ] no test in the listed explain and trips files lacks an `expect` on the plan, the count or a value
- [ ] the PR body has the per-file kept-assertions list and the before/after test counts and durations
- [ ] the full API integration project passes

## STOP conditions

- A rewritten single-store case fails where the two-store version passed: it
  may have been passing only because both sides shared a bug. Report it; do
  not adjust the expectation to the observed value without understanding why.
- Removing the second store from a file changes what a kept assertion means.

## Maintenance notes

- Reviewer: check the step 2 list against the base files, not against the
  rewritten ones.
- After this, running integration files in parallel is the remaining large
  saving and needs its own measured plan.
