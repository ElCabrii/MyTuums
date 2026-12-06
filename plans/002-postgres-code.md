# 002: The code runs on Postgres

**Result:** the app, jobs and tests run on Postgres in Docker. Preview and production still use D1.

**Worker:** app-worker. Split step 5 between workers only after steps 1 to 4 are merged.

**Branch:** merge all parts into one shared branch, feat/postgres. Do not merge it into a
release branch before plan 003, because that would update preview.

## Size of the work

- 43 tables and 20 database triggers (check which are still active first)
- 27 files that use D1 batches
- 65 API integration test files
- 117 lines that use the SQLite clock, and 72 that use SQLite JSON

## Read first

- [The table design](../docs/postgres-design.md). It decides tables, locks and search.

## Steps

1. **Local Postgres.** Add Postgres 18 in Docker for development and tests. Every test
   database name must end in `_test`.
2. **Schema.** Build the tables in the table design. Do not restore the old Postgres schema:
   it lacks newer tables. Start a new migration folder, and replace the frozen one.
   For tests, migrate one template database and copy it for each test file.
3. **Connection.** Use `pg`, with a new client for each request or Workflow step. The app
   currently builds its database and auth once per Worker (`apps/server/worker/index.ts`);
   change that first. Set Better Auth's adapter to `pg`.
4. **Pilot.** Port games from start to finish. Agree on patterns for time, JSON, counts and
   search before porting the rest.
5. **Port the rest:** posts and feeds; users and follows; messages; moderation;
   notifications and push; videos and jobs. The four `games-mentions.int.test.ts`
   cases that ride `post.list`, `post.thread`, reply mode and `search.posts` were
   left on D1 with the post surface; port them with posts (see
   `packages/api/src/pg/games.test.ts` for the direct `gameMentionsFor` cases).
   At the switch, one input check refuses NUL in any string with BAD_REQUEST, for every procedure and route.
   - After `sendMessage` commits a video message, dispatch job `video-<id>` like D1 does
     (`packages/api/src/messages.ts`); pg `sendMessage` only saves the job.
   - Pass `imageUpload` only when there are images, as `post.create` does today.
6. **Tools.** Port the migrate, promote, badge, media and recovery commands. Delete the old
   one-time Postgres-to-D1 converter.
7. **Docs.** Update the database, API, operations and security docs.

## Final swap (production runs on Postgres since 2026-12-06)

Three rounds, one worker at a time, each on `refactor/remove-d1` from `main`:

1. **Apps and delivery.** Delete the D1 Worker entries (`apps/server/worker/{index,application,api,development}.ts`,
   `apps/jobs/src/index.ts`) and rename the `-pg` twins to those names. Rename `wrangler*.pg.jsonc`
   to `wrangler*.jsonc` after deleting the D1 configs. Remove `--database`, `E2E_DATABASE`,
   `DEV_DATABASE` and the D1 deploy, migrate, dev and e2e paths. CI: drop the D1 integration job
   and the D1 browser suite.
2. **Packages.** In `packages/api`, `packages/db` and `packages/auth`, delete the D1 code and move
   `src/pg/*` up one level. The old `*.int.test.ts` files run against Postgres only, with the same
   expected values. Tests that compared Postgres with D1 (`*.equivalence.test.ts`, the D1 trip
   reports, `id-sweep.d1.json`) keep their checks, with D1's recorded answers as fixed values.
3. **Docs and proof.** Update the database, API, operations, security and architecture docs and
   every `CONTEXT.md`; `pnpm verify:full` passes.

Kept on purpose: the copy tool (`packages/db/src/pg/copy`, its CLI and `drizzle-d1/` as its test
fixture), the D1 databases and the 2026-12-06 backup until at least 2027-01-05.

## Watch for

- **Writes at the same time.** D1 runs them one by one; Postgres does not. For each batch,
  name what stops two requests from both succeeding, and test it with two at once.
- **Short transactions.** Never call email, storage, video or AI inside one.
- **Time.** Use `timestamptz`. JavaScript keeps milliseconds and Postgres keeps microseconds,
  so page cursors must not skip or repeat rows.
- **Counts** come back as text unless converted.
- **NUL in IDs, slugs and cursors.** Text people write already refuses it. Elsewhere Postgres answers
  error `22021`: return 400 or 404, never 500. Also clean game names and summaries from IGDB and
  translations, and names from social logins.
- **Text sorting and search** can differ from SQLite. Keep the existing search tests.

## Fewer trips to the database

A D1 batch is one trip. A Postgres transaction is one trip per statement, plus two. Cut these first:

- Inbox previews: one query for all chats, instead of one per chat
- Ranked feed: one recursive query, instead of up to 25
- Likes, reposts and follows: one statement where it stays readable
- Session: one lookup per request. Test Better Auth's join option, which is experimental.
- Images: one permission check when the image is cached. Needs a security review.

In plan 003, run the app near `aws:eu-central-1`. Check that visitor addresses and page speed stay right.

## Done when

- `pnpm verify:full` passes on Postgres, with no D1 code left outside the data copy tool.
- Every former batch has a note or a test covering writes at the same time.

## Stop if

- Better Auth, Drizzle and `pg` do not work together in a Worker.
- A test must be loosened to pass.
