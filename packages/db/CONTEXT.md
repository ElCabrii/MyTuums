# packages/db context

`src/index.ts` exports `createDatabase(binding)`, `Database` and `pingDb(db)`,
with no global connection. `Database` excludes interactive
transactions. SQLite schema and generated auth tables use epoch milliseconds.
Generate/check D1 migrations through `drizzle.d1.config.ts`; the old `drizzle/`
folder is historical PostgreSQL DDL. `src/testing/d1.ts` supplies ephemeral local
workerd databases. Founder grants and bootstrap promotion use D1 through
`scripts/admin.ts`; committed migrations use `scripts/migrate.ts`. `db:test:setup` validates an
ephemeral D1 binding. `@my-tuums/db/maintenance-environment` exposes the guarded,
Node-only administration connection to maintenance CLIs; never import it into a
Worker. It binds local resources by default. Preview and production require
both `--remote` and an explicit environment, validate their exact app/D1/R2
tuple, and load no `.env` or unrelated app bindings. Media commands cannot
combine one environment's bucket with another database.
The PostgreSQL config, direct schema-push/Studio commands and test-URL helpers
were removed during the native migration. Use committed D1 migrations.
`scripts/rehearse-recovery.ts` owns the local SQL recovery rehearsal. It creates
two fresh `_test` databases, exports/imports through the installed Wrangler CLI,
compares schema/data and exercises restored triggers. It accepts no target or
remote option, loads no environment files and removes its own temporary files.
It does not open the application's local or hosted resources.
See [operations](../../docs/operations.md#migrations) for the active migration
workflow. The map below records native ownership and invariants.

The native migration baseline is `drizzle-d1/0000_cloudflare_initial.sql`;
`0001_database_invariants.sql` owns handle normalization, the two expression
indexes Drizzle Kit cannot generate correctly, and `user_delete_post_tree`.
Account deletion materializes its full reply descendant set and deletes that
set atomically. The parent foreign key uses NO ACTION: a recursive cascade
exceeds D1's trigger depth on long conversations. Other authors' quotes and
unrelated posts survive. Normal post deletion remains a tombstone. Preserve
these custom invariants whenever rebuilding tables or regenerating a baseline.

`0002_game_favorite_counts.sql` backfills the public game favorite count and
maintains it on favorite insertion, deletion and game reassignment. These
triggers also run for account-deletion cascades. Application writes must not
adjust the counter separately; catalog refreshes preserve it.

Before deployment, the baseline was regenerated from the current schema when video
ownership moved fully to Stream. It includes media intents, catalog versions,
Workflow intents and Stream state. The remaining migrations are custom SQL:
`0003_media_cleanup_triggers.sql` for profile/link/post images,
`0004_game_cover_cleanup.sql` for catalog covers, and
`0005_stream_cleanup_triggers.sql` for video termination/orphan cleanup.
The previous experimental migration sequence was never applied remotely. The
original seven migrations, through `0006_durable_moderation_email.sql`, were
validated before the preview and production cutovers. The current history also
includes `0007_private_messages.sql`. Evolve the deployed baseline with new
committed migrations; never regenerate or reset it.
Historical PostgreSQL migrations under `drizzle/` remain unchanged.

Video rows require a creator identity and retain a private upload capability,
provider UID, deadline and verified width/height/duration/caption metadata.
Ready/published rows require valid Stream metadata; no source object, multipart
ID, leased encoding attempt, rendition inventory or source-deletion flag remains.
`post_attachment.byte_size` for videos is the accepted upload size, since Stream
does not expose a derivative inventory. Cleanup has no owner/video foreign key.
State transitions and account/post cascades capture its provider UID or opaque
creator lookup target; retirement of terminal rows must not recreate cleanup.

Publication's D1 batch first latches author/target/deadline eligibility. Its
intermediate published state has no post ID until the same batch inserts the
post and effects and attaches its ID; no caller can observe that intermediate
state. A committed published row without a post ID is playable only when referenced
by a message attachment; otherwise it is an orphan.
Failure commits its notification, pending-text erasure and cleanup together.
Provider operations always happen outside the database transaction.

Catalog versions stage invisible rows and atomically update the permanent game
projection and active pointer. Stable IDs preserve favorites and hashtag keys.
Immutable cover paths and upload intents protect in-flight PUTs; the cover
trigger captures superseded storage in the publication commit.
Migration `0017_fantastic_mentor.sql` adds `game_summary_translation`, keyed by
game and locale. It retains the exact source summary beside each translation;
catalog publication never overwrites these derived rows. API reads and conditional
writes enforce source freshness, and game deletion cascades to translations.
Workflow scheduling intent also commits with its source transition. Intents
contain IDs and retry timestamps, never text/captions, and have no owner FK.
Dispatch acknowledgement proves instance creation, not completion.

## Responsibility

The D1 + Drizzle data layer: explicit binding-based database construction,
hand-written app tables, generated Better Auth tables, committed migrations and
ephemeral local workerd test databases. It serves data only — no HTTP. Native
maintenance and deployment CLIs use guarded D1/R2 environment selection.

## Start here

| File                   | Why                                                                           |
| ---------------------- | ----------------------------------------------------------------------------- |
| `src/index.ts`         | `createDatabase(binding)`, `Database` and `pingDb(db)`; no global connection. |
| `src/schema/app.ts`    | The hand-written tables; its comments record the load-bearing choices.        |
| `src/testing/d1.ts`    | Isolated local D1 databases with actual committed migrations.                 |
| `drizzle.d1.config.ts` | The native schema and migration output directory.                             |

## Change map

| Intent                                     | Primary                                                          | Also touch                                                                                                                                                                                                                   |
| ------------------------------------------ | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add or change an app table                 | `src/schema/app.ts`                                              | `pnpm db:generate`, then commit `drizzle-d1/`; an index if a cursor reads it                                                                                                                                                 |
| Change an auth table                       | `packages/auth/src/index.ts`                                     | `pnpm --filter @my-tuums/db db:generate:auth`, then `pnpm db:generate`                                                                                                                                                       |
| Add an index for a new list                | `src/schema/app.ts`                                              | the `keysetPage` call in `packages/api` it must mirror; the message lists scope through `conversation_participant_user_idx` and sort the bounded result — `conversation` deliberately carries no ordering index (issue #408) |
| Add or change a ranked-feed snapshot field | `src/schema/app.ts` (`feedRankSnapshot`, `FeedRankSnapshotItem`) | generate a new D1 migration; update `packages/api/src/feed-rank.ts` (the only reader/writer)                                                                                                                                 |
| Change how migrations are applied          | `src/migrate.ts`                                                 | `scripts/migrate.ts`, `../../apps/server/wrangler.jsonc`                                                                                                                                                                     |
| Change test-database handling              | `src/testing/d1.ts`                                              | `scripts/setup-test-db.ts`, `e2e/global-setup.ts`                                                                                                                                                                            |
| Add a maintenance script                   | `scripts/`                                                       | the `scripts` entry in `package.json`                                                                                                                                                                                        |
| Edit the games fixture                     | `fixtures/games.json`                                            | hand-authored seed data (never generated); `packages/api`'s `games-fixture.test.ts` pins its contract, and its seeder uploads `fixtures/covers/`                                                                             |

## Invariants

- **Video lifecycle state outlives its owner.** Pending text/captions are
  outside `post` and cascade with their author. Stream cleanup and failure
  notices retain their opaque video ID independently. Terminal state changes
  record cleanup in database triggers, including account and post cascades.
- **Connections are explicit.** No database is constructed at module import;
  callers supply the environment's D1 binding. Test databases are ephemeral
  Miniflare/workerd instances, isolated per integration file.
- **App tables stay in `src/schema/app.ts`.** `src/schema/auth.ts` is
  regenerated wholesale; anything hand-written there is destroyed.
- **`src/schema/auth.ts` is generated.** Regenerate it with
  `pnpm --filter @my-tuums/db db:generate:auth`, which runs the better-auth CLI
  and then `scripts/patch-auth-schema.ts`. That script's header explains what
  it patches and why.
- **Composite primary keys are the idempotency mechanism.** Uniqueness for
  likes, reposts, follows, reports, blocks and stamped badges lives in the
  PK, so handlers use `onConflictDoNothing` instead of a read-then-write
  race. Badge stamps additionally upgrade in place — one row per tiered
  family, the crossing that earns a higher tier deleting the lower one
  (packages/api/src/badge-stamping.ts) — and the join badges are stamped
  exclusively (the higher of the tiers the rank earned). The
  `user_badge.badge` check constraint repeats the badge catalog
  (`BADGE_IDS` in `@my-tuums/api/badges`) as a SQL literal, and
  `src/stamp-join-badges.ts` repeats the join family's ranks and ids — the
  dependency points one way, so keep the copies in step.
- **A quote reference is deliberately FK-less.** `post.quoted_post_id` names
  another post, but a hard delete of that row (today, through its author's
  account cascade) must not delete the quoting author's own post. Readers
  resolve the reference and render the embedded post as unavailable when the
  target row is gone. Quote references must not participate in the account
  deletion trigger's reply-descendant traversal.
- **Timestamps use integer epoch milliseconds.** Drizzle decodes them to
  `Date`; raw SQL uses the same millisecond scale for keyset cursors and clocks.
- **Indexes mirror the cursors.** Every index is ordered to match the keyset
  comparison in `packages/api`; `post_created_idx` is deliberately partial
  (top-level posts only). Adding a paginated list without its index turns a
  page fetch into a table scan.
- **Migrations are committed and shipped**, applied once by the pre-deploy
  step — never at server boot, where N replicas would race the same DDL.
- **The two handle columns cannot diverge.** Custom migration 0001 owns
  insert/update normalization triggers; auth hooks and direct writes share
  the same lowercase database boundary.
- **Test execution has no remote connection path.** `src/testing/d1.ts`
  applies committed migrations to an ephemeral binding. Maintenance CLIs
  require explicit `--remote --environment=preview|production` for hosted data.
- **A rank snapshot is viewer-owned, scope-bound, and content-free (issue
  #305).** `feedRankSnapshot` holds ordered IDs with repost attribution
  (`FeedRankSnapshotItem[]`), never post text; the scope check constraint pins
  `global`/`following`/`discover`, and `q`/`gameSlug`/`gameHashtagKey` pin the
  filters the order was built under. The two indexes serve the two maintenance
  reads — the viewer's rows by expiry (per-viewer trim) and all rows by expiry
  (bounded global sweep) — and `viewerId` cascades with the account. Expiry is
  enforced by the reader, not the schema: the row stays servable until
  `expiresAt`, then is refused and reaped opportunistically.
- **Bound work per pass and preserve atomicity.** D1 batches replace
  interactive transaction callbacks; `Database` omits `.transaction` so an
  old caller cannot silently run a non-atomic compatibility implementation.

## Dependencies and boundaries

Source subpaths are compiled or inlined by their consumers. Admin commands use
`scripts/maintenance-environment.ts`: it validates the selected application
configuration and opens only its D1/R2 bindings. Commands default to isolated
local state. Preview and production require explicit `--remote` selection and
Wrangler authentication. No `.env` is loaded.
They do not expose an HTTP administration route. Founder grants atomically enforce
three holders; bootstrap promotion atomically refuses all changes after the first
admin exists, including concurrent invocations. Provider/SQL errors are not printed.

| Subpath                     | Exports                                   | Consumers                                       |
| --------------------------- | ----------------------------------------- | ----------------------------------------------- |
| `.`                         | `createDatabase`, `Database`, `pingDb`    | `packages/api`, `packages/auth`, `apps/server`  |
| `./schema`                  | tables and relations                      | `packages/api`, `e2e`                           |
| `./testing/d1`              | guarded ephemeral D1 runtime              | native integration fixtures                     |
| `./maintenance-environment` | guarded local/preview/production bindings | Node maintenance CLIs                           |
| `./migrate`                 | `runMigrations`                           | `scripts/migrate.ts`                            |
| `./promote`                 | `promoteUser`                             | `scripts/admin.ts`                              |
| `./grant-founder-badge`     | `grantFounderBadge`                       | `scripts/admin.ts`, API badge integration tests |
| `./stamp-join-badges`       | `stampJoinBadges`                         | `packages/auth` (the user-create hook)          |

This package must not import `packages/api` or `packages/auth` — the
dependency direction is one way.

## Generated files

| Path                 | Generator                                     | Committed                           |
| -------------------- | --------------------------------------------- | ----------------------------------- |
| `src/schema/auth.ts` | `pnpm --filter @my-tuums/db db:generate:auth` | yes                                 |
| `drizzle-d1/`        | `pnpm db:generate`                            | yes — native schema plus custom SQL |

## Verification

Use `pnpm --filter @my-tuums/db db:generate` for schema changes, then
`pnpm --filter @my-tuums/db db:check`, scoped lint and typecheck. Generation
writes native D1 SQL and snapshots; review the SQL as well as metadata. Custom
triggers must survive table rebuilds. Schema behavior is exercised through the
API's real-D1 integration suites. The badge and bootstrap integration suites
exercise administrative invariants against real D1.

## Further reading

- [docs/architecture.md](../../docs/architecture.md) — schema split and migration lifecycle.
- [docs/operations.md](../../docs/operations.md) — how migrations run in production.
- [docs/security.md](../../docs/security.md) — the test-database guard.

## Preview migration

`scripts/preview-import.ts` converts the explicit preview snapshot offline, checks
all rows and foreign keys, and emits a new D1 SQL artifact with the native migration
ledger. `scripts/prepare-preview-import.ts` is its guarded CLI; importer tests use
Node’s test runner through `pnpm --filter @my-tuums/db test:unit`. See
[the preview migration record](../../docs/cloudflare-preview-migration.md).
`db:migrate --remote --environment=preview` uses the exact preview resource pair
from `apps/server/wrangler.preview.jsonc`; the default remains local. Never use the full
snapshot importer against an environment that is accepting writes.

`deploy:preview` gates a clean allowed branch against the exact commit’s latest
GitHub Actions results: `Fast checks` for preview; `Verify`, `E2E tests` and
`Docker image builds` for production. It
waits up to thirty minutes for newer pending checks on that commit; failed,
cancelled, skipped, missing or foreign checks still refuse deployment immediately. Production
requires `main`; preview requires `release/**`. Retired migration targets and
all other branches are refused. It then builds and
deploys migrations, the private link fetcher, jobs and app in order; production
also deploys branding. `preview-deploy-checks.test.ts` covers refusals
for invalid target branches and missing, foreign, superseded or failed checks.
GitHub Actions invokes the command automatically after the target's required jobs pass
on a push; it does not cut over domains, freeze source writes or start schedules.

## Production migration administration

`openProductionDatabase` validates the fixed production Worker/account/D1/R2
configuration before opening D1 alone. It cannot bind the archive bucket.
`db:migrate --environment=production --remote` applies the existing committed
native migrations. `db:prepare:preview --environment=production` runs the same
offline converter with the production Railway environment UUID and
`mytuums-production` Stream creator namespace; cross-environment snapshots fail.
The command name remains compatible with the completed preview migration.
See [production execution](../../docs/cloudflare-production-migration.md) for
resource identities, backups and cutover gates.

## Message media migrations

`0008_message_media.sql` adds `message_attachment` and permits empty message
bodies; the send procedure enforces text-or-media across the two tables.
`0009_special_shiva.sql` adds unique media-path/video indexes and changes the
video foreign key to SET NULL so failed-video cleanup preserves the message.
`0010_message_media_cleanup.sql` records image/voice and video cleanup on hard
attachment deletion, including account cascades. Message tombstones retain
attachments for reports. The Stream cleanup trigger distinguishes a lost post
reference from a published message video, which legitimately has no post ID.
Preserve these custom triggers when rebuilding attachment or video tables.

## Message encryption rollback

Migrations 0015/0016 retire the unreleased encryption feature without rewriting
the migration history. Encrypted preview/test messages are deleted through the
existing attachment cleanup triggers; plaintext messages, report evidence and
participant state for retained conversations survive. Encryption-only threads
are removed and mixed threads regain their last plaintext message timestamp.
The key/recovery tables and envelope column are dropped; message bodies remain
immutable. Apply these migrations before deploying the matching Worker/SPA.

## Group messaging migration

Migration 0018 relaxes the direct pair columns only for named groups and adds
membership/invitation state alongside participant inbox status. Existing direct
participants default to joined without changing request state or read cursors.
D1 cannot disable foreign keys for a parent rebuild: this migration backs up
and restores participants, messages and attachments, temporarily suspending
attachment deletion triggers within the same atomic batch. It must neither
lose history nor enqueue cleanup for retained media. The populated migration
test verifies both preservation and subsequent real account-deletion cleanup.

## App sign-in migration

`0019_simple_impossible_man.sql` adds `app_authorization_code` (hashed,
single-use app sign-in codes that cascade with the account) and the nullable
`session.client_id` column generated from `packages/auth`'s session
`additionalFields`. Browser sessions keep `client_id` null.

## App push migrations

`0020_empty_naoko.sql` adds `push_device` (one FCM or APNs token per session,
unique token, cascading with session and account) and its queues
`push_device_delivery` (per device and notification) and `push_device_message`
(per device and conversation). `0021_push_device_triggers.sql` is hand-written:
`notification_enqueue_device_push` records an obligation in the notification's
own transaction, and `message_enqueue_device_push` upserts one row per device
and conversation for the other joined, non-pending participants, so a burst
collapses to the newest message. Browser push tables are unchanged. Preserve
both triggers when rebuilding `notification`, `message`,
`conversation_participant` or `push_device`.
