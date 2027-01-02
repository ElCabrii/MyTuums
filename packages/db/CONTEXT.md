# packages/db context

## Responsibility

The Postgres + Drizzle data layer: explicit pool-based database construction,
hand-written app tables, generated Better Auth tables, committed migrations,
guarded local test databases and the maintenance/deploy CLIs. It serves data
only — no HTTP. Times are `timestamptz(3)`, real JSON is `jsonb`, and text IDs
stay text.

## Start here

| File                                 | Why                                                                                                                |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `src/index.ts`                       | `createPgPool`, `createPgDatabase`, `PgDatabase`, `pingDb`; the one int8 parser.                                   |
| `src/schema/app.ts`                  | The hand-written tables from [the table design](../../docs/postgres-design.md); `src/schema/auth.ts` is generated. |
| `src/testing/index.ts`               | Guarded `_test` Postgres databases copied from one migrated template.                                              |
| `drizzle.config.ts`                  | The pg schema and the `drizzle-pg/` output directory.                                                              |
| `scripts/maintenance-environment.ts` | The guarded local/preview/production targets every maintenance CLI opens.                                          |
| `scripts/deploy-preview.ts`          | The one deployment implementation (`deploy:preview --target=preview                                                | production`). |

## Change map

| Intent                                     | Primary                                                          | Also touch                                                                                                                                                                                                                   |
| ------------------------------------------ | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add or change an app table                 | `src/schema/app.ts`                                              | `pnpm db:generate`, then commit `drizzle-pg/`; an index if a cursor reads it                                                                                                                                                 |
| Change an auth table                       | `packages/auth/src/index.ts`                                     | `pnpm --filter @my-tuums/db db:generate:auth`, then `pnpm db:generate`                                                                                                                                                       |
| Add an index for a new list                | `src/schema/app.ts`                                              | the `keysetPage` call in `packages/api` it must mirror; the message lists scope through `conversation_participant_user_idx` and sort the bounded result — `conversation` deliberately carries no ordering index (issue #408) |
| Add or change a ranked-feed snapshot field | `src/schema/app.ts` (`feedRankSnapshot`, `FeedRankSnapshotItem`) | generate a new Postgres migration; update `packages/api/src/feed-rank.ts` (the only reader/writer)                                                                                                                           |
| Add a trigger or other custom SQL          | a new hand-written `drizzle-pg/NNNN_*.sql`                       | preserve it in every later table rebuild; cover it in an API integration test                                                                                                                                                |
| Change how migrations are applied          | `src/migrate.ts`                                                 | `scripts/migrate.ts`, `scripts/deploy-preview.ts`                                                                                                                                                                            |
| Change test-database handling              | `src/testing/index.ts`                                           | `scripts/setup-test-db.ts`, `e2e/global-setup.ts`                                                                                                                                                                            |
| Change the local development database      | `src/development.ts`                                             | `compose.dev.yml`, `apps/server/src/development-server.ts`, `docs/operations.md#local-development`                                                                                                                           |
| Change which resources a CLI may open      | `scripts/maintenance-environment.ts`                             | its test; every CLI that imports it                                                                                                                                                                                          |
| Change deployment ordering or admission    | `scripts/deploy-preview.ts`, `scripts/preview-deploy-checks.ts`  | `docs/operations.md`, `.github/CONTEXT.md`                                                                                                                                                                                   |
| Add a maintenance script                   | `scripts/`                                                       | the `scripts` entry in `package.json`                                                                                                                                                                                        |
| Edit the games fixture                     | `fixtures/games.json`                                            | hand-authored seed data (never generated); `packages/api`'s `games-fixture-contract.test.ts` pins its contract, and its seeder uploads `fixtures/covers/`                                                                    |

## Invariants

- **`native_authorization_code`** holds a native app's one-minute sign-in
  code as a hash (primary key), bound to user, PKCE challenge, redirect and
  platform; rows are deleted on redemption and expired rows on the next
  issuance. `session.client_platform` and `device_name` label native logins
  (migration `0009_native_sign_in`).

- **`user.deletion_*`** (migration `0010_account_deletion`; nullable) hold a
  pending account deletion: `deletion_requested_at` deactivates the account,
  `deletion_scheduled_for` is the promised purge date (partial index
  `user_deletion_scheduled_idx` serves the purge and reminder scans) and
  `deletion_reminded_at` makes the reminder once-only. They are declared as auth
  `additionalFields` (`input: false`, `returned: false`), so
  `patch-auth-schema.ts` also adds the index. `src/account-deletion.ts` is the
  shared cancel.
- **`user.banned` is `NOT NULL DEFAULT false`** (migration `0024_user_banned_not_null`), so "not
  banned" has one value. The generator emits it nullable and `patch-auth-schema.ts` adds the
  constraint. Never write null to it: "not banned" is `false`.
- **`gaming_link_attempt.provider` and `user_gaming_account.provider` allow the same values**
  (`steam`, `riot`, `chesscom` since migration `0025_chesscom_provider` and `faceit` since `0027_faceit_provider`;
  `schema-parity.test.ts`). Widen both together and never narrow them. The attempt's TypeScript type leaves out
  `chesscom` until it can be linked.
- **`post.author_id` is nullable for exactly one reason** (migrations
  `0011_post_account_tombstone` and `0012_account_post_tombstones`): the
  `user_posts_tombstoned` `BEFORE DELETE` trigger on `user` keeps each post of
  the deleted account that another account replied to, at any depth, as a
  tombstone (`author_id` null, `content` empty, `deleted_at` set, likes,
  reposts, bookmarks, edits, notifications and attachments removed, Stream
  videos retired) and deletes the account's other posts with their reply
  subtrees; childless tombstones are deleted upward. The CHECK
  `post_account_tombstone` makes any other null author a refusal. The trigger
  runs before the unchanged `ON DELETE CASCADE` foreign keys and covers every
  deletion path, not only the purge.
- **`gaming_sync_intent` is written only by triggers** (migrations
  `0017_gaming_triggers`, `0020_steam_achievements` and `0028_dota2_match_card`) and, for a link only Gaming has, by the daily drift check
  (`packages/api/src/gaming-reconcile.ts`), one row per link with the latest state
  MyTuums-Gaming must reach. A worker may lease, reschedule and delete a row, and
  deletes it only while `revision` and `desired_state` are the ones it sent.
  - A new `user_gaming_account` sends revision 1. Changing `public_stats_profile`,
    `show_library`, `achievements_consented_at` or `dota2_consented_at` always raises `revision`; the other columns
    send nothing. `0028_dota2_match_card` replaced the trigger and the function of the payload last: copy from there.
  - `achievements_consented_at` is the consent and the setting: a CHECK keeps it with its
    version, on Steam links only. The payload always says `syncAchievements`. `dota2_consented_at` and `syncDota2` are the same.
  - `game_pages_consented_at` (migration `0021_game_pages_consent`) is a consent and a setting in the
    same way, but Core alone decides who sees a game page: it raises no `revision` and queues nothing.
  - `user.banned` and `user.deletion_requested_at` pause: any change to either
    raises `revision` on each of the account's links. `ban_expires` passing changes
    no row, so an expired suspension resumes at the next sign-in, when Better Auth
    clears `banned`.
  - `unlinked` is final. It comes from deleting a link (cascades included) or a
    `verifying` `gaming_link_attempt` with no published link, and publishing that
    link ID afterwards is refused (`gaming_link_ended`, SQLSTATE 23514).
  - Publishing is one transaction: lock the user, then the attempt, insert the link,
    then delete the attempt. A ban and a deletion also take the user first and reach
    the attempt through its session, so the other order deadlocks. End a `verifying`
    attempt by deleting it: moving it to `abandoned` first skips the undo.
- **`post_match_card` holds a Riot or FACEIT player's data, so it never outlives its reasons**
  (migration `0019_post_match_card`). `post_match_card_immutable` refuses every update; only
  insert and delete. It cascades from `post` and from `user_gaming_account`, and
  `post_match_card_released` deletes it when `post.deleted_at` is set, which every tombstone
  does. A new way to empty a post must set that column. `removed_at` keeps the card, because
  a removal can be undone. `pruneExpiredPostMatchCards` (`packages/api`) deletes the rest 13
  months after `match_started_at`. A CS2 map from FACEIT (`game = 'cs2'`, since migration
  `0027_faceit_provider`) is `version` 2, with the end of the map in `match_started_at`. A Dota 2 match (`game = 'dota2'`, since
  migration `0028_dota2_match_card`) is `version` 3. When `dota2_consented_at` becomes null, `post_match_card_dota2_withdrawn` deletes
  those of the link in that transaction, so their insert must hold the link `FOR SHARE`, as for a Steam game below.
- **`scripts/purge-faceit.ts` removes everything of FACEIT's**, for when FACEIT ends our access (docs/operations.md). It deletes
  attempts before links, and leaves the cards and the intents to the cascade and the triggers above.
- **`post_steam_game_card` goes with its link and its post in the same way, and loses its achievement
  counts with the consent** (migration `0022_post_steam_game_card`). It has no age limit. When
  `achievements_consented_at` becomes null, `post_steam_game_card_achievements_withdrawn` erases both
  counts on every card of the link, in that transaction; `post_steam_game_card_immutable` refuses any other
  update. An insert must hold the link `FOR SHARE`: under `FOR KEY SHARE` the withdrawal does not wait for it.
- **Connections are explicit.** No database is constructed at module import;
  callers supply the environment's `DATABASE_URL` and get one client per request
  or Workflow step, not a pool (`withRequestDatabase`). Test databases are guarded
  `_test` Postgres databases.
- **Atomic changes are explicit transactions.** Keep every guard in the same
  transaction as its write, and keep provider I/O (storage, video, AI, email)
  outside it.
- **App tables stay in `src/schema/app.ts`.** `src/schema/auth.ts` is
  regenerated wholesale (`db:generate:auth` runs the better-auth CLI, then
  `scripts/patch-auth-schema.ts`, whose header says what it patches); anything
  hand-written there is destroyed.
- **Migrations are committed, append-only and never run at Worker startup.** The
  deployment command applies them once, before the Workers are replaced
  ([operations](../../docs/operations.md#migrations)). The deployed baseline is never regenerated or reset.
- **Custom SQL survives table rebuilds.** Drizzle Kit cannot express some of
  what the app needs (functions, triggers). Hand-written migrations own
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
- **Timestamps are `timestamptz(3)`.** Drizzle decodes them to `Date`; raw SQL
  compares keyset halves as row values and reads the clock with
  `clock_timestamp()` after a lock (`now()` is transaction start).
- **Indexes mirror the cursors.** Every index is ordered to match the keyset
  comparison in `packages/api`; `post_created_idx` is deliberately partial
  (top-level posts only). A paginated list without its index is a table scan.
- **The two handle columns cannot diverge.** Migration `drizzle-pg/0001_triggers.sql` installs the
  triggers that lowercase `username` and derive `display_username` on every
  write, so auth hooks and direct writers share one boundary.
- **Cleanup debt outlives its owner.** Video, media and catalog-cover cleanup is
  recorded by database triggers inside the transition that creates it (cancel,
  supersede, post or account cascade) and has no owner foreign key; intents
  hold IDs and retry timestamps, never text. Provider I/O happens outside the transaction.
  No trigger covers a deleted link card, so the 90-day sweep
  (`deleteStaleLinkCards` in `packages/api`) writes those intents itself.
- **Video state.** Rows require a creator identity and keep a private upload
  capability, provider UID, deadline and verified Stream metadata; publication's
  first transaction statement latches author/target/deadline eligibility, and a
  published row without a post ID is playable only through a message attachment.
- **A rank snapshot is viewer-owned, scope-bound and content-free (issue #305).**
  `feedRankSnapshot` holds ordered IDs with repost attribution, never post text;
  expiry is enforced by the reader, and rows are reaped opportunistically.
- **Test execution has no remote path.** `src/testing/index.ts` applies committed
  migrations to a loopback `_test` database only. No maintenance CLI touches hosted
  data without `--environment=preview|production` and a `DATABASE_URL` matching
  `pg-environments.json`; the ones that open the bucket or queue a sync also need
  `--remote`.

## Migrations

`drizzle-pg/` is the committed Postgres migration set: `0000_init.sql` is the
Drizzle-generated baseline, `0001_triggers.sql` the hand-written triggers,
`0002_unaccent.sql` and `0003_search_fold.sql` the search fold (replaced by the
hand-written `0013_search_fold_plpgsql.sql`, made `IMMUTABLE` in `0023`), and later files
Drizzle-generated except where noted as hand-written. `0018_post_hashtags_gin.sql`
is both: the generated index needs the hand-written function above it. So is
`0019_post_match_card.sql`: the generated table, then its two triggers, and
`0020_steam_achievements.sql`: the generated columns, then both triggers of `0017` again, and
`0022_post_steam_game_card.sql`: the generated table, then its three triggers, and
`0023_post_search_trgm.sql`: `pg_trgm`, the generated index, then its statistics, and
`0024_user_banned_not_null.sql`: the backfill of `user.banned`, then the generated constraint, and
`0026_user_search_trgm.sql`: the generated indexes, then the statistics of the name index, and
`0027_faceit_provider.sql`: the generated statements, reordered to lock the attempts, then the links, then
the match cards, as publishing a link, posting a card and an unlink do, so that they do not deadlock with it, and
`0028_dota2_match_card.sql`: the generated statements, reordered in the same way, then the revision trigger and
the payload function of `0020` again, and the withdrawal trigger.

**`post_search_idx` and `post_search_stats` go together.** Drizzle Kit does not see the
statistics, so a migration that rebuilds `post` or changes the indexed expression must
create them again and `ANALYZE post`, or a search for a common word reads every match. One
that changes what `mytuums_search_fold` returns must also `reindex index post_search_idx` and
`user_name_search_idx`, then `ANALYZE post` and `ANALYZE "user"`.

**`user_name_search_idx` and `user_username_search_idx` serve one search** (`matchesUserQuery`), so drop
or rebuild them together: with one missing, Postgres reads every account again. `user_name_search_stats`
is as invisible to Drizzle Kit as the post statistics. `scripts/patch-auth-schema.ts` adds both indexes to
the generated `auth.ts`.

`scripts/migrate.ts` runs them under a 10-second `lock_timeout`: every later query
on a table waits behind a blocked schema change, so a migration stuck behind a long
query gives up, rolls back and says so. Run it again later.

A migration that ran anywhere is final. Drizzle compares only dates, so it would skip,
without an error, a migration older than the newest one a database ran and one that was
changed after it ran. `assertMigrationHistory` refuses both, in `scripts/migrate.ts` and
early in a deploy ([what to do then](../../docs/operations.md#migrations)).

## Postgres layout

The schema and migrations live in `src/schema/` and `drizzle-pg/`. 46 tables (the design's 43 minus `rate_limit`,
`post_media_upload` and the three `game_catalog_*` tables, plus
`game_catalog_lease`, `environment_identity`, `native_authorization_code` and the
three gaming tables, `post_match_card` and `post_steam_game_card`), auth tables hand-copied from the `auth` CLI's pg-adapter
output with `timestamptz(3)`, and text IDs throughout.

| Path                           | What it is                                                                                                                                |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `src/schema/`                  | `pgTable` schema; `src/schema/auth.ts` mirrors Better Auth 1.7.30's pg adapter, `src/schema/app.ts` is the design                         |
| `src/index.ts`                 | Explicit pool + database; parses int8 as a number in one place                                                                            |
| `src/migrate.ts`               | `runPgMigrations(pool, folder)` through Drizzle's own ledger                                                                              |
| `src/testing/index.ts`         | `createPgTestDatabase()` — copies a migrated template, drops the copy                                                                     |
| `drizzle-pg/0000_init.sql`     | Drizzle-generated DDL for the whole schema                                                                                                |
| `drizzle-pg/0001_triggers.sql` | The 13 hand-written trigger functions and triggers (`0012` adds `user_posts_tombstoned`; `0014` lets a deleted message's text be emptied) |

- **Five D1 triggers are gone on purpose.** `user_delete_post_tree` is replaced by
  `post.parent_id ... ON DELETE CASCADE`; `game_favorite_move_count`,
  `link_card_media_deleted`, `game_cover_deleted` and `stream_video_deleted` were
  checked against the code before dropping. New code that deletes such a row must
  queue its files itself, as the link-card sweep does.
- **The 13 kept triggers behave as they did on D1, with one exception:** since `0014`,
  `message_content_immutable` lets a deleted message's text be emptied. Functions pin
  `search_path = ''` and name `public.` explicitly.
- **List indexes are declared ascending.** Postgres reads a btree backwards for the
  DESC keyset walks; `src/lists.test.ts` pins the planner choice with EXPLAIN.
- **Test databases are guarded.** `src/testing/index.ts` refuses any name not ending in
  `_test` and any host other than localhost, and copies every per-file database from
  one template migrated once per migration-set hash. Column defaults use `now()`.
  Worktrees share one local server, so names carry a mark made from the checkout's
  path and `pnpm db:test:setup` drops only its own checkout's leftovers.
- **Local server.** `pnpm dev` starts `compose.dev.yml` (image pinned by digest,
  `127.0.0.1:55434`, named volume `mytuums-dev-data`, database
  `mytuums_development`) and migrates it through `src/development.ts`; the
  same module refuses non-loopback hosts and `_test` names. `pnpm dev:db:down`
  stops it and `pnpm dev:db:reset` drops and recreates the database after a
  typed confirmation. The test suite uses `compose.postgres.yml` separately
  (Postgres on `127.0.0.1:55432`, tmpfs data, and PgBouncer in transaction mode on
  `127.0.0.1:55433`; CI sets `PG_TEST_PORT=0` for free ports). The API suites set
  `PG_TEST_POOLED`, so they reach Postgres the way production does: session state fails
  in a test. Creating, migrating and dropping stay direct. `pnpm verify:ci` does not need either server; the
  Postgres suites run as `pnpm db:test:setup` then
  `pnpm test:integration` (root, which also runs the server and jobs database suites).
- **`resolvePeersFromWorkspaceRoot: true`** in `pnpm-workspace.yaml` keeps one
  drizzle-orm instance: `@types/pg` in this package's devDependencies would otherwise
  give it a second peer-resolution variant and break every consumer's typecheck.

## Maintenance and deploy tooling

- `scripts/admin.ts` backs `pnpm db:promote <username> <role>` (bootstrap-only:
  refuses once an admin exists, atomically) and `pnpm db:grant:founder <username>`
  (refuses a re-grant; capped at three holders). Both always need
  `--environment=development|test|preview|production` and refuse `--remote`.
- `scripts/maintenance-environment.ts` (`resolveMaintenanceEnvironment`,
  `openMaintenanceMedia`) binds local resources by
  default. Preview and production require `--remote` plus the environment,
  validate the exact app/Postgres/R2 tuple against `pg-environments.json` and
  load no `.env`; a media command cannot combine one environment's bucket with
  another database. Node-only: never import it into a Worker.
- `scripts/deploy-preview.ts` (`pnpm --filter @my-tuums/db deploy:preview --target=preview|production`)
  is the one deployment implementation. Admission, ordering and the CI gates are in
  [operations](../../docs/operations.md#cloudflare-deployment); its refusals are
  tested in `scripts/preview-deploy-checks.test.ts`. Its first step,
  `resolveMaintenance` (`scripts/deploy.ts`, tested in `src/deploy.test.ts`),
  keeps a write freeze: no `--maintenance` flag means read the live mode, never
  default to `off`. Its last waits until `/health` names the release it gave the app.
- `scripts/reuse-proof.ts` answers CI's push runs: were these exact files already
  tested on a pull request? The proof is `requireTestedTree` in
  `scripts/preview-deploy-checks.ts`, which the deploy also runs for itself
  ([operations](../../docs/operations.md#reused-results)).
- `scripts/rehearse-recovery.ts` (`pnpm --filter @my-tuums/db db:rehearse:recovery`)
  rehearses a Postgres recovery between two fresh loopback `_test` databases:
  migrate a source, seed it, copy every table into a freshly migrated target,
  compare, re-run migrations, then exercise the handle, cascade, favorite-count
  and cleanup triggers. It accepts no target or `--remote` and opens no real resource.

## Dependencies and boundaries

| Subpath                                                     | Exports                                                    | Consumers                                                   |
| ----------------------------------------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------- |
| `.`                                                         | `createPgPool`, `createPgDatabase`, `PgDatabase`, `pingDb` | `packages/api`, `packages/auth`, `apps/server`, `apps/jobs` |
| `./schema`                                                  | tables, and the relations Better Auth's joins read         | `packages/api`, `e2e`                                       |
| `./migrate`                                                 | `runPgMigrations`                                          | `scripts/migrate.ts`                                        |
| `./grants`                                                  | `applyAppGrants`                                           | `scripts/grant.ts`                                          |
| `./environment-identity`                                    | the environment marker read/write                          | deploy/grant CLIs, `apps/server`                            |
| `./database-url`                                            | `readDatabaseUrl` and the hosted URL rules (6432, TLS)     | Workers, maintenance CLIs                                   |
| `./request-database`                                        | the per-request Worker database (`withRequestDatabase`)    | `apps/server`, `apps/jobs`                                  |
| `./testing`                                                 | guarded `_test` Postgres databases, `pgTestUrl`            | `src/*.test.ts`, `packages/api` tests, `e2e`                |
| `./development`                                             | local development create/migrate/reset lifecycle           | `pnpm dev`, `pnpm dev:db:reset`                             |
| `./maintenance-environment`, `./target`, `./confirm`        | guarded CLI targets and the typed confirmation             | Node maintenance CLIs                                       |
| `./promote`, `./grant-founder-badge`, `./stamp-join-badges` | bootstrap and badge-stamping helpers                       | `scripts/admin.ts`, `packages/auth`, API tests              |

`./request-database` takes an optional `onQueryTrace`, which wraps each query with
its verb. `createRequestScope` also takes `onBackgroundError`, which receives what a
background task rejected with (by default its class and SQLSTATE are logged as
`background_task_failed`). `withRequestDatabase` has no background tasks: its caller
awaits everything and gets every error. A transaction's `BEGIN` waits for the next
statement and leaves in one write with it, so it costs no round trip. A query started
before the transaction is never part of it. One started while it is open is: a request
has a single connection.

This package must not import `packages/api` or `packages/auth` — the dependency
direction is one way. It may import the dependency-free `packages/observability`.

## Generated files

| Path                 | Generator                                     | Committed                                            |
| -------------------- | --------------------------------------------- | ---------------------------------------------------- |
| `src/schema/auth.ts` | `pnpm --filter @my-tuums/db db:generate:auth` | yes                                                  |
| `drizzle-pg/`        | `pnpm db:generate`                            | yes — generated DDL plus the hand-written migrations |

## Verification

`pnpm db:generate` for schema changes, then `pnpm --filter @my-tuums/db db:check`,
scoped lint and typecheck. Review the generated SQL as well as its metadata.
Schema behaviour is exercised through the API's real-Postgres integration suites
(`pnpm db:test:setup` then `pnpm test:integration`); the badge and bootstrap
suites exercise the administrative invariants against the same local Postgres,
and `pnpm --filter @my-tuums/db test:unit` runs the script tests.

`pnpm --filter @my-tuums/db test:integration` needs the local server
(`pnpm db:test:setup` first; `pnpm --filter @my-tuums/db db:test:down` stops it). It covers migration
idempotency and `drizzle-kit generate` drift, the schema parity audit, every
kept CHECK and trigger (positive and refused), the new unique keys, account and
5,000-reply deletion, NUL/ordering/millisecond/count behaviour, the list queries'
EXPLAIN plans.

## Further reading

- [docs/architecture.md](../../docs/architecture.md) — schema split and migration lifecycle.
- [docs/operations.md](../../docs/operations.md) — how migrations and deploys run.
- [docs/security.md](../../docs/security.md) — the test-database guard.
