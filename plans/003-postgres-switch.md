# 003: Switch to Postgres

**Result:** preview, then production, use PlanetScale Postgres.

**Worker:** app-worker prepares. The lead runs it with the owner.

## Owner decisions

| Decision                                                       | When                     |
| -------------------------------------------------------------- | ------------------------ |
| Create a PlanetScale branch for preview (starts at $5 a month) | before step 1            |
| Enter the database passwords in Cloudflare and GitHub          | step 2                   |
| Start the production switch                                    | after preview has passed |
| Delete the old D1 databases                                    | at least 30 days later   |

## Prepare

1. Create the preview database branch. Production uses the existing `mytuums` database.
2. Make two database logins per environment: one for the app, which cannot change tables,
   and one for migrations.
3. Do not use Hyperdrive. Point both Workers at PlanetScale's own PgBouncer
   (port 6432, TLS) through one `DATABASE_URL` secret. Measured from the placed
   preview Worker in Frankfurt against the same database: the Hyperdrive binding
   answered a connect in about 5 ms then about 18-20 ms per query, even inside a
   transaction. A direct TLS connection to PgBouncer took 40-55 ms for connect
   plus the first query, then about 3 ms per query, for about 15 ms more CPU per
   request (TLS). Requests run 3-17 queries (the ranked feed runs 17), so its
   database time fell from about 330 ms to about 100 ms. Keep PgBouncer in
   transaction pooling: never use session state (no `SET` outside a transaction,
   no session advisory locks, no `LISTEN`). The app refuses a hosted URL without
   TLS or on the direct port 5432.
4. Change the deploy command so it runs Postgres migrations and checks that the app, database
   and storage belong to the same environment.
5. Write a copy tool. It reads D1, writes Postgres and can be run again safely. It compares
   row counts and a checksum for every table, and checks all links between tables.
6. Set the app's placement to `aws:eu-central-1`, and compare speed before and after on preview.
7. Add a maintenance mode that blocks writes **and** pauses the minute job.
8. Check that each Worker's database, bucket and Stream namespace belong to the same
   environment. Today only the web address and Stream are checked, so a preview Worker could
   start against the production database.
9. Set a time limit on database queries. Today a query that never answers holds its
   connection until the visitor gives up.
10. Refuse NUL in Better Auth's write endpoints (sign-up name, profile), as the oRPC
    procedures already do. On Postgres they answer 500 today.

## Owner commands

1. Fill each environment's `host`, `branch` and `appRole` in
   `packages/db/pg-environments.json`. The host is PlanetScale's Postgres host and the
   branch is the id after the dot in a login's user name; PlanetScale routes by it, so
   preview and production may share a host. No password goes in the file.
2. Create each app login in the PlanetScale console (Settings > Roles > New role) with
   **no** inherited permissions, and keep its password there. PlanetScale generates the
   login name — a managed login looks like `pscale_api_<id>` (preview is
   `pscale_api_ebowcjhh0opt`; production is `mytuums_production_app`) — so record what
   the console shows as `appRole` in `pg-environments.json`; do not assume a name such as
   `mytuums_preview_app`. The migration login is the default `postgres` role. The
   repository never handles a password.
3. Set `DATABASE_URL` on both Workers, piping the app login's PgBouncer URL so
   it is never echoed: `printf '%s' "$PREVIEW_APP_DATABASE_URL" | pnpm --filter @my-tuums/server exec wrangler secret put DATABASE_URL --config wrangler.preview.pg.jsonc`
   and the same with `@my-tuums/jobs`. Use the production configs for production.
   The URL must use TLS (`sslmode=require` or `verify-full`) and port 6432.
4. Print the plan without running it:
   `pnpm --filter @my-tuums/db deploy:preview --target=preview --database=pg --dry-run`.
   It lists the checks that both Workers carry `DATABASE_URL`.
5. Run the deploy with `MIGRATION_DATABASE_URL` set to the migration login's direct
   connection. The command refuses a missing `DATABASE_URL`, a host or branch that does
   not match `pg-environments.json`, a pooled address, or identity markers naming another
   environment.

## Workflow switch (not applied yet)

When the owner gives the OK, change only the deploy steps:

- `.github/workflows/ci-fast.yml`, "Deploy the verified Cloudflare stack":
  `pnpm --filter @my-tuums/db deploy:preview --target=preview --database=pg`, and add
  `MIGRATION_DATABASE_URL: ${{ secrets.PREVIEW_MIGRATION_DATABASE_URL }}` to its env.
