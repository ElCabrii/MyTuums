# Operations

Production and preview run entirely on Cloudflare. The only environments are
local, preview and production.

## Resource identities

The checked-in Wrangler files are the source of truth (`wrangler.preview.jsonc`,
`wrangler.production.jsonc` per app). Cloudflare account `734f3b84571b1967e6940140a0b7d75f`
(Ops), zone `mytuums.com` `e596b15a6c397986f91c737c156b7100`, Access team
`https://mytuums.cloudflareaccess.com`.

| Resource             | Preview                                                                                                                                                   | Production                                                  |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Public host          | `preview.mytuums.com` (behind Access)                                                                                                                     | `mytuums.com`, branding at `about.mytuums.com`              |
| Workers              | `mytuums-preview-{app,jobs,link-fetcher}`                                                                                                                 | `mytuums-production-{app,jobs,link-fetcher,branding}`       |
| Workflows (jobs)     | `mytuums-preview-{video,maintenance,game-sync}`                                                                                                           | `mytuums-production-{video,maintenance,game-sync}`          |
| D1 (EU)              | `mytuums-preview` `c8ce4268-2a4c-4175-b574-93c1c45aac92`                                                                                                  | `mytuums-production` `e80d3f42-4fe5-41fb-90b7-32de79d25e0b` |
| Runtime R2 (EU)      | `mytuums-preview-media`                                                                                                                                   | `mytuums-production-media`                                  |
| Archive R2 (EU)      | `mytuums-preview-archive`                                                                                                                                 | `mytuums-production-archive`                                |
| Stream namespace     | `mytuums-preview`                                                                                                                                         | `mytuums-production`                                        |
| Access (application) | `32aef62f-57e1-4940-9def-c11c2a58e878`, policy `00c33257-20eb-4937-9869-62e52c7c695b`, audience `ACCESS_AUDIENCE` in `apps/server/wrangler.preview.jsonc` | none: `ACCESS_MODE=public` for the two fixed hosts          |

The archive buckets hold pre-Cloudflare data snapshots (they can contain sessions
and verification capabilities). No Worker binds them and no cleanup job may. Mail
is sent by Cloudflare Email Service from `noreply@mytuums.com`. R2 API calls
outside Wrangler must send `cf-r2-jurisdiction: eu`; a location hint is not enough.
The archive buckets and Access ids are recorded from the retired migration
records, not from code: re-verify them in the dashboard before relying on them.

## Configuration

The hosted environments use explicit Wrangler configurations:

| Environment | App config                              | Jobs config                           | Link fetcher                                  | Branding                                  |
| ----------- | --------------------------------------- | ------------------------------------- | --------------------------------------------- | ----------------------------------------- |
| Preview     | `apps/server/wrangler.preview.jsonc`    | `apps/jobs/wrangler.preview.jsonc`    | `apps/link-fetcher/wrangler.preview.jsonc`    | none                                      |
| Production  | `apps/server/wrangler.production.jsonc` | `apps/jobs/wrangler.production.jsonc` | `apps/link-fetcher/wrangler.production.jsonc` | `apps/branding/wrangler.production.jsonc` |

The unqualified Wrangler files use `mytuums-build-*` names, no public routes,
and local D1/R2 identities. They exist for builds, generated types and local
maintenance. They are not a third hosted environment.

