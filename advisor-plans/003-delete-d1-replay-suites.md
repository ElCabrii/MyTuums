# Plan 003: Delete the frozen D1 replay suites and their 25 MB of fixtures

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `advisor-plans/README.md`.
>
> **Drift check (run first)**: `git diff --stat 03e9f63..HEAD -- packages/api/src/*.equivalence.* packages/api/src/moderation.random.* packages/api/src/videos.random.* packages/api/vitest.config.ts`
> If any listed file changed since this plan was written, STOP.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none (independent of the `/rpc` work)
- **Category**: tests / tech-debt
- **Planned at**: commit `03e9f63`, 2026-12-14

## Why this matters

MyTuums moved from Cloudflare D1 (SQLite) to Postgres on 2026-12-06. During the
move, eight test suites recorded D1's answers to fixed scenarios into `*.d1.json`
files and assert that Postgres returns the same thing. The move is finished and
production runs on Postgres, so these suites now only prove "Postgres still
matches what D1 said in December" — a migration-time check, not a product
invariant. They are 25.2 MB of tracked JSON (every clone downloads it), ~6,200
lines of test code, and they run serially inside the ~15-minute API Postgres suite
on the single CI runner. Their behaviour (feeds, ranking, moderation, messages,
users, games, videos) is also covered by the `*.int.test.ts`, `*.trips`,
`*.races`, `*.concurrent`, `*.matrix` and `rest/rest-*.int.test.ts` suites.

## Current state

Files to delete (test → fixture, fixture size):

| Test file (`packages/api/src/`)    | Fixture                            | Size    |
| ---------------------------------- | ---------------------------------- | ------- |
| `games.equivalence.test.ts`        | `games.equivalence.d1.json`        | 60 KB   |
| `messages.equivalence.test.ts`     | `messages.equivalence.d1.json`     | 124 KB  |
| `moderation.equivalence.test.ts`   | `moderation.equivalence.d1.json`   | 68 KB   |
| `posts.equivalence.test.ts`        | `posts.equivalence.d1.json`        | 1.5 MB  |
| `posts.ranked.equivalence.test.ts` | `posts.ranked.equivalence.d1.json` | 10.4 MB |
| `users.equivalence.test.ts`        | `users.equivalence.d1.json`        | 564 KB  |
| `moderation.random.test.ts`        | `moderation.random.d1.json`        | 1.2 MB  |
| `videos.random.test.ts`            | `videos.random.d1.json`            | 11.8 MB |

Each fixture has exactly one reader (the test in the same row) — verified with
`grep -rl <fixture name> packages/api/src`.

**Keep** (not part of this plan; they are seed data or oracles still read by other
code, and go with the D1 copy-tool removal after 2027-01-05):
`games-fixture.d1.json`, `id-sweep.d1.json`, `public-head.d1.json`,
`public-heads.d1.json`, `search-folding.d1.json`, and the seeded random suites
without fixtures: `messages.random.test.ts`, `posts.random.test.ts`,
`posts.ranked.random.test.ts`.

Shared helpers the deleted files import — ALL stay, they have other users:
`packages/api/src/testing/det.ts` (4 other files), `packages/api/src/testing/fixture-clock.ts` (3),
`packages/api/src/testing/harness.ts` (85), `packages/api/src/testing/runtime.ts` (87).

