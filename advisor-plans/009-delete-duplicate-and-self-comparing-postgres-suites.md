# Plan 009: The API Postgres suite no longer runs a duplicate file and three suites that compare a function with itself

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `advisor-plans/README.md` — unless a reviewer dispatched you and told you
> they maintain the index.
>
> **Drift check (run first)**: `git diff --stat 132fd0b..HEAD -- packages/api/vitest.config.ts packages/api/src/games-sync.test.ts packages/api/src/games-sync.int.test.ts packages/api/src/posts.random.test.ts packages/api/src/messages.random.test.ts packages/api/src/posts.ranked.random.test.ts`
> If any of these files changed since this plan was written, compare the
> "Current state" facts against the live files before proceeding; on a
> mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW (deletes test files only; no product code changes)
- **Depends on**: none
- **Category**: tests
- **Planned at**: commit `132fd0b` (`origin/main`, release 0.10.2), 2026-12-20

## Why this matters

CI has one self-hosted runner that runs one job at a time, and the slowest step
on it is the API Postgres suite: 14 of the 17 minutes of the `Postgres suites`
job (run 50636277780, the 0.10.2 push to `main`: 147 files, 845 s). That job
runs for every PR, every release-branch push, every PR to `main` and every push
to `main`, so one change pays for it about four times before it is live.

Four files in that suite are left over from the D1 → Postgres migration, which
finished on 2026-12-06:

- `games-sync.test.ts` is a copy of `games-sync.int.test.ts`: the same 20 tests
  against the same Postgres. Each copy takes 150 s.
- `posts.random.test.ts`, `messages.random.test.ts` and
  `posts.ranked.random.test.ts` were written to prove "Postgres answers like
  D1". D1 is gone; both sides of every comparison now call the same code on two
  Postgres databases, so they can only fail if a function disagrees with
  itself.

Deleting the four files removes about 198 s (23 %) from every run of the
suite and 2,527 lines of test code, with no loss of protection. An earlier plan
(`advisor-plans/003-delete-d1-replay-suites.md`) deliberately left the three
random suites "to go with the D1 copy-tool removal"; that removal has since
happened without them.

## Current state

Measured durations are from the CI log of run 50636277780.

| File (`packages/api/src/`)    | Lines | CI time | What it is now                                               |
| ----------------------------- | ----- | ------- | ------------------------------------------------------------ |
| `games-sync.test.ts`          | 686   | 150.4 s | duplicate of `games-sync.int.test.ts` (765 lines, 150.2 s)   |
| `posts.ranked.random.test.ts` | 318   | 35.5 s  | one test: "matches D1 on every seeded world …"               |
| `posts.random.test.ts`        | 715   | 10.1 s  | two tests: "random post comparison"                          |
| `messages.random.test.ts`     | 808   | 2.6 s   | two tests: writes to "both stores", then compares every read |

Facts to confirm before deleting (Step 1 gives the commands):

- **The duplicate.** Both `games-sync` files have 20 tests. Sixteen titles are
  identical. The other four differ only in wording and assert the same things:

  | `games-sync.test.ts` (to delete)                                                   | `games-sync.int.test.ts` (kept)                                                               |
  | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
  | commits a full snapshot: sticky keys, dense ranks, normalized labels, covers       | commits the snapshot: sticky collision keys, dense ranks, normalized labels, re-hosted covers |
  | leaves the catalog byte-identical when the sync's API fails                        | is fail-closed: a run whose API fails leaves the previous catalog byte-identical              |
  | publishes the requested game beside incumbents, cover uploaded and intent consumed | publishes the requested game beside verbatim incumbents, cover uploaded and intent consumed   |
  | refuses an unknown igdb id and leaves the catalog untouched                        | refuses an unknown igdb id and leaves the published catalog untouched                         |

  `games-sync.test.ts`'s header still describes itself as the D1 file's twin:
  "The single-game add path (D1 `games-sync.int`'s `addGameToCatalog` block)
  against Postgres." `packages/api/CONTEXT.md:99` names
  `packages/api/src/games-sync.int.test.ts` as the test for the catalog sync; nothing names
  the other file.