The Postgres versions add `wrangler.<target>.pg.jsonc` beside each hosted D1
config. They keep the same Worker names, routes, buckets, Durable Objects,
services, vars, workflows and crons; only the database connection (D1 → the
`DATABASE_URL` secret), the entry (`apps/server/worker/index-pg.ts`, jobs
`apps/jobs/src/pg.ts`) and region placement change. Placement uses
`placement.region = "aws:eu-central-1"` so the Worker runs near the PlanetScale
database ([placement docs](https://developers.cloudflare.com/workers/configuration/placement)).

The Worker entrypoints validate each hosted origin, database, media bucket,
Stream namespace and Access mode as one tuple. Never mix resource bindings
between environments. Runtime credentials are encrypted Worker secrets; no
credential belongs in Wrangler vars, browser build inputs, source control or
operator output. Each database also carries an `environment_identity` row and
each media bucket an `environment.json` marker; a Worker whose markers name
another environment answers 503 to every request and its jobs do not run.

## Local development

Install dependencies, build generated assets, and validate the local database:

```bash
pnpm install
pnpm build
pnpm db:test:setup
```

`pnpm dev` serves the app at `http://localhost:3001`, the Vite client at
`http://localhost:5173`, and branding at `http://localhost:5174`. It runs the
app and local jobs on Postgres 18 in Docker: the service is defined by
`packages/db/compose.dev.yml`, listens on `127.0.0.1:55434`, keeps its data in
the named volume `mytuums-dev-data`, and uses the `mytuums_development`
database. On the first run the command starts the container, waits for it,
creates the database, applies the Postgres migrations and seeds the game
fixture; later runs keep the data and do not seed again. The native app and jobs
runtime keeps its isolated R2 and Workflow state under the
apps/server/.wrangler/development directory. Development captures email at
`http://localhost:3001/__dev/emails`; it does not deliver externally.

`pnpm dev:db:down` stops the database container and keeps its volume.
`pnpm dev:db:reset` drops and recreates the development database after typing
its name. Both refuse a database ending in `_test` and any non-loopback host.
Until the Postgres move is final, `DEV_DATABASE=d1 pnpm dev` keeps the previous
local D1/R2 stack (`.wrangler/development` D1 database and bucket).

`pnpm jobs:dev` queues one local maintenance run. There is no local Cron.
OAuth, real Stream encoding and IGDB sync require hosted-provider verification.
`pnpm test:e2e` uses a separate disposable native stack and synthetic external
providers, so local development and CI cannot mutate preview or production.

## Cloudflare deployment

Production serves `mytuums.com` and `about.mytuums.com`. Preview serves
`preview.mytuums.com` behind Cloudflare Access. Workers.dev and version preview
URLs remain disabled. Each environment owns separate app/jobs Workers, D1,
private EU R2, Stream namespace, Workflows, Durable Objects, and a private
rich-link Container. Cloudflare Email Service sends application mail.

Hosted deployments normally run from GitHub Actions after an eligible push.
For an operator fallback, use a clean checkout of the target's admitted branch
whose exact commit has successful `Fast checks` and `Integration tests` for
preview, or `Verify`, `E2E tests` and `Docker image builds` for production. Provide the target's
public Vite inputs (`VITE_GOOGLE_CLIENT_ID` and
`VITE_SOCIAL_PROVIDERS=google,discord,twitch`) and run:

```bash
pnpm --filter @my-tuums/db deploy:preview --target=preview
pnpm --filter @my-tuums/db deploy:preview --target=production
```

The command derives the target origin and analytics build flag, builds the
repository, deploys and verifies the link fetcher, applies committed D1
migrations, then deploys jobs and the application. The link fetcher has no
database binding, so it is replaced and proven ready before any schema change.
Production also deploys branding and then requires `/health` to report ok within
a minute. Preview's `/health` sits behind the same Access policy as the
application, so a plain request only reaches the Access login page; check it
through Access before reopening writes. Both hosted jobs Workers keep their
minute Cron schedule so durable video, notification and game-sync recovery
continues after deployment.

For the Postgres deployment, add `--database=pg` and put the migration login's
direct connection in `MIGRATION_DATABASE_URL`. The migration login is
PlanetScale's default `postgres` role, so it owns every table. Each target's
host, PlanetScale branch id (the part after the dot in a login's user name,
for example `postgres.<branch id>`) and app role are recorded in
`packages/db/pg-environments.json`; a host or branch that does not match, a
pooled address or a database/bucket marker naming another environment refuses
before anything is deployed. The deploy also lists both Workers' secret names
with `wrangler secret list` and refuses unless each carries `DATABASE_URL`,
naming the Worker. `--dry-run` prints the checks without running them:

```bash
MIGRATION_DATABASE_URL=... pnpm --filter @my-tuums/db deploy:preview --target=preview --database=pg
MIGRATION_DATABASE_URL=... pnpm --filter @my-tuums/db deploy:preview --target=production --database=pg
pnpm --filter @my-tuums/db deploy:preview --target=preview --database=pg --dry-run
```

The owner creates the app login in the PlanetScale console under Settings >
Roles > New role, with **no** inherited permissions: `pg_read_all_data` or
`pg_write_all_data` would bypass the grants and let the app write the identity
marker and the migration history. PlanetScale generates the login's name — a
managed login looks like `pscale_api_<id>` (preview is
`pscale_api_ebowcjhh0opt`; production is `mytuums_production_app`) — so read it
back and record it as `appRole` in `packages/db/pg-environments.json`; never
assume a name such as `mytuums_preview_app`. `pnpm db:grant:pg` grants exactly
what the app needs. No password is handled by the repository.

GitHub Actions runs that same command after the target's required checks
pass for the exact pushed commit. `main` targets production and
`release/**` targets preview. Deployments for each environment are serialized,
and an in-progress push deployment is never cancelled halfway through. The
repository Actions configuration requires a `CLOUDFLARE_API_TOKEN` secret with
access to deploy the account's Workers, Container, Workflows, routes and D1
migrations, plus a public `VITE_GOOGLE_CLIENT_ID` repository variable. Runtime
application secrets remain on their Workers in Cloudflare.

Workers connect directly to PlanetScale's PgBouncer pool on port 6432 with TLS;
Hyperdrive is not used. Measured from the placed preview Worker in Frankfurt
against the same database, the Hyperdrive binding answered a connect in about
5 ms then about 18-20 ms per query, even inside a transaction. A direct TLS
connection to PgBouncer took 40-55 ms for connect plus the first query, then
about 3 ms per query, for about 15 ms more CPU per request (TLS). Requests run
3-17 queries (the ranked feed runs 17), so its database time fell from about
330 ms to about 100 ms. Every connection used to send a `SET statement_timeout`
too; that round trip is gone because a transaction pool cannot safely hold a
session setting.

The app and jobs Workers read one secret, `DATABASE_URL`: the app login's
PgBouncer URL, never the migration login. Set it on both Workers, piping the
value so it is never echoed or stored in the repository (`PREVIEW_APP_DATABASE_URL`
stands in for the real value):

```bash
printf '%s' "$PREVIEW_APP_DATABASE_URL" | pnpm --filter @my-tuums/server exec wrangler secret put DATABASE_URL --config wrangler.preview.pg.jsonc
printf '%s' "$PREVIEW_APP_DATABASE_URL" | pnpm --filter @my-tuums/jobs exec wrangler secret put DATABASE_URL --config wrangler.preview.pg.jsonc
```

Use the production configs for production. The deployed URL must use
`sslmode=require` or `sslmode=verify-full` and the pooled port 6432; the Worker
refuses a missing or non-postgres URL, and a hosted URL without TLS or on the
direct port 5432. Loopback URLs are accepted for dev, e2e and the native
harness.

PgBouncer must stay in transaction pooling. Never use session state: no `SET`
outside a transaction, no session advisory locks (use `pg_advisory_xact_lock`)
and no `LISTEN`. The server-side backstop is the branch's PgBouncer, because
PlanetScale's migration login may not `ALTER ROLE` a managed login. Set it once
per branch (it applies only to pooled connections, so migrations and the copy
on port 5432 are not cut off):

```bash
pscale branch resize mytuums <branch> --parameters pgbouncer.query_timeout=30 \
  --parameters pgbouncer.idle_transaction_timeout=30 --wait
```

Both branches (`preview`, `main`) have it since 2026-12-05. The client keeps its
own query timer (10 s app, 30 s jobs).

After production runs on the direct pool, the two old Hyperdrive configurations
(`mytuums-preview-db` and `mytuums-db`) can be deleted with
`wrangler hyperdrive delete` or from the Cloudflare dashboard. Nothing reads
them any more.

Releases apply incremental committed migrations only; see
[Migrations](#migrations).

## Build-time and runtime configuration

Vite embeds public `VITE_*` values into the browser bundle. The typed contract
in `apps/web/src/vite-env.d.ts` is checked against this list:

<!-- docs:check=vite-build-inputs -->

- `VITE_SOCIAL_PROVIDERS`
- `VITE_GOOGLE_CLIENT_ID`
- `VITE_GOOGLE_ANALYTICS`
- `VITE_WEB_ORIGIN`

`VITE_SOCIAL_PROVIDERS` must agree with the credentials configured on the app
Worker. `VITE_GOOGLE_CLIENT_ID` is Google's public client identifier for One
Tap. `VITE_WEB_ORIGIN` controls metadata and copied links and is derived by the
deployment command. `VITE_GOOGLE_ANALYTICS` is also derived from the target
Worker's `GOOGLE_ANALYTICS` setting; `enabled` exposes the consent UI and
connects it to the same-origin Zaraz runtime. The public GA4 measurement ID
lives in Cloudflare's zone-level Zaraz tool configuration instead of the browser
bundle.

The `mytuums.com` Zaraz configuration uses automatic script injection, disables
automatic history tracking, and fires one GA4 page-view action only for the
custom `MyTuumsPageview` event. It has no automatic page-load trigger or
Cloudflare consent-purpose gate; the app's six-month consent decision is the
single gate. The app strips query strings before it emits the event, and its
consent controller is the only code allowed to emit `MyTuumsPageview`.

Runtime secrets include authentication, OAuth, Stream, IGDB, appeal-signing
credentials and the Postgres `DATABASE_URL`. The app and jobs Workers share the
same independently generated `APPEAL_TOKEN_SECRET`; `BETTER_AUTH_SECRET` stays
app-only. Both Workers also read `DATABASE_URL`, the environment's app-login
PgBouncer URL; it is a secret, never a Wrangler var. Changing a runtime
secret cannot alter values already baked into the browser bundle.

## Worker artifacts

`pnpm build` builds both frontends and runs Wrangler deployment dry runs for the
application, branding, jobs and link-fetcher Workers. It does not deploy. The
link-fetcher dry run builds its Container image, so Docker must be running.
Configuration changes require regenerated Worker bindings:

```bash
pnpm --filter @my-tuums/server types
pnpm --filter @my-tuums/jobs types
pnpm --filter @my-tuums/branding types
pnpm --filter @my-tuums/link-fetcher types
```

Native artifact tests execute the built application, branding assets and real
Workflow classes in workerd. External Access, mail, Stream, IGDB and rich-link
networking use local fixtures in tests; hosted smoke checks cover provider
integration after deployment.

## Migrations

Schema changes use generated and committed D1 migrations:

```bash
pnpm db:generate
pnpm --filter @my-tuums/db db:check
pnpm db:test:setup
```

Apply migrations locally by default, or select one hosted environment
explicitly:

```bash
pnpm db:migrate
pnpm db:migrate --remote --environment=preview
pnpm db:migrate --remote --environment=production
```

The maintenance adapter refuses `--remote` for local and refuses preview or
production without `--remote`. It validates the exact app/D1/R2 tuple before
opening bindings and never loads `.env`. Migrations use Drizzle's committed
ledger and run before deployment, never at Worker startup.

Postgres maintenance uses the migration login's direct address in
`MIGRATION_DATABASE_URL` (never printed). Apply the committed Postgres
migrations, then grant the app login and record the environment marker:

```bash
MIGRATION_DATABASE_URL=... pnpm db:migrate:pg --environment=preview
MIGRATION_DATABASE_URL=... pnpm db:grant:pg --app-role=pscale_api_ebowcjhh0opt --environment=preview
MIGRATION_DATABASE_URL=... pnpm db:grant:pg --app-role=mytuums_production_app --environment=production
```

`pnpm db:grant:pg` refuses a pooled address, asks the operator to type the
database host, and is idempotent; rerunning it changes nothing. A later
migration's tables are covered by the default privileges it records.

Every destructive Postgres tool now also takes
`--environment=preview|production` (or `development|test` for a loopback
database). It checks both the host and the branch id after the dot in the login
against `packages/db/pg-environments.json`, so preview and production — which
share a host — cannot be confused. The typed confirmation is
`<environment> <branch id>` (for example `preview 5cvdpl88im3b`), never a
password. This covers `db:migrate:pg`, `db:grant:pg`, `db:copy:pg`,
`db:promote:pg`, `db:grant:founder:pg`, `prune:notifications:pg` and the
`reconcile:media`/game pg tools.

Every database change must also work with the previous application version:
add tables, columns, indexes and triggers first and remove them in a later
release, so a mixed rollout during the deploy keeps both versions working. If a
deploy fails after migrations were applied, fix the cause and rerun the
deployment; never undo a schema change by hand. D1 applies all waiting migrations
together or none. A failed run reports only a SQLite error code, never the file or
SQL.

`packages/db/drizzle/` is frozen PostgreSQL history; nothing reads or applies it.

## Observability

Hosted app, branding and jobs configurations enable observability and upload
source maps; the link fetcher enables observability without source maps. The app,
branding and link-fetcher Workers redact query strings because authentication and
appeal URLs can contain capabilities. Automatic invocation logs remain disabled on
the public HTTP Workers; application failures emit content-free events with
request IDs. Unexpected oRPC procedure failures add one `api_failed` event with
the matched procedure path and the error class name; messages, SQL and caller
values stay out.

`/live` answers process liveness without touching D1; `/health` checks the
environment's D1 connection. Production serves both publicly; preview serves both
behind the same Access policy as the application. Use Cloudflare Workers logs,
Workflow instance state, D1 metrics, R2 metrics and Stream status for hosted
diagnosis.

## CI checks

GitHub Actions runs `Fast checks` (`pnpm verify:fast`) on `release/**` pushes
and PRs targeting branches other than `main`. It keeps build, lint, types,
formatting, docs, migration metadata and the API/auth/db/link-fetcher unit suites, the server pure project
plus web's Node tests. Its five-minute timeout includes setup; runner queue time
and the subsequent preview deployment are outside that budget. A timeout fails
the check rather than accepting an incomplete suite.

The same workflow runs `Integration tests` (`pnpm db:test:setup` then
`pnpm test:integration`) on the same events, with a 45-minute timeout. It is a required preview check alongside `Fast checks`.
There is one self-hosted runner that executes one job at a time, so the two
branch jobs queue behind each other; PR updates still cancel the PR's older run,
and push runs are never cancelled mid-deployment.

PRs targeting `main` and pushes to `main` run all three release checks:
`Verify` (`pnpm verify`), native browser E2E, and the private Container image build.
DOM, native Worker/Workflow and D1 integration tests stay in that full suite;
the D1 integration suite is also the branch workflow's `Integration tests` job.
All tests use local or disposable D1/R2
resources and synthetic provider transports. Only the branch-gated deployment
jobs receive the Cloudflare token after those checks pass; verification jobs do
not receive deployment credentials.

Before deployment, the command confirms `Fast checks` and `Integration tests`
for preview, or all three release checks for production, passed on the exact
clean commit. If newer required checks for that commit are queued or
running, it waits up to thirty minutes before any build, migration or deployment.
Failed or cancelled checks still stop deployment. Eligible pushes to `main` deploy production;
eligible pushes to `release/**` deploy preview. Other branches do not deploy.

## Maintenance

All operator commands default to the persistent local resource pair. Hosted
work always names the environment and includes `--remote`:

```bash
pnpm db:promote <username> <moderator|staff|admin>
pnpm db:grant:founder <username>
pnpm games:seed
pnpm games:sync
pnpm games:add 55220
pnpm --filter @my-tuums/api reconcile:media
pnpm --filter @my-tuums/api prune:notifications --retention-days=90

pnpm games:sync --remote --environment=preview
pnpm games:sync --remote --environment=production
pnpm games:add 55220 --remote --environment=production
pnpm --filter @my-tuums/api reconcile:media --remote --environment=preview
pnpm --filter @my-tuums/api prune:notifications --retention-days=90 --apply --remote --environment=production
```

`games:sync` records an intent; the selected jobs Worker's scheduled recovery
dispatches it. `games:add <igdb-id>` publishes one game immediately through the
same fenced publisher (it hydrates from IGDB, so `IGDB_CLIENT_ID` and
`IGDB_CLIENT_SECRET` must be set in the environment — the command falls back to
exactly those two keys of the root `.env`, and never loads anything else from
that file), and the added game then becomes a known id the daily sync keeps
refreshing.

After publication, daily and manual game syncs translate descriptions into French
using the jobs Worker's `AI` binding and
[Workers AI's m2m100 model](https://developers.cloudflare.com/workers-ai/models/m2m100-1.2b/).
Apply the translation-table migration before deploying the app and jobs Workers.
Preview and production set `GAME_TRANSLATION_ENABLED=true`; the local build sets
it to `false` and disables remote AI access. No extra API key is needed. Hosted
inference consumes the account's Workers AI allowance/billing; synthetic tests
make no provider calls.

The first run backfills at most 6,250 descriptions in 25-row steps; larger
backlogs continue on subsequent syncs. Later runs translate only missing or
changed summaries. Workflow output includes `translations.translated`, `failed`
and `hasMore`; failed descriptions retry on the next sync (or another
`pnpm games:sync` in the selected environment). Catalog publication succeeds
independently of item translation failures. French pages fall back to English
until a translation matches the current source. Setting the jobs variable to
`false` stops new inference while retaining stored translations. Review hosted
samples when changing the model or sentence segmentation.

Descriptions are translated sentence by sentence, splitting long sentences at word
boundaries into at most 300-character requests, because the model can skip sentences
or silently cut off longer translations. All chunks
must succeed within the description's 30-second deadline before anything is saved;
paragraph breaks are retained.

`reconcile:media` always binds the selected database and its
matching private bucket. Notification pruning is a dry run unless `--apply` is
present. Promotion remains bootstrap-only after the first admin exists, and
founder grants enforce the three-holder cap atomically.

Retain exports and recovery artifacts outside the repository because they can
contain sessions and verification capabilities. D1 recovery does not restore
R2 objects, Stream videos, Workflow history or Durable Object state; coordinate
those systems before allowing writes to a restored database.

### Write maintenance mode

`MAINTENANCE_MODE` is `off` in every Wrangler configuration. Set it to
`writes-blocked` on both the app and jobs Workers before copying a database:
pages, public reads, `/live`, `/health` and media reads keep working, while
RPC mutations, auth POSTs, uploads, media writes and push subscriptions answer
503, and the jobs Cron writes nothing. Workflows that are already running are
not cancelled; wait for them to finish.

It is a Worker variable passed on every deploy, not a secret: the deploy
command always writes it to both Workers, so a deploy during the copy cannot
reopen writes by falling back to the committed default (`off`), and a secret
cannot silently keep the site read-only afterwards.

```bash
# On, for the copy (the D1 app that is live during the copy, or the Postgres one).
pnpm --filter @my-tuums/db deploy:preview --target=preview --maintenance=writes-blocked
pnpm --filter @my-tuums/db deploy:preview --target=preview --database=pg --maintenance=writes-blocked

# Off, when the copy and its checks pass (the default).
pnpm --filter @my-tuums/db deploy:preview --target=preview --database=pg
```

Use `--target=production` for production.

## Browser push delivery

Browser notifications use the existing minute maintenance Workflow and session-bound
D1 subscriptions. Configure the environment's VAPID secrets before enabling the
feature; see [browser notification operations](browser-notifications.md#configuration-and-rollout)
for generation, rollout order, retries and hosted-device verification.