`packages/api/vitest.config.ts` (~lines 15–70) lists Postgres suites in an array
of string paths (the integration project's file list). It contains entries for
each file above, e.g. `"src/games.equivalence.test.ts",`, and one DEAD entry for a
file that no longer exists: `"src/moderation.d1-trips.test.ts",` (~line 40;
`ls packages/api/src/moderation.d1-trips.test.ts` → "No such file").

## Commands you will need

| Purpose          | Command                                        | Expected on success          |
| ---------------- | ---------------------------------------------- | ---------------------------- |
| Install          | `pnpm install --offline --frozen-lockfile`     | exit 0                       |
| Typecheck        | `pnpm --filter @my-tuums/api typecheck`        | exit 0                       |
| Lint             | `pnpm lint`                                    | exit 0                       |
| Postgres test DB | `pnpm db:test:setup` (Docker)                  | "Postgres test server ready" |
| API integration  | `pnpm --filter @my-tuums/api test:integration` | all pass                     |
| Stop DB          | `pnpm --filter @my-tuums/db db:test:down`      | exit 0                       |
| Format           | `pnpm format` then `pnpm format:check`         | clean                        |

## Scope

**In scope**: the 16 files in the table (delete), `packages/api/vitest.config.ts`
(remove their 8 entries and the dead `moderation.d1-trips` entry), any
doc line that names a deleted file (find with the grep in Step 3), and two
comment-only edits in source: `packages/api/src/games.ts:21` (names
`games.equivalence.test.ts`) and `packages/api/src/users.ts:47` (names
`users.equivalence.test.ts`) — reword the comment, change no code.
`TRD.md:76` ("equivalence tooling") may stay as is: TRD edits need owner approval.

**Out of scope**: the "Keep" files above; `src/testing/*`; `packages/db` (D1 copy
tool, `drizzle-d1/`); any non-test source file.

## Git workflow

- Branch: `advisor/003-delete-d1-replays`; one commit, e.g.
  `test(api): delete the D1 replay suites and fixtures now that Postgres is live`.

## Steps

### Step 1: Record what is being deleted

Before deleting, list the test names so the PR documents them:
`grep -hn "^\s*it(\|^\s*it\.each\|^\s*test(" packages/api/src/{games,messages,moderation,posts,posts.ranked,users}.equivalence.test.ts packages/api/src/{moderation,videos}.random.test.ts`
Save the output for the PR body.

**Verify**: the command prints the tests (about 51 entries).

### Step 2: Delete the eight tests, their fixtures, and the config entries

`git rm` the 16 files. In `packages/api/vitest.config.ts`, delete the 8 matching
string entries and `"src/moderation.d1-trips.test.ts",`.

**Verify**:

- `git ls-files 'packages/api/src/*.d1.json' | wc -l` → `5`
- `grep -c "equivalence\|moderation.random\|videos.random\|d1-trips" packages/api/vitest.config.ts` → `0`
- `node -e "const fs=require('fs');const s=fs.readFileSync('packages/api/vitest.config.ts','utf8');for(const m of s.matchAll(/\"(src\/[^\"]+\.test\.ts)\"/g)){if(!fs.existsSync('packages/api/'+m[1])){console.log('missing',m[1]);process.exit(1)}}"` → exit 0 (every listed test file exists)
- `pnpm --filter @my-tuums/api typecheck` → exit 0

### Step 3: Fix references in docs

`grep -rn "equivalence\.test\|equivalence\.d1\|moderation\.random\|videos\.random" --include=*.md --include=*.ts . | grep -v node_modules | grep -v '^./plans/' | grep -v '^./advisor-plans/'`
Remove or reword each line that names a deleted file (history in `plans/` may stay
as is). Run `pnpm format`.

**Verify**: `pnpm docs:check` → no problems; the grep returns no lines.

### Step 4: Run the API integration suite

`pnpm db:test:setup && pnpm --filter @my-tuums/api test:integration`, then `pnpm --filter @my-tuums/db db:test:down`.

**Verify**: all pass; note the duration and compare with the previous CI run's
"API Postgres suite" step (~14.8 min on run 49035621413) in the PR body.

## Test plan

No new tests. The remaining suites carry the behaviour: confirm by running
Step 4. Do not port any recorded D1 answer into another test.

## Done criteria

- [ ] The 16 files are deleted; exactly 5 `*.d1.json` remain
- [ ] `packages/api/vitest.config.ts` lists only existing files
- [ ] `pnpm --filter @my-tuums/api typecheck`, `pnpm lint`, `pnpm docs:check`, `pnpm format:check` pass
- [ ] `pnpm --filter @my-tuums/api test:integration` passes
- [ ] `advisor-plans/README.md` row for 003 updated

## STOP conditions

- Any of the 8 fixtures is read by a file other than its own test
  (`grep -rl "<fixture>" packages apps e2e` returns another file).
- A deleted test file exports something another file imports.
- `TRD.md` or any `CONTEXT.md` declares these suites a required invariant (beyond `TRD.md:76`'s mention).
- The remaining integration suite fails in a way the deleted suites would have masked
  (e.g. a helper that only they initialised).

## Maintenance notes

- After 2027-01-05 (end of D1 retention, `packages/db/CONTEXT.md`), the D1 copy
  tool, `drizzle-d1/` and the five kept fixtures can go too (separate work).
- Reviewer: skim the Step 1 test-name list for anything that reads like a named
  invariant rather than a replayed scenario.
