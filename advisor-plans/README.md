# Improvement plans

Written by the `improve` skill. Separate from `plans/`, which holds the backend
migration plans. Execute in the order below unless the dependencies say
otherwise. Each executor: read the plan fully before starting, honour its STOP
conditions, and update your row when done.

| Run | Date       | Audited commit                             | Effort   | Focus                         | Plans   |
| --- | ---------- | ------------------------------------------ | -------- | ----------------------------- | ------- |
| 1   | 2026-12-14 | `03e9f63` (release 0.9.0)                  | standard | less code and less complexity | 001–005 |
| 2   | 2026-12-20 | `132fd0b` (`origin/main`, release 0.10.2)  | standard | all categories                | 006–022 |
| 3   | 2026-12-20 | release branch with 006–021 merged locally | standard | areas run 2 did not reach     | 023–025 |

Run 2 started non-interactive: nobody was available to choose findings, so the
skill's default applied and plans 006–010 were written for the top five
findings by leverage. The owner then asked for everything fixable to be fixed,
so plans 011–018 cover the remaining vetted findings. What is still unplanned,
and why, is under "Findings not yet planned".

Execution is run by the team lead: each plan goes to a worker in its own
worktree and comes back as a pull request into release/0.10.3. The team lead
maintains this index; workers do not edit it.

Run 2 audited `origin/main` at `132fd0b`, not the local checkout, which was 25
commits behind at `4a39949`. Plans 006–010 quote the code at `132fd0b`; update
the checkout before executing them.

Already done outside these plans: the one-release asset-handoff deploy step, which
would have blocked every later production deploy, was removed in PR #475.

Run 3 (2026-12-20, second audit pass on the merged result of plans 006–021,
covering what run 2 did not reach: video and Stream, push, notifications,
ranked feed, deploy scripts, sign-in flows, moderation views, caches) produced
plans 023–025 and the run-3 items under "Findings not yet planned".

## Execution order & status

