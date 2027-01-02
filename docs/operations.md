# Operations

Production and preview run on Cloudflare Workers with PlanetScale Postgres as
the database. The only environments are local, preview and production.

## Resource identities

The checked-in Wrangler files are the source of truth (`wrangler.preview.jsonc`,
`wrangler.production.jsonc` per app). Cloudflare account `734f3b84571b1967e6940140a0b7d75f`
(Ops), zone `mytuums.com` `e596b15a6c397986f91c737c156b7100`, Access team
`https://mytuums.cloudflareaccess.com`.

| Resource             | Preview                                                                                                                                                                                                                                 | Production                                            |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Public host          | `preview.mytuums.com` (behind Access)                                                                                                                                                                                                   | `mytuums.com`, branding at `about.mytuums.com`        |
| Workers              | `mytuums-preview-{app,jobs,link-fetcher}`                                                                                                                                                                                               | `mytuums-production-{app,jobs,link-fetcher,branding}` |
| Workflows (jobs)     | `mytuums-preview-{video,maintenance,game-sync}`                                                                                                                                                                                         | `mytuums-production-{video,maintenance,game-sync}`    |
| PlanetScale Postgres | branch `5cvdpl88im3b` on `aws-eu-central-1-2.pg.psdb.cloud`                                                                                                                                                                             | branch `eab22b4uq5d1` on the same host                |
| Runtime R2 (EU)      | `mytuums-preview-media`                                                                                                                                                                                                                 | `mytuums-production-media`                            |
| Stream namespace     | `mytuums-preview`                                                                                                                                                                                                                       | `mytuums-production`                                  |
| Access (application) | `32aef62f-57e1-4940-9def-c11c2a58e878`; policies `00c33257-20eb-4937-9869-62e52c7c695b` (Allow, by email) and `6a29dc94-ac4e-4872-932f-b6608ac9a933` (Service Auth); audience `ACCESS_AUDIENCE` in `apps/server/wrangler.preview.jsonc` | none: `ACCESS_MODE=public` for the two fixed hosts    |

Preview also admits an Access service token, `mytuums-preview-agents`
(`e4bb2371-4335-4b6c-9d12-ac137fe65ff3`, expires 2027-12-21), through the
Service Auth policy, so tests and agents can reach preview without a browser
login. Its client id and secret live only in the operator's untracked root
`.env` as `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`; send them as the
`CF-Access-Client-Id` and `CF-Access-Client-Secret` headers to
`preview.mytuums.com` and to no other host. The Worker verifies the resulting
Access JWT exactly as it does a person's. Revoke the token in Zero Trust if the
file leaks. The same file holds a throwaway preview account
(`PREVIEW_TEST_EMAIL`, `PREVIEW_TEST_USER`, `PREVIEW_TEST_PASSWORD`) for
signed-in checks; it exists on preview only.

CI has its own service token, `mytuums-preview-ci`, admitted by the Service Auth
policy `Preview CI (service token)` on the `MyTuums Preview` application. Its pair
is stored only as the repository's GitHub Actions secrets `CF_ACCESS_CLIENT_ID` and
`CF_ACCESS_CLIENT_SECRET`, which only the preview deploy step of `ci-fast.yml`
reads. Either token can be revoked without the other.

The operator's `.env` is not copied between machines. Its values live in the
Bitwarden Secrets Manager project `MyTuums` (`11a0b9b8-9cb2-438d-b8f9-b527012af7d5`,
EU server), and each machine has its own machine account and access token, so a
lost machine is revoked alone. Fetch or refresh the file from the repository
root with the `bws` CLI:

```bash
BWS_ACCESS_TOKEN=$(cat ~/.config/bws/token) \
  bws secret list 11a0b9b8-9cb2-438d-b8f9-b527012af7d5 --output env > .env && chmod 600 .env
```

To change a value, edit it in Bitwarden and fetch again on each machine. The
project holds development and preview values only: the `mytuums.dev` OAuth
pairs (Google, Discord, Twitch; their only redirects are `localhost`), the IGDB
pair for `pnpm games:add`, and the preview token and account above. No
production credential belongs in it.

Mail is sent by Cloudflare Email Service from `noreply@mytuums.com`. R2 API calls
outside Wrangler must send `cf-r2-jurisdiction: eu`; a location hint is not enough.
The Access ids are recorded from the retired migration
records, not from code: re-verify them in the dashboard before relying on them.

**History.** Preview and production ran on D1 until 2026-12-06. Both D1 databases (`mytuums-preview` and `mytuums-production`) were deleted on 2026-12-18 after their exports were verified. The production export was byte-identical to the 2026-12-06 export (44 tables, 67,794 rows). The exports themselves were deleted on 2026-12-20 (owner decision), so no D1 copy remains.

## Configuration

The hosted environments use explicit Wrangler configurations:

| Environment | App config                              | Jobs config                           | Link fetcher                                  | Branding                                  |
| ----------- | --------------------------------------- | ------------------------------------- | --------------------------------------------- | ----------------------------------------- |
| Preview     | `apps/server/wrangler.preview.jsonc`    | `apps/jobs/wrangler.preview.jsonc`    | `apps/link-fetcher/wrangler.preview.jsonc`    | none                                      |
| Production  | `apps/server/wrangler.production.jsonc` | `apps/jobs/wrangler.production.jsonc` | `apps/link-fetcher/wrangler.production.jsonc` | `apps/branding/wrangler.production.jsonc` |

The unqualified Wrangler files use `mytuums-build-*` names, no public routes,
and local R2 identities. They exist for builds, generated types and local
maintenance. They are not a third hosted environment.

