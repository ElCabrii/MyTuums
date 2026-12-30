# Improvement plans

Written by the `improve` skill. Separate from `plans/`, which holds the backend
migration plans. Plans 001–025 are all done; the work that is left is under
"Findings not yet planned", checked against the code on 2026-12-28 (release
0.17.1) and, for database performance, on 2026-12-30 (release 0.18.0). Each executor of a new plan: read it fully before starting,
honour its STOP conditions, and update its row when done.

| Run | Date       | Audited commit                             | Effort   | Focus                         | Plans   |
| --- | ---------- | ------------------------------------------ | -------- | ----------------------------- | ------- |
| 1   | 2026-12-14 | `03e9f63` (release 0.9.0)                  | standard | less code and less complexity | 001–005 |
| 2   | 2026-12-20 | `132fd0b` (`origin/main`, release 0.10.2)  | standard | all categories                | 006–022 |
| 3   | 2026-12-20 | release branch with 006–021 merged locally | standard | areas run 2 did not reach     | 023–025 |

## Plans and status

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

## Findings not yet planned (real — each waits for something)

- **The repost half of a ranked feed build re-reads a viral post's reposts** (perf, M; `noLaterRepost`
  in `packages/api/src/feed-rank.ts`, issue #574). Two rewrites without a migration were measured on
  2026-12-30 and neither was kept: each won with viral posts and lost with 200,000 evenly spread reposts,
  the single pass over the window by over 20 times. What to try next is an index on
  `post_repost (post_id, created_at, user_id)`, which halved the reads of the unchanged query.
- **A moderation case answers with all its reports** (perf, S, part B of issue #574): 0.8 ms in the
  database for 1,000 reports, but a 314 KB answer.
- **Web tests can still time out on a very busy machine** (tests, S, investigate).
  Since #577 the composer tests are clearly faster, the heaviest single one taking about half the CPU
  time, and every file, `gaming-callback-page` included, shares the one-time warm-up in
  `apps/web/src/test/setup-dom.ts`. A test that opens a dialog and a select can still pass 5 seconds
  when eight busy loops share its two cores.

## Done outside the numbered plans

- Database performance (issue #574):
  - A post search that finds little uses a trigram index (0.17.2, migration `0023`; `TRD.md`).
  - So does a search of people by name or handle (part A, migration `0026`; `TRD.md`).
  - Browser push delivers up to 100 alerts a minute instead of 25, and a pass stops after 90 seconds
    (part A, `packages/api/src/push-delivery.ts`). An alert older than a day is still dropped. In
    `push_delivery_summary`, `processed` near 100 minute after minute means the batch is full: raise it.
    `timedOut: true` means the 90 seconds ran out first: send in parallel, or a larger batch changes nothing.
  - Measured on 2026-12-28 and fine as they are: unread messages (0.06 ms for a typical user, 7 ms with
    16,501 unread) and a page of posts with its like, repost and reply counts (1.3–3.6 ms). The
    moderation queue and the videos of message reports got faster queries in 0.17.1 (#580).
- An account's email address can be changed (0.17.0, #573): Settings → Account, confirmed by
  emailed links ([docs/security.md](../docs/security.md#email-address-change)). An account whose
  provider sent no address can add one.
- Run 3's lower-confidence items, all shipped in 0.17.1:
  - A native login is accepted only as a bearer token, never as a cookie, except on `get-session`
    and `sign-out` (#579; [docs/native-auth.md](../docs/native-auth.md)).
  - IGDB covers stop downloading at the size cap, and the token request carries the client secret
    in its body instead of the address (#580, `packages/api/src/igdb.ts`).
  - The retries of a games sync killed mid-run outlast its 30-minute lease, so the day's sync is
    not lost (#580, `apps/jobs/src/index.ts`).
  - A browser whose push endpoint belongs to an older login subscribes again with a new endpoint
    after the 409 (#581, `apps/web/src/atoms/browser-push.ts`).
- Test reliability (0.17.1, #582), four findings of this list:
  - The seven REST suites that compared a route with the service it calls now assert the expected
    values.
  - Race tests wait until a statement is blocked (`waitForBlocked` in
    `packages/api/src/testing/locks.ts`) where the order decides the result. Short timed pauses
    stay on purpose in `moderation.races.int.test.ts` and `videos.safety.int.test.ts`, whose
    assertions hold in any order. The link-card save and its cleanup
    are one test per order instead of six timed rounds; two auth tests hold the mailer instead of
    timing the answer.
  - Web tests run on at most four workers, because more workers slowed `profile-edit-dialog.test.tsx`
    and `settings.account.test.tsx` past the 5-second limit; the longest of those tests is split.
  - Two likes crossing one badge limit are covered by `post-reactions.concurrent.int.test.ts`,
    moved out of `posts.concurrent.int.test.ts`, which already had the test.

- Refused provider sign-ins (#577): a refused Google One Tap sign-in says why on the sign-in page, and
  the refused link from Settings (#534) runs end to end against a synthetic Discord.
- D1 copy tooling, frozen migrations and remaining fixtures removed; the owner waived the retention gate.

- REST layout consistency (done): games, search, notifications, push and users moved to `rest/<area>/{contract,routes,wire}.ts`, matching the other areas; the shared user card is `packages/api/src/rest/user-card.ts`; three REST suites use `packages/api/src/testing/rest.ts`'s `restRequest`, and the other three keep their own wiring on purpose (games captures failure events, moderation and posts run on the anonymous test services). OpenAPI is byte-identical.

- REST contract tidy: always-null fields typed `null` for the web; the native transform keeps
  Swift, Kotlin and Rust compiling (also repaired a Swift/Kotlin break that shipped in 0.9.0) — #483.
- "Leave group" returned to an error pane: a `NOT_FOUND` thread now returns to the inbox — #480.
- Docs drift: agent docs lead with REST at `/api/v1`; finished migration plans archived — #484.

## Findings considered and rejected

Run 3's lower-confidence items:

- **A push subscription bound to another account's live session refuses re-subscribe**
  (`subscribePush` in `packages/api/src/push.ts`): intended. One endpoint belongs to one login
  session, so no login can take another's notifications. Do not weaken the server.
- **The games-sync lease and its Workflow step timeout are both 30 minutes**: not a race. The lease
  is taken after the step's timer starts and a retry waits at least a minute, and an old attempt
  cannot publish, because every write checks its own run id and lease.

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
