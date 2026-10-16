# packages/api context

## Cloudflare runtime

`src/sql.ts` decodes SQLite JSON projections from text or SQL null through the
caller's Zod schema. It does not retain the old PostgreSQL already-decoded-object
fallback. Existing feed/media/notification/moderation reads verify the native
representations. Badge fixtures use bounded JSON batches for D1 parameter limits.
The founder command accepts an explicit database and atomically limits grants;
the badge suite exercises competing grants. `bootstrap.int.test.ts` checks that
concurrent promotion cannot appoint multiple admins or change roles afterward.

`src/object-storage.ts` owns the native object contract. API context, profile/post
uploads, game fixtures and cleanup use it directly; signed URLs belong only to
legacy S3 delivery. `createR2Storage` implements the maintenance extension, while
API context exposes no listing or bulk deletion. `src/cloudflare-app.ts` is the
application Worker's import surface; `apps/server/worker/api.ts` binds its real
router and per-request auth context through oRPC's fetch adapter, preserving the
client's CSRF header requirement. Native file inputs use `z.instanceof(File)` so
they retain the actual Worker File type and reject non-file values.

Moderation mail delivery, including appeal review, carries the generated request
ID through its context and logs only `moderation_email_failed` plus that ID.
Provider errors and recipients must not enter diagnostics. Failed post-upload
cleanup likewise emits only `post_attachment_cleanup_deferred` while preserving
the original upload failure. The existing moderation-effects integration case and
`src/post-media-write.test.ts` exercise those failure paths.

The shared link guard and parser remain in `src/link-card-http.ts`; its Node
DNS/Undici transport is isolated in `src/link-card-node.ts`. The private Cloudflare
Container in `apps/link-fetcher` reuses this transport. Never import it into the
application Worker. `openGuardedLinkResponse` and `readCappedLinkBody` expose the
same one-hop admission and bounded body rules to that internal HTTP bridge.

The shared fetch deadline includes DNS resolution. A late lookup cannot initiate
a request, and a late response is cancelled. Redirects and status/content-type
refusals cancel unread bodies; cancellation is not awaited past the deadline.
Native transports should consume the optional lookup AbortSignal. They still
must enforce the address policy at connection time, independently of preflight.

Appeal capabilities use asynchronous Web Crypto HMAC signing/verification in
`src/appeal-token.ts`. The entrypoint must construct a signer with its explicit
secret and supply `ApiServices.appealToken`; there is no environment lookup or
built-in fallback. Moderation effects also receive this deployment's `webOrigin`
for emailed appeal links. All moderation builders now receive the same explicit
origin from `renderModerationEmail` at delivery, including inverse,
case-resolution and appeal-review notices. `PendingEmail` identifies a committed
D1 notice; it no longer contains a request-local callback. The format and seven-day expiry are preserved. Unit
compatibility checks use Node HMAC independently; the server's native appeal
fixture executes the real signer in workerd without Node compatibility.

Rate admission is asynchronous. All procedure middleware and both appeal
branches await `RateLimiter.consume` before continuing. The interface exposes
only admission; memory reset/size belong to the isolated test factory.
`src/distributed-rate-limit.ts` maps policy/caller keys to opaque Durable Object
names and propagates failed admission. `apps/server/worker/rate-limit-counter.ts`
owns the persistent atomic counter. The native application entrypoint now injects it alongside the separate
persistent Better Auth counter. Production and preview each bind independent namespaces.

Immediate post publication now uses D1's atomic batch API in
`src/post-publication.ts`. Post/attachment inserts, reply or quote notices,
and consumption of an image upload intent succeed or roll back together.
`src/post-media-upload.ts` records immutable image keys before storage writes;
the intent has no account/post foreign key and expires after 30 minutes.
Publication checks expiry inside its batch. Cleanup retains failed work for
retry, and inventory reconciliation covers late storage writes.

Reconciliation must read `readMediaReferences` after listing objects. Its
single SQL snapshot covers pending uploads and all committed image references;
separate reads can miss the handoff. Never delete uploaded objects on a failed
publication acknowledgement, since the database might already have committed.
Profile and link-card uploads use `src/media-intents.ts` with the same expiry
rule. Database triggers capture superseded images and account/post cascade
cleanup in that transition's transaction. Post tombstones remove image
attachments in the tombstone batch. Cleanup debt has no owner foreign key;
failed storage removals remain retryable. The jobs Worker wires bounded recovery and native R2 operations.
The native Images/R2 delivery adapter lives in `apps/server/worker/media.ts`;
the deployed HTTP entrypoint uses it. The narrow
`@my-tuums/api/image` export shares key and raster validation with that Worker
without importing the legacy S3/Sharp media resolver. See
[the Worker context](../../apps/server/worker/CONTEXT.md) for delivery and cache rules.

`src/jobs.ts` records scheduling intent in the source transition's D1 batch.
Video submission now commits private text, its queued state and a stable
`video-<id>` job together, with a database-clock 30-minute deadline. Dispatch
follows commit. If creation acknowledgement is lost, the dispatcher checks the
existing Workflow's status before marking it dispatched; unconfirmed work backs
off and remains due. Recovery considers at most 50 jobs. The intent has no owner
foreign key and contains only IDs. A dispatched stamp proves instance creation,
not job completion. `monitorDispatchedJobs` visits fifty due instances, retires
confirmed completion and restarts errored instances with backoff. Unknown status
retains the intent; paused/terminated instances require operator action. Each
dispatcher/monitor selects only the kinds for which its Worker has bindings.
`apps/jobs` wires video, game-sync and maintenance Workflows plus minute Cron
recovery, daily game sync and daily R2 inventory reconciliation.

`src/stream.ts` is the native provider adapter: status, caption upload and deletion
use the Stream binding. Tus creation and creator-filtered recovery use the REST
API because the binding lacks those operations. Videos require signed playback
from creation; creator metadata is an environment namespace plus opaque video ID.
Status refuses a public or differently owned video; deletion cannot cross that
ownership boundary. The adapter uses bounded responses and content-free errors.
`src/video-uploads.ts` and the video router now use this adapter. A 24-hour
D1 owner/creator record precedes provider creation. Only the author can obtain
the tus capability, and upload completion checks authenticated provider status;
it never submits a post. The browser resumes HEAD/PATCH uploads from Stream's
confirmed byte offset. The deployed Worker constructs this adapter.

`src/stream-cleanup.ts` expires up to 50 abandoned uploads and handles ten due
cleanup records per pass. The regenerated baseline and migration 0005 capture provider identity and
cleanup in cancellation/account/post transitions, including late create replies.
Deletion retries use the pre-recorded creator identity to find unknown UIDs.
Keep empty cleanup records for 24 hours from creation, checking hourly, to catch
late visibility after an ambiguous create; failed deletions back off and retain
their record. This is a conservative recovery window to validate remotely, not
an asserted provider consistency guarantee.

`src/stream-processing.ts` owns terminal failure and 30-minute deadline recovery.
Its D1 batch records cleanup through the transition trigger, emits one link-free
notice and erases pending text/captions. Concurrent retries cannot notify twice;
cancelled/published states cannot be failed. Recovery rechecks expiry in the
write and considers at most 50 overdue rows. `src/stream-publication.ts` records
validated ready metadata and publishes through the shared post statement builder.
Author eligibility, target privacy/blocks and the database deadline are latched
in the batch's first transition; no clock is rechecked between post and effects.
Publication and duplicate delivery are atomic; an ineligible draft fails privately.