The hosted `wrangler.<target>.jsonc` configs are the Postgres ones: the Workers
read the database from the `DATABASE_URL` secret (`apps/server/worker/index.ts`,
jobs `apps/jobs/src/index.ts` are the entries). Both Workers set
`placement.region = "aws:eu-central-1"`, but it only moves the app Worker: its
`fetch()` handler runs near the PlanetScale database. Cloudflare never places Cron
handlers or Workflows and ignores a Worker without `fetch()`, so the jobs Worker may
run far from the database
([limits](https://developers.cloudflare.com/workers/configuration/placement/#review-limitations)).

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

`pnpm jobs:dev` queues one local maintenance run. There is no local Cron.
OAuth, real Stream encoding and IGDB sync require hosted-provider verification.
`pnpm test:e2e` uses a separate disposable native stack and synthetic external
providers, so local development and CI cannot mutate preview or production.

## Cloudflare deployment

Production serves `mytuums.com` and `about.mytuums.com`. Preview serves
`preview.mytuums.com` behind Cloudflare Access. Workers.dev and version preview
URLs remain disabled. Each environment owns separate app/jobs Workers, PlanetScale
branch, private EU R2, Stream namespace, Workflows, Durable Objects, and a private
rich-link Container. Cloudflare Email Service sends application mail.

Hosted deployments normally run from GitHub Actions after an eligible push.
For an operator fallback, use a clean checkout of the target's admitted branch
whose exact commit has successful `Fast checks` and `Postgres suites` for
preview, or `Verify`, `E2E tests`, `Docker image builds` and `Postgres suites`
for production, or has them skipped with a [reuse proof](#reused-results) (which
needs `GITHUB_TOKEN`). Provide the target's
public Vite inputs (`VITE_GOOGLE_CLIENT_ID` and
`VITE_SOCIAL_PROVIDERS=google,discord,twitch`) and run:

```bash
pnpm --filter @my-tuums/db deploy:preview --target=preview
pnpm --filter @my-tuums/db deploy:preview --target=production
```

Both targets deploy on Postgres; the command refuses a `--database` flag. It
deploys only the commit the branch is at on GitHub, so re-running an old workflow
run cannot replace a newer release; `--allow-rollback` deploys an older one on
purpose, and CI never passes it. The checkout must be clean and at that commit,
and is read again before every step.

The command derives the target origin and analytics build flag, builds the
repository, deploys and verifies the link fetcher, applies the committed
Postgres migrations, then deploys jobs and the application. The link fetcher has no
database binding, so it is replaced and proven ready before any schema change.
A migration that waits 10 seconds for a table another query is using gives up and
rolls back, because every later query on that table waits behind it: run the
deploy again. Production also deploys branding and then requires `/health` to
report ok, and to name the release just deployed, within a minute. Preview's
`/health` sits behind the same Access policy as the application. With
`CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` in the environment the
command checks it the same way; `ci-fast.yml` passes them, so a preview deploy in CI
fails if `/health` does not name the new release, or if the token has expired or
been revoked. The Workers are already replaced by then. Without both variables, as
in a manual deploy that does not set them, the command prints `NOT VERIFIED`: check
`/health` through Access before reopening writes. Both hosted jobs Workers keep their
minute Cron schedule so durable video, notification and game-sync recovery
continues after deployment.

For a deployment, put the migration login's direct connection in
`MIGRATION_DATABASE_URL`. The migration login is
PlanetScale's default `postgres` role, so it owns every table. Each target's
host, PlanetScale branch id (the part after the dot in a login's user name,
for example `postgres.<branch id>`) and app role are recorded in
`packages/db/pg-environments.json`; a host or branch that does not match, a
pooled address or a database/bucket marker naming another environment refuses
before anything is deployed. So does a migration that Drizzle would skip on that
database (see [Migrations](#migrations)). The deploy also lists both Workers'
secret names with `wrangler secret list` and refuses unless each carries
`DATABASE_URL`, naming the Worker. Before any of those, a deploy without `--maintenance`
reads both Workers' live `MAINTENANCE_MODE` and stops if writes are frozen (see
[Write maintenance mode](#write-maintenance-mode)). `--dry-run` prints the checks
without running them:

```bash
MIGRATION_DATABASE_URL=... pnpm --filter @my-tuums/db deploy:preview --target=preview
MIGRATION_DATABASE_URL=... pnpm --filter @my-tuums/db deploy:preview --target=production
pnpm --filter @my-tuums/db deploy:preview --target=preview --dry-run
```

The owner creates the app login in the PlanetScale console under Settings >
Roles > New role, with **no** inherited permissions: `pg_read_all_data` or
`pg_write_all_data` would bypass the grants and let the app write the identity
marker and the migration history. PlanetScale generates the login's name — a
managed login looks like `pscale_api_<id>` (preview is
`pscale_api_ebowcjhh0opt`; production is `mytuums_production_app`) — so read it
back and record it as `appRole` in `packages/db/pg-environments.json`; never
assume a name such as `mytuums_preview_app`. `pnpm db:grant` grants exactly
what the app needs, including an explicit `CONNECT`, and stops if the login
could not connect without `PUBLIC`'s. No password is handled by the repository.

GitHub Actions runs that same command after the target's required checks
pass for the exact pushed commit, or for a pull request with the same files
([reused results](#reused-results)). `main` targets production and
`release/**` targets preview. Deployments for each environment are serialized,
and an in-progress push deployment is never cancelled halfway through. The
repository Actions configuration requires a `CLOUDFLARE_API_TOKEN` secret with
access to deploy the account's Workers, Container, Workflows and routes, plus
a public `VITE_GOOGLE_CLIENT_ID` repository variable. Runtime
application secrets remain on their Workers in Cloudflare.

Workers connect directly to PlanetScale's PgBouncer pool on port 6432 with TLS.
Hyperdrive is not used: measured from the placed preview Worker, the direct
pooled connection answered each query in about 3 ms where the Hyperdrive binding
took 18-20 ms (full numbers in [postgres-design](postgres-design.md#connections)).
Because pg-cloudflare's socket has no `cork`, `packages/db/src/socket-cork.ts`
adds it, joining each query's protocol messages into one write. It also makes a
socket that is given up report its end at once: pg-cloudflare's does so only once
TCP and TLS are up, so a connection the server never answered used to outlive its
timeout.

The app and jobs Workers read one secret, `DATABASE_URL`: the app login's
PgBouncer URL, never the migration login. Set it on both Workers, piping the
value so it is never echoed or stored in the repository (`PREVIEW_APP_DATABASE_URL`
stands in for the real value):

```bash
printf '%s' "$PREVIEW_APP_DATABASE_URL" | pnpm --filter @my-tuums/server exec wrangler secret put DATABASE_URL --config wrangler.preview.jsonc
printf '%s' "$PREVIEW_APP_DATABASE_URL" | pnpm --filter @my-tuums/jobs exec wrangler secret put DATABASE_URL --config wrangler.preview.jsonc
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

Postgres's JIT compiler must be off on both branches too. When on, it
compiles every query whose estimated cost passes 100,000, which takes most of the time
of a short one ([measured](postgres-design.md#patterns)). `pgconf.jit` is already `off`
on both (`preview`, `main`), read on the PlanetScale dashboard on 2026-12-25. For a new
branch, look at the live value first; the change needs no restart:

```bash
pscale branch parameters list mytuums <branch> --namespace pgconf --internal=false
pscale branch resize mytuums <branch> --parameters pgconf.jit=off --wait
```

The CLI refuses a parameter that the list does not show; `show jit;` then reads the
value, and `alter database <name> set jit = off`, run as the database's owner, sets it
for new connections.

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
- `VITE_APP_RELEASE`
- `VITE_MONITORING_ENABLED`

`VITE_SOCIAL_PROVIDERS` must agree with the credentials configured on the app
Worker. `VITE_GOOGLE_CLIENT_ID` is Google's public client identifier for One
Tap. `VITE_WEB_ORIGIN` controls metadata and copied links and is derived by the
deployment command. `VITE_GOOGLE_ANALYTICS` is also derived from the target
Worker's `GOOGLE_ANALYTICS` setting; `enabled` exposes the consent UI and
connects it to the same-origin Zaraz runtime. The public GA4 measurement ID
lives in Cloudflare's zone-level Zaraz tool configuration instead of the browser
bundle. `VITE_APP_RELEASE` names the build in browser error reports; the deployment
command sets it to `<version>+<short commit>`, such as `0.10.7+f273c208`.
`VITE_MONITORING_ENABLED` is unset in hosted builds, which send reports: `false`
stops them, and `true` also sends them from the Vite dev server.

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

### Raising native client minimums

The app Worker's `MIN_CLIENT_IOS`, `MIN_CLIENT_ANDROID` and
`MIN_CLIENT_DESKTOP` vars are non-secret plain `MAJOR.MINOR.PATCH` versions
with at most nine digits per numeric component. A client may include SemVer
prerelease and build identifiers in its at-most-64-character header: build
metadata is ignored, and an equal-core prerelease is below the release minimum.
Empty or unset disables that platform's 426; a malformed header still gets 400. To raise a minimum, first ensure
the replacement app is available to users, then change the relevant variable in
the target environment's `apps/server/wrangler.*.jsonc` and deploy through the
normal release workflow. Requests with lower versions get 426 and the minimum;
the web, auth, health and media are not gated. An invalid configured version
prevents Worker startup. Roll back by restoring the prior value and redeploying.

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

Schema changes use generated and committed Postgres migrations:

```bash
pnpm db:generate
pnpm --filter @my-tuums/db db:check
pnpm db:test:setup
```

Drizzle silently skips a migration dated (`when` in `packages/db/drizzle-pg/meta/_journal.json`) before the
last applied one, and one that was changed after it ran. `pnpm db:migrate` and the
deploy refuse both and name the migration. When two branches each add a migration,
the second to merge regenerates its own;
`packages/db/scripts/migration-journal.test.ts` fails otherwise.

Keep a refused migration that another environment already ran, and repair the
database that refuses it. As the migration login, in one transaction, run the SQL
that it missed and correct the migration's row in `drizzle.__drizzle_migrations`:
`hash` is the file's `sha256sum`, `created_at` its `when`. A local development
database only needs `pnpm dev:db:reset`.

Migrations use Drizzle's committed ledger and run before deployment, never at
Worker startup. Locally, point `DATABASE_URL` at the loopback development
database; hosted environments use the migration login's direct address in
`MIGRATION_DATABASE_URL` (never printed). Apply the committed Postgres
migrations, then grant the app login and record the environment marker:

```bash
MIGRATION_DATABASE_URL=... pnpm db:migrate --environment=preview
MIGRATION_DATABASE_URL=... pnpm db:grant --app-role=pscale_api_ebowcjhh0opt --environment=preview
MIGRATION_DATABASE_URL=... pnpm db:grant --app-role=mytuums_production_app --environment=production
```

After a major Postgres upgrade, run all of these as the migration login:

```sql
reindex index concurrently public.post_search_idx;
reindex index concurrently public.user_name_search_idx;
reindex index concurrently public.user_username_search_idx;
analyze public.post;
analyze public."user";
```

The indexes on post text and names store text folded by Postgres's accent rules and Unicode tables;
the one on handles holds plain ASCII and is rebuilt only to keep one rule for all three. The upgrade
does not carry over the contents of `post_search_stats` and `user_name_search_stats`. Until the
`analyze`, a post search for a common word reads every match (3 → 78 ms with 100,000 posts). A search
of people always reads every match, so it loses only the estimate.

`pnpm db:grant` refuses a pooled address, asks the operator to type the
database host, and is idempotent; rerunning it changes nothing. A later
migration's tables are covered by the default privileges it records.

Every destructive Postgres tool now also takes
`--environment=preview|production` (or `development|test` for a loopback
database). It checks both the host and the branch id after the dot in the login
against `packages/db/pg-environments.json`, so preview and production — which
share a host — cannot be confused. The database must be `postgres`: the preview
branch also holds MyTuums-Gaming's `mytuums_gaming`. The typed confirmation is
`<environment> <branch id>` (for example `preview 5cvdpl88im3b`), never a
password. This covers `db:migrate`, `db:grant`,
`db:promote`, `db:grant:founder`, `prune:notifications` and the
`reconcile:media`/game pg tools.

Every database change must also work with the previous application version:
add tables, columns, indexes and triggers first and remove them in a later
release, so a mixed rollout during the deploy keeps both versions working. If a
deploy fails after migrations were applied, fix the cause and rerun the
deployment; never undo a schema change by hand. One that stops after a Worker
was replaced names, in its error, those that are already live.

## Backups and exports

The privacy policy promises that residual copies of erased data leave backups
"within a maximum of 90 days" after the erasure (docs/product.md, "Account
deletion"). Two rules keep that true:

- **Automatic PlanetScale backups.** Verified on 2026-12-20 with
  `pscale backup list mytuums <branch> --org gabriel-debure` for both branches
  (`main` = production `eab22b4uq5d1`, `preview` `5cvdpl88im3b`): one backup
  every 12 hours (02:45 and 14:45 UTC), unprotected, each expiring about two days
  after it is taken, so four are kept at a time. Nothing in the repository sets
  or changes that schedule; if a branch's backup schedule is ever edited, confirm
  with the same command that no automatic backup outlives 90 days.
- **Anything else is removed within 90 days of its creation.** That covers a
  custom or manual PlanetScale backup, any backup marked protected (protection
  stops the expiry, so it needs its own calendar entry), and any export, dump
  or snapshot outside the database: files on an operator's machine, an
  R2 bucket of snapshots and the like. Do not create one without a removal date.
  `pscale backup --help` lists the commands that remove a backup; an expired
  automatic backup needs no action.

Removed on the owner's decision of 2026-12-20: the retired D1 exports in
`~/mytuums-backups` on the operator's machine were deleted that day, and the
two archive R2 buckets of pre-Cloudflare snapshots (`mytuums-preview-archive`
and `mytuums-production-archive`) were emptied and then deleted on 2026-12-21.
No exception to the 90-day rule remains.

## Observability

**Source of truth:** the `observability` block of each `apps/*/wrangler.*.jsonc`,
`packages/observability`, `packages/db/src/deploy-configs.test.ts`

Monitoring uses Cloudflare only. Every hosted Worker (app, jobs, link fetcher,
branding) turns on the products below and uploads source maps.

| Product         | What it holds                                                         | Sampling |
| --------------- | --------------------------------------------------------------------- | -------- |
| Workers Logs    | our structured events; automatic invocation logs stay off             | 100%     |
| Workers Issues  | uncaught exceptions, failed invocations, 5xx answers and `error` logs | all      |
| Containers Logs | the link-fetcher Container's own output, through its Worker's setting | 100%     |

**Workers Traces is off on purpose** (`traces.enabled: false`), because its spans hold
personal data; [security](security.md#configuration-and-secrets) says which. The test
named above refuses a hosted config that turns it on. Do not turn it on without a
privacy review.

[Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) are
kept for seven days. Since 2026-12-01 they share one account allowance with Containers
Logs and are billed beyond it
([pricing](https://developers.cloudflare.com/observability/pricing/)).

Query strings are redacted because authentication and appeal URLs can contain
capabilities. Events carry fixed names, codes and a request ID, never messages, SQL
or caller values; the rules are in
[security](security.md#configuration-and-secrets). API failures answered with a 5xx
add one `api_failed` event with the status, the matched route template and the error
class name. Postgres is covered by `db_query_failed` and `db_slow_query` (500 ms and
over). A deadlock or serialization failure (`40P01`, `40001`) logs at `warn`, because
its transaction is retried.

### Browser errors

The web app posts unexpected failures to its own `POST /monitoring`, with no SDK.
Each one becomes a `client_error_reported` event with `service` `web`, its `area`,
`action`, `errorClass`, `route` and `release`. The endpoint takes only
`application/json` and refuses a post from another site, but a script outside a browser
can still post there, so read a report as a claim, not as proof. Dropped connections
and chunks a newer deploy removed arrive as `warn`.

**Cloudflare Web Analytics (RUM)** measures page speed. It is a dashboard setting of
the zone, reported on for `mytuums.com` with automatic setup; no code here turns it
on. The
[automatic setup](https://developers.cloudflare.com/web-analytics/faq/) loads
`https://static.cloudflareinsights.com/beacon.min.js` and reports to the same-origin
`/cdn-cgi/rum`. The Content-Security-Policy of the app and of the branding site allows
both, but not a manually installed snippet, which reports to
`https://cloudflareinsights.com` ([security](security.md#media)). Until a release carries that
policy, browsers block the script. On 2026-12-23 neither site's HTML contained the
script when fetched with `curl`; the dashboard can exclude EU visitors, so check that
setting first. Before relying on RUM, check in a browser that the script loads and that it
sends no capability from a URL. The beacon does not wait for the analytics consent
choice; the privacy policy says so.

### Queries and alerts

None of these alerts exists until someone creates it in the dashboard. In the
[Query Builder](https://developers.cloudflare.com/workers/observability/query-builder/),
filter on the event's own fields:

| Question                      | Filter                                                              | Alert when                                                                                              |
| ----------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Is Postgres reachable?        | `event = health_check_failed`                                       | any; only a probe of `/health` logs it, so point an uptime check there                                  |
| Did the app start?            | `event = application_initialization_failed`                         | any; every request answers 503 while it lasts                                                           |
| Is it the right environment?  | `event = environment_identity_refused`                              | any                                                                                                     |
| Is the minute Cron alive?     | `event = jobs_cron_heartbeat`                                       | fewer than 5 in 10 minutes; `mode` is `maintenance_skipped` during a freeze                             |
| Did the Cron fail?            | `event = jobs_cron_failed`                                          | more than 2 in 10 minutes                                                                               |
| Did a daily job fail?         | `event = daily_job_failed`, grouped by `job`                        | any (`game-sync` starts at 00:00, `inventory` at 03:00, `prune` at 04:00, `gaming-links` at 05:00, UTC) |
| Did a daily job run?          | `event = daily_job_completed`, grouped by `job`                     | a job has none in 26 hours                                                                              |
| Are queries failing?          | `event = db_query_failed` and `level = error`, grouped by `dbCode`  | more than 10 in 5 minutes                                                                               |
| Did a release break browsers? | `event = client_error_reported`, grouped by `release`               | more than 50 in 10 minutes, or well above the previous release                                          |
| Is Gaming answering?          | `event = gaming_call_failed`, grouped by `method` and `outcome`     | more than 20 in 10 minutes; `unbound` means there is no `GAMING_API` binding                            |
| Are unlinks stuck?            | `event = gaming_intents_delivered`, maximum of `oldestPendingHours` | 24 or more: someone's deleted gaming data is still in Gaming                                            |
| Do the gaming links agree?    | `event = gaming_links_reconciled` and `level != info`               | any; see [Gaming link check](#gaming-link-check)                                                        |
| Is the link fetcher down?     | `event = link_fetch_failed` and `level = error`                     | more than 10 in 10 minutes; a dead external link is a `warn` with `status` 502                          |

The thresholds are starting points; adjust them once a normal week is known. A daily
job whose minute Cron missed (an outage, a freeze) starts at the next full hour of the
same UTC day.

- **Counts:** create a [monitor](https://developers.cloudflare.com/notifications/monitors/)
  on the `logs.workersLogs` dataset. It needs one numeric column named `value`.
- **Missing events:** a monitor cannot fire on a query that returns no rows. Use an
  ungrouped `COUNT(*) AS value` with `<`, one monitor per daily job, and prove on
  preview that it fires at zero before trusting it.
- **New errors:** in Workers Issues, add an
  [automation](https://developers.cloudflare.com/workers/observability/issues/automations/)
  with an occurrence threshold of 1, and one for recurrence after inactivity. Filter
  these out of both, because Issues groups them whatever level we log:
  - `client_error_reported`: anyone can forge one, so page on the count in the table
    above, never on a first occurrence.
  - link-fetcher 502 and 503 answers: a 502 is a dead or refused link, a 503 a busy
    Container. Issues indexes any 5xx a Worker returns.
  - 503 answers to writes during planned maintenance.

To follow one failure, search its `x-request-id` response header as `requestId`.

### Gaming link check

`gaming_links_reconciled` is logged once a day, after 05:00 UTC, with counts only. Its `outcome`:

- `complete`: `orphans` links only Gaming had are queued for deletion, and `outdated` links had
  newer settings there and are queued again. `missing` links exist only in Core: nothing deletes
  them, and their owners have to unlink and link again. Any count above zero means
  something went wrong earlier, such as a restore. A link whose settings were older in Gaming is
  repaired by the check itself and appears in no count. An `outdated` that returns every day is a
  revision above two billion, which Core does not follow.
  `ended` counts the links that people ended in Gaming, by an opt-out: they are deleted here with
  the match cards or Steam games they posted. That is normal and stays at `info`.
- `unavailable`: Gaming gave no answer in four tries of one step, over about four minutes. An outage
  while listing unlinks nothing; one while checking settings keeps what was done so far. The
  next day starts over. `unbound`: there is no `GAMING_API` binding.
- `truncated`: more links than one run checks (50,000 listed, 5,000 of Core's). The rest are never
  checked until the job is extended.
- `refused`: Core knows too few of the links Gaming listed, counted over the whole listing: at least 20
  are unknown and they are more than half, or at least 5 are listed and all are unknown. Nothing was
  unlinked and no settings were sent. Check that Core's database is the right one and complete.
  After a restore that really lost those links, the refusal returns every day until the limit
  (`looksWiped` in `packages/api/src/gaming-reconcile.ts`) is changed for one release.
  The same limits protect against a fault in Gaming, with `ended` measured against all of Core's
  links. When `ended` is what passed them, find out in Gaming whether these people really opted out. If
  they did, change the limit for one release within 90 days: Gaming then stops naming the links, and
  their match cards would stay until the 13 months are over.

**To verify on preview, not proven yet:** Cloudflare allows
[32 Worker invocations per request](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/#limits),
and every `GAMING_API` call counts. A step makes at most 25, but Cloudflare does not document
whether consecutive steps, or the retries of one, share the 32. With more than 32 links on preview,
one run must log `complete` with `checked` equal to the number of links without a queued intent. If it logs `unavailable`
beside `gaming_call_failed` with `outcome = threw`, and Gaming logs no failure, the limit is shared: the
check then has to continue in further Workflow instances.

### Probes and other sources

`/live` answers process liveness without touching the database; `/health` checks
the environment's Postgres connection. Production serves both publicly; preview
serves both behind the same Access policy as the application. Use Cloudflare
Workers logs, Workflow instance state, PlanetScale branch insights, R2 metrics and
Stream status for hosted diagnosis.

## CI checks

GitHub Actions runs `Fast checks` (`pnpm verify:fast`) on PRs targeting branches other than `main`, and on `release/**` pushes unless [reused](#reused-results). It keeps build, lint, types,
formatting, docs, migration metadata and the API/auth/db/link-fetcher unit suites, the server pure project
plus web's Node tests. Its five-minute timeout includes setup; runner queue time
and the subsequent preview deployment are outside that budget. A timeout fails
the check rather than accepting an incomplete suite.
The branch workflow also waits for `Native clients` before deploying preview;
the job generates and tests native clients only when their inputs differ and no
reused pull request run already covered these files.
Every PR, including one targeting `main`, runs `API compatibility` separately.

There is one self-hosted runner that executes one job at a time, so the
branch jobs queue behind each other; PR updates still cancel the PR's older run,
and push runs are never cancelled mid-deployment.

PRs targeting `main`, and pushes to `main` unless [reused](#reused-results), run the release checks:
`Verify` (`pnpm verify:ci`), native browser E2E, the private Container image build
and the Postgres suites. A release PR needs its version and release notes: from a
`release/<version>` branch (the version is plain MAJOR.MINOR.PATCH), `Verify` fails unless the root and `apps/web`
`package.json` versions equal `<version>` and `apps/web/changelog/<version>.en.md`
and `.fr.md` hold notes (a maintenance release still needs one honest line). The
footer version and the notes it opens come from that version. The "What's new"
dialog pops up by itself only for a release whose two files start with this
frontmatter:

```markdown
---
announce: true
---
```

All tests use local or disposable Postgres/R2
resources and synthetic provider transports. Only the branch-gated deployment
jobs receive the Cloudflare token after those checks pass; verification jobs do
not receive deployment credentials.

### Reused results

A push to `main` or `release/**` first asks whether a pull request into that
branch already passed with exactly the pushed files
(`packages/db/scripts/reuse-proof.ts`, on a GitHub-hosted runner). If so, the
suites are skipped and the push goes straight to deployment (on `release/**`,
after `Native clients`, which succeeds without generating). All of these must
hold, and any doubt, API errors included, runs every suite:

- one merged pull request from this repository produced the commit;
- the commit's tree equals the pull request head's tree, and that head contains
  every parent of the commit;
- the base was not retargeted, deleted or force-pushed after any run on that
  head, and a run is at least as recent as the pull request;
- every `pull_request` run of `ci.yml` (production) or `ci-fast.yml` (preview) on
  the head succeeded, with each suite's check successful and from GitHub Actions.

So a release PR that is up to date with `main` deploys production without a
second test run, and a pull request merged into a release branch while up to
date deploys preview the same way. A pull request merged while behind its base,
or a direct push, is tested again. After a failed deployment of a reused push,
use **Re-run all jobs**: it asks for the proof again, whereas re-running only the
failed job keeps the earlier skips.

Before deployment, the command confirms `Fast checks` and `Postgres suites`
for preview, or all the release checks for production, passed on the exact
clean commit. Where CI skipped one, it checks the reuse proof itself. Within one workflow
attempt the proof never replaces a failed, cancelled or missing check. **Re-run
all jobs** is a new attempt: if the proof holds by then, the suites are skipped
and the earlier attempt's failure no longer counts. If newer required checks for that commit are queued or
running, it waits up to thirty minutes before any build, migration or deployment.
Failed or cancelled checks still stop deployment. Eligible pushes to `main` deploy production;
eligible pushes to `release/**` deploy preview. Other branches do not deploy.

## Maintenance

The commands that use the media bucket or queue a sync default to the persistent
local resource pair; for hosted work they need the environment and `--remote`:

```bash
pnpm games:seed
pnpm games:sync
pnpm games:add 55220
pnpm --filter @my-tuums/api reconcile:media

pnpm games:sync --remote --environment=preview
pnpm games:sync --remote --environment=production
pnpm games:add 55220 --remote --environment=production
pnpm --filter @my-tuums/api reconcile:media --remote --environment=preview
```

The commands that only write to the database always need `--environment`, locally
too, and refuse `--remote`:

```bash
pnpm db:promote <username> <moderator|staff|admin> --environment=development
pnpm db:grant:founder <username> --environment=development
pnpm --filter @my-tuums/api prune:notifications --retention-days=90 --environment=local

pnpm db:grant:founder <username> --environment=production
pnpm --filter @my-tuums/api prune:notifications --retention-days=90 --environment=production --apply
```

Every command that writes asks for its target to be typed back first.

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
matching private bucket. It refuses to delete (and exits non-zero) when at least
20 listed objects are unreferenced and they are more than half of all listed
objects, which is what a restore from an old backup looks like; once you have
checked that the database is the right one, add `--force`. The scheduled daily
inventory has no such override: a refusal makes its Workflow run error, and the job
monitor restarts it with backoff (capped at one hour), each time listing the bucket
again and logging `media_reconcile_refused`, until the database is right or you run
the command with `--force`. The guard stops a wipe (more than half, at least 20),
not a partial loss; after a restore, pause cleanup first. Notification pruning is a dry run unless `--apply` is
present. Promotion remains bootstrap-only after the first admin exists, and
founder grants enforce the three-holder cap atomically.

Retain exports and recovery artifacts outside the repository because they can
contain sessions and verification capabilities. A database restore does not
bring back R2 objects, Stream videos, Workflow history or Durable Object state;
coordinate those systems before allowing writes to a restored database. Run
`analyze` on the restored database first: without fresh statistics Postgres plans
blind, and For you went from 32 ms to 1,244 ms on 12,000 posts.

A restored database also holds older revisions of the linked gaming accounts. MyTuums-Gaming ignores
settings under a revision it has already applied, and the [daily check](#gaming-link-check) cannot
see a ban it missed when both revisions are equal. Before writes resume, raise them all, which
queues every account's current settings and pause (25 are sent a minute):

```sql
update user_gaming_account set revision = revision + 1000;
```

The same update repairs a rollback past Core `0.13.0`, the first release with Steam achievements. Deploy
MyTuums-Gaming with contract `1.2.0` before it: an older Gaming ignores `syncAchievements` and still counts
the revision as applied. An older Core drops the setting the same way, so after an `--allow-rollback` to
a release before `0.13.0`, deploy `0.13.0` or later again and run the update above. Until then a
withdrawal (`syncAchievements: false`) sent during the rollback has not reached Gaming, which keeps the counts.

Dota 2 (contract `1.8.0`, Core `0.21.0`, migration `0028_dota2_match_card`) goes the same way: Gaming first. An older Gaming
ignores `syncDota2` and still counts the revision as applied, so a consent or, worse, a withdrawal is lost, and the matches stay
in Gaming. There is no hard floor for either side, but before a rollback of Core below `0.21.0`, or of Gaming below contract `1.8.0`, set
`DOTA2_STATUS` to `coming-soon` in Gaming: an older Core shows no posted Dota 2 match and offers no way to turn it off. Once both
are rolled forward again, send every Steam link's settings once more:

```sql
update user_gaming_account set revision = revision + 1 where provider = 'steam';
```

Until Gaming has Dota 2 open, Core's release changes nothing: Settings does not show the switch.

A jobs Worker from a release before the email address change cannot read a queued `email_changed` notice and
marks it failed, so the old address is never told. A normal deploy is safe, because jobs goes out before the
application. Before an `--allow-rollback` past that release, let the `moderation_email` rows with
`content->>'kind' = 'email_changed'` drain: the application delivers each one at once, so only those of an email
outage are left.

A game's page needs MyTuums-Gaming with contract `1.3.0` (`getGameData`), so deploy that first, and Core
after it. If Core ships first, or Gaming rolls back below `1.3.0`, the reader only misses their own numbers
on the page. But every game page opened by someone with a linked Steam account then logs `gaming_call_failed`
with `method = getGameData`, which can set off the [Is Gaming answering?](#queries-and-alerts) alert. Nothing needs
repairing afterwards: it stops once Gaming `1.3.0` is live.

The people someone follows on a game's page need contract `1.4.0`, which raises the limit of `getGameData` from 10
links to 200. Deploy Gaming first again: it changes nothing for an older Core. If Core ships first, or Gaming rolls
back to `1.3.0`, up to 10 links still work. Above that the section is missing, and `gaming_call_failed` logs
`outcome = invalid_argument` with `method = getGameData`. If Core rolls back to `0.14.0`, the
columns stay unused and nobody is shown; the consents hold when it returns.

A Steam game in a post needs contract `1.5.0`, which adds `appId` to `getSteamLibrary`. Deploy Gaming first: it
changes nothing for an older Core. If Core ships first, or Gaming rolls back to `1.4.0`, adding a game usually answers 404
"No such game"; posts, feeds and games already posted are unaffected. If Core rolls back to `0.15.0`, the cards are
not shown but stay stored, and migration `0022`'s triggers still erase them on an unlink, a deletion or achievements turned
off, because they live in the database. On preview, check with a real Steam account: post a game MyTuums has a page for and
one it has not, open the post signed out, turn achievements off, unlink.

Chess.com (contract `1.6.0`) reverses the order: Core goes first. Core refuses a whole Gaming answer over one
provider it does not know, so `0.18.0`, the first release with migration `0025_chesscom_provider`, must be live in
production before MyTuums-Gaming accepts a Chess.com link anywhere. From the first such link on, `0.18.0` is Core's
rollback floor: never deploy an older release, `--allow-rollback` included. Below it, everyone with a Chess.com link
loses the data of their Steam and Riot cards as well, and their profile page can fail to open. A rollback from the
release that adds linking (wave 2) to `0.18.0` is safe but hides linked Chess.com accounts from Settings, so nobody
can unlink one there; `DELETE /api/v1/me/gaming-accounts/{linkId}` still works and queues the unlink. To stop new links, set
`CHESSCOM_LINKING_STATUS` back to `coming-soon` in Gaming instead. Never narrow the two provider CHECKs again.

FACEIT (contract `1.7.0`) follows the same order, and moves the floor up. `0.19.0`, the first release with migration
`0027_faceit_provider`, must be live in production before MyTuums-Gaming accepts a FACEIT link anywhere. While any FACEIT
link exists, `0.19.0` is Core's rollback floor: never deploy an older release, `--allow-rollback` included. Below it,
everyone with a FACEIT link loses the data of their Steam and Riot cards as well, and their profile page can fail to open.
A rollback from the release that adds FACEIT linking (wave 2) to `0.19.0` is safe but hides linked FACEIT accounts from
Settings, so nobody can unlink one there; `DELETE /api/v1/me/gaming-accounts/{linkId}` still works and queues the unlink.
Posts with a CS2 card then show without it, and the card stays stored under the same erasure rules. To stop new
links, set `FACEIT_LINKING_STATUS` to `coming-soon` in Gaming; the floor stays, because the links do.
Never narrow the provider CHECKs or the one on `post_match_card.game` again.

The release that adds FACEIT linking in Core changes nothing until that flag is `live`: Settings offers FACEIT, and starting
a link answers `PROVIDER_DISABLED`, which reads "Coming soon". Run both purge scripts below once on preview, with a real
link there, before the flag is `live` in production.

### If Dota 2 ends

If Valve ends our access, or the feature is withdrawn, no purge script is needed. Every step on a hosted environment needs the
owner's go-ahead.

1. Set `DOTA2_STATUS=coming-soon` on the Gaming Workers that have it and deploy. Nothing is read or shown from then on, except matches already in posts.
2. In Core's database, withdraw every consent:

   ```sql
   update user_gaming_account
   set dota2_consented_at = null, dota2_consent_version = null, show_matches = false
   where dota2_consented_at is not null;
   ```

The triggers delete every posted Dota 2 match in that transaction and queue one intent per link. Gaming deletes its rows as they
arrive, 25 links a minute. The library, the links and the achievements are not touched.

### If FACEIT ends our access

FACEIT's terms let it end the access at any time (TRD.md, Decisions, 2026-12-30). Every step on a hosted environment needs the
owner's go-ahead.

1. **Close it.** Set `FACEIT_LINKING_STATUS=coming-soon` on the three Gaming Workers and deploy. Sign-in, sync, the public
   pages and the lists stop together. CS2 matches in posts stay visible: they are copies in Core.
2. **Purge Core first.** In a terminal of your own, give the script a login of that environment's Core database as `DATABASE_URL`, on the
   direct port 5432: it refuses the pooled port 6432, which the Workers use. The first command only counts. The second one
   deletes, once you typed the phrase it asks for:

   ```sh
   read -rs DATABASE_URL && export DATABASE_URL
   pnpm db:purge-faceit --remote --environment=production
   pnpm db:purge-faceit --remote --environment=production --apply
   ```

   It deletes the sign-ins in progress, then the links, 500 at a time; their CS2 matches leave the posts with them, and
   the triggers queue an unlink for each, so that Gaming deletes its side. It prints counts, never an account. If it is cut off, or fails because
   something is left, run it again.

3. **Purge Gaming**, in the MyTuums-Gaming repository, with Gaming's own app login (the `DATABASE_URL` of `gaming-api`), not Core's:

   ```sh
   read -rs DATABASE_URL && export DATABASE_URL
   pnpm --filter "@mytuums-gaming/db" purge:faceit --environment=production
   pnpm --filter "@mytuums-gaming/db" purge:faceit --environment=production --apply
   ```

   Never the other way round: the daily [Gaming link check](#gaming-link-check) refuses to delete links when most of them are gone
   from Gaming at once. That repository's `docs/operations.md`, "If FACEIT ends our access", has the details.

4. **Opt-out records.** Gaming keeps a keyed hash of each player who opted out. Delete them (its `--forget-opt-outs`) only when
   FACEIT will not come back, because they also protect those people.
5. **Check.** Both scripts print zero on another run, `/cs2/<name>` on the stats site answers 404, no post shows a CS2 match, and
   the logs show no request to FACEIT.
6. **Remove the secrets.** First take the names of FACEIT's secrets out of `secrets.required` of both Gaming Workers and deploy: a
   deployment fails while a required secret is missing. Only then does the owner delete the secrets, and the clients in FACEIT's App
   Studio. **Never delete `PRIVACY_HMAC_KEY`**: the opt-outs depend on it.

Backups hold the rows until they expire: after any restore, run both purges again before opening traffic. The rollback
floor falls away only once neither database holds a FACEIT row.

### Stopping the permanent erasures

Every day at 04:00 UTC the pruning Workflow permanently erases what people deleted,
empty groups and old logins (docs/product.md, "Content people deleted"). The jobs
Worker's `CONTENT_ERASURE` variable, `on` or `off`, controls that part alone: with
`off`, old notifications, moderation records, match cards 13 months after the match and link
previews not fetched for 90 days are still pruned. Any other value,
or none, erases nothing and ends the whole run errored, every retry included.

- **At once:** in the Cloudflare dashboard, open the `mytuums-production-jobs`
  Worker, Settings, Variables and Secrets, set `CONTENT_ERASURE` to `off` and
  deploy. **The next deploy from the repository puts the committed value back**, so
  do the next step too.
- **For good:** set it to `off` in `apps/jobs/wrangler.production.jsonc`, commit and
  deploy as usual.

A run reads the value when it starts, so do this before 04:00 UTC, or, if Cron missed
that minute, before the next full hour. A run already in progress may finish with the
value it started with; a small backlog takes seconds.
To stop a long one, switch `CONTENT_ERASURE` off first, then terminate the instance
(`prune-<start time in milliseconds>-<n>`). If it is ever started again, it reads
the new value. Pausing or terminating without the switch stops only that run, not
the next day's.

```bash
pnpm --filter @my-tuums/jobs exec wrangler workflows instances list mytuums-production-maintenance
pnpm --filter @my-tuums/jobs exec wrangler workflows instances terminate mytuums-production-maintenance <instance>
```

To resume, set it back to `on` the same way. The next run catches up.

### Write maintenance mode

`MAINTENANCE_MODE` is `off` in every Wrangler configuration. Set it to
`writes-blocked` on both the app and jobs Workers before copying a database:
pages, public reads, `/live`, `/health` and media reads keep working, while
API mutations, auth POSTs, uploads, media writes and push subscriptions answer
503, and the jobs Cron writes nothing. So do the auth GETs that write: OAuth
callbacks, email verification and the two that start a passkey, which each store
a challenge. Reads leave expired sessions and verifications in place, so the
database stays still. Workflows that are already running are
not cancelled; wait for them to finish. The daily jobs a freeze made Cron miss start
at the first full hour after it, on the same UTC day, the media inventory and the
permanent erasures included: after a restore, check the database against the bucket
before you lift the freeze.

It is a Worker variable passed on every deploy, not a secret, so a secret cannot
silently keep the site read-only afterwards. The deploy command has no default
for `--maintenance`:

- **With the flag**, both Workers get exactly that value. The live mode is not
  read.
- **Without it** (every CI deploy), the deploy reads `MAINTENANCE_MODE` from the
  currently deployed app and jobs Workers through the Workers API, with the
  token the deploy already uses, as its very first step: before the build,
  migrations or any Worker is touched. If both are `off` (or the variable is
  absent) it deploys with `off`. If either is `writes-blocked`, if they
  disagree, or if anything cannot be read (wrangler or the API failing, a
  deployment with no versions, a `MAINTENANCE_MODE` that is not the plain text
  `off` or `writes-blocked`), it stops with nothing changed and names both
  flags. A Worker that wrangler reports as never deployed (`has no deployments`
  or API code 10007) has nothing to protect; if the mode of a new environment
  cannot be read for any other reason, pass `--maintenance=off`.

So a merge that lands during a freeze makes the CI deploy fail rather than reopen
writes. Re-run it after the copy: when the freeze is lifted it passes unchanged,
as long as the branch has not moved on since.
To deploy on purpose during a freeze, run the command by hand with
`--maintenance=writes-blocked` (deploy and keep the freeze) or
`--maintenance=off` (lift it). The mode is read at the start and once more just
before the two Workers are replaced (after the build and migrations, which are
backward compatible, so stopping there is safe: fix the cause and rerun). A
freeze set in the minutes between those two reads is caught only by the second;
set the freeze before a deploy starts.

```bash
# On, while writes must stay blocked (copy, incident).
pnpm --filter @my-tuums/db deploy:preview --target=preview --maintenance=writes-blocked

# Off, when the copy and its checks pass.
pnpm --filter @my-tuums/db deploy:preview --target=preview --maintenance=off

# No flag: keeps the live mode, and stops while writes are frozen.
pnpm --filter @my-tuums/db deploy:preview --target=preview
```

Use `--target=production` for production.

## Browser push delivery

Browser notifications use the existing minute maintenance Workflow and session-bound
subscriptions stored in Postgres. Configure the environment's VAPID secrets before enabling the
feature; see [browser notification operations](browser-notifications.md#configuration-and-rollout)
for generation, rollout order, retries and hosted-device verification.
