# packages/api context

## Responsibility

The REST API and the business rules behind it: every route the application
Worker serves at `/api/v1`, described by `openapi.json`, plus the logic the
routes are built from — keyset cursors, rate-limit policies, image acceptance,
media authorization, the role hierarchy, visibility filters, moderation effects,
ranked feeds, job intents, the Stream adapter and browser push.

Source-only: Wrangler bundles it. The app Worker imports
`@my-tuums/api/cloudflare-app`, the jobs Worker `@my-tuums/api/cloudflare-jobs`
(no router, no auth instance), and the link-fetcher Container reuses the Node
link transport. The web app talks to it over HTTP through the client generated
from `openapi.json`, and imports only the browser-safe subpaths.

**REST is the contract.** Routes live in `src/rest/<area>/` (`contract.ts` for
schema and route, `routes.ts` for the handler, `wire.ts` for the row-to-wire
mapping); `src/rest/contract.ts` and `src/rest/server.ts` assemble them, and
`pnpm openapi:check` keeps `openapi.json` in step. Handlers call service modules
(`post-service.ts`, `message-service.ts`, `videoAction`, …) with shared input
rules (`post-input.ts`, `message-input.ts`, `moderation-inputs.ts`), so a rule
has one definition. Areas: posts and feeds, videos, messages and groups,
moderation (twenty-two routes; `POST /api/v1/appeals` is the signed-out write),
notifications, push, games, search, linked gaming accounts, and account/users/follows.
`/events/messages` (the MessageHub stream) is not part of the API.

The global REST version gate reads `X-MyTuums-Client` as
`<platform>/<semver>`: `ios`, `android` or `desktop`, a numeric
`MAJOR.MINOR.PATCH` core with up to nine digits per component, and optional
SemVer prerelease and build identifiers. The header limit is 64 characters.
Minimums are plain releases; builds do not affect precedence, and an equal-core
prerelease is older than its release minimum. A malformed header gets 400
`BAD_REQUEST`; a version below its configured platform minimum gets 426
`CLIENT_TOO_OLD` with `{ platform, minimum }` in `details`. Missing headers
are ungated. Auth, media and health stay outside this middleware. The dedicated
426 schema and reusable response are documented globally, not on operations,
because per-operation 426s break Rust error generation. Native clients must
check HTTP 426 before decoding typed errors. Do not extend the existing closed
error-code enum for it.

## Runtime model

- **Atomic changes are explicit transactions.** An atomic change is one
  `db.transaction` whose first statement latches the guard (state, rank,
  visibility, deadline) and whose later statements are conditioned on it. A
  decision made in a pre-read is advisory; the transaction is the authority.
  Lock the deciding row (`FOR NO KEY UPDATE`) in its own statement and retry the
  whole transaction on `40P01`/`40001`; never rely on session state (PgBouncer
  runs in transaction mode).
- **Provider I/O never sits inside a transaction.** Object storage, Stream,
  Email and Workflow dispatch follow the commit. A lost acknowledgement must
  never delete freshly written objects: the transaction may have committed.
- **Scheduling and cleanup are database state.** `src/jobs.ts` records IDs-only intents
  in the source transition's batch; dispatch proves instance creation, not
  completion; `monitorDispatchedJobs` restarts errored instances with backoff and
  retires an errored `recover-*` minute-recovery intent after three restarts.
  Cleanup debt (images, covers, Stream videos) is written by triggers in the
  transition that creates it and survives account deletion.
- **Bound parameters.** `textIn` (`src/sql.ts`) binds an ID set as one array
  parameter (`= any($1)`); `jsonb` columns come back as objects, never text.
  Timestamps are `Date` (`timestamptz(3)`); use the database clock
  (`clock_timestamp()` after a lock — `now()` is transaction start) for anything
  a deadline or expiry compares against.
- **Services arrive on `Context`, never as module globals** (`ApiServices` in
  `src/context.ts`): database, rate limiter, object storage, video uploads, job
  dispatcher, link transport, email sender, message notifier, push public key,
  web origin, appeal-token, match-card-token and Steam-game-card-token signers. The HTTP entrypoint binds them; tests substitute them.

## Start here