- **The self-comparisons.** Each random suite imports the schema twice under
  two names and opens two databases that are both Postgres, for example
  `packages/api/src/posts.random.test.ts:6-22`:

  ```ts
  import {
    follow as d1Follow,
    …
    post as d1Post,
    …
  } from "@my-tuums/db/schema";
  import { createPgDatabase, type PgDatabase } from "@my-tuums/db";
  import * as pg from "@my-tuums/db/schema";
  import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
  import { closeDb, db } from "./testing/runtime.js";
  ```

  `db` comes from `packages/api/src/testing/runtime.ts:9`
  (`const local = await createPgTestDatabase();`), so the "D1" side is a
  Postgres test database too. The "D1" call goes through `api.post.like`, which
  `packages/api/src/testing/api.ts` implements by calling `addPostReaction`,
  the very function the "Postgres" side calls directly
  (`posts.random.test.ts:356-368`). Their assertions are of the form
  `expect(offered…).toEqual(d1…)`.

- **How files reach the integration project.** `packages/api/vitest.config.ts`
  lists every database-backed `*.test.ts` by hand in `DB_TESTS` (lines 10–76)
  and uses it twice: the `unit` project excludes the list, the `integration`
  project includes it. The four files are entries at lines 21, 32, 48 and 54:

  ```ts
    "src/games-sync.test.ts",
    …
    "src/messages.random.test.ts",
    …
    "src/posts.random.test.ts",
    …
    "src/posts.ranked.random.test.ts",
  ```

- **What stays untouched and why** (they look similar but are not the same
  case):
  - `posts.ranked.correctness.test.ts` (75 s) and `posts.ranked.cases.test.ts`
    also use two stores, but they carry independent assertions (exact counts
    such as `toBe(30)`, `toBe(500)`, "no repeats"). They need a careful
    single-store rewrite, which is a separate, later piece of work.
  - `*.trips.test.ts` assert ceilings on database round-trips.
  - `*.explain.test.ts` print query plans.

- Repo rule that justifies the deletion (`TESTING_STRATEGY.md` / `AGENTS.md`):
  "A test earns its place by protecting an invariant, a contract, a boundary, a
  security or data-integrity property, or a regression that actually happened."
  and "Do not restate an assertion at a second layer."

## Commands you will need

| Purpose                 | Command                                                                                        | Expected on success          |
| ----------------------- | ---------------------------------------------------------------------------------------------- | ---------------------------- |
| Install                 | `pnpm install --frozen-lockfile`                                                               | exit 0                       |
| Start the test Postgres | `pnpm db:test:setup` (Docker)                                                                  | exit 0                       |
| API unit project        | `pnpm --filter @my-tuums/api test:unit`                                                        | all pass, no database needed |
| API integration project | `pnpm --filter @my-tuums/api test:integration` (about 10 minutes locally)                      | all pass                     |
| One file                | `pnpm --filter @my-tuums/api exec vitest run --project integration src/games-sync.int.test.ts` | 20 tests pass                |
| API package checks      | `pnpm --filter @my-tuums/api lint && pnpm --filter @my-tuums/api typecheck`                    | exit 0                       |
| Formatting              | `pnpm format`                                                                                  | exit 0                       |
| Full gate               | `pnpm verify`                                                                                  | exit 0                       |

## Scope

**In scope** (the only files you should modify or delete):

- `packages/api/src/games-sync.test.ts` (delete)
- `packages/api/src/posts.random.test.ts` (delete)
- `packages/api/src/messages.random.test.ts` (delete)
- `packages/api/src/posts.ranked.random.test.ts` (delete)
- `packages/api/vitest.config.ts` (remove four `DB_TESTS` entries)
- `advisor-plans/README.md` (status row)