- `.github/workflows/ci.yml`, "Deploy the verified Cloudflare stack":
  `pnpm --filter @my-tuums/db deploy:preview --target=production --database=pg`, and add
  `MIGRATION_DATABASE_URL: ${{ secrets.PRODUCTION_MIGRATION_DATABASE_URL }}` to its env.

New repository secrets (names only): `PREVIEW_MIGRATION_DATABASE_URL` and
`PRODUCTION_MIGRATION_DATABASE_URL`. Each environment's app login password
lives only in its Workers' `DATABASE_URL` secret (`wrangler secret put`, value
piped and never echoed); `CLOUDFLARE_API_TOKEN`, `VITE_GOOGLE_CLIENT_ID` and the
runtime Worker secrets stay as they are. After production has run on the direct
pool for a while, the old `mytuums-preview-db` and `mytuums-db` Hyperdrive
configurations can be deleted; nothing reads them.

## Rehearse on preview

1. Turn on maintenance mode, and wait for running Workflows to finish.
2. Copy and compare.
3. Deploy the Postgres version, then test login, posts, media, messages, video and jobs.
4. Time it, and practise going back to D1.

### Preview rehearsal, 2026-12-04 (release/0.8.0 at a1ef0ec)

Preview has run on Postgres since then. Steps and wall-clock times:

| Step                                                           | Time | Result                                                                |
| -------------------------------------------------------------- | ---- | --------------------------------------------------------------------- |
| Maintenance on (D1 deploy with `--maintenance=writes-blocked`) | 73 s | both Workers `writes-blocked`; the minute job stopped                 |
| Running Workflows                                              | 14 s | none running, queued or waiting                                       |
| D1 export and local load                                       | 10 s | 57 MB, 45 tables                                                      |
| Copy and compare                                               | 25 s | 39 tables, 43,953 rows; every count, checksum and foreign key matched |
| Postgres deploy, maintenance off                               | 60 s | migrations up to date, grants, markers, jobs, app                     |
| Back to D1 (writes blocked)                                    | 61 s | pages and media read; a like answered the maintenance 503             |
| Forward to Postgres again                                      | 57 s | writes work                                                           |

Writes were blocked for 15 minutes, most of it fixing the copy tool (below); the
steps themselves take about 4 minutes. Checked in the owner's browser: the existing
login carried over; home, notifications, messages, search and games pages; 74
media images, none broken; a Stream video plays; create, like, unlike and delete a
post; no console errors; 290 requests in `wrangler tail` with no 4xx/5xx and no
exception. The minute job ran on Postgres and dispatched a waiting job.

Found and fixed during the rehearsal:

- The copy tool compared table owners with the login's user name, which on
  PlanetScale carries the branch id (`<role>.<branch>`). It now asks the server
  (`current_user`).
- `deploy:preview` needs `GITHUB_TOKEN` to read the checks of a private repository.
- `node:sqlite` checks foreign keys by default; load the export with them off, as
  the `sqlite3` CLI does, and let the copy tool check every link.

Still open before production:

- **Speed.** Measured on the placed preview Worker in Frankfurt against the same
  database: through Hyperdrive, connect about 5 ms then about 18-20 ms per query
  (even inside a transaction); direct TLS to PgBouncer, connect plus first query
  40-55 ms then about 3 ms per query, at about 15 ms more CPU per request (TLS).
  With 3-17 queries per request the direct pool wins: the ranked feed's database
  time went from about 330 ms to about 100 ms. The Hyperdrive binding and its
  per-connection `SET statement_timeout` are removed.
- **A push to `release/**` deploys D1 to preview** until the workflow switch below
  is applied: do not push a release branch while preview should stay on Postgres.
- The preview deploy job waits for the D1 checks only, not the Postgres suites.
- Not tested: sign-up and email, password reset, uploads (image and video),
  sending a message (only reading), push notifications, moderation actions,
  Google sign-in on a fresh session.

## Production (needs a clear OK that day)

1. Take and keep a D1 backup, and check that it restores.
2. Repeat the preview steps.
3. Keep writes blocked until the checks pass, then open the site.
4. Leave D1 untouched for at least 30 days.

## Going back

- **Before writes reopen:** deploy the previous version. Nothing is lost.
- **After writes reopen:** going back to D1 loses everything written since. Fix forward,
  unless the owner accepts that loss.

## Stop if

- Any table does not match.
- The rehearsal takes more than 30 minutes.
- Logins or media fail after the copy.