`src/video-media.ts` gates manifest-token issuance, posters, captions and timeline
previews on current post visibility, rechecking after provider I/O. Signing makes
no provider round-trip (issue #405): the published row, stored UID, creator
identity and signed-URL-at-creation invariant gate issuance, the token binds the
stored UID on the fixed `videodelivery.net` origin, and each phase of the path is
timed in an identifier-free `video_media_timing` event. Native Stream
tokens expire after one hour; direct segments do not revisit Access/the app.
Previews use a bounded local VTT index (two-second steps, at most 150) pointing to
separately authorized Stream thumbnails. Captions are privately fetched with a
1 MiB response bound. The player discovers quality levels from the HLS manifest;
the database no longer stores an FFmpeg rendition inventory. `src/stream-job.ts`
implements one current-state poll, validates readiness, rechecks cancellation and
expiry before captions, and publishes through the atomic API boundary. The native
Workflow in `apps/jobs` creates caption streams and sanitizes all errors inside
each step; private values never appear in persisted step results. The deployed
HTTP Worker composes these adapters through `src/cloudflare-app.ts`.

Post projections use SQLite JSON functions, schema-validated JSON decoding and
explicit boolean conversion. Raw event times are epoch milliseconds. ID-set
queries use `textIn` to bind one JSON array within D1's parameter limit; reply
continuation queries retain their child fanout, depth and total-output bounds.
Text search uses `src/search-text.ts` for literal accent-insensitive substrings.
ASCII columns use SQLite lower(); other columns use a code-point walk over the
bound PostgreSQL 18 unaccent / Unicode 17 simple-case dictionary. Filtering
remains in SQL before visibility, ordering and keysets. `%`, `_` and backslashes
are literal text. Ligatures follow PostgreSQL unaccent behavior (ß → ss).
`generate:search-folding` regenerates the dictionary from SHA-256-pinned upstream
rules and the existing generated Unicode case groups. Both licenses must remain.
No PostgreSQL extension, shadow column or asynchronous search index is required.

Game favorite/unfavorite writes use a D1 mutation/count-read batch; migration
0002 owns count changes through triggers, including account cascades. Game
reads explicitly decode viewer booleans and compare upcoming release seconds
with the database clock. Hashtag resolution binds its 200-key budget as JSON.
`src/game-catalog.ts` acquires a 30-minute database-clock lease before sync or
seeding, stages invisible version rows in bounded JSON pages, and atomically
updates the indexed live `game` projection and active-version pointer. An
expired/replaced publisher cannot write or publish; missing incumbents or
changed hashtag identities refuse publication. Favorites and creation times
remain on stable game rows. Version cleanup removes at most 250 staged rows
and ten empty versions per pass, excluding active and running versions.
`upsertGames` is now only a direct integration-fixture helper. `addGameToCatalog`
(`@my-tuums/api/games-sync`) is the operator command behind `pnpm games:add
<igdb-id>`: it hydrates one game from IGDB and publishes it through the same
fenced publisher, staging every incumbent verbatim beside it — a cover download
failure fails the run (no previous cover to keep), and the added game becomes a
known id the daily sync refreshes. Its CLI takes IGDB credentials from the
environment, falling back to exactly the two IGDB keys of the root `.env`
(`src/igdb-credentials.ts` — the one sanctioned maintenance `.env` read, and
only those two keys, never the file's database or provider variables).

Game-cover paths include an immutable catalog version. Upload intents protect
PUTs; publication checks expiry and consumes referenced intents in its batch.
Migration 0004 captures superseded covers as durable cleanup debt. Reconciliation
includes games and pending uploads in its one reference snapshot. Sync attempts
cleanup after commit; the jobs Worker also schedules recovery. Scheduled sync
skips an identical or newer active snapshot before external work. The Node
fixture reader now lives separately in `src/games-fixture.ts`; native sync
imports no filesystem implementation. `src/r2-storage.ts` uses native private
bucket bindings and follows listing cursors and bounded deletion batches.
Buffered reads are size-limited; HTTP delivery must stream from the bucket.

`src/game-translations.ts` owns derived French game summaries, stored separately
from the IGDB projection in `game_summary_translation`. Both reads and writes
require the translation's exact English source to match the current summary;
late provider replies cannot replace a newer source's translation. Unchanged
summaries reuse stored translations, and failures remain eligible for later runs.
`game.bySlug` accepts an optional `locale` (`en` by default, or `fr`) and keeps its
existing response shape, falling back to English for missing/stale translations.
`game-translations.int.test.ts` covers this boundary against real D1.

`src/post-reactions.ts` owns like/repost writes. Its D1 batch rechecks target
visibility and emits effects only while the reaction is absent, then inserts
the reaction. Concurrent retries notify once; remove/add produces a new event.
`badgeTierStatements` joins that batch and preserves only the highest earned
tier without changing its timestamp on a recede. `notificationInsert` is the
conditional mint point; the async `insertNotification` wrapper remains for
unported callers. Blocks atomically sever follows and pending requests before
adding their edge. `src/follow-lifecycle.ts` handles public follows, private
requests and approval with block/privacy checks inside the write batch.
Unfollow atomically removes the edge and request; cancel/reject are single
conditional deletes. No relationship writer uses PostgreSQL advisory locks.

Notification reads use SQLite JSON tuple keys for burst damping and explicitly
decode attachment JSON and booleans. `markRead` counts unread rows before and
after its monotonic database-clock upsert in one D1 batch, so concurrent opens
cannot count the same newly read row twice. `src/notification-retention.ts`
shares the 90-day boundary across list, badge and bounded 250-row pruning;
moderation notices and read cursors survive. The jobs Worker now schedules Monday
04:00 UTC pruning, bounds each Workflow to 100 batches and commits continuation
intent when more rows remain. The manual pruning CLI uses the same D1 operation
and predicate. It defaults to a dry run on local storage, requires
`--retention-days=90`, and accepts explicit `--apply`. Hosted runs require
`--remote --environment=preview|production`. It uses the guarded maintenance
environment helper and never loads `.env` or Postgres.

`src/post-mutations.ts` owns D1 edit/delete batches. Edits record the actual
superseded text before updating and copy that history row's database timestamp
to the marker. Ownership, tombstone and text-or-attachment guards share the
batch; concurrent retries neither lose versions nor duplicate history. Author
deletion commits its tombstone with video cleanup debt, then retries image
cleanup after commit. Cleanup debt survives account deletion. Native Stream cleanup retains its UID or creator lookup target; its state
trigger shares the post tombstone batch.

`src/moderation-post.ts` owns post removal/restoration batches: the guard,
audit row, in-app notice, report stamps and optional manual appeal closure
commit together. The batch snapshot supplies the removal email's content.
Wrappers send only after commit; concurrent restores create one audit row and
one email. Author-deleted legacy posts withdraw open appeals before refusal.
`src/moderation-user.ts` owns account sanction and role batches: rank checks,
old-role capture, database-owned expiry, session revocation, report stamps,
audit/notice and optional family-specific appeal closure share one commit.
Case resolution also uses a guarded audit/report D1 batch; queue reads decode
SQLite JSON and epoch milliseconds. Appeal intake uses a conditional insert
and refusal read in one D1 batch. `src/moderation-action-state.ts` owns the
shared current/latest/recipient SQL; suspension currency uses the database clock.
`src/appeal-review.ts` composes guarded post/user inverse statements with its
review stamp, audit and notices in one D1 batch. The batch rechecks open status,
original actor, latest/current state and target rank. Its audit marker identifies
the winning reviewer; only that caller sends email after commit. No moderation
path uses interactive transactions or row locks. Latest-action probes compare
both target keys with null-safe equality to use the full target index; the real
D1 EXPLAIN contract in `src/moderation-query-plan.int.test.ts` guards issue #55.

## Responsibility

The oRPC contract and the business rules behind it: every procedure the server
mounts at `/rpc`, plus the pure logic they are built from — keyset cursors,
rate-limit policies, image acceptance, media URLs, the role hierarchy, the
visibility filters and the moderation effects.

Source-only: tsup inlines it into the server bundle. The web app talks to it
over HTTP and imports only its browser-safe subpaths.

## Start here

| File                        | Why                                                                                                                                                        |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/router.ts`             | The six groups and what owns each.                                                                                                                         |
| `src/procedures.ts`         | The four gates, the legal consent and onboarding gates, the two rate-limit mechanisms, the one exception.                                                  |
| `src/context.ts`            | What every handler is handed, and why nothing is a module global.                                                                                          |
| `src/pagination.ts`         | The keyset skeleton every paginated list is built from.                                                                                                    |
| `src/visibility.ts`         | The one filter that keeps banned and blocked content from leaking.                                                                                         |
| `src/notifications.ts`      | The notification inbox (list, unread count, mark-read, delete, clear-all) and `insertNotification`, the single mint point every cause's transaction calls. |
| `src/moderation-actions.ts` | Moderation wrappers and email builders; `moderation-post`, `moderation-user` and `appeal-review` own guarded D1 batches.                                   |
| `src/appeal-intake.ts`      | The appeal intake lifecycle: the two sources, the budgets, the gates, the replay policy.                                                                   |
| `src/profile-media.ts`      | The avatar/banner lifecycle: replace/remove, the locked swap, best-effort cleanup.                                                                         |

## Change map

| Intent                                                                | Primary                                                                                                    | Also touch                                                                                                                                                                                                         |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Add a procedure                                                       | the group's file (`src/posts.ts`, `src/users.ts`, `src/search.ts`, `src/moderation*.ts`)                   | an `.output()` schema (shared shapes in `src/outputs.ts`); `src/router.ts` if it is a new group; an `.int.test.ts`; `generate:contract`                                                                            |
| Change a response shape                                               | the procedure's `.output()` schema, `src/outputs.ts`                                                       | additive only (add fields or enum values); `generate:contract`; CI's compatibility job refuses breaking changes                                                                                                    |
| Change what app clients see before sign-in                            | `src/client.ts` (`client.config`), `src/client-constants.ts`                                               | `generate:contract`; `client-constants.json`                                                                                                                                                                       |
| Change app sign-in (clients, redirects, codes, exchange)              | `src/app-auth.ts`, `src/app-clients.ts`                                                                    | `src/app-clients.test.ts`, `src/app-auth.int.test.ts`; `../auth/src/app-sessions.ts`; the contract doc's sign-in section                                                                                           |
| Change device sessions                                                | `src/sessions.ts`                                                                                          | `src/app-auth.int.test.ts`; the hub's `endSession` in `apps/server/worker/message-hub.ts`                                                                                                                          |
| Change account state, consent, onboarding or deletion                 | `src/account.ts`                                                                                           | `src/account.int.test.ts`; `packages/auth/src/app-sessions.ts` (`deleteAccountNow`); contract section 12                                                                                                           |
| Change app push (registration, triggers, payloads)                    | `src/push.ts` (`registerDevice`), `src/device-push.ts`, `src/device-push-senders.ts`                       | migration triggers in `packages/db` (0021); `src/device-push.int.test.ts`; contract section 9                                                                                                                      |
| Add or change a live event kind                                       | `src/message-events.ts`, the publishing procedure                                                          | `apps/server/worker/message-hub.ts`; `apps/web/src/hooks/use-message-events.ts`; contract section 8                                                                                                                |
| Add a paginated list                                                  | `src/pagination.ts` (`keysetPage`) at the call site                                                        | a matching index in `packages/db/src/schema/app.ts`                                                                                                                                                                |
| Change a rate limit                                                   | `src/rate-limit.ts` (`RATE_LIMITS`)                                                                        | `src/rate-limit.test.ts`                                                                                                                                                                                           |
| Change the public profile shape                                       | `src/users.ts` (`publicUserColumns`)                                                                       | `src/users.int.test.ts` pins the invariant first                                                                                                                                                                   |
| Add or change a badge                                                 | `src/badges.ts` (the catalog — one definition, server and browser)                                         | `src/badges.test.ts`; the `user_badge` check constraint and the family's stamping site (`post.like`, `user.follow`, the auth create hook) keep in step                                                             |
| Add a moderation action                                               | `src/moderation-actions.ts` (the effect) and `src/moderation.ts` (the procedure)                           | `src/constants.ts` (action code), `docs/product.md` glossary                                                                                                                                                       |
| Change the queue or a case view                                       | `src/moderation-queue.ts`                                                                                  | `src/moderation-inputs.ts` if the input shape moves                                                                                                                                                                |
| Change how a user is matched by text                                  | `src/search.ts` (`matchesUserQuery`, `userQueryRank`), `src/search-text.ts`                                | all three search surfaces share matching; typeahead and `moderation.searchUsers` share relevance ranking                                                                                                           |
| Change the IGDB wire rules                                            | `src/igdb.ts` (the client — transport, retry, pacing)                                                      | `src/igdb.test.ts`; the IGDB_* constants in `src/constants.ts`                                                                                                                                                     |
| Change the catalog sync                                               | `src/games-sync.ts` (stage → validate → covers → one transaction)                                          | `src/games-sync.int.test.ts`; `apps/server/src/games-sync.ts`; `docs/operations.md` Maintenance                                                                                                                    |
| Add one game by IGDB id (`pnpm games:add`)                            | `src/games-sync.ts` (`addGameToCatalog`) plus `scripts/add-game.ts`                                        | `src/games-sync.int.test.ts`; `docs/operations.md` Maintenance                                                                                                                                                     |
| Change a game read (page, listing, matcher)                           | `src/games.ts` — the public directory's two procedures, its per-sort keysets and `matchesGameQuery`        | `src/games.int.test.ts`; the typeahead's games half in `src/search.ts` shares the matcher; a new sort needs its cursor-mirroring index in `packages/db/src/schema/app.ts`                                          |
| Change hashtag-key derivation                                         | `src/games-hashtag.ts` (the only definition; keys are sticky once written)                                 | `src/games-hashtag.test.ts`                                                                                                                                                                                        |
| Add or change the games fixture                                       | `packages/db/fixtures/games.json` (hand-authored)                                                          | `src/games-fixture.test.ts` pins its contract; the `games:seed` script uploads its covers                                                                                                                          |
| Change how an appeal is opened                                        | `src/appeal-intake.ts` (`openAppeal`), `src/appeal-token.ts`                                               | `src/appeal-intake.int.test.ts`; `docs/security.md` — this is the one anonymous surface                                                                                                                            |
| Change how an appeal is reviewed                                      | `src/appeal-review.ts`, routed by `src/moderation-appeals.ts`                                              | `src/moderation-actions.ts` if the inverse effect changes                                                                                                                                                          |
| Change what an appellant is shown                                     | `src/moderation-appeals.ts` (`appealPreview`), `src/post-media.ts` (`canViewPostMedia`)                    | `src/appeal-preview.int.test.ts`, `src/post-media.int.test.ts`; `docs/security.md` — media retrieval                                                                                                               |
| Change profile-image upload rules                                     | `src/image.ts`, `src/constants.ts` (`IMAGE_LIMITS`)                                                        | `src/image.test.ts`; `src/dimensions.ts` for a new format                                                                                                                                                          |
| Change post-attachment upload rules                                   | `src/post-image.ts`, `src/constants.ts` (`POST_ATTACHMENT_*`)                                              | `src/image.test.ts`; `src/posts.int.test.ts`                                                                                                                                                                       |
| Change the profile upload lifecycle                                   | `src/profile-media.ts`                                                                                     | `src/profile-media.int.test.ts`; `src/users.ts` only if the procedure shape changes                                                                                                                                |
| Change the post attachment lifecycle                                  | `src/post-media.ts`, `src/post-media-upload.ts`, `src/post-publication.ts`                                 | `src/posts.int.test.ts`; `src/post-publication.int.test.ts`; `src/reconcile-media.ts`; `scripts/reconcile-media.ts`                                                                                                |
| Change the ranked feeds (candidate set, score, snapshot, suggestions) | `src/feed-rank.ts` (the pipeline — sourcing, `scorePost`, snapshot persist/resume, `suggestRankAuthorIds`) | `src/posts.ts` (the ranked `post.list` branch, hydration, `ranking` metadata); `src/cursor.ts` (`createRankCursorCodec`); `src/constants.ts` (`FEED_RANK_*`); `src/feed-rank.test.ts`, `src/feed-rank.int.test.ts` |
| Change follow, block or unblock                                       | `src/follow-lifecycle.ts`, `src/users.ts`, `src/moderation.ts`                                             | `src/follow-lifecycle.int.test.ts`; every multi-statement relationship write uses one D1 batch                                                                                                                     |
| Change the notifications inbox                                        | `src/notifications.ts`                                                                                     | `src/notifications.int.test.ts`; the read-time filters live with the table in `packages/db`                                                                                                                        |
| Change when an event notifies                                         | the cause's own file (`src/posts.ts`, `src/users.ts`, the moderation statement builders)                   | `notificationInsert` is the conditional mint point inside the cause's D1 batch                                                                                                                                     |
| Change media URLs or caching                                          | `src/media.ts`, `src/storage.ts`                                                                           | `apps/server/src/request-handler.ts`                                                                                                                                                                               |
| Change image variant widths                                           | `src/constants.ts` (`MEDIA_VARIANT_WIDTHS`)                                                                | `src/media-variants.ts`, `src/reconcile-media.ts`, the web app's `srcset` builders, `reconcile-media.test.ts`                                                                                                      |
| Change the link-card wire rules                                       | `src/link-card-http.ts`                                                                                    | `src/link-card-http.test.ts`                                                                                                                                                                                       |
| Purge or re-serve link cards                                          | `src/link-card.ts` (`resolveLinkCard`, `purgeLinkCard`)                                                    | `src/moderation.ts` (the procedure); `link-card.int.test.ts`                                                                                                                                                       |
| Add a shared constant for the web app                                 | `src/constants.ts`                                                                                         | must stay free of `@my-tuums/db`                                                                                                                                                                                   |
| Change an account rule                                                | `../auth/src/rules.ts`                                                                                     | not `src/constants.ts` — see the invariant below                                                                                                                                                                   |

## Invariants

- **Video submissions are not posts.** Native tus upload completion cannot
  publish. Explicit submission stores private text and a Workflow intent;
  verified ready metadata and in-transaction eligibility checks precede
  atomic post/attachment/notification publication.
- **Cleanup and failure survive retries and account deletion.** Stream debt
  stores IDs only. Terminal failure erases private text/captions and creates
  one link-free notice. Moderation removal retains playable evidence for the
  existing author/moderator gates; author deletion owes provider deletion.
- **Fresh playback capabilities require current authorization.** Manifest,
  poster, preview and caption routes share `canViewPostMedia`. Stream bearer
  tokens last one hour, so already-issued capabilities have bounded continued
  validity after changes. Source download is not exposed.
- **Workflow dispatch follows commit.** `src/jobs.ts` recovers IDs-only intents
  and ambiguous acknowledgements. Native Workflow classes now live in `apps/jobs`;
  port the remaining Node callers to those bindings and remove the legacy modules.

Video checks: `src/video-lifecycle.int.test.ts`, `src/video-uploads.int.test.ts`,
`src/video-media.int.test.ts`, `src/stream-processing.int.test.ts` and the shared
post suites. The Stream adapter's provider interactions remain synthetic until
account access and deployment allow remote validation.

- **The rate limiter, storage client, and email sender are threaded on `Context`,
  never module globals.** Tests substitute all three; one suite's limiter state
  must not bleed into another's, and moderation tests record delivery through
  the same sender interface production uses.
- **Anonymous reads use the HTTP boundary's validated client identity.**
  `publicRateLimit` reads it through `@my-tuums/auth/client-ip`, reusing Better
  Auth's IP normalization rather than interpreting `X-Forwarded-For` itself.
  The signed-in branch still follows the user ID.
- **`rateLimit` keys on `user:<id>`; `rateLimitCapability` keys on a
  capability.** Do not describe limiting here as uniformly per-user.
  `rateLimitCapability` is what throttles `moderation.appealOpen`
  (`appeal:<nonce>` or `appeal:<actionId>`) and is deliberately not a
  middleware — the key only exists after the handler's own branch work.
- **`baseProcedure` has an enumerated set of consumers, pinned by
  `router.int.test.ts`'s sessionless inventory.** `moderation.appealOpen` is
  capability-gated rather than session-gated because a banned user cannot
  sign in to appeal. `client.config` returns only static deployment
  configuration and reads nothing about its caller; it must load before
  sign-in and for a session that still owes consent, which
  `publicReadProcedure` would refuse. The session-OPTIONAL reads live on
  `publicReadProcedure` instead (0.4.0): `post.thread`, the reply modes of
  `post.list`, and `post.linkCard` — the public post permalink's halves,
  whose sessionless inventory `router.int.test.ts` pins. Anything else built
  on either base is a bug.
  `moderation.appealPreview` is the deliberate counter-example: it serves the
  same page from `protectedProcedure`, because a post removal suspends nobody,
  so its author can always sign in — and requiring that session is what lets
  the attachments come back through the ordinary `/media/` route instead of
  needing a second anonymous way to reach object storage.
- **`sessionProcedure` is the consent-exempt base.** It requires a session
  but not current consent or onboarding, for exactly the procedures an account
  needs while it owes something: `session.list`, `session.revoke`,
  `session.signOut` and the five `account.*` procedures. `router.int.test.ts`
  pins that set; everything else builds from `protectedProcedure`.
- **App sign-in codes are issued only by `respondToAuthorization`.** It is not
  a procedure: the HTTP boundary hands it the authorize page's top-level form
  POST so the code goes out in a 303 and never reaches page script. The code is
  hashed at rest, single-use (one `DELETE ... RETURNING` with the expiry in its
  predicate), PKCE S256-bound and expires in 60 seconds; `appAuth.exchange`
  burns it on any mismatch and checks bans before creating the session.
- **`protectedProcedure` carries the legal consent gate.** An account whose
  recorded acceptance is absent or names a superseded version is refused
  FORBIDDEN, because `packages/auth`'s create hook can only cover
  `/sign-up/email` — an OAuth or passkey sign-up has nowhere to put a
  checkbox, so those accounts exist before anyone can be asked. It lives on
  the gate every procedure is built from rather than on the ones someone
  remembered to mark, and `hasCurrentLegalConsent` in `@my-tuums/auth/rules`
  is the single reader the web dialog shares. Accepting, the `/welcome` claim,
  signing out and reading the documents all run outside oRPC, which is what
  keeps the gate from locking out the very people it is asking.
- **`protectedProcedure` also carries the onboarding gate.** An OAuth or
  passkey account lands with neither a claimed handle nor a date of birth, and
  the client-side `/welcome` redirect is a courtesy anyone can skip — so the
  gate refuses FORBIDDEN until `hasCompletedOnboarding` (in
  `@my-tuums/auth/rules`) reads both off the session user, re-using the same
  15+ parse and boundary as the write hook. The `/welcome` claim still runs
  through `authClient.updateUser` outside oRPC, and `appealOpen` builds from
  `baseProcedure`, so neither the people the gate is asking nor the banned
  accounts that must be heard are locked out.
- **Appeal intake lives in `src/appeal-intake.ts`, and only there.**
  `moderation.appealOpen` validates its input shape and calls `openAppeal`;
  it owns nothing else. The module treats the email link and the removed-post
  stub as two source adapters — each authenticates its own claim and spends
  its own capability budget (`appeal:<nonce>`, `appeal:<actionId>`) — and
  normalises both to one target, after which the appealable/current/latest
  gates, the replay policy and the insert are source-blind. The ordering is
  load-bearing: the HMAC comparison happens before any database work, each
  budget is consumed at the exact point its key comes into existence, and the
  common tail checks eligibility inside its conditional D1 insert. Intake never sends a notice and never reverses an action — that is
  `appealReview`'s half, in `src/moderation-appeals.ts`.
- **Appeal intake is exactly-once at two layers.** D1 serializes each
  conditional insert with its refusal read. A competing intake or reversal
  cannot pass between eligibility and persistence. Nonce reuse takes precedence
  even when the action match belongs to a different row; a reviewed appeal is
  final for fresh links too. The unique `token_nonce` and partial unique
  open-per-action indexes remain the database backstop.
- **User matching has one definition.** `matchesUserQuery` in `src/search.ts`
  is what "this account matches what you typed" means — a left-anchored match
  on the normalised `username`, or an accent-folded substring of either
  display field. `search.typeahead`, `search.users` and `moderation.searchUsers`
  all filter through it, so widening a match lands on all three instead of
  drifting. Accent folding is shared with the game matcher through
  `src/search-text.ts`: display text uses the pinned native dictionary, while
  the ASCII-only username arm folds its query in JS and retains its indexed
  prefix range. PostgreSQL migration 0039 is historical reference only.
  The two bounded lookup surfaces (`search.typeahead` and
  `moderation.searchUsers`) also share `userQueryRank`: exact handle, other
  handle prefixes, then display-only matches. `search.users` deliberately
  keeps its `(createdAt, id)` keyset order instead of relevance ranking. What
  the moderation lookup does not share is the visibility filter: it is a
  staff surface that has to reach a banned or blocked account, and it returns
  `role` for the same reason `team` does — the caller cannot tell whether it
  may manage a target without it.
- **The badge catalog has one definition, and every badge is a stamped,
  permanent achievement (issue #308).** `src/badges.ts`
  (`@my-tuums/api/badges`, dependency-free like `src/constants.ts`) owns the
  ids, families and thresholds that the server stamps and selects from and
  the browser renders from; display names are Paraglide messages keyed by
  badge id, never API data. Nothing is derived from live state on a profile
  read — a count receding below its threshold takes no badge with it. Tiered
  badges upgrade rather than combine: `src/badge-stamping.ts` is the single
  mint point both tiered families write through, deleting the family's lower
  tiers so an account holds one row per family that only moves up. The
  writers, one per family: follower tiers stamp inside `user.follow`'s
  transaction (one index-only count per successful follow, `unfollow` never
  unstamps) and post-like tiers inside `post.like`'s the same way; join
  badges stamp at account creation (`@my-tuums/db/stamp-join-badges`, wired
  to the auth create hook, granting only the higher of the tiers the rank
  earned — this package never touches them); Founder is granted by the
  one-off committed script (`@my-tuums/db/grant-founder-badge`), which
  refuses a re-grant and refuses once the three founder accounts hold it.
  `user.byUsername` selects the display set from the stamped rows alone —
  highest tier per family, canonical order, the authority even where a rare
  upgrade race leaves a superseded row — and the suspended stub redacts it
  to `[]` like every authored field; `src/badges.int.test.ts` pins all of
  it.
- **`publicUserColumns` is a privacy boundary.** Never add `email`,
  `twoFactorEnabled`, `lastLoginMethod`, `role` or a preference column; sign-in
  method is reconnaissance, not profile data. `src/users.int.test.ts` pins the
  exact shape.
- **Every surface filters through `src/visibility.ts`.** `invisibleUser` is the
  stricter of the two per-user filters — it is what lets a banned-but-not-blocked
  profile resolve to its suspended stub instead of 404ing. `user.byUsername`
  redacts authored profile fields, relationship counts and viewer state from
  that stub before it crosses the API boundary.
- **`like`/`unlike`, `repost`/`unrepost`, `bookmark`/`unbookmark` and
  `follow`/`unfollow` are separate idempotent procedures, never a toggle** —
  ordering and retry safety. A bookmark is the private twin of a like: the
  composite `post_bookmark` primary key is the one-row rule,
  `postSelection`'s `viewerHasBookmarked` probe is its only read besides the
  saver's own `post.list({ feed: "bookmarks" })` page, and no count is ever
  derived from the table. That page is a mode of `post.list` (keyset on the
  bookmark's `(created_at, post_id)`, mirrored by
  `post_bookmark_user_created_idx`), so it shares the projection, the feed
  rules — author-deleted posts omitted, removals stubbed, visibility
  filtered — and the web app's optimistic sweeps. `unbookmark` deliberately
  carries no target visibility check, unlike `bookmark`: the row it deletes
  is the caller's own, its response is the same for a missing and an
  invisible post, and the page's visibility filter hides exactly the saves
  that would otherwise be stranded — unremovable from the page that no
  longer renders them.
- **A notification is minted only inside the transaction of the event that
  caused it, and exactly-once is the cause's own idempotency** (issue #259).
  `post.like`, `post.repost` and `user.follow` insert their notification only
  when the `.returning()` of the cause's `onConflictDoNothing` insert is
  non-empty, so a retry mints nothing while like → unlike → like is honestly
  three events and an unrepost removes nothing (rows are historical); a
  reply's or quote's notification rides `insertPost`'s transaction pointing
  at the new post itself (the quote's recipient is the quoted author); and
  moderation builders gate each notice on their own newly minted audit ID.
  A losing concurrent caller creates neither audit nor notice; the null actor
  keeps the moderator anonymous, matching the branded email.
  `case_resolved` creates no recipient notice: its notices go to the reporters,
  and email stays that channel. The silence is enumerated too: edits never
  notify (an edit is not an event about the recipient), bookmarks never
  notify (private by design; no emission point exists), and link-card
  fetches and purges never notify (not actions on a person; the purge audit
  trail lives on `link_card` by design). The read side
  (`src/notifications.ts`) owns
  the rest: self-caused events are dropped in `insertNotification` (the
  `notification_not_self` check constraint would otherwise abort the cause
  transaction with it), and the list and the unread count share one
  visibility predicate — moderation rows always show, every other row only
  while its actor is visible to the recipient (which also drops user-caused
  rows whose actor was hard-deleted; the FK is set-null so moderation rows
  survive), and a row about an author-deleted post stops surfacing, the same
  tombstone treatment the reply feed gives deleted replies. Each surfaced
  row about a post also carries that post's content and attachments for the
  row's preview (issue #281) — served through the shared
  `postAttachmentsSelection` aggregate (`src/post-media.ts`, where it lives
  so this module can import it without cycling through `posts.ts`), with the
  text nulled under the removal tombstone by the same rule `postSelection`
  applies, so a removed post previews nothing on any recipient's page. Read
  state is a
  per-recipient seen-at cursor (`notification_last_seen`), not a per-row
  stamp: a row is read exactly when its `created_at` is at or before the
  cursor, `markRead` performs one idempotent upsert between two counts in an
  atomic D1 batch, and no notification is ever
  _born_ read — what the recipient has and has not seen stays truthful. A
  same-type burst from one actor is damped in the badge, not in the rows:
  `unreadCount` counts one tick per actor, type and minute bucket (moderation
  rows each count; they are never damped), so like → unlike → like cycling
  cannot pump the badge faster than one tick per actor-minute while the page
  still lists — and shows unread — every event. The bucketing is best-effort
  by design — two same-type events straddling a bucket boundary can tick
  twice — a damper, not an invariant. The list and the badge share one
  visibility predicate _and_ one retention horizon
  (`NOTIFICATION_RETENTION_DAYS`; moderation rows exempt on both sides), so
  the badge can never show a number the page behind it cannot reconcile;
  `pruneExpiredNotifications` deletes at most 250 rows past that
  same horizon per call and never deletes read cursors — moderation rows being
  exempt means a recipient returning past the horizon still has retained
  rows to show, and their cursor is what keeps those notices read (one row
  per recipient is nothing).
- **Relationship decisions and effects share one D1 batch.** A block must
  leave neither a follow edge nor a pending request in either direction.
  Public/private branching and block checks execute in the same atomic batch
  as inserts, notifications and badges. Approval consumes its request in that
  batch; unfollow deletes the edge and request together. Every future writer
  must preserve this boundary instead of reading permission and writing later.
- **A post has two independent tombstones, and neither is a row delete.**
  `moderation.removePost` stamps `removed_at`; `post.delete` (the author's own,
  issue #148) stamps `deleted_at`. `postSelection` nulls the content for
  either — including for the author, which is why `moderation.appealPreview`
  exists to hand the author back their own removed post — and `search.posts`
  excludes both rows outright — it matches the raw
  `content` column, which no projection touches, so a tombstoned post's text
  would otherwise stay probeable. `post.list` also excludes author-deleted
  rows (including compact reply-parent previews), while `post.thread` keeps
  their focused/ancestor stubs. Keeping the row is what lets replies, likes and
  the thread above survive; hard account deletion instead removes its complete
  descendant set through the committed D1 trigger.
  `post.delete` is author-owned and idempotent. Its D1 batch creates no
  `moderation_action` row or email, and nothing appealable. It refuses a post a
  moderator already removed so the author keeps the stub's reason and appeal
  link. The moderation effects make the inverse check too: a deleted post is
  refused before `post_removed` or `post_restored` can be logged, including a
  legacy row that happens to carry both tombstones. The refusal goes through
  `refuseIfAuthorDeleted`, which first stamps the post's open appeals
  `withdrawn` in its own committed transaction — the appellant is the author,
  so their deletion ends the grievance, and an appeal that could be upheld but
  never overturned must not sit open in the queue. That pre-check runs outside
  the effect transaction (a thrown refusal would roll it back); it is idempotent
  and re-run on every attempt, while the effects' D1 batch guards remain the
  authority on whether the moderation operation proceeds. Author deletion
  checks ownership and both tombstones within its atomic D1 batch, preserving
  a competing removal or the original author-deletion timestamp.
- **`post.edit` rewrites text and nothing else (issue #264).** The body field
  is the shared `postContentInput` — the same trim and bound `post.create`
  enforces, never restated — and attachments are immutable through it; the
  create cross-field rule (text, images, or both) is re-checked against the
  row's existing attachments, so clearing the text of an image post is a legal
  edit while emptying a text-only post is refused with create's own message.
  It is author-owned and idempotent like `post.delete`: a content-equal retry
  keeps the original `edited_at` (the marker never restamps, and no history
  row is written), and the state guards refuse even for a content-equal
  retry. Two states refuse an edit: moderator-removed (the appeal story must
  not mutate — `moderation.appealPreview` quotes that row's content) and
  author-deleted. Editing deliberately stays OPEN under active moderation
  review: instead of freezing the text, every edit records the version it
  superseded in `post_edit` (stamped with the same instant as `edited_at`),
  and `moderation.case` returns that history beside the current text —
  moderator-gated, no public surface reads it, capped at the newest 50 rows
  (`EDIT_HISTORY_CASE_LIMIT`) with an `editHistoryTruncated` flag. The
  evidence is doubled: a post report snapshots the content it was raised
  against (`report.snapshot_content`, refreshed on a repeat report), so a
  rewrite mid-case or after a dismissal can hide what was judged through
  neither the snapshot nor the history. The same claim covers the quote shape
  (issue #264 meets #261): a quote case is judged against the ORIGINAL's
  wording too, but the report snapshots belong to the quoting post — the
  original may never have been reported itself — so `moderation.case` also
  returns the quoted original's own `post_edit` history (same cap, same
  helper) spliced into the `quoted` evidence beside its live content, and a
  rewrite of the original after being quoted is no more hiding than a rewrite
  of the target. The history insert and content replacement share one D1
  batch: concurrent editors serialize, so each history row records the text its
  edit _actually_ superseded and no version can be lost between two
  overlapping edits — an unlocked pair would record the same superseded
  text twice and the first edit's wording would survive nowhere.
  `created_at` never moves, so feeds and search pick up the new text with no
  re-ranking. `edited_at` rides `postSelection` beside `createdAt`.
- **Reposts and quote posts are events and references, never posts (issue
  #261).** A repost is a `post_repost` row — the same idempotent
  `repost`/`unrepost` pair, composite-PK idempotency and derived count as
  `like`/`unlike` — so "reposting a repost" has no expressible target: every
  action names an original post id. A quote is a post row plus `quotedPostId`
  (deliberately FK-less, the evidence-retention pattern of `report.targetId`:
  hard-deleting the quoted post must not cascade the quoter's own post away),
  carrying every post rule and rendering its embedded `quoted` preview in
  every context through `postSelection` — feed, permalink, thread, search —
  plus the moderator's raw-content variant (`quotedPostEvidence`) in
  `moderation.case`. Both quote projections serve attachments through the
  shared `postAttachmentsSelection` aggregate, correlated against the aliased
  quoted table (issue #403: a hand-maintained copy once omitted the `video`
  playback object, and the renderer fetched the HLS manifest as an image).
  The degradation matrix is decided and pinned in
  `src/reposts.int.test.ts`: author-deleted original → deletion stub in place
  of the embedded post (the repost event stays in the feed; the quote's own
  text survives); moderator-removed original → removal stub, with
  `removedReason` author-only as everywhere; banned/blocked original author →
  a quote's embedded post is null, while a repost keeps the visible reposter's
  event with an `unavailable` original whose identity, content, media, counts
  and interactions are redacted.
- **The home feeds walk a merged event timeline.** `post.list` without
  `parentId` unions authored posts with repost events (`feedEventPage` in
  `src/posts.ts`), strictly reverse-chronological by event time — a repost
  places the original at the repost's timestamp — with no ranking and no
  deduplication: one post can be two events. The event cursor is a three-part
  key (`createEventCursorCodec` in `src/cursor.ts`): `(event_at, post_id,
reposter_key)`, where the reposter half is absent for post events and binds
  as `''` in SQL so the row-value comparison stays a total order. Reply lists
  (`parentId`) run no repost arm: they are direct replies by their own event
  time. A profile feed (`authorId`) runs the arm only when the caller opts in
  through `includeReposts`, scoped to the profile's own `post_repost.user_id`
  rows (issue #277) — a profile carries the events its owner caused, never
  other people's amplifications of the owner's posts — and `post_repost_user_created_idx`
  mirrors that walk. The same rule excludes reposts _of_ replies under
  `kind: "posts"` — the Posts tab is top-level only, like the home timelines —
  and the web hides the repost control on replies rather than offer an
  action no shipped surface creates. The repost arm applies the block/ban
  filter to the reposter
  (`aliasVisibleTo` — `invisibleAuthor` is bound to the un-aliased table), but
  deliberately keeps a visible reposter's event when only the original author
  is hidden; the projection phase re-evaluates that original and emits the
  redacted `unavailable` shape.
- **Replies and their inline continuations are modes of `post.list`, not
  separate procedures.** `parentId` remains the keyset-paginated owner of a
  focused post's direct replies; those pages add the bounded original-author
  continuation for each returned direct row. `continuationRootId` resumes one
  capped branch in place. Keeping both under `post.list` means the web app's
  optimistic like/deletion/moderation sweep reaches direct and continuation
  rows through one query prefix. `src/reply-branch.ts` owns the deterministic
  rule: choose the earliest descendant by the focused author, include its path,
  then follow the oldest child at each fork. The descendant scan that feeds it
  is bounded in `posts.ts`: each fork expands only its oldest
  `THREAD_REPLY_BRANCH_CHILD_FANOUT` children, recursion stops at
  `THREAD_REPLY_BRANCH_MAX_DEPTH`, and the total output is capped at
  `THREAD_REPLY_BRANCH_DESCENDANT_BUDGET` rows — so a broad tree can never make
  a permalink scan the whole forest or push the metadata lookup's parameter
  list past PostgreSQL's limit. `kind` still selects top-level posts, replies,
  or both, while `includeReplies` remains the compatibility spelling for both.
- **Posts and replies share one attachment policy.** Either may carry up to
  four ordered PNG, JPEG, or WebP files. Each file is capped at 5 MiB, the
  batch at 12 MiB, and decoded dimensions at 4096 px per side / 50 MP. The
  server validates actual bytes and persists only server-minted `/media/posts/`
  paths in `post_attachment`; `postSelection` is the authoritative projection
  for every reader. Ordinary media reads follow post tombstones, author bans,
  and blocks, while moderators retain access to removed evidence. Author
  deletion removes the non-restorable relation and records object cleanup in
  the same D1 batch. Hard account cascades also record durable cleanup; failed
  uploads expire, with inventory reconciliation covering late storage writes.
- **The profile-media lifecycle lives in `src/profile-media.ts`, and only
  there.** `user.uploadImage` and `user.removeImage` call
  `replaceProfileMedia`/`removeProfileMedia` and own nothing else: the
  upload intent, guarded D1 publication batch, avatar/banner pair-key mapping
  and best-effort cleanup are the
  module's, so the two procedures cannot drift. The display and original
  variants share one uuid with an `.orig` infix, and `objectKeyFromMediaPath`
  returns `null` for provider URLs — cleanup never touches them. Triggers
  capture the actual superseded pair inside each serialized update, including
  concurrent replacements and account deletion. No request deletes fresh
  objects after an ambiguous database acknowledgement. Managed object paths
  are immutable and cannot be reattached through a general profile update.
- **Reconciliation lists the bucket BEFORE reading references.**
  `readMediaReferences` reads profile, post, link-card and pending-upload paths
  in one SQL snapshot after the listing. Register intents before any PUT and
  consume them atomically with publication so that this reader cannot miss a
  pending-to-published handoff (issue #52). `cleanupMediaIntents` processes at
  most 50 ready intents per pass and retains failures. The reconciliation CLI
  uses the guarded environment's D1/EU-R2 pair; local storage is the default,
  while hosted use requires `--remote --environment=preview|production`.
  Game fixture seeding uses that same pair, always uploads covers to R2, and
  cannot accept an independent database or bucket name. Neither command loads `.env` or S3
  credentials. The jobs Worker schedules daily inventory recovery.
- **Link preview fetching lives in `src/link-card-http.ts` (the wire) and
  `src/link-card.ts` (the cache), and the SSRF guard is not optional
  (issue #260).** Every outbound fetch goes through `guardedLinkFetch`: the
  scheme must be http(s), only the scheme's own port is dialled (80/443 —
  a host's database or internal status port is not a card target), the
  hostname is resolved via the Context-threaded `linkTransport` and every
  address must be global unicast — including IPv4-mapped IPv6 in its hex
  spelling, which is the form the URL parser actually produces from
  `[::ffff:127.0.0.1]` — redirects are followed manually with each hop
  re-checked, and size, time and content-type caps bound the response.
  The pre-flight resolution is a fast refusal, not the boundary: the legacy
  `src/link-card-node.ts` transport's fetches ride a dispatcher whose connect-time lookup
  (`createConnectValidatedLookup`) re-applies the same range table to the
  address the socket is about to open, so a rebinding resolver cannot pass
  the check with a public answer and connect with a private one (IP literals
  skip lookups — `net` connects directly — and a literal cannot rebind).
  Bracketed IPv6 literals are unwrapped in the transport's lookup
  short-circuit; that unwrap is safe only while `::ffff:0:0/96` stays in the
  refused table. The guard is unit-pinned with a fake transport and
  integration-pinned against a real loopback listener. A URL resolves at most
  once per revalidation window into the `link_card` table — including the
  "no card" answer, which is cached as a negative row so a dead URL is not
  refetched on every view. Every failure degrades to `{ card: null }`; a
  failing revalidation keeps serving the stale card. A lead image is fetched
  through the same guard, sniffed like an upload, stored under `link-cards/`
  with an upload intent and expiry-guarded D1 publication, and authorized by
  `canViewLinkCardMedia` (any signed-in viewer — the session the `/media`
  route already demands). Every card field, `domain` included, is capped at
  its `LINK_CARD_*_MAX_LENGTH`.
- **A link card's moderation lever is `moderation.purgeLinkCard`, and its
  audit trail is the row, not `moderation_action`.** A card is shared by
  every post carrying the URL, so purging is the one action that removes a
  hostile preview viewer-wide. The row is stamped `purgedAt`/`purgedBy`/
  `purgedReason` rather than deleted (a deletion would be refetched and the
  card would return) and `resolveLinkCard` refuses a purged URL before any
  freshness check, so no revalidation window re-opens it; the upsert carries
  `setWhere: purgedAt is null` so a revalidation in flight when the purge
  committed cannot write card fields back onto the row. The purge does not
  log a `moderation_action` row: that table's target columns are post- and
  user-shaped by schema, and stretching them to hold a URL would ripple
  through the queue, the audit view and their tests. The who/why/when lives
  on the row instead, updated in a guarded D1 batch. The media trigger records
  cleanup atomically with purge. A concurrent fetch returns the committed row,
  so neither a successful fetch nor stale-cache fallback can undo the purge.
- **Moderation state, audit and notifications commit in guarded D1 batches.**
  Post removal/restoration and account sanctions/role changes evaluate target
  state inside the batch. The audit row's ID gates dependent writes, so a failed
  guard or rollback cannot leave reports closed, sessions revoked or a notice
  without its action. A role restore only applies while the contested grant
  still holds. A durable email snapshot commits in that same batch. Wrappers
  attempt delivery after commit and minute maintenance recovers pending notices; a failed
  email transport cannot undo committed moderation. Appeal review composes
  inverse statements into the review batch; it never invokes a separately
  committed effect.
- **Forward sanctions supersede older appeals in their control family.**
  Removal, suspension and ban stamp their older open appeals `superseded` in
  the same D1 batch. Suspension and ban share one family; role changes govern
  a different field and stay independent. The case response carries every open
  appeal. Intake/review must revalidate both current state and action ordering.
- **Manual inverses close appeals without inventing a review.** Restore, unban
  and role-change wrappers stamp only their family's open appeals `reversed`
  in their D1 batch. Review fields remain null; no `appeal_resolved` event is
  invented. Case resolution instead stamps open reports and records their exact
  count with `case_resolved`, then emails their reporters after commit.
- **Cursors are bounded before they are decoded.** Every cursor input schema
  caps the encoded value at `CURSOR_MAX_ENCODED_LENGTH`, and the shared codec
  repeats that check before base64 decoding or JSON parsing. Decoded textual
  ids have their own bound, and all SQL cursor values still go through
  `sql.param(value, column)` — interpolating a JS `Date` hands postgres.js
  something it cannot serialise.
- **`keysetPage`'s `createdAtField` is type-tied to the `createdAt` column**, so
  a cursor can never encode a different timestamp than the SQL compares. Two
  lists bypass the skeleton on purpose: `moderation.queue` merges two shapes
  in JS, which does not fit a single query; and the home feeds'
  `feedEventPage` (`src/posts.ts`) unions authored-post and repost events
  whose cursor key is a three-part row value — `(event_at, post_id,
reposter_key)` — so it hand-rolls the same three parts the skeleton owns
  (row-value cursor filter, +1 lookahead, next-cursor anchored on the last
  returned row) rather than fit a pair-shaped helper.
- **Private media delivery rechecks authorization.** The native Worker checks
  the viewer before R2 or its internal cache and again before returning image
  bytes. Variants inherit the base key's authorization. Browser-facing
  responses are always `private, no-store`; only eligible immutable images
  use an internal six-hour cache entry. Profile originals stay out of it.
- **Signed appeal tokens have a 4 KiB input ceiling and a canonical signature.**
  Reject oversized or malformed base64url input before decoding or hashing so
  the one anonymous procedure cannot turn attacker-controlled strings into
  unbounded work.
- **Legacy S3 bulk deletion trusts only provider-confirmed `Deleted` entries.**
  The retained Node adapter must preserve the confirmed count and throw
  `StorageDeleteError` for each unconfirmed key. The deployed Worker uses
  `createR2Storage` for maintenance deletion.
- **D1 owns suspension expiry time.** `suspendUser` returns the
  `banExpires` value from the update and uses that exact timestamp in both the
  response and notification; do not calculate a second application-clock
  value.
- **Fixed-window, in-memory limits** reset on deploy and multiply per replica —
  right for bounding one client, wrong for billing. `maxKeys` is a leak alarm,
  not an admission gate: at capacity a brand-new key is let through, never
  refused (issue #60).
- **`src/constants.ts`, `src/dimensions.ts`, `src/post-image.ts` and
  `src/roles.ts` must stay dependency-free.** The browser imports them; an
  `@my-tuums/db` import throws at module load.
- **Account rules are not this package's to state.** The handle bounds, the bio
  limit, the date-of-birth rules and the preference lists live in
  `packages/auth/src/rules.ts` (`@my-tuums/auth/rules`), because `packages/auth`
  is where they are enforced. `usernameInput` in `src/users.ts` reads the bounds
  from there rather than repeating `3`/`20`, and `src/constants.ts` deliberately
  no longer carries a `BIO_MAX_LENGTH` copy — that copy existed only because
  the browser had no other dependency-free module to read, and it needed a
  drift test to stay honest. Re-adding one here re-creates the drift.
- **The ranked feeds score in JS over bounded SQL candidates, and serve from
  frozen snapshots (issue #305).** `src/feed-rank.ts` owns the pipeline:
  two-arm candidate sourcing (authored posts plus repost events) inside a 7-day
  window widened to 30 days when sparse, capped at `FEED_RANK_POOL_LIMIT` with
  per-signal history bounded by `FEED_RANK_HISTORY_LIMIT`; one pure `scorePost`
  (interest first, then discovery, then popularity; freshness off an
  hourly-bucketed clock) with a post-hoc repeated-author penalty the pure
  score never sees; snapshot persist/resume binding viewer, scope and filters
  with a 30-minute TTL, where every resume refusal (unknown, foreign,
  scope/filter mismatch, expired) is the same explicit error. The module never
  renders a post and never imports `posts.ts`/`users.ts` (both import it — a
  cycle fails at evaluation). `post.list`'s ranked branch hydrates each page's
  slice live through the shared `postSelection` and re-checks visibility,
  follow/privacy, scope and filter membership per item: tombstoned rows drop
  (ranked pages never stub), withdrawn amplifications downgrade in place or
  drop, and Discover includes followed authors while excluding the viewer. Chronological
  branches carry `ranking: null`; `discover` is ranked-only and every other
  ranked/scoping combination is refused by the input refinement. Maintenance
  is request-time only: snapshot insertion, a 100-row global expired sweep,
  viewer expiry cleanup and one-row overflow trim share an atomic D1 batch.
  The batch protects the new row from expiry ties and keeps the ten-row cap
  across concurrent builds. Expiry is database-clock based; resumes only read
  and validate. SQLite row-number partitions select each original's latest
  visible repost before applying the candidate budget. History/author ID sets
  bind through JSON to stay within D1 limits. No locks or cron are required.
  The scoring budget is not a feed limit: after the frozen selection,
  `rankContinuation` keyset-pages the remaining eligible events chronologically,
  excluding snapshot IDs and events after its database `createdAt`. It picks
  one latest event per original before applying the keyset. The existing
  hydrator rechecks live eligibility and exact filters; the handler scans past
  hidden slices and uses a visible lookahead. Continuation cursors keep the
  snapshot binding, expiry and offset, adding an optional event-time/post-ID
  key. `src/feed-continuation.int.test.ts` covers the age/pool cutoffs,
  empty selections, repost deduplication, snapshot boundary and filters.
- **`src/moderation-inputs.ts` is a leaf on purpose.** The moderation router
  files must never import each other — a cycle fails at module evaluation.

## Dependencies and boundaries

- `Context.session` comes from `@my-tuums/auth`; `db` and the schema from
  `@my-tuums/db`. `apps/server` mounts `appRouter` at `/rpc` and serves
  `/media` through `createWorkerMediaResolver`.
- `src/media.ts` retains the legacy S3 redirect resolver. The deployed Worker
  composes `canViewPostMedia`, `canViewProfileMedia`, `canViewLinkCardMedia`
  and `canViewGameCoverMedia` from this package, including null-viewer rules
  for public content. It checks authorization before R2 or cache access and
  again before delivery.
- `apps/server/worker/media.ts` owns on-demand image variants through
  Cloudflare Images. The widths and key shapes live in `src/constants.ts`
  (`MEDIA_VARIANT_WIDTHS`, `mediaVariantKey`) so the browser's `srcset` and
  the Worker share one definition. `src/public-post-head.ts` is the one-query unfurl
  head `apps/server`'s static handler renders.

## Verification

| Command                                                                       | Covers                                                           |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `pnpm --filter @my-tuums/api test:unit`                                       | pure logic; must pass with no database                           |
| `pnpm --filter @my-tuums/api test:integration`                                | ephemeral local D1, no external credentials                      |
| `pnpm --filter @my-tuums/api lint` / `typecheck`                              | this package alone                                               |
| `pnpm --filter @my-tuums/api reconcile:media`                                 | reap local objects no row points at                              |
| `pnpm --filter @my-tuums/api prune:notifications --apply --retention-days=90` | delete notifications past the shared horizon (moderation exempt) |

Suites split by filename: `*.test.ts` is unit (no I/O), `*.int.test.ts` is
integration. `fileParallelism: false` is deliberate — the harness in
`src/testing/harness.ts` shares one pool and one truncate. The unit project
blanks `DATABASE_URL`, so a unit test that reaches for the database fails by
name rather than quietly connecting to whatever the shell pointed at.

**Fixtures.** `createTestUser` mints an account and a real session through
`@my-tuums/auth/testing` — about 95ms, no password. `createPasswordTestUser`
goes through production sign-up and sign-in and costs about 430ms, two scrypt
hashes; reach for it **only** when a password being accepted or refused is the
assertion, or a suspension test will pass for the wrong reason (sign-in throws
because there is no credential, not because the account is banned). There are
currently two such tests, both in `src/moderation.int.test.ts`. Sign-up itself
is under test in `src/auth.int.test.ts`, which uses the production instance
throughout on purpose.

## Further reading

- [docs/architecture.md](../../docs/architecture.md) — context, media and moderation flows.
- [docs/security.md](../../docs/security.md) — the anonymous surface, rate-limit keys, privacy projection.
- [docs/product.md](../../docs/product.md) — the vocabulary these procedures implement.

## Private message media

`src/messages.ts` accepts text with at most one attachment group: up to four
images, one voice message, or one already-uploaded Stream video. Media-only
messages are valid. `src/message-media.ts` owns validation, attachment
projection and participant/report authorization; image limits reuse post rules.
Voice bytes are capped at 10 MB and container-sniffed; duration is a bounded
client measurement, not a server-verified playback length.

Image/voice writes register an upload intent before R2 I/O and require that
intent to remain live in the guarded send batch. Video availability guards the
conversation and participant writes too, so a refused send cannot create a
request or reactivate a hidden conversation. Video queueing and its job
intent commit with the message. Stream publication for a message sets the
video's published state without creating a post. A failed video's row can be
retired while its message attachment remains as an unavailable placeholder.

Report snapshots v2 retain every attachment in the bounded context window; v1
text snapshots remain readable. Moderator media authorization matches exact
paths captured in submitted reports, including context, without granting access
to the rest of the conversation. The case reader refreshes captured videos'
processing metadata. Sender tombstones hide media from participants but retain
it for reporting; account deletion can retire the underlying storage.
`readMediaReferences` includes message attachments and reconciliation scans the
`messages/` prefix. Verify through messages, Stream-job, video-media and
message-migration integration tests, plus message-media unit tests.

## Group messages

`src/message-groups.ts` owns group creation, invitations, join confirmation,
rename, leave and removal. Groups have no owner. D1 writes recheck membership,
account eligibility, the ten-member cap, and invitation budgets. Pending
invitations reveal member summaries, never history or media. A block in either
direction requires explicit Join confirmation; joined groups remain readable
across blocks. `messages.ts` shares media publication and read cursors with
direct threads. Media and reporting require joined membership; report-gated
moderator evidence remains available after departure. All history is available
upon joining again. Per-user SSE fan-out includes a targeted `revoked` event
when access ends. Verify `message-groups.int.test.ts`, existing messaging/media
suites, and the populated migration test.