**Out of scope** (do NOT touch, even though they look related):

- `packages/api/src/games-sync.int.test.ts` — the kept copy; do not "merge"
  anything into it.
- `posts.ranked.correctness.test.ts`, `posts.ranked.cases.test.ts`, every
  `*.trips.test.ts` and `*.explain.test.ts` — see "What stays untouched".
- `packages/api/src/testing/**` — helpers may lose a caller; leave them. Other
  suites use them, and pruning helpers is not this plan.
- Renaming the remaining `DB_TESTS` files to `*.int.test.ts`, or any other
  change to how the two Vitest projects are selected.
- `fileParallelism`, timeouts, CI workflow files.

## Git workflow

- Branch: `agent/drop-duplicate-pg-suites`, from the current release branch
  (`release/<version>`); if none is open, from `origin/main`.
- One commit. Message style: plain imperative sentence, e.g.
  `Delete the duplicate catalog-sync suite and the three self-comparing random suites`.
- PRs target the release branch, never `main`. Do NOT push or open a PR unless
  the operator told you to.

## Steps

### Step 1: Confirm the facts this plan rests on

Run each command from the repository root.

1. Both `games-sync` files have the same number of tests:

   ```
   grep -c '^\s*it(' packages/api/src/games-sync.test.ts packages/api/src/games-sync.int.test.ts
   ```

   **Verify**: both print `20`.

2. Every title in the file to delete is either in the kept file or is one of
   the four reworded titles in the table above:

   ```
   grep -ohE 'it\(\s*"[^"]+"' packages/api/src/games-sync.int.test.ts | sort > /tmp/kept-titles.txt
   grep -ohE 'it\(\s*"[^"]+"' packages/api/src/games-sync.test.ts | sort > /tmp/dup-titles.txt
   comm -13 /tmp/kept-titles.txt /tmp/dup-titles.txt
   ```

   (`grep -o` reads across the multi-line `it(` calls only when the title is on
   the same line; three tests put the title on the next line and are simply not
   listed by either command.)

   **Verify**: the output is exactly the four left-hand titles from the table.
   Any other title is a STOP condition.

3. The three random suites compare two Postgres stores:

   ```
   grep -c 'createPgTestDatabase' packages/api/src/posts.random.test.ts packages/api/src/messages.random.test.ts packages/api/src/posts.ranked.random.test.ts
   grep -c 'testing/runtime' packages/api/src/posts.random.test.ts packages/api/src/messages.random.test.ts packages/api/src/posts.ranked.random.test.ts
   ```

   **Verify**: every count is at least `1` (each file opens its own second
   Postgres database and also uses the shared one).

4. Nothing but the Vitest config refers to the four files:

   ```
   grep -rn "games-sync\.test\|posts\.random\.test\|messages\.random\.test\|posts\.ranked\.random\.test" --include=*.ts --include=*.json --include=*.yml --include=*.md . | grep -v node_modules | grep -v "^./advisor-plans/" | grep -v "^./plans/"
   ```

   **Verify**: exactly four lines, all in `packages/api/vitest.config.ts`.

### Step 2: Record the baseline

Run `pnpm db:test:setup`, then
`pnpm --filter @my-tuums/api exec vitest run --project integration src/games-sync.int.test.ts`.

**Verify**: 20 tests pass. (This is the copy that stays; it must be green
before its twin goes.)

### Step 3: Delete the four files and their config entries

```
git rm packages/api/src/games-sync.test.ts packages/api/src/posts.random.test.ts packages/api/src/messages.random.test.ts packages/api/src/posts.ranked.random.test.ts
```

Then remove these four lines from the `DB_TESTS` array in
`packages/api/vitest.config.ts`, and nothing else:

```ts
  "src/games-sync.test.ts",
  "src/messages.random.test.ts",
  "src/posts.random.test.ts",
  "src/posts.ranked.random.test.ts",
```

**Verify**:

