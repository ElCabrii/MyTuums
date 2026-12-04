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
3. Give preview its own Hyperdrive connection. Keep caching off, and cap connections below
   the database's limit (25 direct connections in production). Hyperdrive connects as the
   **app** login (direct port 5432, `sslmode=require`), never the migration login: set
   `PREVIEW_APP_DATABASE_URL` / `PRODUCTION_APP_DATABASE_URL` and never store the password.
   Create or update with
   `npx wrangler hyperdrive create mytuums-preview-db --connection-string="$PREVIEW_APP_DATABASE_URL" --caching-disabled --origin-connection-limit=15`
   and, because the existing production `mytuums-db` predates the app login,
   `npx wrangler hyperdrive update e4a770d08e474ca2bccfac26ff05eaaf --connection-string="$PRODUCTION_APP_DATABASE_URL" --caching-disabled --origin-connection-limit=15`.
   Wrangler cannot set caching from the Worker config; these are the only switches. The app
   refuses to run as a superuser or the owner of any public table, sequence or function,
   so the wrong login stops the Worker.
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
2. Create each app login in the PlanetScale console (Settings > Roles > New role, named
   `mytuums_preview_app` / `mytuums_production_app`) with **no** inherited permissions, and
   keep its password there. The migration login is the default `postgres` role. The
   repository never handles a password.
3. Create preview's Hyperdrive configuration with the command in Prepare item 3, and put
   its id in both preview pg configs and `pg-environments.json`. Production already uses
   `e4a770d08e474ca2bccfac26ff05eaaf`.
4. Print the plan without running it:
   `pnpm --filter @my-tuums/db deploy:preview --target=preview --database=pg --dry-run`.
5. Run the deploy with `MIGRATION_DATABASE_URL` set to the migration login's direct
   connection. The command refuses a placeholder Hyperdrive id, a host or branch that does not match
   `pg-environments.json`, a pooled address, or identity markers naming another environment.

## Workflow switch (not applied yet)

When the owner gives the OK, change only the deploy steps:

- `.github/workflows/ci-fast.yml`, "Deploy the verified Cloudflare stack":
  `pnpm --filter @my-tuums/db deploy:preview --target=preview --database=pg`, and add
  `MIGRATION_DATABASE_URL: ${{ secrets.PREVIEW_MIGRATION_DATABASE_URL }}` to its env.
- `.github/workflows/ci.yml`, "Deploy the verified Cloudflare stack":
  `pnpm --filter @my-tuums/db deploy:preview --target=production --database=pg`, and add
  `MIGRATION_DATABASE_URL: ${{ secrets.PRODUCTION_MIGRATION_DATABASE_URL }}` to its env.

New repository secrets (names only): `PREVIEW_MIGRATION_DATABASE_URL` and
`PRODUCTION_MIGRATION_DATABASE_URL`. The app login's password lives only in the
Hyperdrive configuration; `CLOUDFLARE_API_TOKEN`, `VITE_GOOGLE_CLIENT_ID` and the
runtime Worker secrets stay as they are.

## Rehearse on preview

1. Turn on maintenance mode, and wait for running Workflows to finish.
2. Copy and compare.
3. Deploy the Postgres version, then test login, posts, media, messages, video and jobs.
4. Time it, and practise going back to D1.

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
