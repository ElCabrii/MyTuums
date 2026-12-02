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

## Steps

1. **Local Postgres.** Add Postgres 18 in Docker for development and tests. Every test
   database name must end in `_test`.
2. **Schema.** Write it from the current D1 schema. Do not restore the old Postgres one:
   it lacks messages, push, job and other newer tables. Start a new migration folder.
   Replace the frozen one.
3. **Connection.** Use `pg`, with a new client for each request or Workflow step. The app
   currently builds its database and auth once per Worker (`apps/server/worker/index.ts`);
   change that first. Set Better Auth's adapter to `pg`.
4. **Pilot.** Port games from start to finish. Agree on patterns for time, JSON, counts and
   search before porting the rest.
5. **Port the rest:** posts and feeds; users and follows; messages; moderation;
   notifications and push; videos and jobs.
6. **Tools.** Port the migrate, promote, badge, media and recovery commands. Delete the old
   one-time Postgres-to-D1 converter.
7. **Docs.** Update the database, API, operations and security docs.

## Watch for

- **Writes at the same time.** D1 runs them one by one; Postgres does not. For each batch,
  name what stops two requests from both succeeding, and test it with two at once.
- **Short transactions.** Never call email, storage, video or AI inside one.
- **Time.** Use `timestamptz`. JavaScript keeps milliseconds and Postgres keeps microseconds,
  so page cursors must not skip or repeat rows.
- **Counts** come back as text unless converted.
- **Text sorting and search** can differ from SQLite. Keep the existing search tests.

## Done when

- `pnpm verify:full` passes on Postgres, with no D1 code left outside the data copy tool.
- Every former batch has a note or a test covering writes at the same time.

## Stop if

- Better Auth, Drizzle and `pg` do not work together in a Worker.
- A test must be loosened to pass.
