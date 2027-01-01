# TRD — MyTuums

## Purpose & scope

A gaming-oriented social network supporting posts, feeds, profiles,
relationships, private messaging, game discovery and moderation.

The current client is the web application. Native clients are planned.

This document describes `main` as released.

## Stack

- Node 24, pnpm 12, Turborepo, strict TypeScript.
- React 19, Vite, TanStack Router, Jotai, TanStack Query.
- shadcn/ui and Paraglide.
- Hono on Cloudflare Workers.
- Better Auth with Drizzle ORM and PlanetScale Postgres.

Intentional deviations from the default stack:

- REST/OpenAPI rather than Connect/Protobuf.
- Direct PlanetScale PgBouncer connections replace Hyperdrive
  because measured preview latency was substantially lower.
- Server-sent events through Durable Objects provide message
  invalidation rather than WebSockets.
- Sessions are database-backed without a cookie cache. Durable Objects
  provide hosted rate limits.

## Architecture

- apps/web: authenticated SPA and public application pages.
- apps/branding: separate public landing site.
- apps/server: application Worker, routing and HTTP boundaries.
- apps/jobs: background Workflows, recovery and scheduled maintenance.
- apps/link-fetcher: isolated rich-link fetching Container.
- packages/api: business logic and REST routes.
- packages/auth: authentication configuration and account rules.
- packages/db: schema, migrations and database tooling.
- packages/observability: the shapes and values its structured events may hold. Some
  packages/api modules still log their own content-free events, a few with an opaque ID.

The application and API share one origin. Postgres is authoritative.
External provider operations remain outside database transactions.

See CONTEXT.md and docs/architecture.md for detailed boundaries.

## API contract

- `/api/v1`: every application area (games, search, notifications, push,
  accounts, users, follows, posts and feeds, videos, messages and groups,
  moderation and appeals) uses Hono routes and the generated OpenAPI client.
- Native clients identify themselves with `X-MyTuums-Client: <platform>/<semver>`,
  where the platform is `ios`, `android` or `desktop`. Versions have a
  `MAJOR.MINOR.PATCH` core (up to nine digits per component), optionally
  followed by SemVer prerelease and build identifiers; the entire header is at
  most 64 characters. Build metadata is ignored for precedence, and a
  prerelease is older than its equal plain-release minimum. Minimums are
  plain releases. Configured platform minimums reject older versions with HTTP 426 and
  `CLIENT_TOO_OLD` plus `{ platform, minimum }`; malformed headers get 400.
  Requests without the header and non-REST surfaces are not version-gated.
- `/rpc` is retired and reserved for 404 responses.
- `/api/v1/me/deletion`: `POST` deactivates the signed-in account and schedules
  its deletion 30 days out (needs a login under ten minutes old and
  `{ confirm: true }`; cookie or bearer; refused with `FORBIDDEN` while the
  account holds a moderator, staff or admin role). Signing in cancels. See
  `docs/product.md` ("Account deletion").
- `/api/v1/me/email-change*` (cookie only) change the account's email address by
  emailed links, each valid for one hour and used once. `POST /me/email-change`
  with `{ email }` needs a login under ten minutes old and answers
  `{ step, expiresAt }`: `approve_current` when the account has a confirmed
  address, which gets the first link, or `confirm_new` when it has none, so the
  new address gets the only link. `POST …/approval/check` with `{ token }`
  answers the new address as `{ email }` and changes nothing, `POST …/approval`
  with `{ token }` then mails that address, and `POST …/confirmation` with
  `{ token }` makes the change and answers `{ email }`. All need a browser
  session of the same account. The answer never says that another account has
  the address. See `docs/security.md` ("Email address change").
- `/api/v1/native/*`: native sign-in. `POST /native/authorizations` (cookie only)
  issues a 60-second single-use code; `POST /native/sessions` (no session) redeems
  it with a PKCE verifier for `{ token, expiresAt }`, a bearer token sent as
  `Authorization: Bearer`. See `docs/native-auth.md`.
- `/api/v1/me/gaming-accounts*`, `/me/following/games/{slug}` and `/users/{username}/{gaming,steam-library,matches,shared-matches}`:
  linked gaming accounts. The app and jobs Workers call the private MyTuums-Gaming service over an
  optional Service Binding (`GAMING_API`), outside any transaction and with a timeout per method. No other
  route calls it, `POST /api/v1/posts` included. In an outage profiles list the accounts without their data, the
  match lists and both gaming answers of a game's page answer 200 with `status: "unavailable"`, and the Steam library, `match-cards` and `steam-game-cards` answer 503.
  Steam, Riot and FACEIT link through the same two routes (`link-attempts`, `link-completions`), each with its own consent.
  Core vendors Contract `1.8.0` (`packages/gaming-contract`): Riot in `beginLink` and `linkAccount`, an account's
  `games[]`, `endedLinkIds` in `reconcileLinks`, and `listRecentMatches`, `getMatchCard` (with `matchStartedAt`) and
  `getSharedMatches`. Core uses all of it; a Gaming without the last three counts as an outage.
  Since `1.2.0` it also holds Steam achievements, as two counts per game and never which ones: `syncAchievements` in
  `updateLinkPreferences`, the counts and the `achievements` sort. On Core's routes, `PATCH` takes `syncAchievements`
  (Steam only, otherwise 400), and `achievementsUnlocked`, `achievements` and that sort follow it.
  Since `1.3.0` it also has the optional `getGameData`, which `GET /api/v1/me/gaming-accounts/games/{slug}` asks for
  what the caller's own Steam accounts hold of one game: `{ status, items: [{ linkId, provider, displayName,