| Plan                                                                    | Title                                                                                                                  | Priority | Effort | Depends on                  | Status                                                                            |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | -------- | ------ | --------------------------- | --------------------------------------------------------------------------------- |
| [001](001-ci-run-postgres-suites-once.md)                               | Run the Postgres suites once per `main` CI run                                                                         | P1       | S      | —                           | DONE (#477)                                                                       |
| [002](002-privacy-policy-name-the-database-processor.md)                | Privacy policy and legal notice name the real database and its processor                                               | P1       | S      | owner decisions in the plan | DONE (#478)                                                                       |
| [003](003-delete-d1-replay-suites.md)                                   | Delete the frozen D1 replay suites and their 25 MB of fixtures                                                         | P2       | S      | —                           | DONE (#481)                                                                       |
| [004](004-web-drop-orpc-client.md)                                      | Remove the dead oRPC client from the web app; REST-derived post types                                                  | P2       | M      | —                           | DONE (#479)                                                                       |
| [005](005-retire-the-rpc-bridge.md)                                     | Retire the `/rpc` bridge and the oRPC layer (two PRs)                                                                  | P3       | L      | 004                         | DONE                                                                              |
| [006](006-discord-not-a-trusted-linking-provider.md)                    | A Discord sign-in links to an existing account only when its email is verified                                         | P1       | S      | —                           | DONE (#513, merged into release/0.10.3 on 2026-12-21)                             |
| [007](007-moderation-case-opens-when-target-is-gone.md)                 | A moderator can open and close a case whose post or account no longer exists                                           | P1       | M      | —                           | DONE (#512, merged into release/0.10.3 on 2026-12-21)                             |
| [008](008-account-purge-survives-one-failing-account.md)                | One account that cannot be purged no longer blocks every later account purge                                           | P1       | S      | —                           | DONE (#514, merged into release/0.10.3 on 2026-12-21)                             |
| [009](009-delete-duplicate-and-self-comparing-postgres-suites.md)       | Drop a duplicate test file and three suites that compare a function with itself                                        | P2       | S      | —                           | DONE (#518, merged into release/0.10.3 on 2026-12-21)                             |
| [010](010-app-version-and-release-notes-follow-the-release.md)          | The app shows its real version, with release notes; a release cannot ship without both                                 | P2       | S      | owner decisions in the plan | DONE (#522, merged into release/0.10.3 on 2026-12-21).                            |
| [011](011-thread-marks-read-on-return-to-tab.md)                        | An open thread marks its newest message read when the tab becomes visible again                                        | P2       | S      | —                           | DONE (#520, merged into release/0.10.3 on 2026-12-21)                             |
| [012](012-web-dead-code-and-small-fixes.md)                             | No dead web exports; a notification click reuses an open window; translated error page                                 | P3       | S      | —                           | DONE (#523, merged into release/0.10.3 on 2026-12-21).                            |
| [013](013-deletion-emails-survive-an-email-outage.md)                   | Deletion confirmation and reminder emails survive a day-long email outage                                              | P2       | S      | 008                         | DONE (#516, merged into release/0.10.3 on 2026-12-21)                             |
| [014](014-native-sign-in-cannot-outrun-a-deletion-or-ban.md)            | A native sign-in that races a deletion or ban leaves no live login                                                     | P2       | S      | —                           | DONE (#515, merged into release/0.10.3 on 2026-12-21)                             |
| [015](015-docs-say-what-the-code-does.md)                               | The documents no longer state six things the code contradicts                                                          | P3       | S      | —                           | DONE (#521, merged into release/0.10.3 on 2026-12-21)                             |
| [016](016-small-api-hardening.md)                                       | Address guard refuses every embedded-IPv4 form; post moderation types a missing author                                 | P3       | S      | —                           | DONE (#517, merged into release/0.10.3 on 2026-12-21)                             |
| [017](017-one-database-suite-per-subject-named-int.md)                  | Database tests are named `*.int.test.ts`, one file per subject; `DB_TESTS` list deleted                                | P2       | M      | 009                         | DONE (#524, merged into release/0.10.3 on 2026-12-21)                             |
| [018](018-remove-sqlite-and-rpc-leftovers.md)                           | No SQLite-era dead code; REST body limits no longer named after RPC                                                    | P3       | S      | —                           | DONE (#519, merged into release/0.10.3 on 2026-12-21).                            |
| [019](019-unverified-provider-email-never-becomes-the-account-email.md) | A Discord or Twitch sign-up never claims an email the provider has not verified                                        | P1       | S      | 006; owner approval         | DONE (#532, merged into release/0.10.3 on 2026-12-21).                            |
| [020](020-hidden-account-conditions-come-from-visibility.md)            | "Deactivated or banned" is written once, in `visibility.ts`                                                            | P3       | S      | —                           | DONE (#526, merged into release/0.10.3 on 2026-12-21).                            |
| [021](021-one-image-staging-function-for-both-composers.md)             | Both composers stage picked images through one function                                                                | P3       | M      | 011                         | DONE (#525, merged into release/0.10.3 on 2026-12-21).                            |
| [022](022-remaining-two-store-and-assertion-free-suites.md)             | No API test compares a function with itself across two databases, and none only prints                                 | P2       | M      | 017                         | DONE (#527, merged into release/0.10.3 on 2026-12-21).                            |
| [023](023-web-flows-recover-from-failures.md)                           | Seven web flows no longer strand the person, lose input, or keep the previous person's state                           | P2       | M      | 012                         | DONE (#528, merged into release/0.10.3 on 2026-12-21).                            |
| [024](024-video-and-media-jobs-fail-safe.md)                            | A short outage no longer fails a video; the upload cap bounds stored video; media cleanup refuses to delete everything | P1       | S      | —                           | DONE (#530, merged into release/0.10.3 on 2026-12-21).                            |
| [025](025-deploys-keep-a-write-freeze.md)                               | A routine deploy cannot lift a write freeze                                                                            | P1       | S–M    | owner approval              | DONE (#529, merged into release/0.10.3 on 2026-12-21). Refusal proven on preview. |

Status values: TODO | IN PROGRESS | DONE | BLOCKED (with one-line reason) | REJECTED (with one-line rationale)

## Dependency notes

- 005 requires 004: the web's `Post`/`Thread` types are derived from the server's
  oRPC router until 004 lands, so deleting the routers first breaks the web build.
- 005 Part B's date gate was waived by the owner because there are no users.
- 001 and 003 both touch CI time; they are independent and can land in either order.
- 006–010 are independent of each other and touch disjoint files, so they can
  run in parallel. Suggested order if run one at a time: 006, 008, 007, 009, 010.
- 006 changes sign-in behaviour and needs the security review that
  `plans/README.md` requires for login changes.
- 007 adds a variant to a REST response; its compatibility check may ask for the
  owner's `api-breaking` label (the plan stops there instead of deciding).
- 009 continues plan 003: that plan left three "random" suites to go with the D1
  copy-tool removal, which then happened without them.
- 019 came out of the security review of 006 and is stacked on its branch. It
  is blocked: the worker found that an account with a placeholder address has
  no way to set a real one (`user.changeEmail` is off in
  `packages/auth/src/index.ts`, and Settings only displays the address), so the
  planned fix would strand more people. This already affects phone-only Discord
  accounts: no password reset, no moderation or new-login email. The owner
  chooses: (1) refuse a first sign-up whose provider email is unverified, with
  a "verify your email with Discord/Twitch first" message (smallest, reverses a
  documented choice); (2) add a verified change-email flow, then apply 019 (a
  new feature and auth endpoint); (3) leave it. Owner decision 2026-12-21:
  option 1 — refuse the sign-up and tell the person to verify their email
  with Discord/Twitch first; build a change-email flow later if it matters.
- 013 edits the same file as 008 and is stacked on its branch.
- 017 edits the same config file as 009 and is stacked on its branch. The
  weak-suite rewrite and parallel test files (below, unplanned) come after 017.
- 014 and 016 need the security review required for login and outbound-fetch changes.
- 021 touches the composer half of `message-thread.tsx` and is stacked on 011.
- Merged on 2026-12-21 in this order, as two pushes to the release branch (#531, a test-only fix for a flaky race assertion, went in with the second). Original suggested merge order into the release branch (stacked ones after their base):
  #514 → #516; #513; #512 (needs the `api-breaking` label); #515; #517; #518 →
  #524 → #527; #519; #520 → #525; #521; #522; #523 → #528; #526; #529; #530;
  #511 (these plans) at any point.
- Merging: the open pull requests conflict with each other only in `TRD.md`, where several add one entry at the top of the Decisions log; keep both entries.
- `user.banned` is nullable, which is why two spellings of "not banned" exist (see 020). Making it NOT NULL needs a migration and the owner's approval; not planned.
- 010 waits for three owner answers recorded in the plan. Its version number is
  the number of the release branch it lands in, so do it last in a release.

## Findings not yet planned (real — each waits for something)

Vetted against the code at `132fd0b` in run 2.

- **Rewrite the remaining weak suites** (tests, M; after 017, same files).
  `posts.ranked.correctness.test.ts` (75 s) and `posts.ranked.cases.test.ts`
  seed two Postgres databases and compare them, but also carry real
  assertions: rewrite against one store. `messages.explain.test.ts`,
  `moderation.explain.test.ts` and `posts.ranked.explain.test.ts` (about 40 s)
  print plans and assert only that `EXPLAIN` ran. Four `rest-*.int.test.ts`
  files still have "REST equals oRPC" blocks that compare a route with the
  service it calls. Several race tests wait on fixed sleeps
  (`messages.safety.test.ts:146`, `moderation.regressions.test.ts:298,340`).
  packages/api/src/directory-storage.ts (since inlined into its one test) is used only by `tools.test.ts`.
- **Run the API Postgres suite's files in parallel** (dx, M, MED risk; after
  the item above). `fileParallelism: false` (`packages/api/vitest.config.ts`)
  although every file already gets its own database. Needs a measured plan.
- **Stale "as D1" and "twin of" comments** across `packages/api/src`
  (tech-debt, S). A sweep touches many files; do it last so it conflicts with
  nothing.
- **Two navigation links still announced as buttons** (accessibility, S): the
  two `Button nativeButton={false} render={<Link …/>}` sites in
  `apps/web/src/components/moderation/case-dialog.tsx`; #525 converted the
  other 21 but #512 owns that file. Do with the sweep below.
- **From the security review of 019** (owner decisions, 2026-12-21): accounts
  created before 019 are not checked, because production has no real users
  yet; Google gets the same refusal and leaves `trustedProviders` (#533).
- **025 proven on preview** (2026-12-21): with the preview jobs Worker set to
  `writes-blocked`, the CI deploy stopped at its first step and changed
  nothing; after the freeze was lifted the same deploy passed.
- **One more timing-dependent test** (tests, S–M): `videos.safety.int.test.ts`
  asserts that a save beats a cleanup in at least one of six rounds.
- **Two web tests time out under machine load** (tests, S, investigate):
  `profile-edit-dialog.test.tsx` and `settings.account.test.tsx` hit their
  5-second timeout when several suites run at once and pass alone.
- **Dead code and stale comments, one sweep, last** (tech-debt, S–M; touches
  many files, so it waits until the open pull requests are merged).
  `stampTierBadge` in `badge-stamping.ts` (no production caller);
  `hydrateMe` in `apps/web/src/api/rest-dates.ts`; `directory-storage.ts`;
  the D1 "compatibility" functions in `game-catalog.ts:267-371`
  (`stageGameCatalog` and `cleanupGameCatalogVersions` have no reference at
  all); unused package subpaths `./games-sync` and `./sql` in
  `packages/api/package.json`; unused exports (`GROUP_JOIN_LIMIT`,
  `MessageDatabase`, `MessageVoiceInputType`, `MessageVoiceInput`,
  `ObservedRankEntry`, `StreamPlayback`); test-only helpers living in
  production files (`countingPg`, `createRateLimiter`, `restoreRoleEffect`,
  `queueInput`, `resolveInput`); about 179 comment lines that describe D1 or a
  "twin" file as present, and a stale comment at `users.ts:47`.
- **Push delivery is one global queue without per-device coalescing** (perf,
  M, MED confidence). `packages/api/src/push-delivery.ts:42-48` sends at most
  25 pushes a minute across all users, one per notification per device,
  although they collapse into one alert at the push service; a burst for one
  person delays everyone else's, and notices older than a day are dropped.
- **Image-crop dialog has no keyboard path** (accessibility, M).
  `apps/web/src/components/settings/image-crop-dialog.tsx:333-341`: panning
  and zoom are pointer and wheel only.
- **Lower-confidence items from run 3** (investigate first): a push
  subscription still bound to another account's stale session refuses
  re-subscribe (`push.ts:47-56`); the games-sync lease and its Workflow step
  timeout are both 30 minutes (`game-catalog.ts:46`, `apps/jobs/src/index.ts:188`);
  IGDB covers are fully buffered before the size cap and the token request
  carries the client secret in the query string (`igdb.ts:365,470-473`).
- **Inbox and count queries that scale with history** (perf, M–L, unmeasured).
  The inbox preview is a `DISTINCT ON` over whole conversations
  (`packages/api/src/messages.ts:398-444`); like, repost and reply counts are
  `count(*)` per post (`packages/api/src/posts.ts:192-208`); a moderation case
  loads every report unpaginated (`packages/api/src/moderation-queue.ts:412-428`).
  Needs measurements at realistic row counts before any change.

## Done outside the numbered plans

- D1 copy tooling, frozen migrations and remaining fixtures removed; the owner waived the retention gate.

- REST layout consistency (done): games, search, notifications, push and users moved to `rest/<area>/{contract,routes,wire}.ts`, matching the other areas; the shared user card is `packages/api/src/rest/user-card.ts`; three REST suites use `packages/api/src/testing/rest.ts`'s `restRequest`, and the other three keep their own wiring on purpose (games captures failure events, moderation and posts run on the anonymous test services). OpenAPI is byte-identical.

- REST contract tidy: always-null fields typed `null` for the web; the native transform keeps
  Swift, Kotlin and Rust compiling (also repaired a Swift/Kotlin break that shipped in 0.9.0) — #483.
- "Leave group" returned to an error pane: a `NOT_FOUND` thread now returns to the inbox — #480.
- Docs drift: agent docs lead with REST at `/api/v1`; finished migration plans archived — #484.

## Findings considered and rejected

Run 1:

- **Hydration rewrite of `apps/web/src/api/rest-dates.ts`** (601 lines of per-shape
  date revivers): HIGH risk, MED confidence it would end up smaller; revisit only
  after the contract tidy shrinks it.
- **Skipping the full CI re-run on the push to `main`**: the deploy deliberately
  verifies the exact merged commit; changing that is a deploy-safety design choice,
  not a cleanup. Plan 001 already removes the larger duplicate.
- **Unify the CSRF rules of `/rpc` and `/api/v1`**: by design; disappears with 005.
- **Unused-dependency candidates** (`react-dom` in `packages/auth`, `tsx` in
  `apps/server`, `@testing-library/dom`): peer/implicit uses; not worth a change.
- **`route-tree.test.ts` near its 20 s timeout**: cosmetic; it passes alone in ~11 s.

Run 2:

- **Open tabs break on lazy route chunks after a deploy**: reported by the web
  audit, mostly wrong. `@tanstack/react-router`'s `lazyRouteComponent` already
  reloads the page once when a route module is missing (checked in the
  installed 1.171.0). What remains is that the app sets no error component of
  its own, so any other render error shows the router's untranslated default;
  not worth a plan by itself.
- **One shared large-upload slot can be held by a slow upload**
  (`apps/server/src/worker-request-handler.ts:526-542`): the single slot is a
  recorded decision (`TRD.md`, 2026-12-12). The residual (a signed-in account
  holding it for up to 120 s) blocks only other large uploads in that isolate;
  revisit if upload 503s are ever observed.
- **Pull-request code runs on the one persistent self-hosted runner**: true, and
  a posture choice for a private repository whose PRs come from the owner and
  collaborators; deploy secrets stay in push-only jobs. Revisit before taking
  outside contributions.
- **Follower, reply and like counts include deactivated accounts** while lists
  hide them: the same has always held for banned accounts; cosmetic, and the
  counts correct themselves at purge.
- **`script-src` allows all of `accounts.google.com`**: defence in depth only,
  no injection point found, and narrowing it risks breaking One Tap.
- **The production dependency audit**: one moderate advisory (esbuild development server)
  reached only through `drizzle-kit`, a build tool. No action.
- **Dropping the Better Auth patch**: upstream PR #12185 is still open and
  1.7.31 does not include it, so the patch stays.
- **Feed rows re-render together; no route preloading** (web performance):
  plausible but unmeasured, and there are no users to measure with. Revisit
  with a profile.
- **`moderation-post.ts:96` types `author_id` as `string`** though it is now
  nullable: the tombstone check before it makes this safe today; fix it the
  next time that function is touched.
- **Indexes for the report pruning and the purge's `verification` cleanup**:
  both tables are tiny and the jobs run weekly and at most ten times a minute;
  a migration for a cost nobody can measure yet is not worth it. Revisit with
  the perf measurements above.
- **Push notification language follows the browser, not the app setting**
  (`apps/web/pwa-plugin.ts:126`): by design the push carries no payload and the
  service worker cannot read app settings; fixing it needs a storage channel
  for one generic sentence.
- **Deleting `packages/db/src/schema-parity.test.ts`**: phrased in D1 terms, but
  it is the inventory that stops a table or column from appearing or
  disappearing by accident. Kept.
