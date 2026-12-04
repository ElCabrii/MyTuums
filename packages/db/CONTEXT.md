# packages/db context

## Responsibility

The D1 + Drizzle data layer: explicit binding-based database construction,
hand-written app tables, generated Better Auth tables, committed migrations,
ephemeral local workerd test databases and the guarded maintenance/deploy CLIs.
It serves data only — no HTTP. SQLite columns, including auth tables, store
timestamps as epoch milliseconds.

It also carries the Postgres schema and migration set the app moves to in
[plan 002](../../plans/002-postgres-code.md), beside the D1 code (see
[Postgres](#postgres-plan-002) below). The local development entry runs on it;
hosted deployments still run on D1.

`packages/db/drizzle/` is **frozen PostgreSQL history** from before the move to
Cloudflare. Nothing reads or generates it; never edit it. The live migrations are
`drizzle-d1/`.

## Start here

| File                                 | Why                                                                           |
| ------------------------------------ | ----------------------------------------------------------------------------- |
| `src/index.ts`                       | `createDatabase(binding)`, `Database` and `pingDb(db)`; no global connection. |
| `src/schema/app.ts`                  | The hand-written tables; its comments record the load-bearing choices.        |
| `src/testing/d1.ts`                  | Isolated local D1 databases with the actual committed migrations.             |
| `src/pg/schema/app.ts`               | The Postgres tables from [the table design](../../docs/postgres-design.md).   |
| `src/pg/client.ts`                   | `createPgPool`, `createPgDatabase`, `PgDatabase`; the one int8 parser.        |
| `src/pg/testing.ts`                  | Guarded `_test` databases copied from one migrated template.                  |
| `src/pg/copy/`                       | The D1-to-Postgres copy plan, checksums, report and load.                     |
| `drizzle.d1.config.ts`               | The schema and the `drizzle-d1/` output directory.                            |
| `drizzle.pg.config.ts`               | The pg schema and the `drizzle-pg/` output directory.                         |
| `scripts/maintenance-environment.ts` | The guarded local/preview/production bindings every maintenance CLI opens.    |

## Change map

| Intent                                     | Primary                                                          | Also touch                                                                                                                                                                                                                   |
| ------------------------------------------ | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add or change an app table                 | `src/schema/app.ts`                                              | `pnpm db:generate`, then commit `drizzle-d1/`; an index if a cursor reads it                                                                                                                                                 |
| Change an auth table                       | `packages/auth/src/index.ts`                                     | `pnpm --filter @my-tuums/db db:generate:auth`, then `pnpm db:generate`                                                                                                                                                       |
| Add an index for a new list                | `src/schema/app.ts`                                              | the `keysetPage` call in `packages/api` it must mirror; the message lists scope through `conversation_participant_user_idx` and sort the bounded result — `conversation` deliberately carries no ordering index (issue #408) |
| Add a table to the Postgres schema         | `src/pg/schema/app.ts`                                           | `pnpm --filter @my-tuums/db db:generate:pg`, commit `drizzle-pg/`, and extend the audit in `src/pg/schema-parity.test.ts`                                                                                                    |
| Add or change a ranked-feed snapshot field | `src/schema/app.ts` (`feedRankSnapshot`, `FeedRankSnapshotItem`) | generate a new D1 migration; update `packages/api/src/feed-rank.ts` (the only reader/writer)                                                                                                                                 |
| Add a trigger or other custom SQL          | a new hand-written `drizzle-d1/NNNN_*.sql`                       | preserve it in every later table rebuild; cover it in an API integration test                                                                                                                                                |
| Change how migrations are applied          | `src/migrate.ts`                                                 | `scripts/migrate.ts`, `../../apps/server/wrangler.jsonc`                                                                                                                                                                     |
| Change test-database handling              | `src/testing/d1.ts`                                              | `scripts/setup-test-db.ts`, `e2e/global-setup.ts`                                                                                                                                                                            |
| Change the local development database      | `src/pg/development.ts`                                          | `compose.dev.yml`, `apps/server/src/development-server.ts`, `docs/operations.md#local-development`                                                                                                                           |
| Change which resources a CLI may open      | `scripts/maintenance-environment.ts`                             | its test; every CLI that imports it                                                                                                                                                                                          |
| Change deployment ordering or admission    | `scripts/deploy-preview.ts`, `scripts/preview-deploy-checks.ts`  | `docs/operations.md`, `.github/CONTEXT.md`                                                                                                                                                                                   |
| Add a maintenance script                   | `scripts/`                                                       | the `scripts` entry in `package.json`                                                                                                                                                                                        |
| Copy D1 data into Postgres                 | `src/pg/copy/` (plan, checksums, load)                           | `scripts/copy-d1-to-pg.ts`; a changed table or shape needs its plan entry and a test in `src/pg/copy.test.ts`                                                                                                                |
| Edit the games fixture                     | `fixtures/games.json`                                            | hand-authored seed data (never generated); `packages/api`'s `games-fixture.test.ts` pins its contract, and its seeder uploads `fixtures/covers/`                                                                             |

## Invariants

- **Connections are explicit.** No database is constructed at module import;
  callers supply the environment's D1 binding. Test databases are ephemeral
  Miniflare/workerd instances, isolated per integration file.
- **No interactive transactions.** D1 batches replace transaction callbacks;
  `Database` omits `.transaction` so a caller cannot silently run a non-atomic
  stand-in. Bound work per pass and keep every guard in the same batch as its write.
- **App tables stay in `src/schema/app.ts`.** `src/schema/auth.ts` is
  regenerated wholesale (`db:generate:auth` runs the better-auth CLI, then
  `scripts/patch-auth-schema.ts`, whose header says what it patches); anything
  hand-written there is destroyed.
- **Migrations are committed, append-only and never run at Worker startup.** The
  deployment command applies them once, before the Workers are replaced
  ([operations](../../docs/operations.md#migrations)). The deployed baseline is never regenerated or reset.
- **Custom SQL survives table rebuilds.** D1 cannot disable foreign keys for a
  parent rebuild, and Drizzle Kit cannot express some of what the app needs
  (the two `coalesce` expression indexes, triggers). Hand-written migrations own
  those; the next migration that rebuilds a table must carry them forward.
- **Composite primary keys are the idempotency mechanism.** Uniqueness for
  likes, reposts, follows, reports, blocks and stamped badges lives in the PK, so
  handlers use `onConflictDoNothing` instead of a read-then-write race. Badge
  stamps upgrade in place — one row per tiered family
  (`packages/api/src/badge-stamping.ts`) — and the join badges are stamped
  exclusively. The `user_badge.badge` check constraint repeats the catalog
  (`BADGE_IDS` in `@my-tuums/api/badges`) and `src/stamp-join-badges.ts` repeats
  the join family's ranks; the dependency points one way, so keep the copies in step.
- **A quote reference is deliberately FK-less.** `post.quoted_post_id` names
  another post, but a hard delete of that row (today, through its author's
  account cascade) must not delete the quoting author's post. Quote references must
  not take part in the account-deletion trigger's reply-descendant traversal.
- **Timestamps are integer epoch milliseconds.** Drizzle decodes them to `Date`;
  raw SQL uses the same scale for keyset cursors and clocks.
- **Indexes mirror the cursors.** Every index is ordered to match the keyset
  comparison in `packages/api`; `post_created_idx` is deliberately partial
  (top-level posts only). A paginated list without its index is a table scan.
- **The two handle columns cannot diverge.** Migration `0001` installs the
  triggers that lowercase `username` and derive `display_username` on every
  write, so auth hooks and direct writers share one boundary.
- **Cleanup debt outlives its owner.** Video, media and catalog-cover cleanup is
  recorded by database triggers inside the transition that creates it (cancel,
  supersede, post or account cascade) and has no owner foreign key; intents
  hold IDs and retry timestamps, never text. Provider I/O happens outside the batch.
- **Video state.** Rows require a creator identity and keep a private upload
  capability, provider UID, deadline and verified Stream metadata; publication's
  first batch statement latches author/target/deadline eligibility, and a
  published row without a post ID is playable only through a message attachment.
- **A rank snapshot is viewer-owned, scope-bound and content-free (issue #305).**
  `feedRankSnapshot` holds ordered IDs with repost attribution, never post text;
  expiry is enforced by the reader, and rows are reaped opportunistically.
- **Test execution has no remote path.** `src/testing/d1.ts` applies committed
  migrations to an ephemeral binding. The maintenance CLIs default to local
  state; hosted data needs `--remote --environment=preview|production`.

## Migrations

`drizzle-d1/0000_cloudflare_initial.sql` is the baseline; later files are
Drizzle-generated except where noted as hand-written.

| Migration                                         | Adds                                                                                                                                                                               |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0001_database_invariants` (hand-written)         | handle normalization triggers, the two game sort expression indexes, `user_delete_post_tree`                                                                                       |
| `0002_game_favorite_counts`                       | public favorite count, maintained by triggers (including account cascades); writes must not adjust it                                                                              |
| `0003`–`0005`, `0010`                             | cleanup triggers: profile/link/post images, game covers, Stream videos, message media                                                                                              |
| `0006_durable_moderation_email`                   | the durable moderation-notice outbox                                                                                                                                               |
| `0007`–`0009`, `0018`                             | private messages, message media, unique media-path/video indexes (video FK `SET NULL`), group conversations (membership/invitations; rebuilt participants under D1's foreign keys) |
| `0011`, `0012`, `0015`, `0016`                    | message encryption, added and then removed again before release. Do not reintroduce it; `0015`/`0016` keep plaintext history and report evidence                                   |
| `0013_browser_push`, `0014_push_delivery_trigger` | `push_subscription` (one endpoint per login session) and `push_delivery`; the trigger enqueues deliveries in the notification's own insert, with no backfill                       |
| `0017_fantastic_mentor`                           | `game_summary_translation` (derived French summaries, keyed by game and locale, holding their exact English source)                                                                |

Account deletion materializes its full reply-descendant set and deletes it
atomically (`user_delete_post_tree`); the parent foreign key is NO ACTION because a
recursive cascade exceeds D1's trigger depth on long conversations. Normal post
deletion stays a tombstone.

## Postgres (plan 002)

The Postgres side is a fresh, self-contained pair of folders; the frozen `drizzle/`
history is not reused. 39 tables (the design's 43 minus `rate_limit`,
`post_media_upload` and the three `game_catalog_*` tables, plus
`game_catalog_lease`), auth tables hand-copied from the `auth` CLI's pg-adapter
output with `timestamptz(3)`, and text IDs throughout.

| Path                           | What it is                                                                                                              |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `src/pg/schema/`               | `pgTable` schema; `src/pg/schema/auth.ts` mirrors Better Auth 1.6.25's pg adapter, `src/pg/schema/app.ts` is the design |
| `src/pg/client.ts`             | Explicit pool + database; parses int8 as a number in one place                                                          |
| `src/pg/migrate.ts`            | `runPgMigrations(pool, folder)` through Drizzle's own ledger                                                            |
| `src/pg/testing.ts`            | `createPgTestDatabase()` — copies a migrated template, drops the copy                                                   |
| `drizzle-pg/0000_init.sql`     | Drizzle-generated DDL for the whole schema                                                                              |
| `drizzle-pg/0001_triggers.sql` | The 13 hand-written trigger functions and triggers                                                                      |

- **Five D1 triggers are gone on purpose.** `user_delete_post_tree` is replaced by
  `post.parent_id ... ON DELETE CASCADE`; `game_favorite_move_count`,
  `link_card_media_deleted`, `game_cover_deleted` and `stream_video_deleted` were
  checked against the code before dropping (only test truncation and the video
  cleanup job delete those rows, and neither needs a cleanup intent).
- **The 13 kept triggers are behaviour-identical.** Functions pin
  `search_path = ''` and name `public.` explicitly.
- **List indexes are declared ascending.** Postgres reads a btree backwards for the
  DESC keyset walks; `src/pg/lists.test.ts` pins the planner choice with EXPLAIN.
- **Test databases are guarded.** `src/pg/testing.ts` refuses any name not ending in
  `_test` and any host other than localhost, and copies every per-file database from
  one template migrated once per migration-set hash. Column defaults use `now()`.
- **Local server.** `pnpm dev` starts `compose.dev.yml` (image pinned by digest,
  `127.0.0.1:55434`, named volume `mytuums-dev-data`, database
  `mytuums_development`) and migrates it through `src/pg/development.ts`; the
  same module refuses non-loopback hosts and `_test` names. `pnpm dev:db:down`
  stops it and `pnpm dev:db:reset` drops and recreates the database after a
  typed confirmation. The test suite uses `compose.postgres.yml` separately
  (`127.0.0.1:55432`, tmpfs data). `pnpm verify` does not need either server; the
  Postgres suite runs as `pnpm --filter @my-tuums/db db:test:pg:setup` then
  `pnpm --filter @my-tuums/db test:pg`. CI must run those two commands after its
  existing steps (no CI file is changed yet).
- **`resolvePeersFromWorkspaceRoot: true`** in `pnpm-workspace.yaml` keeps one
  drizzle-orm instance: `@types/pg` in this package's devDependencies would otherwise
  give it a second peer-resolution variant and break every consumer's typecheck.

## Maintenance and deploy tooling

- `scripts/copy-d1-to-pg.ts` (`pnpm db:copy:pg <d1.sqlite> [--resume]`) is the
  D1-to-Postgres copy from [plan 003](../../plans/003-postgres-switch.md). The
  source is opened read-only; the target must be freshly migrated and empty
  unless `--resume` continues from the first table that does not match. It
  prints a per-table report (duplicates the Postgres keys will refuse, NUL,
  invalid JSON, integer overflow, missing parents, parent cycles, stale cleanup
  and unfinished catalog rows) before writing, loads parents before children
  with every user trigger disabled as the migration role (which owns the
  tables; no superuser is available on PlanetScale), resets the identity
  sequence, recomputes `game.favorite_count`, re-enables the triggers, then
  compares every table's row count and checksum and validates every foreign
  key and the trigger state. It prints only host and database, and never writes
  to a remote resource.
- `scripts/admin.ts` backs `pnpm db:promote <username> <role>` (bootstrap-only:
  refuses once an admin exists, atomically) and `pnpm db:grant:founder <username>`
  (refuses a re-grant; capped at three holders). Both accept
  `--remote --environment=preview|production`.
- `scripts/maintenance-environment.ts` (`resolveMaintenanceEnvironment`,
  `openMaintenanceDatabase`, `openMaintenanceMedia`) binds local resources by
  default. Preview and production require `--remote` plus the environment,
  validate the exact app/D1/R2 tuple and load no `.env`; a media command cannot
  combine one environment's bucket with another database. Node-only: never import
  it into a Worker.
- `scripts/deploy-preview.ts` (`pnpm --filter @my-tuums/db deploy:preview --target=preview|production`)
  is the one deployment implementation. Admission, ordering and the CI gates are in
  [operations](../../docs/operations.md#cloudflare-deployment); its refusals are
  tested in `scripts/preview-deploy-checks.test.ts`.
- `scripts/rehearse-recovery.ts` (`pnpm --filter @my-tuums/db db:rehearse:recovery`)
  rehearses a D1 SQL export/import between two fresh `_test` databases through
  Wrangler, then compares schema, data and restored triggers. It accepts no target
  or `--remote` and opens no real resource.

## Dependencies and boundaries

| Subpath                     | Exports                                          | Consumers                                       |
| --------------------------- | ------------------------------------------------ | ----------------------------------------------- |
| `.`                         | `createDatabase`, `Database`, `pingDb`           | `packages/api`, `packages/auth`, `apps/server`  |
| `./schema`                  | tables and relations                             | `packages/api`, `e2e`                           |
| `./testing/d1`              | guarded ephemeral D1 runtime                     | native integration fixtures                     |
| `./pg`                      | `createPgPool`, `createPgDatabase`, `PgDatabase` | plan 002's ported code (nothing yet)            |
| `./pg/schema`               | the Postgres tables                              | plan 002's ported code (nothing yet)            |
| `./pg/migrate`              | `runPgMigrations`                                | the Postgres migrate CLI (not built yet)        |
| `./pg/testing`              | guarded `_test` Postgres databases               | `src/pg/*.test.ts`                              |
| `./pg/development`          | local development create/migrate/reset lifecycle | `pnpm dev`, `pnpm dev:db:reset`                 |
| `./pg/copy`                 | the D1-to-Postgres copy tool                     | the copy CLI and `packages/api` read-back tests |
| `./pg/copy/testing`         | a SQLite file with every D1 migration applied    | the copy tests                                  |
| `./maintenance-environment` | guarded local/preview/production bindings        | Node maintenance CLIs                           |
| `./migrate`                 | `runMigrations`                                  | `scripts/migrate.ts`                            |
| `./promote`                 | `promoteUser`                                    | `scripts/admin.ts`                              |
| `./grant-founder-badge`     | `grantFounderBadge`                              | `scripts/admin.ts`, API badge integration tests |
| `./stamp-join-badges`       | `stampJoinBadges`                                | `packages/auth` (the user-create hook)          |

This package must not import `packages/api` or `packages/auth` — the dependency
direction is one way.

## Generated files

| Path                 | Generator                                     | Committed                                                   |
| -------------------- | --------------------------------------------- | ----------------------------------------------------------- |
| `src/schema/auth.ts` | `pnpm --filter @my-tuums/db db:generate:auth` | yes                                                         |
| `drizzle-d1/`        | `pnpm db:generate`                            | yes — generated SQL plus custom SQL                         |
| `drizzle-pg/`        | `pnpm --filter @my-tuums/db db:generate:pg`   | yes — generated DDL plus the hand-written trigger migration |

## Verification

`pnpm db:generate` for schema changes, then `pnpm --filter @my-tuums/db db:check`,
scoped lint and typecheck. Review the generated SQL as well as its metadata.
Schema behaviour is exercised through the API's real-D1 integration suites
(`pnpm db:test:setup` then `pnpm test:integration`); the badge and bootstrap
suites exercise the administrative invariants against real D1, and
`pnpm --filter @my-tuums/db test:unit` runs the script tests.

The Postgres side has its own suite, `pnpm --filter @my-tuums/db test:pg`, which
needs the local server: `pnpm --filter @my-tuums/db db:test:pg:setup` first. It
covers migration idempotency and `drizzle-kit generate` drift, the D1-to-Postgres
table/column audit, every kept CHECK and trigger (positive and refused), the new
unique keys, account and 5,000-reply deletion, NUL/ordering/millisecond/count
behaviour, the list queries' EXPLAIN plans, and the D1-to-Postgres copy (rich
fixture, every refusal, interrupted resume, 200,000 rows). `db:check:pg` is the
pg schema check; `db:test:pg:down` stops the container.

## Further reading

- [docs/architecture.md](../../docs/architecture.md) — schema split and migration lifecycle.
- [docs/operations.md](../../docs/operations.md) — how migrations and deploys run.
- [docs/security.md](../../docs/security.md) — the test-database guard.