- `grep -c "games-sync\.test\|\.random\.test" packages/api/vitest.config.ts` → `0`
- `pnpm --filter @my-tuums/api lint && pnpm --filter @my-tuums/api typecheck` → exit 0

### Step 4: Run both API test projects

```
pnpm --filter @my-tuums/api test:unit
pnpm --filter @my-tuums/api test:integration
```

**Verify**: both pass. The integration run's summary line reads
`Test Files  143 passed (143)` (it was 147 at the planned commit; if other work
added or removed files since, the number is the previous total minus 4).

### Step 5: Format and run the full gate

Run `pnpm format`, then `pnpm verify`.

**Verify**: both exit 0; `git status --short` shows four deletions and one
modified file (`packages/api/vitest.config.ts`), plus the plans index.

## Test plan

No new tests. The proof is that the kept suites still pass and the file count
drops by exactly four:

- `pnpm --filter @my-tuums/api test:integration` → `143 passed (143)`.
- `pnpm --filter @my-tuums/api test:unit` → unchanged and green (the deleted
  files were excluded from this project through `DB_TESTS`; removing the
  entries must not pull anything new in, because the files no longer exist).

## Done criteria

Machine-checkable. ALL must hold:

- [ ] `ls packages/api/src/games-sync.test.ts packages/api/src/posts.random.test.ts packages/api/src/messages.random.test.ts packages/api/src/posts.ranked.random.test.ts 2>/dev/null | wc -l` → `0`
- [ ] `ls packages/api/src/games-sync.int.test.ts` → exists
- [ ] `grep -c "games-sync\.test\|\.random\.test" packages/api/vitest.config.ts` → `0`
- [ ] `pnpm --filter @my-tuums/api test:integration` → all pass, 4 fewer test files than before
- [ ] `pnpm verify` exits 0
- [ ] `git diff --stat <base>..HEAD -- packages/api/src | tail -1` shows only deletions (no product file changed)
- [ ] `advisor-plans/README.md` status row for 009 updated

## STOP conditions

Stop and report back (do not improvise) if:

- Step 1.2 prints a title that is not one of the four in the table: the two
  `games-sync` files have diverged and the "duplicate" may now hold a unique
  test. Report the title; do not delete.
- Step 1.4 finds a reference outside `packages/api/vitest.config.ts`.
- Any suite fails in Step 4 that passed before the deletion (a kept suite
  depended on a side effect of a deleted one, which would itself be a bug worth
  reporting).
- You are about to edit a kept test file to "preserve" something from a
  deleted one.

## Maintenance notes

- **For the reviewer**: the claim to check is "self-comparison". Open
  `posts.random.test.ts` at the planned commit and follow one action (for
  example "like", lines 356–368) down both sides; both end in
  `addPostReaction` on a Postgres database.
- What the random walks did incidentally provide is a crash smoke test over
  many interleaved writes. The `*.concurrent`, `*.races`, `*.int` and
  `rest/rest-*.int` suites exercise the same write paths with real assertions.
  If a property-style test is wanted later, it needs an independent oracle (a
  small in-memory model), not a second copy of the system under test.
- Follow-ups deliberately left out, in order of value:
  1. `posts.ranked.correctness.test.ts` (75 s) and `posts.ranked.cases.test.ts`
     seed everything twice; rewriting them against one store would save about
     another 35–40 s.
  2. `messages.explain.test.ts`, `moderation.explain.test.ts` and
     `posts.ranked.explain.test.ts` (about 40 s together) print plans and
     assert almost nothing; either give them a real plan assertion, as
     `videos.explain.test.ts` does, or delete them.
  3. The integration project runs files one at a time
     (`fileParallelism: false`) although every file already gets its own
     database; running files in parallel is the largest remaining saving and
     needs its own measured plan.
- After this lands, `packages/api/CONTEXT.md`'s statement that
  `packages/api/src/games-sync.int.test.ts` covers the catalog sync is the whole truth.