playtimeMinutes, achievements, ranks }] }`. A Gaming without it counts as an outage. `GET /api/v1/games/{slug}` never calls Gaming.
  Since `1.4.0` `getGameData` takes 200 link IDs instead of 10, for `GET /api/v1/me/following/games/{slug}`: the people the
  caller follows who have the game and chose to appear on game pages, `{ status, items: [{ user, playtimeMinutes,
achievements }], total, totalIsCapped }`, at most 12, most played first, with their MyTuums card and never a Steam name or
  link ID. `PATCH` takes `showOnGamePages` (Steam only, otherwise 400), and the owner's list answers it.
  Since `1.5.0` `getSteamLibrary` takes an `appId` and answers that game alone, for a game in a post. An older Gaming
  ignores it, so Core checks the `appId` of the answer.
  Since `1.6.0` it knows the provider `chesscom` and the optional `chess` of an account. Core's answers may hold
  `provider: "chesscom"`; linking it is still refused (400), its numbers are not read, and the web shows nothing of it.
  Since `1.7.0` it knows `faceit`, the proof `faceit_oauth` (with the `issuer` FACEIT returns) and CS2 matches. An account in
  `GET /api/v1/users/{username}/gaming` answers `showsLevel`, `faceit: { level, elo, region, lifetime } | null` and `publicPath`,
  and an own item of a game's page `faceit` for Counter-Strike 2. `PATCH` takes `showRanks`, which decides whether others see the
  level and numbers, `showMatches` and `publicStatsProfile`. `GET /api/v1/me/gaming-accounts/cs2-matches` and
  `GET /api/v1/users/{username}/gaming/cs2-matches` and `/shared-cs2-matches` list matches as the Riot routes do; a Gaming without
  these methods counts as an outage. Until Gaming opens FACEIT (`FACEIT_LINKING_STATUS`), starting a link answers 400 `PROVIDER_DISABLED`.
  Since `1.8.0` it knows Dota 2 on a Steam link: `syncDota2` in `updateLinkPreferences` and `PATCH` (Steam only, otherwise 400), and `dota2`
  of an account, which Gaming leaves out while it has Dota 2 closed (`DOTA2_STATUS`). `GET /api/v1/users/{username}/gaming` answers
  `dota2: { recent, sync } | null`, with `sync` for the owner alone, and `offersDota2`, which tells the owner that it can be turned on.
  `GET /api/v1/me/gaming-accounts/dota2-matches` and `GET /api/v1/users/{username}/gaming/dota2-matches` and `/shared-dota2-matches`
  list matches as the CS2 routes do, for links with the consent only.
- A match in a post: `POST /api/v1/me/gaming-accounts/{linkId}/match-cards` with `{ matchId }` fetches the card and
  answers `{ token, expiresAt, matchCard }`. The token is HMAC-SHA256 over the user, the link, the card and an expiry
  ten minutes later, signed with `APPEAL_TOKEN_SECRET` under the purpose `match-card`. `POST /api/v1/posts` takes it as
  `matchCardToken`, beside a text or images and never with a video. Every answer that holds a post has
  `matchCard: { version, game, matchId, matchStartedAt, card } | null`.
  A CS2 match goes the same way through `POST /api/v1/me/gaming-accounts/{linkId}/cs2-match-cards`, which answers `cs2MatchCard`
  instead, with a token `POST /api/v1/posts` takes as the same `matchCardToken`. Every answer that holds a post has
  `cs2MatchCard: { matchId, matchStartedAt, card } | null` beside `matchCard`, at most one of them set: a separate field, so that
  a native client of an earlier version keeps reading every post. A Dota 2 match does the same through
  `POST /api/v1/me/gaming-accounts/{linkId}/dota2-match-cards`, with `dota2MatchCard: { card } | null`.
- A Steam game in a post: `POST /api/v1/me/gaming-accounts/{linkId}/steam-game-cards` with `{ appId }` answers
  `{ token, expiresAt, steamGameCard }` in the same way, under the purpose `steam-game-card`. `POST /api/v1/posts` takes
  it as `steamGameCardToken`, under the same rules, and never with a `matchCardToken`. Every answer that holds a post has
  `steamGameCard: { appId, name, playtimeMinutes, achievements: { unlocked, total } | null, capturedAt, game: { slug,
coverMediaPath } | null } | null`; `game` is read live from the catalog.
- `/api/auth/*`: Better Auth HTTP endpoints except `/api/auth/admin/*`, `/api/auth/verify-password` and `/api/auth/change-email` (404).
  A bearer token is accepted only on `get-session` and `sign-out` here, on `/api/v1/*` (except `POST /native/authorizations` and `/me/email-change*`)
  and on `/media/*`; everywhere else it is refused with 403.
  A native login is accepted only as a bearer token, never as a cookie, except on `get-session` and `sign-out`: both are
  open to a native login anyway, and checking them would add a database read to every page load.
- `/media/*`: authorized media delivery. Game covers and link-card images are public and need no session.
  Voice notes accept one `Range: bytes=` and answer 206.
- `/events/messages`: authenticated SSE invalidations.
- `/monitoring`: the web app's own error reports. `POST` only, same-origin JSON, no
  session, 4 KiB.
- `/live` and `/health`: operational health endpoints. `/health` also names the deployed release.

See `packages/api/openapi.json` for the REST contract and
`docs/architecture-target.md` for what remains (native apps).

## Data model

Drizzle owns the Postgres schema and committed migrations.
Better Auth owns its generated authentication tables.

Application entities cover posts, relationships, messages,
moderation, notifications, games, media and background jobs.

`user.deletion_requested_at`, `deletion_scheduled_for` and `deletion_reminded_at`
(nullable; migration `0010_account_deletion`, partial index on the schedule) hold
a pending account deletion: the account is deactivated while set and hard-deleted
by the maintenance Workflow once the schedule has passed. `post.author_id` is
nullable (migration `0011`): null only on an account tombstone, a post of a
deleted account that other people replied to, kept empty so the thread survives
(trigger `user_posts_tombstoned`, migration `0012`; a CHECK ties it to
`deleted_at` and empty content; the wire gains `accountDeleted` and, on thread
messages, `senderDeleted`). Resolved reports and moderation actions are deleted
12 months after their decision by the daily pruning Workflow, never an
unresolved report, an open appeal or a ban or suspension still in force. The same
Workflow then erases for good what people deleted 30 days earlier (post and
message text, edit history, files; the rows stay as tombstones), deletes groups
nobody has been in for 30 days, and logins expired for 12 months, never content
an open report or appeal shows. It also deletes link cards last fetched 90 days
earlier, except those a moderator purged.

`user_gaming_account`, `gaming_link_attempt` and `gaming_sync_intent` (migrations
`0016`, `0017`) hold linked gaming accounts: Core keeps the consent and who may see
what, the private MyTuums-Gaming service keeps the provider identity and the synced
data. Triggers record what Gaming must learn (settings, a pause for a ban or a
pending deletion, an unlink) in `gaming_sync_intent`, in the same transaction as
the change. That table has no foreign key, so an unlink survives the account.
`achievements_consented_at` and `achievements_consent_version` (nullable, migration
`0020_steam_achievements`) are the separate consent to Steam achievements and the setting
at once: on while set. A CHECK keeps both or neither, and only on a Steam link.
Migration `0025_chesscom_provider` lets `provider` be `chesscom` in the first two tables; nothing writes it yet.
Migration `0027_faceit_provider` does the same for `faceit`, which can be linked. `show_ranks` (default true) is
whether others see a FACEIT account's level and numbers; nothing reads it for another provider.
`dota2_consented_at` and `dota2_consent_version` (nullable, migration `0028_dota2_match_card`) are the same for Dota 2
matches. `show_matches` decides whether others see them and is turned off with the consent.
`game_pages_consented_at` and `game_pages_consent_version` (nullable, migration
`0021_game_pages_consent`) are the same for being shown to followers on game pages. Core
alone applies that one, so changing it raises no revision and queues nothing.

`post_match_card` (migration `0019_post_match_card`) holds the match a post
shows, at most one per post: `post_id` (key), `link_id`, `version`, `game`, `match_id`,
`match_started_at`, `card` (JSON) and `created_at`. Today that is a Riot match (`lol` or `tft`), as
`version` 1, or a CS2 map from FACEIT (`cs2`, since migration `0027_faceit_provider`) as `version` 2, with the
end of the map in `match_started_at`, or a Dota 2 match (`dota2`, since migration `0028_dota2_match_card`) as `version` 3.
A `BEFORE UPDATE` trigger refuses every change. The row is deleted with its link (an unlink, an
opt-out in Gaming, the account purge), when Dota 2 is turned off on that link (`dota2` cards only, trigger on
`dota2_consented_at`), when its post is deleted or becomes a tombstone
(trigger on `post.deleted_at`), and 13 months after the match by the daily pruning
Workflow. The post stays. A moderator's removal, which can be undone, keeps it but hides
it. Only the transaction that publishes a post writes the table, after it has locked the
link and found it the author's, of the card's provider and not paused. For a Dota 2 match that lock is `FOR SHARE` and the
consent is checked under it, so that a withdrawal leaves no card behind.

`post_steam_game_card` (migration `0022_post_steam_game_card`) holds the Steam game a post
shows, at most one per post: `post_id` (key), `link_id`, `app_id`, `name`, `igdb_id`,
`playtime_minutes`, `achievements_unlocked` and `achievements_total` (both or neither),
`captured_at`, `consent_version` and `created_at`. It goes with its link and its post like a
match card, but has no age limit. Turning achievements off erases both counts on every card of
that link in the same transaction (trigger on `achievements_consented_at`); a `BEFORE UPDATE`
trigger refuses any other change. The publishing transaction locks the link `FOR SHARE`, so that
no card can be missed.

Enforce ownership, uniqueness and transactional invariants in
Postgres. Cleanup obligations survive deletion of their owners.
Apply retention rules documented in docs/product.md.

## Auth & security

Better Auth supports verified password authentication, OAuth,
passkeys and two-factor authentication. Only a password sign-in asks for a
two-factor code; provider sign-ins and passkeys never do.

Native apps sign in through the system browser (RFC 8252 with PKCE) and
receive a Better Auth session as a bearer token (`bearer()` plugin with
`requireSignature`); the session row carries `client_platform` and
`device_name`, and the app never sees a credential. Tokens are revocable like
any session and are accepted only on the routes listed above. Native logins
last 30 days, extended on use; browser sessions keep 7 days. Each new native
login emails the account owner.

Enforce authorization and moderation roles server-side.
Validate media access, isolate outbound fetching and keep
credentials in deployment secrets, never in source.

See docs/security.md for the full security contract.

## Infrastructure

Cloudflare Workers, Durable Objects, Workflows, R2, Stream,
Images, Email Service, Workers AI and an isolated Container.

Monitoring is Cloudflare only: Workers Logs and Issues on every hosted Worker, and
Containers Logs. Browser errors reach them through `/monitoring`. Workers Traces is
off for privacy.

PlanetScale Postgres through TLS-protected PgBouncer.
Separate local, preview and production resources.

Apply committed migrations before replacing Workers, from the branch's latest commit.
A migration that ran anywhere is never edited, redated or removed.
Never share destructive maintenance targets across environments.

## Non-functional requirements

- English and French localization.
- Accessible, responsive web interfaces.
- Bounded resource usage and paginated collections.
- Enforce revocation at the next session check. Open message streams
  reauthorize on reconnect, at most ten minutes after opening.
- Authorize private media per request.
- No production credentials or resources in automated tests.

## Testing & verification

Vitest unit, integration and native Worker tests.
Playwright HTTP and browser journeys against isolated resources.

- pnpm docs:check — documentation checks.
- pnpm verify:fast — branch CI, including builds that require Docker.
- pnpm verify — standard CI verification, including Postgres.
- pnpm verify:full — standard verification plus E2E.
- Every PR checks OpenAPI compatibility; branch CI runs `bash scripts/generate-native-clients.sh` when its inputs differ.
- A push reuses a pull request's results for identical files (Decisions, 2026-12-22; docs/operations.md).

Follow TESTING_STRATEGY.md. Verify UI changes in a browser.

## Decisions log

2027-01-01 — Dota 2 matches have a consent of their own, per Steam link (`0028`) (owner approved) — the consent at linking names the profile and the library only. It is off by default, its date and version are the setting, as for achievements, and "Show matches" stays off until the owner turns it on. Turning it off deletes the posted cards in the same transaction, so their insert holds the link `FOR SHARE`: under `FOR KEY SHARE` a card posted at that moment survived. Cards are version 3 of `post_match_card`, and the API answers them as a new nullable `dota2MatchCard`, which keeps released native clients reading every post. There is no hard rollback floor, because no enum of Gaming's answers grows; deploy MyTuums-Gaming with contract `1.8.0` first (docs/operations.md). The privacy policy names the same fields as the notice of stats.mytuums.com, and `LEGAL_VERSION` stays — rejected: turning it on for linked accounts; the two-wave release of FACEIT; a flag in Core, since Gaming's answer already says whether Dota 2 is open.

2026-12-31 — The "What's new" dialog interrupts only for releases marked `announce: true`, and only signed-in people whose device already saw an older version (owner approved) — every release carries notes (2026-12-20, below: unchanged, notes stay required), so every release opened the dialog: 26 versions in 10 days, on about 90% of daily visits, on every new device and on `/login`. The mark is optional frontmatter in `apps/web/changelog/<version>.{en,fr}.md` (default off); the build fails when the two locales disagree. The bundle holds the running release's notes and the newest announced release up to it, so a quiet `0.20.1` does not swallow `0.20.0`'s announcement. A signed-in device with nothing stored records the running version silently; signed-out visits show and store nothing. The footer's version opens the running release's notes on demand, signed in or out; closing them counts as seen when signed in. `my-tuums.seen-changelog-version` only moves forward: the live value is read again before each write, so a tab on an older release cannot undo a newer one. This replaces the "every release pops up" and "shown signed out and on a first visit" behaviour — rejected: silencing patch releases only (still 65–96% of daily visits), per-account tracking in the database (a migration and an API for a hint), a weekly cooldown (hides announcements by chance).

2026-12-30 — FACEIT, wave 2, Core (step C2): a person links a FACEIT account with its own consent, shows its level, Elo, numbers and CS2 matches, and posts a match (owner approved) — MyTuums asks FACEIT for `openid` alone, so it learns no address, name or birthday. A CS2 match in a post is version 2 of `post_match_card`, without a migration. The API answers it as a new nullable `cs2MatchCard`, not as another shape of `matchCard`: a union would break the generated Swift, Kotlin and Rust clients of earlier versions. FACEIT is named in text only, without its logo or level icons. If FACEIT ends the access, `pnpm db:purge-faceit` empties Core first and Gaming second (docs/operations.md), because Core's daily link check refuses to act on a Gaming database that looks wiped. The rollback floor stays `0.19.0` — rejected: a second token field for `createPost`; the FACEIT scopes `email` and `profile`; removing `faceit` rows by hand.

2026-12-30 — FACEIT, wave 1: Core accepts the provider `faceit` in what it reads and shows nothing of it, while linking stays refused, and `0.19.0` is the rollback floor while any FACEIT link exists (owner approved) — the order and the reason of Chess.com's wave 1: an older release refuses a whole Gaming answer that names a provider it does not know, so a person's Steam and Riot cards would lose their data too. This is contract `1.7.0`, migration `0027_faceit_provider`, the REST response enum and the web. `0.19.0` is the first release with that migration. Closing FACEIT's sign-in does not lower the floor, because the links remain (docs/operations.md). The widened response enum is again a break for `oasdiff`, accepted with the `api-breaking` label because the generated clients accept unknown values — rejected: Gaming before Core; the provider together with its sign-in in one release.

2026-12-30 — `post_match_card` also holds CS2 maps, as version 2 with `game = 'cs2'` and the end of the map in `match_started_at` (owner approved) — the triggers, the cascade from the link, the 13 months and the signed tokens stay in one place, and FACEIT gives no start for a map. Migration `0027` widens the CHECK now, so wave 2 needs no migration; a release that does not know version 2 shows the post without its card — rejected: a second table, with its own triggers, indexes and retention.

2026-12-30 — FACEIT CS2 will be linked, shown and posted despite section 5.4 of FACEIT's Developer Terms (v2.0.1), a risk the owner accepts (owner approved) — the section restricts storing and showing FACEIT's content. From wave 2 on, MyTuums keeps a linked player's own numbers and matches for up to 13 months and copies a chosen one into a post. FACEIT has not approved this and can end the access at any time, so `purge-faceit`, which removes everything of FACEIT's, ships in wave 2, before anyone can link. Wave 1 stores and shows nothing of FACEIT's. The full entry is in MyTuums-Gaming's TRD — rejected: level and Elo only, without matches.

2026-12-30 — People search uses two `pg_trgm` indexes, on handles and on folded names (owner approved) — every search of people, the header's suggestions and the moderators' lookup included, read and folded every account. With 20,000 accounts, results page: no match 13 → 0.04 ms, a rare name 11–12 → 0.2 ms, a common name (2,093 and 2,819 matches) 15 → 3–4 ms, a phrase of two common names 12 → 1.8 ms. The header's suggestions go from 19 to 6 ms for a rare name and 10 ms for a common one; what is left is the game search. Queries without three letters or digits in a row keep `position()` and their time. Migration `0026` adds the GIN indexes `user_username_search_idx` (on `username`, not null) and `user_name_search_idx` (on `mytuums_search_fold(name)`), `CREATE STATISTICS user_name_search_stats` and an `ANALYZE`; `pg_trgm` and the `IMMUTABLE` fold are there since `0023`. Handles and names now match with the same escaped `LIKE` as posts (`containsIndexed`), with the same results. Both indexes are needed: with one arm of the search unindexed, Postgres reads every account. Unlike for posts, the statistics changed no plan or estimate in the benchmark, because Postgres already keeps them for an index that is not partial; they stay as a safeguard. Costs: 1.2 MB and 0.7 MB, 0.008 ms more per new account, and writes to `user`, sign-ups and profile edits, held while the indexes build (0.3 s for the whole migration). The previous release works on the migrated database at its old speed, so a rollback needs no schema change. After a major Postgres upgrade, `reindex` both and then `ANALYZE "user"` (docs/operations.md) — rejected: skipping the fold for ASCII names without an index (15.9 → 9.2 ms for no match in an earlier benchmark, still growing with the accounts); an index on names alone.

2026-12-30 — Browser push sends up to 100 alerts a minute instead of 25, and a pass stops claiming after 90 seconds (owner approved) — 25 was 36,000 a day for everyone, and an alert older than a day is dropped; 100 is 144,000. With the larger batch, providers that hang for their five-second timeout could outlast the Workflow step's three minutes, so the time limit leaves the rest due for the next minute.

2026-12-30 — A moderation case opens with its newest 50 reports instead of all of them (owner approved) — at 1,000 reports `GET /api/v1/moderation/cases/{targetType}/{targetId}` sent 314 KB and the page drew every row at once (issue #574). The rest is read a page at a time (50 by default and at most) from the new `GET /api/v1/moderation/cases/{targetType}/{targetId}/reports` (`listModerationCaseReports`), behind the same role and own-case checks, which makes twenty-two moderation routes. The case answer gains `reportCount`, `openReportCount` and `reportsNextCursor`, and every report gains `snapshotMediaKind`, which names the media of a message sent without words; a message case's `evidence` now covers the first page only. `report_target_idx` already serves the keyset `(created_at, reporter_id)`, so there is no migration. The schema change is additive, but its meaning is not: `reports` is no longer the full list, so a client that counts it or looks in it for an open report must read `openReportCount` and follow the cursor — rejected: a cap without a way to the rest, and leaving the full list on the case answer for compatibility.

2026-12-29 — Chess.com, wave 1: Core accepts the provider `chesscom` in what it reads and shows nothing of it, while linking stays refused (owner approved) — Core validates every Gaming answer against its vendored contract, and one unknown provider rejects the whole answer, so a person's Steam and Riot cards would lose their data too. Core therefore goes first: contract `1.6.0`, migration `0025` (both provider CHECKs), the REST response enum and the web, which leaves out an account without a card. `0.18.0`, the first release with migration `0025_chesscom_provider`, is Core's rollback floor once Gaming's wave 2 creates Chess.com links (docs/operations.md). The widened response enum is a break for `oasdiff` (five `response-property-enum-value-added`), accepted with the `api-breaking` label because the generated clients accept unknown values: Swift through `enumUnknownDefaultCase`, Kotlin and Rust as open strings — rejected: Gaming before Core, as for every contract so far; one release for both waves, which leaves mixed Workers and open tabs that fail on the new provider.

2026-12-29 — `user.banned` is `NOT NULL DEFAULT false` (migration `0024`) (owner approved) — a NULL meant "not banned" to the push worker and "hidden" to every list, because `not NULL` is NULL, so two spellings of one rule had to be kept in step (`advisor-plans/020`, #577). Now "not banned" in SQL is `not bannedOf(u)` (`packages/api/src/visibility.ts`). The migration first turns any NULL into `false`: such an account becomes visible in lists, and each of its gaming links is sent once more to MyTuums-Gaming with the same state. None is expected, since the column had the default from the start; production was not checked. Better Auth 1.7.30 declares the field optional but writes only `true` or `false`: sign-up by password and by provider, `banUser`, `unbanUser` and the end of an expired ban are tested on Postgres. The generator cannot express the constraint, so `patch-auth-schema.ts` adds it and stops if the generated column changes. A rollback needs no schema change: the runtime code of release 0.17.2 passes the full API integration suite on the migrated database. Its own `visibility.int.test.ts` and `bans.int.test.ts` insert a NULL, which the constraint refuses, so that run used this change's versions of the two files. The REST contract keeps its nullable `banned` — rejected: keeping `coalesce` in each query (the next query forgets it); a CHECK instead of NOT NULL (the types would stay nullable).

2026-12-29 — Post text search uses a `pg_trgm` index, and the index never exists without its statistics (owner approved) — a search that found little folded every live top-level post. With 100,000 posts, 54,746 of them searchable: no match 132 → 0.2 ms, a rare word 145 → 0.7 ms, a no-match chronological feed search 200 → 0.1 ms, a common word unchanged at 3 ms. Migration `0023` adds the extension, the partial GIN index `post_search_idx` on `mytuums_search_fold(content)`, `CREATE STATISTICS post_search_stats` on the same expression, and an `ANALYZE`. Without the statistics Postgres takes a common word for a rare one and fetches every match (3 → 78 ms), even with the index analyzed. The fold goes from `STABLE` to `IMMUTABLE`, which an index needs, so a major Postgres upgrade or a change to the fold must `reindex` it and then `ANALYZE post`, because an upgrade drops the contents of the statistics. The index answers `LIKE` only, so post text is matched with an escaped `LIKE` (`containsPostText`); names and games keep `position()`, and so does a query without three letters or digits in a row (one or two letters, punctuation, emoji), which stays as slow as before when it matches little. PlanetScale supports `pg_trgm` 1.6 on Postgres 18, without superuser or restart (https://planetscale.com/docs/postgres/extensions). Costs: 8.7 MB, 0.03 ms more per new post, writes to `post` held for about a second during the migration, and a phrase of two common words gets up to about 5 times slower, in the chronological feed too (worst measured: 8.7 → 40.6 ms in search, 19.8 → 78.5 ms in that feed). The previous release works on the migrated database, at its old speed, so a rollback needs no schema change — rejected: the index without statistics; a stored folded column alone (19 ms instead of 0.2 for no match in the benchmark, and adding it rewrites and locks `post`); `LIKE` for every search (short queries up to 3 times slower in the ranked feeds, game search 10 times).

2026-12-28 — A confirmed account changes its email address in two steps: a link to the current address approves, then a link to the new one confirms; an account with a placeholder or unconfirmed address only confirms the new one (owner approved) — a stolen session alone must not move an account to a thief's inbox, while a phone-only Discord account had no way to get a real address, so no password reset and no notices. Opening a link changes nothing: a signed-in session of the same account must press the button, and the approval page shows the new address first. The request needs a login under ten minutes old, the old confirmed address is told through the outbox, and other logins stay. The pending change is one hashed row per account in `verification`, so no migration — rejected: Better Auth's `changeEmail` (its link is stateless, so it still works after a password reset, it works on a plain GET, and it leaves a replaced placeholder unconfirmed); confirming from the new address only (one stolen fresh session is enough); a self-service way around a lost inbox (support handles it).

2026-12-28 — Password sign-up refuses the placeholder domains `discord.invalid` and `twitch.invalid` with the ordinary invalid-address error (owner approved) — Discord IDs are public, so anyone could register `<id>@discord.invalid` and that person's own Discord sign-up was then refused — rejected: refusing every `.invalid` address (nothing else collides).

2026-12-28 — A Steam game shown in a post is a copy in Core, `post_steam_game_card` (migration `0022`), kept as long as its post and its link (owner approved) — a copy keeps every feed independent of Gaming. No 13 months: those come from what the stats site promises for Riot matches, and the Steam texts say "as long as the account is linked" — rejected: widening `post_match_card` (its prune, its check and its refusal of every update are Riot's rules), a call to Gaming at each read.

2026-12-28 — Turning achievements off erases the counts on posted Steam cards in the same transaction, and nothing else can change a card (owner approved) — the accepted text promises that the counts are deleted (GDPR Art. 7(3) and 17). The insert holds the link `FOR SHARE`: under `FOR KEY SHARE`, as for Riot, a post published at that moment kept them — rejected: deleting the card, hiding the counts at read time while they stay stored.

2026-12-28 — Adding a Steam game to a post is a consent for that post, with its text in view in the picker and its version on the card (owner approved) — the link's consent covers the profile and the owner's own view only. The link's visibility and `showLibrary` do not matter, as for Riot, and the text says so. The Steam name is never copied. Nobody is asked again and `LEGAL_VERSION` stays — rejected: a switch in Settings (consent far from the act), requiring a shared library.

2026-12-28 — The Steam card's token is signed like the match card's, with the purpose `steam-game-card`, and a post shows one card at most (owner approved) — `createPost` calls Gaming for neither — rejected: a new secret, both cards in one post.

2026-12-27 — `/games/{slug}` shows a signed-in reader the people they follow who own the game and chose to appear there (owner approved) — the consent texts of `0.13.0` and `0.14.0` promise that game pages show Steam data only to its owner, so appearing to others is a consent of its own (GDPR Art. 6(1)(a) and 7): a Steam-only switch, off by default, whose date and version are the setting, as for achievements (migration `0021`). Nobody is asked again and `LEGAL_VERSION` stays. Core resolves accepted follows, blocks, bans, closed accounts, link visibility and that consent before it sends at most 200 link IDs to `getGameData` (contract `1.4.0`), so Gaming never learns who follows whom. One line per person, for their most played account, with their MyTuums identity and never their Steam name. A viewer-only route, so the public game route stays free of Gaming calls; an outage answers `200 { status: "unavailable" }` and the section is absent. Deploy MyTuums-Gaming with contract `1.4.0` first — rejected: relying on `showLibrary` (contradicts the accepted text), a new `consent_version` (a stale tab would record a text it never showed), 500 links (Gaming's query then scans a whole table), a field on `GET /games/{slug}`, pagination.

2026-12-27 — `/games/{slug}` shows a signed-in reader what their own linked Steam accounts hold of that game: play time and, with the separate consent, achievement counts (owner approved) — a route of its own under `/me` takes no username or link ID, so nobody can ask about somebody else, and the public game route stays free of Gaming calls. Core chooses the links, keeps only those in Gaming's answer and drops counts without the consent, as on the profile. The owner sees it whatever the account shows others, because it is their own view. It needs no migration, stores nothing new and has no new recipient, so linked people are not asked again: the consent texts name the new place, and only new consents record the new versions (`steam` `2026-12-27.1`, achievements `2026-12-27.2`). Riot stays out until its production access is approved. The section loads after the page as a chunk of its own, in the space beside the cover, and is absent while it loads, fails or is empty. Deploy MyTuums-Gaming with contract `1.3.0` first; before that the section is only missing — rejected: a field on `GET /games/{slug}` (a public page would wait for Gaming), filtering the Steam library route by game (one call per account), a skeleton or an empty state (most readers have no linked account).

2026-12-27 — Steam achievements have a consent of their own, off by default, and the consent is the setting (owner approved) — counts are more than the library somebody agreed to, so they are asked for separately, with the text in view beside the switch before Save (GDPR Art. 6(1)(a) and 7), and the same switch withdraws it (Art. 7(3)). Two nullable columns on the link hold the date and the version of the text, so no account can be "on" without the proof. A repeated `true` keeps the first date — rejected: one consent for the library and the achievements, a boolean beside the consent (the two can disagree), a dialog with a checkbox (a second step for a switch that Save already confirms).

2026-12-27 — Core hides achievement counts as soon as "off" is saved, and Gaming deletes them when the queued intent arrives, within minutes (owner approved) — `PATCH` does not call Gaming, because that call could overtake or be overtaken by a ban's revision; the intent queue already orders and retries. Until it is delivered Gaming still answers the counts, so Core drops them for everyone, the owner included, and asks for `sort=achievements` as `playtime`, because the order alone would show which games are the most complete. The queue and the daily check always send `syncAchievements`, `false` included: Gaming takes a missing one for "unchanged" — rejected: calling Gaming from `PATCH`, trusting Gaming's answer during those minutes.

2026-12-26 — A match card never carries a post by itself, and a post with a video cannot have one (owner approved) — the card goes with the unlink, the opt-out or the 13 months, which would leave an empty post; and a video's post is published later by a job, so its card would wait in `video_submission`, where none of those reach it — rejected: a card-only post that becomes "Deleted post", a second copy of the card with its own deletion rules.

2026-12-26 — The match-card token is signed with `APPEAL_TOKEN_SECRET`, and `purpose` keeps the two kinds of token apart (owner approved) — it is the one signing secret Core already owns, a card's token lives ten minutes, and both signers parse a payload that names its purpose, so neither accepts the other's — rejected: a new required secret in every environment, `BETTER_AUTH_SECRET` (it signs sessions).

2026-12-26 — A Riot match shown in a post is a copy in Core that never changes, deleted with its link and at the latest 13 months after the match (owner approved) — a copy keeps every feed and thread independent of Gaming, but it is still the player's data: storage limitation, withdrawal of consent and erasure apply (GDPR Art. 5(1)(e), 7(3) and 17), with the period `stats.mytuums.com/legal/privacy` promises. The 13 months count from `match_started_at`, not from the post, so posting an old match does not prolong it, and `CONTENT_ERASURE` does not hold them back. Database triggers refuse an update and drop the card when `post.deleted_at` is set, so every path that deletes a post is covered, the account purge and the previous Worker during a rollout included — rejected: asking Gaming at each read (an outage would reach the feeds), keeping cards as long as the post, deleting them in each caller.

2026-12-26 — Core deletes a link that Gaming lists in `endedLinkIds`, with its match cards, at the next daily check, so an opt-out made at Riot's sign-in reaches Core within 24 hours when Gaming answers (owner approved) — it is the only sign that tells an opt-out from a link that a restore lost, which is still only counted. Gaming has already ended it, so the unlink that the delete's trigger queues is removed in the same transaction. It runs even when the listing breaks off or the orphans look wrong, because Gaming names an ended link for 90 days only. When at least 20 ended links are more than half of Core's, or at least 5 are all of them, nothing is deleted and the run logs `refused` as an error: a deleted link needs a new sign-in, and that many look like a fault in Gaming — rejected: deleting without a limit, treating `NOT_FOUND` as an opt-out.

2026-12-26 — The rest of Core's Phase 1B (owner approved) — the composer gets each match with a signed, short-lived token that holds the card, so `createPost` checks a signature and never waits for Gaming; Riot's disclaimer (`RIOT_DISCLAIMER`) stands in the legal notice, Settings, the matches dialog and the composer's match picker, not on each post or profile card; linking Riot asks for its own consent with an unticked box — rejected: `getMatchCard` inside `createPost` (a Gaming outage would stop posts), a card sent by the client without a signature (anyone could invent a match).

2026-12-26 — A daily run of the maintenance Workflow (05:00 UTC, `gaming-links-*`) checks MyTuums-Gaming's links against Core's (owner approved) — a restored database, a manual edit or a bug leaves drift that the triggers and the intent queue never see. `reconcileLinks` lists link IDs and nothing else, so it finds only links Core does not have: each gets an `unlinked` intent, the one insert outside a trigger. Settings and pauses are checked by sending Core's again with `updateLinkPreferences`: Gaming applies them if it was behind, and an `appliedRevision` ahead of Core's raises the link's revision past it, so the trigger queues them. A link Gaming lost is counted, never deleted. Nothing is unlinked when at least 20 orphans are more than half of the whole listing, or at least 5 are all of it, because Core then looks like the side that lost data. Equal revisions with different settings cannot be seen, so a database restore raises every revision. A step makes at most 25 calls, under Cloudflare's 32 Worker invocations per request; whether steps share that limit is still to be verified on preview. A run stops after 50,000 listed and 5,000 checked links — rejected: new fields on `reconcileLinks` (a contract change in both repositories, and still no repair), sending every link through the intent queue daily (a write per link, 25 a minute, in front of real unlinks), running it inside the pruning run (a failure of one would stop the other).

2026-12-25 — `pnpm db:migrate` and the deploy refuse a migration that Drizzle would silently skip: one older than the newest that the database ran, or one whose file changed after it ran (owner approved) — the new Workers would run on a schema that misses a change, and `0013` was once rewritten under its own date. The deploy checks this before the build, because the new link fetcher used to go live first. Nothing is repaired automatically (docs/operations.md) — rejected: running the older migration late, which can fail or undo what a newer one did.

2026-12-25 — `POST /api/v1/appeals/checks` tells the appeal page whether opening an appeal would be accepted (owner approved) — a dead or used link was reported only after the appeal had been written. Same body without `reason`, no session, the same refusals from the same code, no write, and the link's `read:appeal:<nonce|actionId>` budget — rejected: a `GET` (the token would be in URLs and logs), sharing the submit budget, hiding the form when the check itself fails.

2026-12-25 — Native clients are generated from a 3.0.3 copy of the spec (owner approved) — `scripts/native-openapi.jq` sets that version so `nullable` is honoured, drops `format: uuid` so ids go back as the server wrote them, opens multi-value string enums in success answers for Kotlin and Rust, and merges an `anyOf` into one class requiring only the shared fields. The canonical spec stays 3.1.0 for Orval; the Rust smoke builds from a committed `Cargo.lock` — rejected: a canonical 3.0.3 spec (Orval fails on `type: "null"`), patching generated code.

2026-12-25 — The multipart post and message forms read an empty text part as absent, except `content` and `body` (owner approved) — Kotlin's generated client sends an empty part for every option left out, so its posts and messages were refused — rejected: patching the generated client.

2026-12-25 — Post and message GIFs are copied without their comments, XMP and other application data instead of being re-encoded (owner approved) — re-encoding refused a 0.6 MB animation as too heavy and made one of 0.1 MB 48 times heavier. Frames, timing and loop count stay byte for byte. A profile GIF, or one with a side over 4096 px, still goes through the codec, now one frame at a time and halved until it fits — rejected: re-encoding only the changed part of each frame, more code for a file that did not need encoding.

2026-12-25 — The composers read a still photo of up to 25 MB and shrink it below the 5 MB limit for a stored attachment (owner approved) — 5 MB refused large phone photos before the browser could shrink them. A picked JPEG may also have a second picture after its end, as iPhones save HDR photos: 3 of 10 real ones were refused as broken. The server checks what it stores as strictly as before — rejected: raising the stored limit, which costs storage and traffic for pixels a feed does not show.

2026-12-25 — Where a browser cannot write WebP (Safari), a JPEG is stored as a JPEG (owner approved) — Safari silently writes PNG instead, too heavy for a photo, which then lost three quarters of its pixels. Any other source still becomes a PNG there, because it may be transparent — rejected: shipping a WebP encoder in WebAssembly for one browser.

2026-12-25 — The ranked feeds score only a post's first five different hashtags and ignore what people do on their own posts: an author's likes, reposts and replies add no score, and reposting your own post is no ranked event (owner approved) — a stranger's post stuffed with games outscored a fresh post by a followed author for every fan of one of them (18 against 11, up to 31), and a self-repost made an old post fresh again. A favorite game among the first five tags still scores 18, like a post with that one tag. A feed reads past self-reposts, so 5,000 from one account in a week add up to 60 ms to a first page — rejected: ignoring every tag of a post that has more than five (punishes honest lists, and a stuffer would use five), scoring a self-repost at the post's own date (an old post would still come back, and could hide somebody else's repost), leaving own likes out inside the history query (2 → 44 ms with 5,000 of them).

2026-12-25 — Google, One Tap, Discord and Twitch sign-ins never ask for a MyTuums two-factor code, now documented (owner approved) — Better Auth asks only after a password, and the provider has already authenticated the person. An account with two-factor on is therefore only as safe as the provider accounts that can open it (docs/security.md) — rejected: asking after a provider sign-in, which Better Auth has no option for, so it needs our own hook on the OAuth and One Tap callbacks.

2026-12-24 — A deploy takes only its branch's latest commit on GitHub, from a checkout that does not change meanwhile, and ends when `/health` names that release (owner approved) — re-running an old CI run replaced the newer release that was live, and a healthy answer from the old version passed for the new one. `--allow-rollback` deploys an older commit on purpose; CI never passes it. Preview's `/health` sits behind Cloudflare Access: since 2026-12-25 `ci-fast.yml` passes `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`, the pair of a service token of CI's own (`mytuums-preview-ci`, Service Auth policy `Preview CI (service token)`), so a preview deploy fails unless `/health` names that release; a manual deploy without the pair ends with a `NOT VERIFIED` warning — rejected: accepting any healthy version.

2026-12-24 — A migration gives up and rolls back after waiting 10 seconds for a busy table (owner approved) — a schema change that waits behind a long query makes every later query on that table wait too — rejected: waiting without a limit, as before.

2026-12-24 — An account can have 30 link-preview pages fetched a minute, charged only when no fresh card is stored (owner approved) — each is an outbound request to an address the author chose, and the only limit was the 300 a minute for reading cards. Past it, a link shows its old card or none — rejected: lowering the 300, which would also limit reading the cards that are stored.

2026-12-24 — Building a ranked feed has its own limit of 30 a minute per account (owner approved) — a build scores up to 500 posts and stores a snapshot, yet it shared the 300 a minute of ordinary reads — rejected: a lower limit for all reads, which would interrupt scrolling.

2026-12-24 — Better Auth's `/verify-password` is off and answers 404 (owner approved) — nothing calls it, and its only limit was the default 100 requests in 10 seconds, so a stolen session could guess the password with it — rejected: a stricter limit on a route nothing uses.

2026-12-24 — Consent is accepted only for the current version of the legal documents, and the server dates it (owner approved) — a client could store any version and any date, so the record proved nothing — rejected: checking that the client's date is plausible.

2026-12-24 — The minute purge draws its ten accounts at random from all that are due (owner approved) — it took the ten due longest, so ten accounts whose deletion kept failing would have blocked every other one — rejected: a retry column on `user`, which needs a migration.

2026-12-24 — A link card and its image are deleted 90 days after the card's last fetch, whatever `CONTENT_ERASURE` says (owner approved) — nothing ever removed one, and it is a cache: the next signed-in view of the link fetches it again. A card people still see never gets that old: the API gives its `fetchedAt`, and a signed-in view of one over a week old has the page fetched again. The sweep runs last, once nothing people deleted is left to erase, because a failure ends the run. A card a moderator purged stays, because its row is what keeps the link from showing one again — rejected: a delete trigger that queues the image, which needs a migration for one caller.

2026-12-24 — When IGDB gives a game the slug another game held, that game gets it here too and the old holder moves to `<slug>-<igdb id>` (owner approved) — the unique index refused the whole catalog, on that day's sync and every one after it. A link to `/games/<slug>` then opens the game IGDB means — rejected: giving the suffix to the new holder, which leaves the address on a game IGDB no longer calls that.

2026-12-24 — Animated PNG and WebP are refused in posts, messages, link cards and a profile's displayed images; GIF stays the animated format (owner approved) — their header gives the size of one frame and nothing limits how many follow, so a small file could decode to gigabytes for everyone who scrolled past it — rejected: counting their frames as for GIF, two more parsers to maintain.

2026-12-24 — A game feed looks up the posts that may carry its tag first (owner approved) — a rare tag read and tested every post: with 120,000 posts, a tag on 40 of them took 500 ms ranked and 167 ms chronological, now 19 and 6. Migration 0018 adds the immutable SQL function `mytuums_hashtags` and a partial GIN index on it (208 kB; 14 µs more per new post without a tag, 31 µs with tags). Up to 500 posts are looked up; a more common tag keeps the previous plan, and `containsHashtag` still decides what matches — rejected: a hashtag column or table (one more thing to keep in step).

2026-12-24 — Following reads the followed accounts before the posts, up to 85 for the ranked feed and 50 for the chronological one (owner approved) — a small follow list could not fill a page, so the feed read the whole history: someone who follows nobody waited 159 ms ranked and 110 ms chronological, now 10 and 2. Privacy and blocks are still checked live on every row. The chronological page costs one more round trip and is slower for some lists in the middle (20 accounts: 8 → 12 ms) — rejected: one plan for every list size (slower past the caps).

2026-12-24 — Every full hour, Cron starts each daily job already due that UTC day that has no Workflow instance yet (owner approved) — a database error or write freeze at exactly 00:00, 03:00 or 04:00 skipped the catalog sync, the media inventory or the pruning, permanent erasures included, for 24 hours. The id is the job's due time, so a job that finished or that an operator terminated is not started again. After a freeze the inventory and erasures can start within the hour, so check a restored database against its bucket before lifting it — rejected: the exact minute only; inserting the intent every hour without asking the Workflow (monitoring deletes a finished run's intent, so it would be queued again all day).

2026-12-24 — Postgres's JIT compiler should be off on both PlanetScale branches (owner approved; `pgconf.jit` was already `off` on both, `main` and `preview`, when read on the dashboard on 2026-12-25, so nothing had to change; commands for a new branch in `docs/operations.md`) — compiling took 211 of the 241 ms of a user search and 258 of the 288 ms of the `@` suggestions with 50,000 accounts; the feeds took the same time either way — rejected: leaving it on, which hides the search speedup.

2026-12-24 — What signed-out pages share with the signed-in shell is its own `shared` chunk, the thread's reply box loads on demand, and the web build fails when a signed-out page would statically import the shell (owner approved) — /post, /games, /appeal and /reset-password downloaded 37 kB (gzip) of header, toasts and message events they never show, and only a build check notices the next such import — rejected: a test that reads dist, which passes on a stale or missing build; one chunk per shared module, which adds requests to every signed-in load.

2026-12-24 — Home asks for its feed while its code downloads on a device that has had a session, and links fetch their page's code on hover, focus or touch (owner approved) — posts show about 60 ms sooner, and a page 105 to 125 ms sooner after a click (simulated 100 ms latency) — rejected: preloading /get-session in index.html, which saves Chrome and Firefox 60 ms on repeat visits but makes Safari look the session up twice on every load (WebKit bug 236009); prefetching the feed without holding it, which sends the ranked request twice; fetching data on hover too, for pages mostly never opened.

2026-12-24 — A transaction's BEGIN is held back and leaves in one write with its first statement, through pg's pipeline mode on the request's single connection (owner approved) — every transaction costs one round trip less, about 3 ms on the hosted database; a request still runs one transaction at a time — rejected: sending a request's queries in parallel (order and errors get harder to follow), moving transactions into SQL functions.

2026-12-24 — The API integration suites reach Postgres through a pinned PgBouncer 1.26.1 container in transaction mode, locally and in CI (owner approved) — hosted traffic does, so code that leans on a session (a session-level lock or setting) now fails in a test; one suite did. The database and Worker suites still connect directly — rejected: testing against Postgres directly only.

2026-12-24 — Completing a gaming sign-in locks the user, then the attempt, like every other gaming path (owner approved) — the opposite order could deadlock with another change to the same account — rejected: relying on the deadlock retry.

2026-12-24 — Reading a profile saves no Steam display names while writes are paused (owner approved) — a read wrote to the database during MAINTENANCE_MODE=writes-blocked; the next read after the pause saves them — rejected: refusing the read during a pause.

2026-12-24 — Game covers and link-card images are served without a session lookup or a database query (owner approved) — both are public web content the app mirrored, so every viewer got the same answer; the key's shape is still checked first, and they stay available during a session-store outage while private media answers 503 — rejected: a public bucket or browser caching (a purged link image must disappear at once).

2026-12-24 — The request that opens a rate-limit window sets its only alarm (owner approved) — Cloudflare bills each setAlarm() as a written row, so every later request in the window writes one row instead of two — rejected: no alarm (expired counters would stay stored).

2026-12-24 — Browser code parses with zod/mini, and lint refuses classic zod in apps/web (owner approved) — keeps classic Zod out of the first download — rejected: dropping validation of URL, storage and API-error data.

2026-12-24 — The first download is five scripts; the signed-in header, phone navigation, toasts and message events are one chunk, fetched beside /get-session on a device that has had a session (owner approved) — signed-out pages do not need them — rejected: one bundle for everyone; React.lazy for that chunk, which delays the header by 300 ms.

2026-12-24 — Core reaches MyTuums-Gaming through one client that answers `UNAVAILABLE` for every failure, and a minute duty delivers the queued intents until Gaming confirms (owner approved) — a Gaming outage may cost a profile at most 800 ms and never a 5xx: `/users/{username}/gaming` degrades to `200 { status: "unavailable" }`, while `/users/{username}/steam-library`, which has nothing to show without Gaming, answers `503`; and an unlink is a deletion of personal data that must not expire. A link whose answer was lost is undone by the same queue. The specific cause of a refusal is `details.reason`, so the closed error-code list is unchanged. `GAMING_API` stays optional in code; both hosted jobs Workers bind it. The scheduled `reconcileLinks` drift check runs daily in the maintenance Workflow (2026-12-26 entry) — rejected: new error codes (they break generated native clients), a Queue (one more resource, and only the latest state matters), a required binding (Core could not be deployed first).

2026-12-24 — Linked gaming accounts are synced to MyTuums-Gaming through one `gaming_sync_intent` row per link, written only by database triggers, and its RPC contract is vendored in `packages/gaming-contract` with a pinned SHA-256 (owner approved) — a trigger covers every path that bans, closes or deletes an account, the purge included; a revision that only rises makes reordered retries safe, and an unlink is final; the hash shows a contract change in review — rejected: writing intents in each API route (the next new path would miss one), an append-only outbox (only the latest state matters), a foreign key on the intent (the unlink would go with the account), a published npm package.

2026-12-22 — Google, Discord and Twitch tokens and pictures are not stored, and migration `0015` clears the ones kept so far (approved) — no code reads a token after sign-in, and a provider's picture link made every viewer's browser contact that provider. New provider accounts start with the default picture — rejected: encrypting the tokens (keeps something nobody uses), copying the picture into our storage (nobody asked for their picture to be published here).

2026-12-22 — Sign-up and the resend button answer the same for every address (approved): the creation rules run before Better Auth looks the address up, a completed sign-up answers `{ token: null, user: null }` after at least one second, a failed verification mail is logged instead of reported, and the owner of a registered address is told by mail, at most once an hour — any difference told a stranger who has an account — rejected: reporting a failed resend (only unverified accounts can have one), creating the account only once the mail link is opened (closes the last indirect way to find out, but rebuilds the sign-up).

2026-12-22 — One client address holds at most three large uploads per isolate, waiting and running together; the next gets the 503 of a full queue (approved) — a flood with revoked cookies from one address refused nine real uploads in ten — rejected: looking the session up first (uses up database connections), a lower cap (people share addresses at home and on mobile networks).

2026-12-22 — A browser session is renewed only by an answer that can also renew its cookie; the Worker's own lookup is read only, and the web app asks `get-session` on load, on focus and when the network returns — renewing the row alone used up the renewal and signed active people out after 7 days. Native logins still extend at most once a day, after a lookup — rejected: asking on a timer (a forgotten tab on a shared computer would stay signed in forever, against the privacy policy's 7 days of inactivity), forwarding `Set-Cookie` from every API and media answer (each caller would have to carry it).

2026-12-22 — A large upload that finds the one slot taken waits for it, 20 seconds at most and eight per isolate, before its session lookup — two people posting a photo together no longer means one fails. A waiter holds no database connection — rejected: more slots (Worker memory), looking the session up first (about 100 waiting uploads would use up the database connections), an unlimited queue.

2026-12-22 — Files under `/assets/` are served `immutable` for a year — every name there carries a content hash, and browsers were asking again for each file on each visit. A file placed there must keep a hashed name — rejected: a `_headers` file (the Worker answers first, for the access checks and security headers).

2026-12-22 — Voice notes on `/media/*` answer a single byte range (206, or 416 past the end), read straight from R2 with both authorizations and no edge cache — Safari plays and seeks audio only through ranges. Images ignore the header; several ranges or a malformed one get the whole file — rejected: caching parts (one entry per range), passing the header to R2 unparsed (images would change too).

2026-12-22 — Better Auth sends sign-up and password-reset email after the answer, under the request's `waitUntil` (`advanced.backgroundTasks`) — a reset for an existing account waited for the mail provider, so timing revealed which addresses have an account. Retries are unchanged and a failed send is still logged, not shown — rejected: a Queue or Workflow (new infrastructure for one short task), padding answers to a fixed time (slower for everyone, and a slow provider still shows).

2026-12-22 — Posts and messages their author deleted are permanently erased 30 days later (owner approved: follows the owner's GDPR instruction) — deleting only hid the text, which stayed in the database forever. The pruning Workflow, now daily for everything it prunes instead of on Mondays so that no limit is passed by more than a day, empties the text, edit history and files and keeps the row, so replies, quotes, counts and message order are unchanged. An open report or appeal holds back its target and the post that one quotes; files a stored report names stay until that report goes. Migration 0014 lets the message-immutability trigger accept emptying a deleted message and nothing else. A short table lock on reports and appeals closes the race with a report being filed — rejected: deleting the rows, which breaks threads; a separate Workflow; an index on `deleted_at`, since a step takes 0.6–4 s with a million messages and runs once a day. The jobs Worker's `CONTENT_ERASURE` (`on` or `off`; anything else fails the run) stops this and the two erasures below, because pausing one Workflow run does not stop the next day's.

2026-12-22 — A group is deleted 30 days after its last member left, with its messages and files (owner approved) — nobody can read, join or invite to an empty group. The date comes from the newest departure, invitation or message (declining an invitation does not count), so no column is added; when the last member's account was deleted, that account's own 30 days of grace are the wait. Messages a stored report relies on stay until it is deleted, and the group with them.

2026-12-22 — A post removal, suspension or ban also emails everyone whose open report it closes, and its own notice says whether a report existed (owner approved) — reporters heard back only when their report was dismissed. The rows join the existing `moderation_email` outbox in the decision's statement, so they are fixed with it, unique per person and decision, and sent by the Cron pass; reporters learn that action was taken, not which or why. Whether a report existed (open at that moment or, for a sanction, actioned by a post removal still in force) is stored in the notice's content, so no column is added — rejected: working it out when the email is sent, since a report can arrive in between.

2026-12-22 — A post reported again by the same person after an edit keeps two texts, the first and the latest reported (owner approved) — the second report overwrote the first, which could be the one that broke the rules. The first goes in the row's unused `snapshot_json` as `{firstText}`, so there is no migration, and two copies bound the size however often someone edits and reports — rejected: keeping every version, which grows without limit and which the edit history already shows until the content is erased.

2026-12-22 — A login row is deleted 12 months after it expired (owner approved: follows the owner's GDPR instruction) — it holds an IP address and browser, and expired rows were kept forever. Nothing reads an expired login — rejected: deleting at expiry, because French rules on connection data may require a host to keep it for a year.

2026-12-22 — One browser alert per burst, and a fair batch (owner approved) — every alert reads the same, so one that was sent also clears the others then due for that browser; the inbox still shows every event. Each batch of 25 takes everyone's oldest alert before anyone's second.

2026-12-22 — `mytuums_search_fold` becomes a `STABLE` `plpgsql` function with schema-qualified names and no `SET search_path` (migration 0013, owner approved a faster fold) — each call costs less, with the same results: people searches take about 60% of the time, game searches under half, and large post and feed scans are 8–17% faster. Workers of 0.10.5, during the deploy or after a rollback, run 100-character searches 13–48% slower. It is the one function without a pinned `search_path`; its qualified names give the same protection. An expression index on it would need an `IMMUTABLE` function again — rejected: an inlinable `STABLE` SQL function (faster on plain scans, but the planner sees it as free and folds every post before the ranked feeds' joins, over 100 times slower in review), a stored folded column or `pg_trgm` (more data to maintain, not needed at this size).

2026-12-22 — A push to `main` or `release/**` reuses a pull request's results when the pushed files are identical, and deploys without testing them again (owner approved) — one release with one pull request ran the same code four times, about 73 minutes on the one self-hosted runner. Proof, asked by the workflow and again by the deploy command: a merged pull request of this repository produced the commit; same Git tree as its head; the head contained every parent of the commit; the base was not retargeted, deleted or rewritten after a run, and a run is at least as recent as the pull request; every `pull_request` run of the expected workflow on the head succeeded with every suite's GitHub Actions check successful. Anything else, including an unreadable answer, runs everything. `main`'s required check names are unchanged — rejected: keeping every run (the cost), trusting a job output in the deploy (the deploy must not depend on the workflow being right), comparing changed paths instead of the tree, reusing on pull requests (a skipped required check passes), one merged workflow (a release push would skip `Verify` on the release PR's head), reusable workflows (they rename the checks), Turborepo caching of test results (tests stay uncached).

2026-12-21 — Upgrade Hono to 5.0.3 with a routine refresh of the other dependencies old enough for the 7-day rule (owner request, release 0.10.4) — 5.0.3 fixes two published advisories: `validator()` skipping the body when `Content-Type` holds more than one media type (GHSA-j3r2-rrfw-mq2r), and `TrieRouter` skipping middleware on some constrained parameters (GHSA-4g8q-x826-x59j) — rejected: `@better-auth/utils` 0.5.3, because Better Auth 1.7.30 pins 0.5.2 and a second copy would load beside it.

2026-12-21 — Preview's Access application admits one service token (`mytuums-preview-agents`, Service Auth policy) beside the by-email Allow policy, and the Allow policy became a reusable policy with the same id and rules (owner request) — preview could only be reached through an interactive Access login, so no test or agent could look at a release on preview before production; the token's pair and a throwaway preview account live only in the operator's untracked `.env` (`docs/operations.md`, Environments), and production is unaffected (`ACCESS_MODE=public`) — rejected: a Bypass policy for an IP (opens preview to anyone behind that address), sharing a person's Access session cookie (expires daily and is tied to an identity).

2026-12-21 — The first-sign-up refusal of the entry below also covers Google, and Google is removed from `trustedProviders` (owner decisions) — a first Google sign-up whose profile reports `email_verified` false (or omits it, which Better Auth reads as false) is refused the same way, with the same code and one provider-neutral message; with the list now empty (`packages/auth/src/index.ts`; Discord left it on 2026-12-20, below) a Google sign-in whose address matches an existing account links only when Google reports it verified and the local account is verified, otherwise it is refused as `account_not_linked`, and a Settings link needs a verified matching address too — rejected: keeping Google trusted for linking (an unverified Google address could attach to someone else's verified account), leaving Google as the one provider that can create an account on an unverified address.

2026-12-21 — A first Discord or Twitch sign-up is refused while the provider reports the email address as unverified (owner decision) — such a sign-up used to create the account with the provider's address, sign the person in and mail that address a verification link, so whoever typed someone else's address into their Discord kept access through the linked identity after the real owner clicked the link, and the owner could not register normally. Better Auth's `user.validateUserInfo` (`refuseUnverifiedProviderSignUp`, `packages/auth/src/social.ts`) refuses on the `create-user` action for provider `discord` or `twitch` when the profile email is unverified, before any `user` or `account` row, email or session exists; the browser lands on `/login?error=provider_email_unverified`, shown as a translated "verify your email with Discord or Twitch, then sign in again" message. Returning people (provider account already linked), Settings linking, Google, password sign-up and a profile with no email at all (the `<id>@discord.invalid` placeholder) are unchanged; existing accounts are not migrated — rejected: a placeholder address for such sign-ups (the account could never set a real one), a change-email flow (a new feature and auth endpoint, not now), Better Auth's per-provider `requireEmailVerification` (refuses only after the user and account rows exist and the verification email is sent), `databaseHooks.user.create.before` (it receives only the endpoint request, not the provider and `create-user` action that Better Auth hands `validateUserInfo` explicitly).

2026-12-20 — Queued notices in the `moderation_email` outbox are retried 12 times over about 34 hours instead of 6 times over about 31 minutes, and the two account-deletion emails (confirmation, reminder) expire at the purge date instead of after one day — the delay after attempt n is 2^(n-1) minutes, so a half-hour email outage permanently dropped every queued notice, including an appeal link and the deletion reminder (already marked sent on the account). One constant, `MAX_ATTEMPTS`, in `moderation-email.ts` bounds delivery, the per-user ordering hold and the retirement of interrupted attempts. Bounds that remain: a permanently refused address fails at once; moderation notices still expire after one day, so in practice they get 11 attempts; a deletion email is dropped after about 34 hours of continuous failure. No schema or contract change — rejected: a separate, longer limit for the deletion emails (more code for a rare case), re-queueing a failed reminder (the failed row stays until its expiry and the unique `(source_id, user_id)` index would reject the re-insert; a refused address would loop).
2026-12-20 — Discord is removed from `trustedProviders` (`packages/auth/src/social.ts`; the list is now Google only) — Better Auth skips a trusted provider's "email verified" flag when linking a sign-in to an existing account with the same email, and Discord can report an unverified address, so an unverified Discord email could be attached to someone else's account; effect: a Discord sign-in whose address matches an existing account is linked only when Discord reports the address verified (and the local one is), as Twitch already behaves, otherwise it is refused with the existing "account not linked" message — rejected: keeping Discord trusted and checking `profile.verified` in our own `mapProfileToUser` (two places would decide the same thing).
2026-12-20 — A moderation case whose post or account is gone (purged account, author-less tombstone) opens instead of answering 404 — `GET /api/v1/moderation/cases/{targetType}/{targetId}` gains a fourth `target` variant `{ kind: "unavailable" }` (the case is identified by the top-level `targetType`/`targetId`), returned only when reports exist for the id, so an id with no reports is still 404; the web dialog shows a notice and the Dismiss action, so the report can be resolved and its 12-month clock starts. `oasdiff` reports `response-property-one-of-added` for the new member (an additive-looking but strictly breaking union change), so the PR needs the owner's `api-breaking` label — rejected: a nullable `target` or a flag on existing variants (same oasdiff class, weaker typing), keeping the 404 (the case could never be closed).
2026-12-20 — The body-limit constants and the dev-proxy variable lose their `RPC_` names, because the RPC layer was removed on 2026-12-18: `RPC_MAX_BODY_BYTES` → `LARGE_BODY_MAX_BYTES`, `RPC_SMALL_BODY_BYTES` → `SMALL_BODY_MAX_BYTES`, `WORKER_LARGE_RPC_CAPACITY` → `WORKER_LARGE_BODY_CAPACITY`, `largeRpcInFlight` → `largeBodiesInFlight`, and the Vite proxy variable `RPC_TARGET` → `API_TARGET`. Values and behaviour are unchanged; earlier entries keep the old names. The dead SQLite error-code helper (`migration-failure`) was deleted and the auth schema-generation config now imports `drizzle-orm/pg-proxy` (generated schema byte-identical). — The old names made a reader think a second transport and a second database still existed. — Alternatives rejected: leaving the names with a comment (the comment already existed and was the symptom).
2026-12-20 — The app version follows the release number, and a release PR into `main` cannot merge without it (owner approved) — `apps/web/package.json` (what the footer and the "What's new" dialog read) stayed at 0.6.2 through eight releases; a `Verify` step now fails a PR from `release/<version>` unless both `package.json` versions equal `<version>` and `apps/web/changelog/<version>.{en,fr}.md` exist, so every release carries notes (a maintenance release gets one honest line). The branch name reaches the script through `env`; no new job, action or secret — rejected: a separate required job (skipped-job names would supersede deployment checks), deriving the version from the branch at build time (the version must be in the tree the notes are compiled from), letting releases ship without notes.
2026-12-20 — A deploy without `--maintenance` keeps the live write freeze instead of defaulting to `off` — the flag defaulted to `off` and every deploy wrote it to both Workers, so any CI deploy during a database copy (`writes-blocked`) reopened writes; the deploy's first step now reads `MAINTENANCE_MODE` of the deployed app and jobs Workers (`wrangler deployments status` then `versions view`, `--json`, with the existing deploy token, no new credential) and stops before any build, migration or Worker deploy if either is `writes-blocked`, they disagree or anything cannot be read (only wrangler's "has no deployments" / code 10007 counts as never deployed), then reads again just before the Workers are replaced; an explicit flag is always obeyed and not checked; a never-deployed Worker counts as open — rejected: exposing the mode on `/health` (preview's `/health` is behind Access and unreachable from CI, and it would change the app), a repository or CI variable (a second place to forget to update), reading the mode from the site.
2026-12-20 — Two fail-safe limits (approved by the owner on 2026-12-21): (1) an account holds at most three videos that are not posted (`video.state in ('uploading', 'uploaded')`, not expired); `begin` at the cap cancels the account's oldest `uploaded` (finished, never submitted) video through the existing cancel transition (its trigger records the Stream cleanup), inside the same author-locked transaction, and proceeds; with three uploads still in progress it refuses as before (`VIDEO_UPLOAD_LIMIT`, unchanged wording) — this bounds stored video (a finished upload used to free its place at once, allowing unlimited 100 MB Stream assets per day) without locking anyone out, because a draft lives only in the browser's memory and a reload leaves its `uploaded` row for 24 hours; a submitted video (`queued` onward) never counts; (2) the daily media inventory (and `reconcile:media`) deletes nothing when at least 20 listed objects are unreferenced and they are more than half of all listed objects — a restore from an old backup would otherwise delete every avatar, image and cover; the scheduled run errors, the job monitor restarts it with backoff (capped at one hour) and it logs `media_reconcile_refused` each time until the database is right or an operator runs the CLI with `--force`; the scheduled run has no override; the guard stops a wipe, not a partial loss, so "pause cleanup after a restore" remains the real protection. The video Workflow also keeps polling after one poll's retries are spent, logging `video_poll_failed` per failed poll (a 35-second Stream or database outage no longer fails the video; the 90-poll budget is unchanged) — rejected: counting only in-progress uploads (stored video unbounded), refusing at three unposted (locks a person out after a reload, with advice to remove something they cannot see), cancelling drafts on page hide (unreliable), raising the retry limit (still a fixed outage ceiling), a percentage-only threshold (blocks small buckets), an environment-variable override on the scheduled run.

2026-12-20 — Moderation records are kept 12 months after the decision, then deleted automatically (owner decision: purposes are documenting decisions, handling appeals and protecting users) — resolved reports (with their evidence snapshots, dated by `resolved_at`) and moderation actions (dated by `created_at`, pushed out by a later appeal review; their appeals go with them) are deleted in 250-row batches by the existing Monday pruning Workflow (`pruneModerationRecords`), no new column; never an unresolved report, an open appeal and the action it contests, the record of a ban or suspension still in force, or the resolved reports about a still-banned account. Enforcement reads only the `user` row and `post.removed_at`, not these records; they are kept because the person appeals through the action. The privacy policy states the period — rejected: keeping them indefinitely, deleting at account purge (the evidence would not outlive the account it concerns), a new daily duty (the weekly job already prunes in bounded, resumable batches).

2026-12-20 — Other people's replies survive an account purge (owner decision) — a post of the account that someone else replied to, at any depth, becomes a tombstone: `post.author_id` null (migration `0011`: nullable plus CHECK `post_account_tombstone`), empty content, `deleted_at` set, no attachments (cleanup intents fire), likes, reposts, bookmarks, edits or notifications; every other post of the account is deleted with its replies; a childless tombstone is deleted. The logic is a `BEFORE DELETE` trigger on `user` (migration `0012`, `user_posts_tombstoned`) so an administrator's deletion and the grace-period purge behave alike, and it runs before the unchanged `ON DELETE CASCADE` foreign keys. Thread reads left-join the author; feeds, search, bookmarks and reposts inner-join it and never see one. API: additive `accountDeleted` on post items and `senderDeleted` on thread messages (the compatibility check exits 0); a tombstone's author is the blank card `unavailable` posts already use — rejected: a sentinel "deleted user" row (it would leak into search, counts and admin lists), a soft tombstone that keeps `author_id` (the `user` row is deleted, and the cascade would take the post with it), changing `parent_id` away from `CASCADE`, deleting the replies as before.

2026-12-20 — Direct messages stay as they are: deleting an account deletes every direct conversation for both people (owner decision, stated plainly in `docs/product.md`); in a group a deactivated member leaves the member list and its messages read "Deleted account". `DELETE /api/v1/me/deletion` is removed before release: nothing used it and no state holds a live session while deactivated, because the request ends every login and signing in cancels. A moderator, staff member or admin must hand the role back before deleting (`FORBIDDEN`, no new error code); an admin has nobody above to remove it, so an operator does.

2026-12-19 — Account deletion is self-service with a 30-day grace period (owner decision: "delete after 30 days' grace") — app stores require in-app deletion, and a grace period lets a mistaken or coerced request be undone. `POST /api/v1/me/deletion` (fresh login under ten minutes, `confirm: true`) sets `user.deletion_requested_at` and `deletion_scheduled_for` (= +30 days, stored so a later change of the constant never moves a promised date), deletes every session and unredeemed native code, and deactivates the account: every visibility predicate that hides a banned account also hides it, the profile answers 404 and it cannot be followed, messaged or invited. A sign-in cancels (a Better Auth plugin after-hook below `twoFactor`, so a password alone cannot cancel for a two-factor account), as does `DELETE /api/v1/me/deletion`; a password reset deliberately does not (it is not a sign-in and ends every login). The `purge-deleted-accounts` duty in the maintenance Workflow hard-deletes accounts past their date, ten per minute, through the existing `user` row delete, so foreign-key cascades and cleanup-intent triggers remove media and Stream videos as for any account deletion; moderation evidence is kept as before. The confirmation and the three-day reminder reuse the `moderation_email` outbox (two new content kinds, source ids prefixed `account-deletion:`) rather than a second queue. Data model: three nullable `user` columns and a partial index (migration `0010_account_deletion`, additive); the closed error-code enum gains no value — rejected: immediate hard delete (no undo), Better Auth's `deleteUser` plugin (a second path, email-link flow, no grace), a separate `account_deletion` table (an extra join in every feed visibility predicate), deriving the date from the request time (a changed constant would move promised dates), cancelling on password reset.

2026-12-19 — Native apps sign in through the system browser with PKCE (RFC 8252), reusing the web login, and receive a Better Auth session as a bearer token — the web login already handles every method (password, Google, Discord, Twitch, passkey, two-factor), the app never sees a credential, and the token is an ordinary session that the existing sessions list, password reset and ban already revoke. Better Auth's `bearer({ requireSignature: true })` is enabled, but the Worker admits `Authorization: Bearer` only on `/api/v1/*` (not `POST /native/authorizations`), `/media/*` and two `/api/auth` endpoints, `get-session` and `sign-out` (403 elsewhere, 400 with a cookie too), because the plugin otherwise accepts it on every endpoint; the Worker also strips the plugin's `set-auth-token` response header so page script never reads a portable token. Approving an app needs a browser login under ten minutes old (`FORBIDDEN` otherwise, and the page sends the person through sign-in again), an account keeps at most ten native logins (the oldest ends), and unredeemed codes are purged by the maintenance Workflow. Data model: `session.client_platform` and `session.device_name` (nullable) and `native_authorization_code` (hashed code, challenge, redirect, platform, 60-second expiry; migration `0009_native_sign_in`). The code exchange binds `redirect_uri` as well as the verifier (RFC 6749 4.1.3), so the body is `{ code, code_verifier, redirect_uri }`; the allow-list is a code constant (`NATIVE_APP_REDIRECT_URIS`), not environment config, so changing it is a reviewed change; `localhost` is refused (RFC 8252 8.3). No error-code enum value was added — rejected: a native password form or the OAuth password grant (the app would handle the password and could not use passkeys or social login), long-lived API keys (not revocable per device from the existing list, no expiry), accepting the bearer token everywhere the plugin would, a new `INVALID_GRANT` error code (closed enum).

2026-12-19 — Native clients decode unknown error codes, so a new API error code is additive for installed apps: Swift enables the generator's `enumUnknownDefaultCase`, and Kotlin (gson never decodes to the unknown case) and Rust (no such option) get a plain string for `error.code` from `scripts/native-openapi.jq`, with the known values in its description; the canonical spec and web client keep the exact `APP_ERROR_CODES` enum — adding `CLIENT_TOO_OLD` produced 472 oasdiff breaking errors and would have broken decoding in shipped apps — rejected: opening the canonical enum (loses web exhaustiveness), switching Kotlin to moshi, hand-patching generated code.

2026-12-19 — Native sessions last 30 days sliding, web unchanged (7 days); the account owner gets an email on each new native login (platform, device, time and a link to Settings, Security, Logins; never the token, code or address) — owner decision. The expiry is written by `createNativeSession` and extended once a day by `slideNativeSession` after each session read, because Better Auth only refreshes in the last 6 days of its 7-day window; a `databaseHooks.session.update.before` hook keeps that refresh from cutting a native session back to 7 days. The email is sent after the session commits and is best-effort (a failure is logged content-free and never fails the exchange), in the account's saved language or English. The API contract is unchanged — rejected: raising the global `expiresIn` to 30 days (every browser request would write a session refresh), a separate native session table, failing the exchange when the email cannot be sent.

2026-12-18 — Upgrade tsup to 9.0.0 for the link-fetcher Container bundle and the server's test builds — its Node ≥22.18 floor is met by the repo's Node 24, and output is unchanged — rejected: staying on 8.x, or replacing tsup (upstream calls it unmaintained) inside a dependency bump.

2026-12-18 — Upgrade Paraglide JS to 3.5.1 in the web and branding apps while retaining their existing message-format plugins and locale strategies — keep the localization compiler current without changing English or French copy — rejected: remaining on 2.x or changing message plugins in the same upgrade.

2026-12-18 — Accept bounded SemVer prerelease and build identifiers in native client headers, but keep minimums as bounded plain releases — prereleases sort before an equal release and build metadata does not change precedence; rejected: treating valid SemVer as malformed or comparing build metadata.

2026-12-18 — Publish `CLIENT_TOO_OLD` as a reusable 426 response, documented globally rather than on individual REST operations, and leave the existing closed error-code enum unchanged — adding enum values breaks strict native decoders, while a distinct per-operation status prevents the Rust generator from merging identical error bodies; rejected: expanding the shared enum, per-operation 426s and suppressing compatibility failures.

2026-12-18 — Upgrade the isolated link fetcher's Undici to 8.14.1, use its matching fetch and disable HTTP/2 — Node 24's bundled v7 fetch cannot use a v8 dispatcher and the existing HTTP/1.1 connect-time address guard remains the security boundary. Importing Undici can initialize its global dispatcher; the fetcher passes its hardened Agent explicitly and never installs it globally — rejected: mixing v7 fetch with the v8 dispatcher or enabling HTTP/2 without equivalent connection-level proof.

2026-12-18 — CI generates and compiles the native clients when the API spec changes, and blocks breaking API changes without an api-breaking label — a Swift/Kotlin break shipped unnoticed in 0.9.0 — rejected: running native generation only before releases by hand.

2026-12-12 — Record existing architecture:

- Retain Hono and Postgres as the implemented backend foundation.
- Retain direct PgBouncer rather than Hyperdrive based on latency.
- Retain database-backed sessions rather than cached sessions
  to enforce revocation on the next session check.
- Record REST/OpenAPI as the existing migration target for
  shared web and future native clients rather than maintaining separate APIs.
- Serve the app and API on one origin to keep cookies and relative media
  paths working without cross-site configuration.

2026-12-12 — Keep the removed oRPC groups (`me`, `user`, `game`, `search`,
`notification`, `push`) served temporarily at `/rpc` beside their REST
replacements — production tabs on the pre-REST bundle (`c42a723`) would lose
unsaved work on a 404 — rejected: forced reload, maintenance 503.

2026-12-12 — Production deploys rebuild the previous release (c42a72389a6f)
from git, without the deploy's credentials, and ship its content-hashed
JS/CSS/font chunks alongside the new web build, for 0.9.0 only. They first
check that the live site still serves that release's entry chunk, and stop
otherwise. The step is removed right after 0.9.0 ships — Workers Static Assets
serve only the deployed version's files, so tabs open on the old bundle would
404 unvisited route chunks — rejected: fetching the files from the live site,
committing built bundles, version affinity (single version), relying on the
service worker (caches only visited chunks).

2026-12-12 — Ranked feeds are snapshot resources: `POST /api/v1/feeds/{feed}/snapshots` builds one and `GET` resumes it by cursor or snapshot id; the POST answers 503 in maintenance mode, and the web falls back to the chronological feed — building a snapshot inserts rows, so a GET would write and maintenance would let a write through, as oRPC did by classifying `post.list` as a read — rejected: classifying the POST as a read.

2026-12-12 — The link card is `GET /api/v1/link-cards` (cache only, public) plus `POST /api/v1/link-cards` (fetches on a miss, signed in) — one oRPC call fetched or not depending on the session, and a GET must not write or dial out — rejected: one GET whose side effects depend on the session.

2026-12-12 — Likes, reposts and bookmarks are `PUT`/`DELETE` pairs on `/api/v1/posts/{postId}/{likes|reposts|bookmarks}` — repeating either is safe and returns the same result, as the route rules require — rejected: `POST` action endpoints.

2026-12-12 — Post writes carry `refuseBanned` — consistency with the other REST areas; a user with a ban in force gets 403 "Your account is banned." where the oRPC post router had no such check; reads keep today's gates — rejected: copying the oRPC gap.

2026-12-12 — The REST feed routes accept only the filter combinations the UI sends (the feeds, profile, replies and bookmarks surfaces are separate routes) — oRPC's one `list` refused many combinations at runtime, which separate routes make unrepresentable — rejected: one `/posts` route with every filter and the same refinements.

2026-12-12 — Multipart `POST /api/v1/posts` shares the profile-image PUT's large-body admission (session gate, `RPC_MAX_BODY_BYTES`, the one `largeRpcInFlight` slot), and both refuse a cross-site cookie request before the session lookup — post images need the upload ceiling and one slot bounds memory; the cross-site refusal keeps a forged request from holding the slot — rejected: a second slot or ceiling, and raising the small cap for all REST bodies.

2026-12-12 — Video REST contract (plan 005 area 5): `POST /api/v1/videos` begins an upload, `GET`/`DELETE /api/v1/videos/{videoId}` read or cancel it, `POST .../finish` confirms the bytes, and `GET /api/v1/me/pending-videos` returns `{ items, nextCursor: null }`; outputs keep the `video.*` fields and the `VIDEO_UPLOAD_LIMIT` details code, and dates stay ISO text, unhydrated because no web code reads them — plural-noun paths per plan 004, a page-shaped list so a cursor can be added without breaking native clients, and the tus upload still goes straight to Stream — rejected: a bare array for pending videos, a verb path for cancel, a `rest-dates.ts` hydrator nothing would use.

2026-12-12 — Messages and groups are REST at `/api/v1`: `POST /messages` (multipart send; `recipientId` for a direct message, `conversationId` for a group; text, repeated `images` parts, one `voice` file with `voiceDurationMs`, or `videoId`), `GET /conversations`, `GET /conversations/{id}/messages`, `GET /message-requests`, `GET /messages/unread-count`, `GET /users/{userId}/conversation`, `PUT /message-requests/{id}/accept`, `DELETE /message-requests/{id}` (decline), `DELETE /conversations/{id}` (hide), `PUT /conversations/{id}/read-cursor`, `DELETE /messages/{id}`, and for groups `POST /groups`, `PATCH /groups/{id}`, `PUT /groups/{id}/invitations/{userId}`, `PUT`/`DELETE /groups/{id}/members/me` (join with `confirmBlocked`, leave) and `DELETE /groups/{id}/members/{userId}` — plural nouns and `PUT`/`DELETE` pairs per plan 004, except accept, decline and join, which keep oRPC's answer to a repeat (404 or 409) and so are not repeat-safe — parity exceptions; a new conversation has no id yet, so the send is one `POST /messages` — rejected: `POST /conversations/{id}/messages` plus a separate direct-send route.

2026-12-12 — Message routes carry oRPC's gates exactly (session, consent, onboarding, the same rate-limit policies and keys, NUL refusal) and no `refuseBanned`: a banned sender is refused inside the shared send with "Your account can't send messages." after the same check order as before, and the group writes refuse an ineligible account themselves — rejected: adding `refuseBanned`, which would change the send's message and let a ban in force block `accept`, `hide` and `markRead` that oRPC allowed.

2026-12-12 — Multipart `POST /api/v1/messages` shares the post upload's large-body admission (session gate, `RPC_MAX_BODY_BYTES`, the one `largeRpcInFlight` slot, cross-site refusal before the session lookup), matched by exact method, path and content type — rejected: a second slot or ceiling.

2026-12-12 — oRPC `message.*` and REST call one `message-service.ts` (send, its media staging and every action's after-commit event) — one implementation keeps the check order and the events from drifting while old tabs still use `/rpc`.

2026-12-12 — Moderation and appeals are twenty-one REST routes at `/api/v1`: `POST /reports`, `GET`/`PUT`/`DELETE /me/blocks[/{userId}]`, `POST /appeals`, `POST /appeals/checks`, `GET /appeals/previews`, `POST /appeals/{appealId}/reviews`, and under `/moderation` the cases (list, one, `…/resolutions`), `posts/{postId}/removals|restorations`, `link-card-purges`, `users/{userId}/suspensions|bans|unbans|role-changes`, `team-members`, `users?q=` and `actions` (the audit log) — one consistent `POST`-to-a-plural-noun scheme covers creates and named actions, including the repeat-safe ones (`POST /reports` and `restorations` answer the same on a repeat); only block/unblock are `PUT`/`DELETE`, because they are state toggles; the preview is a `GET` so it stays a read in maintenance mode — rejected: `PUT`/`DELETE` for named actions (several refuse a repeat), a `GET` with a request body, a `POST` for the preview.

2026-12-12 — `POST /api/v1/appeals` is the one signed-out moderation write: no session middleware, the emailed HMAC token in the body, the same `report:appeal:<nonce|actionId>` budget as `moderation.appealOpen` (charged for a removed-post appeal only after the caller is proven the author), and the Worker answers 411 (REST error envelope) for a lengthless body and 413 above the small cap, as it does for `/rpc` — a banned user cannot sign in, so the link must work without a session, and one shared budget keeps the two surfaces from doubling the allowance — rejected: a session gate, an IP-keyed budget, a separate REST budget.

2026-12-12 — Moderation REST routes keep the oRPC gate order and add no `refuseBanned`; the three unpaginated lists (blocks, team, user search) keep `{ items }` with no `nextCursor`; the audit log `details` names its five typed fields (the untyped `messageTargetId` is no longer echoed) — a ban revokes every session so the check could never fire and a banned appellant must still be heard, and a response must not gain a field the contract never carried — rejected: `refuseBanned` on moderation routes, new pagination, echoing untyped `details`.

2026-12-14 — Remove the one-release asset handoff — 0.9.0 is live and the step's live-pin check would block every later production deploy — rejected: re-pinning to the 0.9.0 bundle (no further bundle swap needs it).

2026-12-18 — REST fields the server always sends as `null` (`repostedBy` on search and created posts, `ranking` on chronological pages, `editedAt` on created posts, `url` on profile-image removal) are typed `"type": "null"` in `openapi.json`, narrowing the published contract from an untyped nullable value; responses are unchanged. The native-only transform (`scripts/native-openapi.jq`) rewrites them back to `nullable` because openapi-generator has no `Null` type — the contract states exactly what is sent and the web client gets `null` instead of `unknown` — rejected: leaving them untyped, weakening the canonical spec for the native generators.

2026-12-18 — Delete the D1 copy tool, drizzle-d1 history and D1 fixtures; retire the D1 databases — owner waived the 2027-01-05 gate (no users); the production export stays outside the repo — rejected: keeping ~70k lines of frozen tooling.

2026-12-18 — Remove the `/rpc` bridge and oRPC — the owner waived the date gate because there are no users — rejected: keeping a second transport.

2026-12-18 — Upgrade Better Auth and its plugins and CLI to 1.7.30, carrying upstream #12185 as a temporary pnpm patch (`patches/better-auth@1.7.30.patch`) so sanitized `onAPIError` responses are not swallowed and SQL, parameters or tokens are not logged; drop the patch and its `patchedDependencies` entry once a Better Auth release includes #12185; anonymous `/update-user` now returns 401 before checking handle uniqueness, while signed-in probes remain rate-limited. Use the existing required Durable Object custom rate-limit storage with the memory fallback setting to prevent 1.7 from demanding an unused database table; schema generation preserves the existing Postgres timestamps, defaults and uniqueness — rejected: unpatched 1.7 error handling, preserving anonymous handle probing, and adding an unused database rate-limit table.

2026-12-18 — Upgrade Hono to 5.0.1 — keep the HTTP framework current. v5 is ESM-only, moves the runtime adapters to `@hono/*` packages and removes deprecated APIs; `@hono/zod-openapi` stays at 1.6.4, the newest release eligible under the 7-day minimum release age, and its `hono >=4.10.0` peer resolves to 5.0.1 — rejected: staying on 4.x, which gets security fixes only until the end of April 2027.

2026-12-23 — Monitoring is Cloudflare only (Workers Logs and Issues, Containers Logs), through the zero-dependency `packages/observability` — one place decides what its structured events may hold, and no error data leaves Cloudflare — rejected: Sentry or another third-party SDK; and Workers Traces, whose spans record URL paths with reset tokens, push endpoints, R2 keys, User-Agent and location.

## Open questions

- Is REST/OpenAPI still the intended long-term API contract?
- What measurable performance and availability targets apply?
