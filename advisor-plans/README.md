# Improvement plans

Written by the `improve` skill. Separate from `plans/`, which holds the backend
migration plans. Execute in the order below unless the dependencies say
otherwise. Each executor: read the plan fully before starting, honour its STOP
conditions, and update your row when done.

| Run | Date       | Audited commit                            | Effort   | Focus                         | Plans   |
| --- | ---------- | ----------------------------------------- | -------- | ----------------------------- | ------- |
| 1   | 2026-12-14 | `03e9f63` (release 0.9.0)                 | standard | less code and less complexity | 001–005 |
| 2   | 2026-12-20 | `132fd0b` (`origin/main`, release 0.10.2) | standard | all categories                | 006–010 |

Run 2 was non-interactive: nobody was available to choose findings, so the
skill's default applied and plans were written for the top five findings by
leverage. Everything else that survived vetting is under "Findings not yet
planned"; ask for a plan for any of them.

Run 2 audited `origin/main` at `132fd0b`, not the local checkout, which was 25
commits behind at `4a39949`. Plans 006–010 quote the code at `132fd0b`; update
the checkout before executing them.

Already done outside these plans: the one-release asset-handoff deploy step, which
would have blocked every later production deploy, was removed in PR #475.

## Execution order & status

| Plan                                                              | Title                                                                                  | Priority | Effort | Depends on                  | Status      |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------- | -------- | ------ | --------------------------- | ----------- |
| [001](001-ci-run-postgres-suites-once.md)                         | Run the Postgres suites once per `main` CI run                                         | P1       | S      | —                           | DONE (#477) |
| [002](002-privacy-policy-name-the-database-processor.md)          | Privacy policy and legal notice name the real database and its processor               | P1       | S      | owner decisions in the plan | DONE (#478) |
| [003](003-delete-d1-replay-suites.md)                             | Delete the frozen D1 replay suites and their 25 MB of fixtures                         | P2       | S      | —                           | DONE (#481) |
| [004](004-web-drop-orpc-client.md)                                | Remove the dead oRPC client from the web app; REST-derived post types                  | P2       | M      | —                           | DONE (#479) |
| [005](005-retire-the-rpc-bridge.md)                               | Retire the `/rpc` bridge and the oRPC layer (two PRs)                                  | P3       | L      | 004                         | DONE        |
| [006](006-discord-not-a-trusted-linking-provider.md)              | A Discord sign-in links to an existing account only when its email is verified         | P1       | S      | —                           | TODO        |
| [007](007-moderation-case-opens-when-target-is-gone.md)           | A moderator can open and close a case whose post or account no longer exists           | P1       | M      | —                           | TODO        |
| [008](008-account-purge-survives-one-failing-account.md)          | One account that cannot be purged no longer blocks every later account purge           | P1       | S      | —                           | TODO        |
| [009](009-delete-duplicate-and-self-comparing-postgres-suites.md) | Drop a duplicate test file and three suites that compare a function with itself        | P2       | S      | —                           | TODO        |
| [010](010-app-version-and-release-notes-follow-the-release.md)    | The app shows its real version, with release notes; a release cannot ship without both | P2       | S      | owner decisions in the plan | TODO        |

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
- 010 waits for three owner answers recorded in the plan. Its version number is
  the number of the release branch it lands in, so do it last in a release.

## Findings not yet planned (real, lower leverage — plan on request)

Vetted against the code at `132fd0b` in run 2. Ordered by leverage.

- **Unread state sticks when a message arrives in a hidden tab** (bug, S, MED
  confidence). `apps/web/src/components/message-thread.tsx:147-160` skips
  "mark read" while the document is hidden and nothing re-runs the effect when
  the tab becomes visible again (no `visibilitychange` listener; a focus refetch
  that returns the same data keeps the same reference). A failed mark-read is
  also never retried (`acknowledged.current` is set before the request).
- **The deletion reminder is lost if email is down for a day** (bug, S, MED).
  `packages/api/src/account-deletion.ts:107-122` sets `deletion_reminded_at`
  when the reminder is queued and gives the outbox row a one-day `expires_at`;
  after expiry or six failed attempts it is never queued again. The
  confirmation email has the same window.
- **Run the API Postgres suite's files in parallel** (dx, M, MED risk). The
  integration project sets `fileParallelism: false`
  (`packages/api/vitest.config.ts:104`) although every file already gets its
  own database from a template (`packages/db/src/testing/index.ts`). The suite
  is 14 of the 17 minutes of the `Postgres suites` job, which runs about four
  times per change on the single runner. Needs a measured plan (worker count,
  Postgres connection limit, the timing-sensitive `*.races`/`*.concurrent`
  files in a serial project). Do after 009.
- **`DB_TESTS` is a hand-kept list of 64 files** (tests, M mechanical).
  `TESTING_STRATEGY.md:94` says the `*.int.test.ts` name is what moves a test
  into the integration project; `packages/api/vitest.config.ts:10-76` does it
  with a list instead. A new database-backed `*.test.ts` not added to the list
  lands in the no-database unit project. Rename the listed files and delete
  the list.
- **More slow suites with little or no assertion** (tests, S–M).
  `posts.ranked.correctness.test.ts` (75 s) and `posts.ranked.cases.test.ts`
  seed two Postgres databases and compare them, but also carry real
  assertions: rewrite against one store. `messages.explain.test.ts`,
  `moderation.explain.test.ts` and `posts.ranked.explain.test.ts` (about 40 s)
  print plans and assert only that `EXPLAIN` ran. Four `rest-*.int.test.ts`
  files still have "REST equals oRPC" blocks that compare a route with the
  service it calls.
- **Missing indexes for the new batch jobs** (perf, S, additive). The weekly
  report pruning filters and sorts on `report.resolved_at`
  (`packages/api/src/moderation-retention.ts:27-45`) and no index leads with it
  (`packages/db/src/schema/app.ts:495-500`); each purged account runs
  `delete from verification where value = …` with only an `identifier` index
  (`packages/db/src/schema/auth.ts:165`). Harmless at today's table sizes.
- **Docs that now say something false** (docs, S).
  `plans/006-native-apps.md:22` says `DELETE /api/v1/me/deletion` works (it was
  removed before release, `TRD.md` 2026-12-20); `plans/README.md` lists plan 006
  as TODO though four of its nine steps are done; `TRD.md:10-11` still names
  `c42a723` and `release/0.9.0` as the baseline, and two 2026-12-19 decisions
  sit under "Open questions"; `docs/security.md:604-607` and the comment at
  `packages/api/src/visibility.ts:158` say private accounts are hidden from
  search, while `docs/product.md:575` and `packages/api/src/search.ts:61` list
  them; `packages/api/src/rate-limit.ts:292` mentions cancelling a deletion
  through the API; `.env.example` and `apps/web/vite.config.ts:16` still call
  the dev proxy `RPC_TARGET`.
- **Leftovers of the D1 and oRPC migrations** (tech-debt, S).
  `packages/api/src/directory-storage.ts` is imported only by
  `packages/api/src/tools.test.ts`; `packages/db/scripts/migration-failure.ts`
  parses SQLite error codes and is imported only by its own test;
  `packages/db/src/schema-parity.test.ts` checks the schema against a
  hand-copied D1 column list; `packages/auth/schema.config.ts` imports
  `drizzle-orm/sqlite-proxy`; many comments still describe behaviour "as D1"
  or point at "twin" files that no longer exist; `RPC_MAX_BODY_BYTES`,
  `RPC_SMALL_BODY_BYTES` and `largeRpcInFlight` name REST body limits.
- **"Hidden account" is restated in raw SQL** (tech-debt, M, MED risk).
  `packages/api/src/visibility.ts` owns `bannedOf`/`deactivatedOf`, but
  `message-shared.ts:28,95`, `messages.ts:206`, `message-groups.ts:46,132`,
  `transactions.ts:90,146` and `push-delivery.ts:92` write the same conditions
  by hand. Account deletion had to touch each; the next hidden state will too.
- **A native sign-in can race a deletion request** (bug, S, LOW confidence).
  `redeemAuthorizationCode` (`packages/api/src/native-auth.ts:109-119`) reads
  "deactivated" without the user lock that `requestAccountDeletion` takes, and
  the session is created afterwards
  (`packages/api/src/rest/native/routes.ts:61-72`). A request landing in
  between leaves a hidden account with a live 30-day login. The window is
  milliseconds.
- **The outbound address guard misses two embedded-IPv4 ranges** (security
  hardening, S, LOW confidence of any exploit). `REFUSED_IPV6_RANGES` in
  `packages/api/src/link-card-http.ts:175-189` refuses `::` and `::1` but not
  the rest of `::/96`, nor 6to4 `2002::/16`. No reachable target was found; it
  is a gap against the file's own "non-global means no" rule.
- **Composer media selection is written twice** (tech-debt, M).
  `apps/web/src/components/composer-form.tsx:200-287` and
  `message-thread.tsx:696-761` duplicate about 70 lines of image and video
  acceptance, already drifting.
- **Small web clean-ups** (S). Unused: `components/mode-toggle.tsx`,
  `meQueryOptions` in `lib/query-definitions.ts:391-409`, `waitForHandle` in
  `lib/session-sync.ts:63` (test-only). The push worker picks its language from
  the browser, not the app setting, and opens a new window when one is already
  open elsewhere (`apps/web/pwa-plugin.ts:126-140`).
- **Inbox and count queries that scale with history** (perf, M–L, unmeasured).
  The inbox preview is a `DISTINCT ON` over whole conversations
  (`packages/api/src/messages.ts:398-444`); like, repost and reply counts are
  `count(*)` per post (`packages/api/src/posts.ts:192-208`); a moderation case
  loads every report unpaginated (`packages/api/src/moderation-queue.ts:412-428`).
  Investigate with real row counts before changing anything.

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
- **`pnpm audit --prod`**: one moderate advisory (esbuild development server)
  reached only through `drizzle-kit`, a build tool. No action.
- **Dropping the Better Auth patch**: upstream PR #12185 is still open and
  1.7.31 does not include it, so the patch stays.
- **Feed rows re-render together; no route preloading** (web performance):
  plausible but unmeasured, and there are no users to measure with. Revisit
  with a profile.
- **`moderation-post.ts:96` types `author_id` as `string`** though it is now
  nullable: the tombstone check before it makes this safe today; fix it the
  next time that function is touched.