| File                         | Why                                                                                                                                             |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/rest/server.ts`         | The REST app: the error boundary and the order the area routes register in. Each area's gates and handlers live in `src/rest/<area>/routes.ts`. |
| `src/rest/middleware.ts`     | The REST gates (session, consent, onboarding, role, rate limit, CSRF) as Hono middleware.                                                       |
| `src/context.ts`             | What every handler is handed.                                                                                                                   |
| `src/pagination.ts`          | The keyset skeleton every paginated list is built from.                                                                                         |
| `src/visibility.ts`          | The one filter that keeps banned, blocked and private content from leaking.                                                                     |
| `src/notification-writer.ts` | `notificationInsert`, the conditional mint point inside the cause's batch; reads, retention and pruning live in `src/notifications.ts`.         |
| `src/moderation-actions.ts`  | Moderation wrappers and email builders; `moderation-post`, `moderation-user` and `appeal-review` own the guarded batches.                       |
| `src/appeal-intake.ts`       | The appeal intake lifecycle: the two sources, the budgets, the gates, the replay policy.                                                        |
| `src/profile-media.ts`       | The avatar/banner lifecycle: replace, remove, locked swap, cleanup.                                                                             |
| `src/cloudflare-app.ts`      | Exactly what the application Worker imports (context, signer, R2 storage, Stream, media authorizers, public heads).                             |

## Change map

| Intent                                                        | Primary                                                                                                                                                                                                                   | Also touch                                                                                                                                                                                                                                               |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add a REST route                                              | `src/rest/<area>/contract.ts` (schema, route and the area's `<area>Routes` list) and `src/rest/<area>/routes.ts` (handler); `src/rest/contract.ts` composes `restRoutes`                                                  | an `.int.test.ts` in `src/rest/`; the service module the handler calls (`posts.ts`, `users.ts`, `messages.ts`, `moderation*.ts`, `videos.ts`); `pnpm openapi:check`; `src/rest/rest-gates.int.test.ts` pins which routes are reachable without a session |
| Add a paginated list                                          | `src/pagination.ts` (`keysetPage`) at the call site                                                                                                                                                                       | a matching index in `packages/db/src/schema/app.ts`                                                                                                                                                                                                      |
| Change a rate limit                                           | `src/rate-limit.ts` (`RATE_LIMITS`)                                                                                                                                                                                       | `src/rate-limit.test.ts`; `docs/security.md` lists the tiers                                                                                                                                                                                             |
| Change the public profile shape                               | `src/users.ts` (`publicUserColumns`)                                                                                                                                                                                      | `src/users.int.test.ts` pins the invariant first; `src/rest/user-card.ts` (the REST card) names the same fields                                                                                                                                          |
| Add or change a badge                                         | `src/badges.ts` (the catalog — one definition, server and browser)                                                                                                                                                        | `src/badges-catalog.test.ts`, `src/badges.int.test.ts`; the `user_badge` check constraint and the family's stamping site (`addPostReaction`, `followUser`, the auth create hook) keep in step                                                            |
| Add a moderation action                                       | `src/moderation-actions.ts` (the effect), `src/moderation.ts` (the service) and `src/rest/moderation/` (the route)                                                                                                        | `src/constants.ts` (action code), `docs/product.md` glossary                                                                                                                                                                                             |
| Change the queue or a case view                               | `src/moderation-queue.ts`                                                                                                                                                                                                 | `src/moderation-inputs.ts` if the input shape moves                                                                                                                                                                                                      |
| Change an appeal's intake / review / preview                  | `src/appeal-intake.ts` + `src/appeal-token.ts` / `src/appeal-review.ts` / `src/moderation-appeals.ts`                                                                                                                     | `src/appeal-intake.int.test.ts`; `docs/security.md` — intake works without a session                                                                                                                                                                     |
| Change how a user or game is matched by text                  | `src/search.ts` (`matchesUserQuery`, `userQueryRank`), `src/search-text.ts`, `src/games.ts` (`matchesGameQuery`)                                                                                                          | all three search surfaces share matching                                                                                                                                                                                                                 |
| Change the IGDB wire rules                                    | `src/igdb.ts` (the client — transport, retry, pacing)                                                                                                                                                                     | `src/igdb.test.ts`; the IGDB_* constants in `src/constants.ts`                                                                                                                                                                                           |
| Change the catalog sync, or add one game (`pnpm games:add`)   | `src/games-sync.ts` (`addGameToCatalog`), `src/game-catalog.ts`, `scripts/add-game.ts`                                                                                                                                    | `src/games-sync.int.test.ts`; `apps/server/src/games-sync.ts`; `docs/operations.md` Maintenance                                                                                                                                                          |
| Change a game read or its translations                        | `src/games.ts`, `src/game-translations.ts`                                                                                                                                                                                | `src/games.int.test.ts`; a new sort needs its cursor-mirroring index; `src/games-hashtag.ts` owns the sticky hashtag keys                                                                                                                                |
| Change the crawler head of a post or game page                | `src/public-post-head.ts`, `src/public-game-head.ts`                                                                                                                                                                      | `apps/server/src/public-heads.ts` consumes them; they mirror the web app's title/description bounds                                                                                                                                                      |
| Change profile-image / post-attachment upload rules           | `src/image.ts`, `src/post-image.ts`, `src/constants.ts` (`IMAGE_LIMITS`, `POST_ATTACHMENT_*`)                                                                                                                             | `src/image.test.ts`; `src/dimensions.ts` for a new format; `src/posts.int.test.ts`                                                                                                                                                                       |
| Change the profile / post-attachment lifecycle                | `src/profile-media.ts` / `src/post-media.ts`, `src/post-media-upload.ts`, `src/post-publication.ts`                                                                                                                       | their `.int.test.ts`; `src/reconcile-media.ts`; `scripts/reconcile-media.ts`                                                                                                                                                                             |
| Change a media authorizer                                     | `canViewPostMedia` (`post-media.ts`), `canViewMessageMedia` (`message-media.ts`), `canViewProfileMedia`; public keys: `isPublicMediaKey` (`image.ts`)                                                                     | `src/cloudflare-app.ts` exports them to the Worker; `apps/server/worker/CONTEXT.md` for delivery and caching                                                                                                                                             |
| Change the ranked feeds                                       | `src/feed-rank.ts` (sourcing, `scorePost`, snapshots, suggestions)                                                                                                                                                        | `src/posts.ts` (the ranked `listPosts` branch, hydration); `src/cursor.ts`; `src/constants.ts` (`FEED_RANK_*`); `feed-rank.test.ts`, `feed-rank.int.test.ts`, `feed-continuation.int.test.ts`                                                            |
| Change follow, block or unblock                               | `src/follow-lifecycle.ts`, `src/users.ts`, `src/moderation.ts`                                                                                                                                                            | `src/follow-lifecycle.int.test.ts`                                                                                                                                                                                                                       |
| Change when an event notifies                                 | the cause's own file (`posts.ts`, `post-reactions.ts`, `follow-lifecycle.ts`, moderation statement builders)                                                                                                              | `notificationInsert` inside the cause's batch; `docs/product.md` Notifications; a new type also needs the SQL CHECK in `packages/db/src/schema/app.ts`                                                                                                   |
| Change the inbox (list, badge, retention)                     | `src/notifications.ts`, `src/notification-visibility.ts`, `src/notification-retention.ts`                                                                                                                                 | `src/notifications.int.test.ts`; `scripts/prune-notifications.ts`                                                                                                                                                                                        |
| Change browser push                                           | `src/push.ts` (service), `src/web-push.ts` (endpoint allowlist, VAPID), `src/push-delivery.ts` (leased sender), `src/rest/push/` (contract, routes, wire)                                                                 | `src/push.int.test.ts`, `src/web-push.test.ts`, `src/rest/rest-notifications.int.test.ts`; `apps/jobs` runs the sender; [docs/browser-notifications.md](../../docs/browser-notifications.md)                                                             |
| Change messages (direct, groups, media, reports, live events) | `src/messages.ts`, `src/message-groups.ts`, `src/message-media.ts`, `src/message-report.ts`, `src/message-events.ts`                                                                                                      | the `.int.test.ts` beside each; `apps/server/worker/message-hub.ts` for the stream; migration tests when a conversation table changes                                                                                                                    |
| Change video upload, processing or playback                   | `src/video-uploads.ts`, `src/video-lifecycle.ts`, `src/stream*.ts`, `src/video-media.ts`, `src/videos.ts`                                                                                                                 | `apps/jobs` owns the Workflow; [docs/videos.md](../../docs/videos.md)                                                                                                                                                                                    |
| Change job dispatch or monitoring                             | `src/jobs.ts`                                                                                                                                                                                                             | `apps/jobs/CONTEXT.md`; `src/cloudflare-jobs.ts` if the jobs Worker needs a new export                                                                                                                                                                   |
| Change link-card fetching, purging or retention               | `src/link-card-http.ts` (wire guard, parsing), `src/link-card.ts` (cache, purge), `src/link-card-node.ts` (Container transport), `src/content-retention.ts` (`deleteStaleLinkCards`)                                      | `src/link-card-http.test.ts`, `link-card.int.test.ts`; `apps/link-fetcher/CONTEXT.md`                                                                                                                                                                    |
| Change media URLs or variants                                 | `src/constants.ts` (`MEDIA_VARIANT_WIDTHS`, `mediaVariantKey`), `src/r2-storage.ts`                                                                                                                                       | `apps/server/worker/media.ts` (Cloudflare Images generates the variants), `src/reconcile-media.ts`, the web app's `srcset` builders                                                                                                                      |
| Add a shared constant for the web app                         | `src/constants.ts`                                                                                                                                                                                                        | must stay free of `@my-tuums/db`                                                                                                                                                                                                                         |
| Change account deletion (grace, hiding, purge, emails)        | `src/account-deletion.ts`, `src/visibility.ts` (`deactivatedOf`), `src/rest/account/`                                                                                                                                     | `../auth/src/rules.ts` (grace days), `../db/src/account-deletion.ts`, `src/moderation-email-content.ts` + `../auth/src/email.ts` (the two notices), `apps/jobs` duties, `docs/product.md`                                                                |
| Change linked gaming accounts                                 | `src/gaming-accounts.ts` (rules), `src/gaming-matches.ts` (Riot, CS2 and Dota 2 matches), `src/gaming-client.ts` (every RPC, timeouts, retry), `src/gaming-sync.ts`, `src/gaming-reconcile.ts` (jobs), `src/rest/gaming/` | `src/testing/gaming.ts` (the in-memory service, which parses inputs with the contract); `../db/CONTEXT.md` for the triggers; `docs/security.md` Linked gaming accounts                                                                                   |
| Change an account rule                                        | `../auth/src/rules.ts`                                                                                                                                                                                                    | not `src/constants.ts` — see the invariant below                                                                                                                                                                                                         |

## Invariants

- **Native sign-in is two routes and one table.** `src/native-auth.ts` issues
  and redeems the one-minute code (`native_authorization_code`, hashed, deleted
  on first use whatever the outcome); `src/rest/native/` exposes
  `POST /api/v1/native/authorizations` (browser cookie only) and
  `POST /api/v1/native/sessions` (no session, IP-limited), which mints the
  login through `RestBindings.createNativeSession`. Failures reuse
  `BAD_REQUEST`/`FORBIDDEN`/`TOO_MANY_REQUESTS`; the closed error-code enum gets
  no native value. `src/rest/rest-native.int.test.ts` covers the handshake and
  that revoking from the web, a password reset and a ban each stop the bearer.

- **Gaming calls never share a transaction, and publishing has one order.** All
  RPCs go through `createGamingClient`, which turns a throw, a timeout, an answer outside the
  contract or a missing binding into `UNAVAILABLE`. `completeGamingLink` claims the attempt, calls
  Gaming, then in one transaction locks the user and then the attempt (a ban and a deletion reach
  them in that order), inserts the link and only then deletes the attempt: the other order has a
  trigger undo the link. Give up a
  `verifying` attempt by deleting it, except when Gaming's answer was lost: it then stays for the jobs duty, and while it does, `ALREADY_LINKED` for the same person answers 503. Link IDs
  are 12 random bytes as base64url, because the contract refuses a UUID. No code here
  writes `gaming_sync_intent` except the duty's lease, reschedule and conditional delete, and
  the drift check: it inserts the unlinks of orphans, and deletes the intents of links that ended in Gaming.
- **The gaming drift check reads Gaming first, then Core, and deletes a link of Core only when Gaming says it ended.**
  `reconcileGamingLinks` queues an unlink only for an ID with no link, attempt or intent in one
  statement that starts after Gaming listed it. A link being made always has one of the three, and
  IDs are never reused, so no grace period is needed. It lists everything first and queues nothing
  (`refused`) when Core looks like the side that lost data: 20 or more orphans that are over
  half of the listing, or 5 or more that are all of it. `reconcileLinks` carries no settings: Core's
  are sent again under their current revision, which changes nothing in Gaming unless it was behind. When
  Gaming answers a newer revision, only the link's own revision is raised, and only while it is
  lower, so the trigger queues whatever Core holds by then. `NOT_FOUND` is only counted (`missing`): the
  owner has to unlink and sign in again. A link in `endedLinkIds` ended in Gaming, by an opt-out: it is
  deleted, its `post_match_card` and `post_steam_game_card` rows cascade, and the `unlinked` intent that the delete's trigger queues
  goes in the same transaction. That runs before the orphan guard and after an incomplete listing, because
  Gaming names an ended link for 90 days only (the frozen contract's comment still says seven), under a guard of its own with the same limits, measured
  against all of Core's links. Any other failure throws `GamingUnavailableError` before the
  step writes to Core, so the Workflow can retry it. Not detectable: both sides at the same revision with
  different settings, because Gaming does not report the ones it holds; a restore therefore
  raises every revision ([docs/operations.md](../../docs/operations.md#maintenance)).
- **An email address changes only in `confirmEmailChange`.** `src/email-change.ts`
  owns the steps behind `/api/v1/me/email-change*`: every write locks the user
  row first, the pending change is one `verification` row whose hash includes the step,
  and mail goes out after the answer (`ApiServices.runInBackground`). An answer must
  never depend on whether another account has the address. The `email_changed` notice
  is the one outbox kind sent to an address in its content, not to the account's
  current one. The purge deletes the pending row, which has no foreign key.
  `src/rest/rest-email-change.int.test.ts` covers it; rules in
  [docs/security.md](../../docs/security.md#email-address-change).
- **Account deletion is one module and one predicate.** `src/account-deletion.ts`
  holds the request (one transaction: dates, sessions, native codes, the
  confirmation notice), the reminder queue and the purge; `src/rest/account/`
  exposes `POST /api/v1/me/deletion` (no cancel route: signing in cancels) with
  no consent or onboarding gate; a moderator, staff member or admin is refused
  with `FORBIDDEN` until the role is handed back. A deactivated account (`user.deletion_requested_at` set) is hidden by
  `deactivatedOf` in `src/visibility.ts`, folded into `invisibleAuthorOf`,
  `invisibleUser` (profile 404), `visibleUser`, `visibleNotification` and the
  message, group and follow writers (`directClosed`, `LockedUser.deactivated`).
  Moderation views keep `bannedOf`, so a deactivated account never reads as
  banned. Cancelling is `@my-tuums/db/account-deletion` (also called by the auth
  sign-in hook). `rest-account-deletion.int.test.ts` covers the route and
  visibility, `account-deletion.int.test.ts` the purge, the reply tombstones and
  reminders and `account-deletion.auth.int.test.ts` the sign-in cancel.
- **A post can have no author: the account tombstone.** `post.author_id` is null
  only for a post of a purged account that others replied to (database trigger
  `user_posts_tombstoned`; `deleted_at` is set, content empty). Thread readers
  (`getThread`, the reply list, continuations) left-join
  `user` and read the author through `postSelection`'s blank card, and
  `invisibleAuthor` treats a null author as visible; every feed, search,
  bookmark, repost, ranking and write path inner-joins `user`, so a tombstone
  never reaches them, and reporting one is refused. Add a new post reader with an
  inner join unless it is a thread reader. `selectReplyBranch` takes a nullable
  focused author.
- **Moderation records are pruned, not kept.** `src/moderation-retention.ts`
  (`pruneModerationRecords`, run by the daily pruning Workflow) deletes
  resolved reports and moderation actions 12 months after their decision, and
  never an open appeal's action, an unresolved report, or a ban or suspension in
  force (`moderationActionState.current`). `moderation-retention.int.test.ts`
  pins what it spares.
- **Deleted content is erased, and a case comes first.** `src/content-retention.ts`
  (same Workflow, after the moderation pruning) erases author-deleted posts and
  messages after 30 days, deletes groups nobody is in, and logins expired for
  12 months. It locks `report` and `appeal` in `SHARE` mode while erasing content
  and groups, not while deleting logins; any new write path that
  copies live content into a report must take the `ROW EXCLUSIVE` lock on `report`
  before reading that content, as `reportContent` does.
  `content-retention.int.test.ts` pins every limit and what survives.
- **A post shows a Riot match from its own row, never from Gaming.** `src/match-card.ts` owns the
  card's shape by `version`, the signed token, the read beside the attachments and the insert.
  `createMatchCardToken` (`src/gaming-matches.ts`) asks Gaming and signs; `createPost` verifies the token and
  `publishPost` inserts the card after `activeGamingLink` holds the link `FOR KEY SHARE`. A new post reader takes
  `postMatchCardSelection()` with `postAttachments`, under the same owner columns, so both hide together. The
  token does not count as content, in `checkPostCreate` as in `editPost`, because the card can go before the post.
  Moderation views and notifications have no `matchCard`. `rest-match-cards.int.test.ts` covers every surface.
  A CS2 map from FACEIT is `version` 2 of the same row and token, with the end of the map in `match_started_at`. The API answers it as
  `cs2MatchCard`, never inside `matchCard`: released native clients read the shape of version 1 only. A Dota 2 match is `version` 3,
  answered as `dota2MatchCard`. Its insert holds the link `FOR SHARE` and checks `dota2_consented_at` under that lock. A fourth kind takes its own field too.
- **A post shows a Steam game under the same rules**, from `src/steam-game-card.ts` (`createSteamGameCardToken` in
  `src/gaming-accounts.ts` asks Gaming and signs; `rest-steam-game-cards.int.test.ts`). Three things differ. The insert holds the
  link `FOR SHARE`, not `FOR KEY SHARE`: turning achievements off must wait for the card, or its trigger misses the counts. A card
  with counts is refused unless the consent to achievements is active at the insert, whenever it was signed. The page and cover are read live from the catalog through `igdb_id`; `createPost`
  reads them for its answer before it publishes, so a failed read cannot answer an error for a published post. Change `STEAM_GAME_CARD_CONSENT_VERSION` when the
  text `composer_steam_consent` changes meaning. A post has one card at most, a match or a game.
- **Steam achievements are on only while `achievements_consented_at` is set.** `updateGamingAccount` writes
  it with `ACHIEVEMENTS_CONSENT_VERSION` (change that when the text `settings_gaming_achievements_consent`
  changes meaning) and never calls Gaming: the trigger queues it. `gaming-sync.ts` and
  `gaming-reconcile.ts` always send `syncAchievements`, because Gaming reads a missing one as "unchanged".
  Gaming answers the counts until it has heard, so `readUserGaming`, `readSteamLibrary`, `readOwnGameData` and `readFollowedGamePlayers` drop them, and
  `readSteamLibrary` asks for `sort=achievements` as `playtime`. `fakeGaming` always answers counts, so the
  suites fail if Core stops hiding them.
- **Dota 2 is on only while `dota2_consented_at` is set**, under the rules of achievements (`DOTA2_CONSENT_VERSION` with the text
  `settings_gaming_dota2_consent`; always send `syncDota2`). `updateGamingAccount` also settles `showMatches` with it: off when it goes, and off when it comes
  unless the same save turns it on. Gaming leaves `dota2` out of an account while it has Dota 2 closed, which `readUserGaming` answers as
  `offersDota2: false`; `null` means that Gaming has not heard of the consent yet. `dota2.sync` is the owner's alone.
- **An answer may hold a provider that cannot be linked yet.** `chesscom` is in the response enum
  (`providerSchema`, `src/rest/gaming/contract.ts`) but not in `linkableProviderSchema`, nor in the `Provider` of
  `gaming-accounts.ts`, which is the attempt's. Test for the provider you mean (`=== "steam"`), never for "not Riot".
- **A FACEIT level shows to others only while `show_ranks` is on**, and to their owner always: `readUserGaming` drops `faceit`
  otherwise, whatever Gaming sends. Change `GAMING_CONSENT_VERSION.faceit` when the text `settings_gaming_consent_faceit` changes meaning.
- **One call to Gaming takes 10 links at most** (`linkIds`, `existingUserLinkIds`). Three providers of three links are 9, so a
  fourth linkable provider needs a higher bound in the contract, or two calls, first.
- **A game's page and the reader's own data are two requests.** `GET /games/{slug}` never calls Gaming.
  `readOwnGameData` (`/me/gaming-accounts/games/{slug}`) starts from the caller's own links, so a link that
  only Gaming names never shows, and whom the account is shown to does not matter. It asks for Steam and FACEIT links, never Riot's before Riot's production access.
- **The followed people on a game's page are settled in Core, in one query, before Gaming is asked.**
  `readFollowedGamePlayers` (`/me/following/games/{slug}`) needs an accepted follow, `visibleUser`, a shared library and
  `game_pages_consented_at`, which `updateGamingAccount` writes with `GAME_PAGES_CONSENT_VERSION` (change that when the text
  `settings_gaming_game_pages_consent` changes meaning). A new condition belongs in that query. It sends at most
  `FOLLOWED_GAME_LINKS_MAX` links, the contract's bound, and never the viewer's own: Gaming must not learn who asks.
- **Riot, CS2 and Dota 2 matches are decided in Core first.** `src/gaming-matches.ts` reads the links through
  `visibleGamingAccounts`, `showMatches` and, for Steam, the Dota 2 consent before it calls Gaming, so a hidden or locked profile costs no call.
- **A posted match card lasts 13 months from the match.** `pruneExpiredPostMatchCards`
  runs in the same Workflow whatever `CONTENT_ERASURE` says, 5,000 per step. Every other
  deletion is the database's own ([packages/db/CONTEXT.md](../db/CONTEXT.md)), so no
  code here may keep a copy of a card: not in a snapshot, a cache or a report.
- **A link card is a cache.** The same Workflow deletes cards 90 days after their
  last fetch, whatever `CONTENT_ERASURE` says, and queues their images in the same
  statement because no trigger does. A purged card is kept: its row is what stops
  the URL from unfurling again.

### Gates and limits

- **Exactly three REST routes are reachable without a session and are not public
  reads.** `POST /api/v1/appeals` and its check, `POST /api/v1/appeals/checks`, take
  an HMAC token, because a banned user cannot sign in to appeal;
  `POST /api/v1/native/sessions` takes a native app's one-time
  PKCE code. Session-optional
  reads (`publicReadGates`) are the post thread, the reply modes of the post
  list, the link card and the public game directory. `src/rest/rest-gates.int.test.ts`
  and `src/rest/rest-moderation.int.test.ts` pin the inventory; anything else
  without a session is a bug. The appeal preview requires the session on
  purpose: a post removal suspends nobody, and the session lets attachments
  return through the ordinary `/media` route.
- **The REST gates carry the legal-consent and onboarding gates**
  (`requireLegalConsent`, `requireOnboarding`; FORBIDDEN, not UNAUTHORIZED), and
  `publicReadGates` repeats both for a signed-in caller. OAuth and passkey
  sign-ups can reach the API with neither consent, handle nor date of birth, and
  the client dialogs are courtesies. The readers are `hasCurrentLegalConsent` and
  `hasCompletedOnboarding` in `@my-tuums/auth/rules`. Accepting, the `/welcome`
  claim, signing out and the legal documents run outside the API (through the
  auth client), which is what keeps the gates from locking out the people they
  are asking.
- **Rate limiting is not uniformly per-user.** `rateLimit` keys `<policy>:user:<id>`;
  `publicRateLimit` keys the user or the validated client IP
  (`@my-tuums/auth/client-ip`, never `X-Forwarded-For`); `rateLimitCapability`
  keys `appeal:<nonce>` / `appeal:<actionId>` and is deliberately not middleware —
  the key exists only after the handler's own branch work. Admission is async and
  always awaited. Production and preview inject `createDistributedRateLimiter`
  over the `API_COUNTERS` Durable Object (fixed window, fails closed);
  `createRateLimiter` (`src/testing/rate-limiter.ts`) is the in-memory substitute used only by tests.
  Two budgets cover what costs far more than the route's own: `feedSnapshot` for
  building a ranked feed, and `linkCardFetch`, which the route hands `resolveLinkCard`
  as `chargeFetch` so that only a page about to be fetched spends it.
- **`publicUserColumns` is a privacy boundary.** Never add `email`,
  `twoFactorEnabled`, `lastLoginMethod`, `role` or a preference column; sign-in
  method is reconnaissance. `src/users.int.test.ts` pins the exact shape. Every REST card (`src/rest/user-card.ts`) wraps these fields and adds nothing else.
- **Every surface filters through `src/visibility.ts`.** In SQL, "not banned" is
  `not bannedOf(u)`: `user.banned` is never null, and `banned` alone misses that a suspension
  expired. Only the gaming pause reads `banned` alone, on purpose. `invisibleUser` is the
  stricter per-user filter: it lets a banned-but-not-blocked profile resolve to its
  suspended stub, which `getProfileByUsername` redacts before it crosses the API.
- **Signed appeal tokens have a 4 KiB input ceiling and a canonical
  signature.** Reject oversized or malformed base64url before decoding or hashing, so
  the anonymous route cannot turn attacker-controlled strings into unbounded
  work. Signing is async Web Crypto HMAC in `src/appeal-token.ts`; the entrypoint
  passes its explicit secret, and there is no environment lookup or fallback.
- **Appeal intake lives in `src/appeal-intake.ts`, and only there.** The email
  link and the removed-post stub are two source adapters; each authenticates its own
  claim and spends its own budget, then both normalize to one target. The order
  is load-bearing: verify the HMAC, then charge the budget at the point its key
  exists, then read. The common tail checks eligibility inside its conditional
  insert; the unique `token_nonce` and open-per-action indexes are the backstop.
  Nonce reuse beats an action match, and a reviewed appeal is final for fresh links.
  `checkAppeal` uses the same adapters and refusals, without a lock or a write.

### Moderation

- **State, audit and notices commit in guarded batches.** Post removal/restore,
  sanctions and role changes evaluate target state and rank inside the batch; the
  audit row's ID gates every dependent write (report stamps, session revocation, the
  in-app notice, appeal closure), so a failed guard leaves none of them. A durable
  email snapshot commits in the same batch; wrappers send after commit and the jobs
  Worker recovers pending notices. A dismissal, removal, suspension or ban has one
  `case_resolved` notice per reporter whose open report it closes, so only the jobs
  Worker sends those: the moderator never waits for them. The outbox is unique per
  decision and person, so the decision's own subject must not be among them. Whether
  a report existed (`reported`) is fixed in the notice's content by that statement. One person's
  notices go out in order, except that a reporter's notice never holds back another
  and is sent after all others. Appeal review composes the inverse statements
  into its own batch and only the winner sends mail.
- **Forward sanctions supersede, manual inverses reverse.** Removal, suspension
  and ban stamp older open appeals in their control family `superseded` (suspension
  and ban are one family; role changes are independent). Restore, unban and role
  change stamp theirs `reversed` and invent no review. Author-deleted legacy posts
  withdraw open appeals before refusal (`refuseIfAuthorDeleted`).
- **The database owns suspension expiry.** `suspendUser` returns `banExpires` from the
  update; use that value for the response and the notice.
- **A moderator may extend a suspension, never shorten it directly.**
  Overturning an appeal does lift it, and nobody may review an appeal against
  their own action. The guard sits in `moderateUserTx` (database clock, below
  staff only) and runs after the target row is locked, so a refusal writes
  nothing and concurrent requests cannot slip past it. An expired expiry never
  blocks; the permanent-ban refusal is separate.
- **Nobody handles a case about themselves.** `caseSubjectId` names the person a case
  is about; opening or resolving your own is refused, and `listModerationQueue`
  leaves yours out before its limits, so a page still fills.
- **A case opens with one page of reports.** `getModerationCase` returns the newest
  `MODERATION_CASE_REPORTS_PAGE_SIZE` with the counts of all of them;
  `listModerationCaseReports` pages through the rest under the same access rule. Whether
  a case has open reports is `openReportCount`, never a scan of the loaded ones. A message
  case's `evidence` covers that first page only; `snapshotMediaKind` names a wordless
  message's media on every report.
- **`src/moderation-inputs.ts` is a leaf.** Avoid importing route handlers into it;
  a cycle fails at module evaluation.

### Posts, feeds and notifications

- **Two independent tombstones, neither a row delete.** `removed_at` (moderation)
  and `deleted_at` (the author's own, idempotent, no audit row, nothing to appeal).
  `postSelection` nulls content for either — author included, hence
  `previewAppeal`. The post search route and `listPosts` exclude
  author-deleted rows; `getThread` keeps stubs. Hard account deletion keeps
  posts other people replied to as author-less tombstones and removes the rest
  of the reply-descendant set through the account cascade.
- **`editPost` rewrites text only.** It shares create's
  `postContent` rules (`src/post-input.ts`), records each
  superseded text in `post_edit` in the same transaction (so concurrent editors lose no
  version), is idempotent for equal text, never moves `created_at`, and is refused
  for removed or deleted posts. Reports snapshot the text they were filed against.
- **Reposts are events, quotes are references.** `post_repost` follows the
  like/unlike shape; a quote is a post plus an FK-less `quotedPostId`. Both render
  through `postSelection` and the shared `postAttachmentsSelection`. The degradation
  matrix (deleted, removed, banned/blocked, private originals) is pinned in
  `src/reposts.int.test.ts`. An author's repost of their own post is an event on
  profiles and chronological lists only; ranked feeds ignore it.
- **Idempotent pairs, never toggles.** `like`/`unlike`, `repost`/`unrepost`,
  `bookmark`/`unbookmark`, `follow`/`unfollow`. A bookmark is private by
  construction: its only reads are the saver's own `GET /api/v1/me/bookmarks`
  page and the `viewerHasBookmarked` probe. `unbookmark` has no visibility check
  so a saved post can always be removed.
- **The home feeds walk a merged event timeline** (`feedEventPage` in
  `posts.ts`): authored posts plus repost events, newest event first, with a
  three-part cursor `(event_at, post_id, reposter_key)` (`createEventCursorCodec`).
  The repost arm applies the block/ban filter to the reposter but keeps a visible
  reposter's event when only the original author is hidden; hydration then emits the
  redacted `unavailable` shape. Replies and their inline continuations are modes of
  `listPosts` (`parentId`, `continuationRootId`), so the web's optimistic sweeps
  reach both through one query prefix; `src/reply-branch.ts` owns the branch rule and
  its `THREAD_REPLY_BRANCH_*` bounds.
- **Ranked feeds score in JS over bounded SQL candidates and serve frozen
  snapshots (issue #305).** `src/feed-rank.ts` owns sourcing, the one pure
  `scorePost`, and snapshot persist/resume (viewer, scope and filters bound, 30-minute
  TTL, every refusal the same explicit error). It never renders a post and never
  imports `posts.ts`/`users.ts` (a cycle fails at evaluation). Pages hydrate live
  through `postSelection` and re-check visibility, follow/privacy and filters per
  item; after the frozen selection `rankContinuation` pages the remaining events
  newest first. Equal scores keep the candidates' newest-first order, so never add a
  tie-break: every post of the current hour ties. A page reads five entries beyond
  its size, then full batches when hidden posts leave it short.
  Nothing an author does alone may score: engagement counts, the viewer's history and
  repost events leave out what people do on their own posts (the counts on a card
  include it), and scoring reads only the first `FEED_RANK_TAGS_PER_POST` tags of a post.
  `src/feed-rank-abuse.int.test.ts` pins this.
  Maintenance is request-time only (one batch inserts, sweeps and trims).
  Weights, windows and caps are the `FEED_RANK_*` constants; the narrative is in
  [docs/architecture.md](../../docs/architecture.md#ranked-feeds).
- **Feeds read short ID lists first** (`FewIds` in `src/feed-rank.ts`): the posts that
  may carry a game's tag (`post_hashtags_idx`, up to 500) and the accounts Following
  keeps to (up to 85 ranked, 50 chronological). Past a cap the list is null and the
  feed tests every row; both must answer the same feed
  (`src/feed-few-ids.int.test.ts`). A list only narrows: `containsHashtag` and the
  live visibility filters still decide. The numbers are in
  [docs/postgres-design.md](../../docs/postgres-design.md#patterns).
- **Relationship decisions and effects share one batch.** A block leaves no follow
  edge or pending request in either direction; public/private branching and block
  checks run in the same batch as the insert, notification and badge writes;
  approval consumes its request there; unfollow deletes edge and request together.
- **A notification is minted only inside the batch of the event that caused it**
  (issue #259). `notificationInsert` is conditional: like, repost and follow run it
  before their own insert, guarded by "the reaction or edge is still absent" (and the
  target still visible), so a retry mints nothing while like → unlike → like is
  honestly three events; a reply or quote rides `post-publication.ts`; moderation
  builders gate on their own new audit ID. Self-caused events mint nothing.
  Edits,
  bookmarks, link-card fetches and case resolutions never notify. There are eight
  types (`NOTIFICATION_TYPES`, mirrored by a SQL CHECK).
- **Reading notifications.** The list and the unread count share one visibility
  predicate and one retention horizon (`NOTIFICATION_RETENTION_DAYS`, moderation rows
  exempt). Read state is a per-recipient seen-at cursor (`notification_last_seen`);
  `markRead` upserts it between two counts in one batch. The badge counts one tick
  per actor, type and minute bucket (a damper, not an invariant);
  `pruneExpiredNotifications` deletes at most 5,000 rows past the horizon per step and
  never cursors.
- **The badge catalog has one definition and every badge is stamped and
  permanent** (issue #308). `src/badges.ts` (browser-safe) owns ids, families and
  thresholds; `src/badge-stamping.ts` is the single mint point for the tiered
  families (it deletes the lower tier so an account holds one row per family);
  join badges are stamped by `@my-tuums/db/stamp-join-badges` from the auth create
  hook and Founder by `@my-tuums/db/grant-founder-badge`. `getProfileByUsername` reads
  the stamped rows only; nothing is derived from live state.
- **Post text goes through `containsPostText`, names and handles through `containsIndexed`,
  games through `containsText`** (`src/search-text.ts`). All give the same matches; the first two
  can use a trigram index (`post_search_idx`, `user_name_search_idx`, `user_username_search_idx`),
  through a `LIKE` that escapes the query after the fold. A post search must also repeat the index's
  conditions (`parent_id`, `removed_at` and `deleted_at` null). `src/posts.explain.int.test.ts` and
  `src/search.explain.int.test.ts` pin the plans.
- **User matching has one definition.** `matchesUserQuery` backs the typeahead
  and user search REST routes and `searchModerationUsers`; `src/search-text.ts`
  folds accents for display text and games. Handles are ASCII and lowercased by a
  trigger, so only the query is folded for them: one arm is an indexed prefix
  range, the other finds it anywhere. Every arm needs its index: one without makes
  Postgres read every account. The two bounded lookups share `userQueryRank`;
  the user search route keeps its `(createdAt, id)` keyset. The moderation
  lookup skips the visibility filter (staff must reach banned or blocked
  accounts) and returns `role`.

### Media

- **Reconciliation lists the bucket BEFORE reading references.**
  `readMediaReferences` reads profile, post, link-card, message and pending-upload
  paths in one SQL snapshot after the listing. Register an upload intent before any
  PUT and consume it in the publication batch so the reader cannot miss the
  pending-to-published handoff (issue #52). `cleanupMediaIntents` handles at most 50
  ready intents per pass and retains failures.
- **The profile-media lifecycle lives in `src/profile-media.ts`.** The upload
  routes own nothing but a call into it: the intent, the guarded publication
  batch, the pair-key mapping (display and original share one uuid with an `.orig`
  infix) and cleanup. Managed paths are immutable; `objectKeyFromMediaPath`
  returns `null` for provider URLs so cleanup never touches them.
- **Posts and replies share one attachment policy.** Up to four ordered
  PNG/JPEG/WebP/GIF files, 5 MiB each, 12 MiB per batch, 4096 px per side, 50 MP.
  These limits hold for stored files. The composer takes a still up to 25 MiB with
  any side, and a JPEG with a second picture after its end, as iPhones save HDR
  photos (`acceptPostImage`'s `picked`), and shrinks it before upload.
  The server validates the actual bytes and persists only server-minted
  `/media/posts/` paths; GIF is walked frame by frame, and an animated PNG or WebP is
  refused, because neither format bounds its frames. Messages reuse the image
  limits and add one voice note (10 MB, sniffed container, client-declared duration)
  or one Stream video per message; media-only messages are valid.
- **Media authorization is per viewer and rechecked.** Every key goes through its
  authorizer before storage or cache access and again before delivery; variants
  inherit their base key's authorization. Game covers and link-card images are public
  (`isPublicMediaKey`): no session, no database. Message media needs a participant (or a
  moderator with the exact path captured in a submitted report) and a live message.
- **Link-card fetching is SSRF-guarded in the wire layer.** Every fetch goes through
  `guardedLinkFetch` (`src/link-card-http.ts`): http(s) only, the scheme's own port,
  every resolved address global unicast (IPv4-mapped IPv6 in its hex spelling too),
  manual redirects with each hop rechecked, size, time and content-type caps. The
  pre-flight is a fast refusal, not the boundary: `src/link-card-node.ts` re-applies
  the table at connect time, and that transport runs only inside the link-fetcher
  Container — never import it into a Worker. Only a signed-in member's cache miss
  fetches or stores; anonymous callers get the cached card or none. A page is read in
  its own charset (`decodeHtml`), and the expressions that parse it must stay linear:
  the text is a stranger's. Purging is
  `purgeLinkCard`, audited on the `link_card` row (`purgedAt/By/Reason`),
  not in `moderation_action`; the upsert's `setWhere: purgedAt is null` keeps an
  in-flight revalidation from undoing it.
- **Our own link service failing is retried in a minute, a bad link is cached for
  a week.** A transport throws `LinkServiceUnavailableError` only for the
  service itself (the Worker transport maps HTTP 429/500/503/504 or a throwing
  service call; the fetcher's 502 is about the link). `guardedLinkFetch` reports
  it as `unavailable`; `retryLinkCardSoon` then moves only `fetchedAt` of a saved
  row (UPDATE conditioned on `purgedAt is null`) or inserts an empty row, both
  stale after `LINK_CARD_RETRY_MS`. The same goes for the lead image alone, and
  for a failed write of it to our storage, so a saved card with an image is never
  swapped for one without. A refused address,
  port, redirect or size is never `unavailable`.
- **Three unposted videos per account.** `begin` counts live `uploading` and
  `uploaded` rows under the author row lock (`VIDEO_MAX_UNFINISHED_UPLOADS`). At the
  cap it cancels the oldest `uploaded` one through the shared `cancelIn` transition
  (its trigger records the Stream cleanup; no provider call in the transaction) and
  proceeds; with none finished it refuses with `TOO_MANY_REQUESTS` before Stream is
  contacted.
- **Video submissions are not posts.** Tus upload completion cannot publish; an
  explicit submission stores private text plus a stable Workflow intent, and
  publication latches eligibility in the batch's first statement before inserting
  the post and its effects. Terminal failure erases private text and captions,
  files one link-free notice and records cleanup. Playback capabilities require
  current authorization (`canViewPostMedia`) and last one hour; there is no source
  download. See [docs/videos.md](../../docs/videos.md).
- **Browser push is explicit opt-in bound to one login session.** `push.ts`
  validates endpoints against the provider allowlist in `web-push.ts` and enforces
  one subscription per session; deliveries are enqueued by a trigger in the
  notification's own insert and sent by `push-delivery.ts` (leased, five-second
  timeout, backoff, bounded per minute in number and time, one alert per burst). Payloads carry no content. Details:
  [docs/browser-notifications.md](../../docs/browser-notifications.md).

### Pagination and boundaries

- **Cursors are bounded before they are decoded.** Every cursor input schema caps
  the encoded value at `CURSOR_MAX_ENCODED_LENGTH` and the shared codec repeats the
  check before base64 or JSON parsing; SQL cursor values go through
  `sql.param(value, column)`.
- **`keysetPage`'s `createdAtField` is type-tied to the `createdAt` column**, so a
  cursor cannot encode a different timestamp than the SQL compares. Two lists bypass
  the skeleton on purpose: `listModerationQueue` (it merges two shapes in JS) and the
  home feeds' `feedEventPage` (its cursor is a three-part row value).
- **Dependency-free subpaths.** `src/constants.ts`, `src/badges.ts`,
  `src/dimensions.ts`, `src/post-image.ts` and `src/roles.ts` are imported by the
  browser and must never import `@my-tuums/db` or a server package;
  `eslint.config.ts` enforces it.
- **Account rules are not this package's to state.** Handle bounds, bio limit,
  date-of-birth rules and preference lists live in `packages/auth/src/rules.ts`;
  `usernameInput` in `src/users.ts` reads them. Re-adding a copy here recreates the drift.

## Dependencies and boundaries

- `Context.session` comes from `@my-tuums/auth`; `db` and the schema from
  `@my-tuums/db`. `apps/server` serves the REST app at `/api/v1` and serves `/media`
  through `createWorkerMediaResolver`, composing the `canView*Media` authorizers.
- `apps/server/worker/media.ts` owns on-demand image variants through Cloudflare
  Images; the widths and key shapes live in `src/constants.ts` so the browser's
  `srcset` and the Worker share one definition.
- The Worker constructs the Stream adapter (`src/stream.ts`: status, captions and
  deletion through the binding; tus creation and creator-filtered recovery through
  the REST API) and the R2 storage (`src/r2-storage.ts`, listing cursors and bounded
  deletes).
- `src/message-events.ts` is the seam to the per-user `MessageHub` Durable Object:
  thin ID-only notices, best-effort, the database stays the source of truth. This package owns
  no Durable Object binding.
- Message event audience: `message` goes to joined members; a group change's `conversation` to
  joined and invited members; an accept, decline, hide or new invitation's `conversation` only
  to that person; `read` only to the reader; `revoked` only to whoever left or was removed.

## Verification

| Command                                                                                           | Covers                                                                                |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `pnpm --filter @my-tuums/api test:unit`                                                           | pure logic; must pass with no database                                                |
| `pnpm db:test:setup` then `pnpm --filter @my-tuums/api test:integration`                          | real services, REST routes and auth over an ephemeral local Postgres database         |
| `pnpm --filter @my-tuums/api lint` / `typecheck`                                                  | this package alone                                                                    |
| `pnpm --filter @my-tuums/api reconcile:media`                                                     | reap objects no row points at (local by default; refuses if most would go, `--force`) |
| `pnpm --filter @my-tuums/api prune:notifications --apply --retention-days=90 --environment=local` | delete notifications past the shared horizon (moderation exempt)                      |

Suites split by filename: `*.test.ts` is unit (no I/O), `*.int.test.ts` is
integration. Each integration file gets its own ephemeral `_test` Postgres
database (via `@my-tuums/db/testing` and `src/testing/harness.ts`), and files
run in parallel (worker count in `vitest.config.ts`), so a test that reads
server-wide state (`pg_locks`, `pg_stat_activity`) filters on
`current_database()`. No unit test may import a database
harness; reviewers reject one. For hosted work `reconcile:media`, `games:seed` and
`games:add` take `--remote --environment=preview|production`, as `games:sync` in
`apps/server` does; `prune:notifications` always needs `--environment` and refuses
`--remote`. They load no `.env`, except that `games:add` reads exactly the two IGDB
keys from the root one (`src/igdb-credentials.ts`).

**Driving the API.** `src/testing/api.ts` (`api.post.like(contextFor(user), input)`)
is the service call behind each operation, without its HTTP gates: assert data and
effects there. A test whose assertion is a status, an error envelope, a gate
(session, consent, onboarding, role), a rate limit or an input refusal goes through
`src/testing/rest.ts` (`restRequest`, with `jsonRequest`/`formRequest` for bodies),
so the production REST middleware runs. Never import a router in a new test. A suite whose 429 test spends a shared budget passes its own limiter as `restRequest`'s `services` override, so later requests see it spent.

**Fixtures.** `createTestUser` mints an account and a real session through
`@my-tuums/auth/testing` — about 95 ms, no password. `createPasswordTestUser`
goes through production sign-up and sign-in and costs about 430 ms (two scrypt
hashes); use it **only** when a password being accepted or refused is the
assertion, or a suspension test would pass for the wrong reason. Sign-up itself is
under test in `src/auth.int.test.ts`, which uses the production instance throughout.

## Further reading

- [docs/architecture.md](../../docs/architecture.md) — context, media, moderation and ranking flows.
- [docs/security.md](../../docs/security.md) — the anonymous surface, rate-limit keys, privacy projection.
- [docs/product.md](../../docs/product.md) — the vocabulary these routes implement.
- [docs/browser-notifications.md](../../docs/browser-notifications.md) — browser push configuration and delivery semantics.
