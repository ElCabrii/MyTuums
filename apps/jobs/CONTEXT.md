# Cloudflare jobs Worker

This workspace owns the isolated preview and production jobs Workers plus a
non-routable build configuration. Each hosted environment has its own PlanetScale
branch, private media bucket, Stream namespace and Workflow names; identities
are in [docs/operations.md](../../docs/operations.md#resource-identities).

## Entry points and ownership

- `src/index.ts` exports `VideoWorkflow`, `GameSyncWorkflow`, `MaintenanceWorkflow` and the Cron
  handler. It has no HTTP handler. All configurations disable workers.dev and
  preview URLs. Preview and production declare the one-minute Cron; the default
  build configuration has no schedule and uses local resource identities.
- `packages/api/src/cloudflare-jobs.ts` is the runtime's import boundary. It
  excludes the router and the auth instance.
- `packages/api/src/stream-job.ts` owns one restartable video poll, caption
  handoff and publication. Database state transitions and cleanup remain API-owned.
- `packages/api/src/jobs.ts` owns transactional dispatch intent and monitoring.
  A Worker recovers only the job kinds for which it has bindings; this one binds
  all three (video, game sync, maintenance).

## Invariants

- Workflow payloads and results contain identifiers and control flags/counts.
  Private post text and captions are loaded inside a step. Errors are sanitized
  inside `step.do` before Workflows can persist them; database errors may contain
  bound private values and must not be attached as causes to persisted errors.
  `observedRun` hands each run a `safeStep` that does this: the step's label plus the
  error's class and code, and one `workflow_step_failed` per failed attempt.
- Every Cron tick logs `jobs_cron_heartbeat` (`mode` is `ok` or `maintenance_skipped`)
  or `jobs_cron_failed`. The game sync, inventory, pruning and gaming link runs end with
  `daily_job_completed` or `daily_job_failed`; alert on their absence.
- Video polls reload current database state. Only an author-confirmed submission can
  publish. Cancellation, ownership and the database-clock deadline win over late
  provider replies. Captions use a native readable stream, replace the same
  language track on retry and never enter Workflow parameters or step results.
- The Workflow retries transient operations three times, sleeps durably for
  twenty seconds between pending responses and has at most ninety polls. The
  database row enforces the original thirty-minute deadline, including time spent queued.
  Retry exhaustion fails the submission atomically. Minute recovery expires
  overdue work even if its Workflow is absent or terminated. Minute duties run
  independently (including `clean-native-codes`, which deletes expired native
  sign-in codes): a failing duty is logged by step name only, the remaining duties
  still run, and the instance then ends errored. A replayed instance gets the saved
  result of each finished step without running it again, so anything a step finds out
  (a duty that failed, a purge that skipped accounts) is read from its return value,
  never from a variable its callback changed.
- Cron commits a stable maintenance intent before dispatch. The daily jobs are due at
  00:00 (game sync), 03:00 (media inventory), 04:00 (pruning) and 05:00 UTC (gaming links). Each full hour
  commits an intent for every one already due that day, under the id of its due time,
  unless that Workflow instance exists: a missed minute costs an hour and not a day,
  and a run that finished or that an operator terminated is not started again. The
  Workflow is asked because monitoring deletes the intent of a finished run.
- Pruning deletes at most 5,000 notifications and 5,000 match cards (and 250 of each moderation record and
  1,000 link cards, below) per step, at most 100 steps per instance, and records a
  continuation intent if more work remains.
- Dispatch acknowledges only confirmed instance creation. Monitoring visits at
  most fifty due instances, retires confirmed completion and restarts errored
  instances under the same ID with backoff; an errored minute-recovery intent
  (`recover-*`) is retired after three restarts because Cron files a fresh one
  every minute. Unconfirmed status returns the intent
  to dispatch under its original ID, including after provider history expires;
  paused or terminated instances require operator action. Only IDs/counts enter
  application logs. The database guards make replay safe.
- Stream expiry and cleanup use bounded API passes. A provider deletion failure
  remains durable debt, including after account/post deletion. Minute maintenance
  also expires image uploads, cleans media intents and clears an expired catalog lease.
  Daily 03:00 UTC inventory lists R2 objects before reading one Postgres reference snapshot.
  It refuses to delete (`MediaReconcileRefusedError`, never forced) when at least 20
  unreferenced objects are more than half of those listed: the step fails without
  step retries, the instance errors, and `monitorDispatchedJobs` restarts it with
  backoff capped at one hour (only `recover-*` ids are retired), so it retries and logs
  the refusal until the database is right or an operator runs `reconcile:media --force`.
  The guard stops a wipe, not a partial loss.
- Daily 00:00 UTC game sync builds and validates the whole catalog in memory, uploads
  changed covers, then writes every row in one transaction, so a failed run leaves the
  previous catalog as it was; nothing is staged in the database. A thirty-minute lease
  on one row, fenced by a UUID per run, stops a stale attempt from publishing, and the
  scheduled timestamp stops a replay from replacing an identical or newer snapshot.
  An attempt killed before it releases the lease blocks the next ones until it expires, so
  the step's five retries wait 2, 4, 8, 16 and 32 minutes: a lasting failure is reported
  about an hour late.
  When IGDB gives a slug to another game, that game gets it and the row that still held
  it becomes `<slug>-<igdb id>`; two games IGDB returns under one slug fail the run
  before any write. Each Workflow step returns only status and counts. Cold
  cover-download performance still requires remote measurement.
- After catalog publication (including an already-current replay), game sync
  translates missing or changed English summaries into French through Workers AI
  `@cf/meta/m2m100-1.2b`. Steps process 25 descriptions, at most 250 steps per run;
  each provider call has a 30-second deadline. Item failures remain pending for
  the next daily/manual sync and never undo catalog publication. Only counts and
  the game-ID cursor enter Workflow results. `GAME_TRANSLATION_ENABLED` is true
  in hosted configurations and false locally; tests use a synthetic AI binding.
- Minute maintenance cleans expired moderation notices and delivers at most 25
  due notices through native Email Service. Database leases fence acknowledgement and
  preserve recipient ordering; reporters' `case_resolved` notices go last and hold nothing
  back. Workflow results contain counts only; private
  notice text and signed links are never step parameters or results.
- Account deletion (docs/product.md) adds two minute duties. `queue-deletion-reminders`
  commits the once-only reminder email for accounts within three days of their
  purge; `purge-deleted-accounts` hard-deletes at most ten accounts whose
  `deletion_scheduled_for` has passed, re-checking the deadline in each delete,
  and returns only counts. The ten are drawn at random from every due account, not
  oldest first: ten accounts that keep failing would otherwise fill every batch and
  nobody after them would be purged. An account whose delete fails is skipped and
  counted (`failed`), logged as `account_purge_failed`, fails that maintenance run,
  and stays due for a later draw. The purges' cascades record the media and Stream cleanup
  that `clean-media` and `clean-stream` then perform, which is why the purge runs
  before them. Replays find nothing to do.
- `deliver-gaming-intents` follows the purge, so the unlinks it queues go out in the same run.
  It deletes expired gaming sign-ins, gives up the ones whose answer never came
  (two minutes past Gaming's deadline, which queues their undo), then sends at most 25 due
  `gaming_sync_intent` rows over `GAMING_API`, five at a time, ten seconds each. A
  two-minute lease keeps runs apart. A failure waits 1, 2, 4 … 60 minutes and never
  expires. Without the binding nothing is claimed. Each run logs `gaming_intents_delivered`,
  counts only. Both hosted Wrangler configurations (`wrangler.preview.jsonc` and
  `wrangler.production.jsonc`) bind `GAMING_API` to `mytuums-gaming-{preview,production}-api`
  in this exact shape (only `core-jobs` may call `reconcileLinks`):

  ```jsonc
  // wrangler.<env>.jsonc, with <env> = preview or production
  {
    "binding": "GAMING_API",
    "service": "mytuums-gaming-<env>-api",
    "entrypoint": "GamingInternalService",
    "props": { "caller": "core-jobs", "environment": "<env>" },
  }
  ```

- The daily `gaming-links-*` instance runs `reconcileGamingLinks`: up to 50 steps of 1,000 links
  Gaming lists (`list-gaming-links-<n>`), then, only when some of Core's links ended in Gaming, one step
  that counts Core's links for the guard (`count-core-gaming-links`) and one for each 100 it deletes with their
  match cards (`end-gaming-links-<n>`), then one step that queues the unlinks once the whole listing
  passed the bulk guard (`unlink-gaming-orphans`), then up to 200 steps of 25 of Core's links, whose
  settings it sends again five at a time (`check-gaming-settings-<n>`). Step results hold counts,
  the cursor, the orphans and the ended links, which are link IDs; no log does. No database connection is open during
  a Gaming call. A step Gaming does not answer is tried four times; after that, or without the
  binding, the run ends complete and the next day starts over. A database error fails the run like
  any other. Each run logs `gaming_links_reconciled`, counts only. The rules are in
  [packages/api/CONTEXT.md](../../packages/api/CONTEXT.md).
- **Keep the `GAMING_API` calls of one step at 25 or fewer.** Cloudflare throws after
  [32 Worker invocations in one request](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/#limits),
  and `limits.subrequests` does not raise that. Whether consecutive steps and step retries share the 32 is
  undocumented and not verified: check it on preview
  ([how](../../docs/operations.md#gaming-link-check)). If they do, the gaming check needs
  continuation instances, as pruning has, as soon as more than about 25 links exist.
- The daily pruning instance also runs `pruneModerationRecords` in each batch:
  resolved reports and moderation actions older than 12 months after their
  decision, 250 of each per step, never an open case or a ban in force
  (docs/product.md, "Moderation records").
- `pruneExpiredPostMatchCards` runs in each batch too: posted match cards 13 months after the
  match, whatever `CONTENT_ERASURE` says.
- It then runs the permanent erasures (docs/product.md, "Content people deleted"):
  `eraseDeletedContent` and `deleteAbandonedGroups`, at most 1,000 rows of each
  kind per step, and `deleteExpiredSessions`, 5,000 per step. `CONTENT_ERASURE`
  (`on` or `off`; anything else ends the run errored before it deletes anything) skips
  these three and nothing else: see
  [Stopping the permanent erasures](../../docs/operations.md#stopping-the-permanent-erasures).
- Once a batch finds nothing more of all that, it runs `deleteStaleLinkCards`: link cards
  last fetched more than 90 days ago, 1,000 per step. It comes last because a failure ends
  the run, and a cache must never keep what people deleted in the database. No trigger covers
  a deleted card, so the same statement queues its stored image as a `link:` cleanup intent
  for `clean-media`. The next signed-in view of the link fetches the card again. A card a
  moderator purged is never deleted: that row is what stops the URL from unfurling again.
  `CONTENT_ERASURE` does not affect this.
- The `deliver-browser-push` duty sends at most 100 leased browser-push deliveries
  per minute and stops claiming after 90 seconds, so slow providers cannot reach the step's
  three-minute timeout (`deliverPushNotifications`). It runs only when the optional
  `WEB_PUSH_PRIVATE_JWK` secret is set; without it the duty is skipped and the
  other duties are unaffected. Each run logs `push_delivery_summary`: counts, and `timedOut` when the 90 seconds ran out. Endpoints and provider errors never enter logs or
  Workflow results. Key generation and rollout:
  [docs/browser-notifications.md](../../docs/browser-notifications.md#configuration-and-rollout).

## Configuration and checks

Wrangler's environment-specific configurations target isolated resources in the
Ops account. Preview and production minute Cron schedules are enabled and must
remain in their committed configurations so a deployment cannot silently disable
recovery. No migration or deployment command belongs in the build script. The
account ID is a non-secret variable; the Stream token, IGDB client credentials and
shared app/jobs `APPEAL_TOKEN_SECRET` are required secrets, and
`WEB_PUSH_PRIVATE_JWK` is optional. The jobs Worker has no authentication session
secret. Its Email binding restricts the sender to `noreply@mytuums.com`.

Cloudflare ignores `placement` for this Worker. It only places the `fetch()` handler
of a default entrypoint, never `scheduled()`, an RPC method or a named entrypoint, and
this Worker has no `fetch()`
([limits](https://developers.cloudflare.com/workers/configuration/placement/#review-limitations)).
A job can therefore run far from the database, so keep its round trips few. To run Cron
work near the database, `scheduled()` would have to call a placed `fetch()` handler over a
service binding. Keep `GAMING_API` on RPC: placement empties `ctx.props` on a remote
`fetch()`, and `props.caller` is how Gaming knows who calls.

Local tests use no production data, account credentials or remote provider.

- `pnpm --filter @my-tuums/jobs types` regenerates `worker-configuration.d.ts`
  from Wrangler configuration. Runtime types come from the pinned Workers types.
- `pnpm --filter @my-tuums/jobs build` performs a Wrangler deployment dry run.
- `pnpm --filter @my-tuums/jobs test:unit` builds and runs the real local Workflows
  engine in Miniflare/workerd with committed Postgres migrations and a Stream protocol fixture.
  It covers native caption streams, publication, multi-batch pruning, the
  scheduled handler, deadline recovery and absence of HTTP access. It also runs
  a 5,000-game catalog plus upcoming rows with synthetic provider responses,
  native R2 covers, replay protection, cleanup and multi-page bucket operations.
- `pnpm --filter @my-tuums/jobs typecheck` checks both Worker and Node test contexts;
  `lint` checks both source and tests without loosening either environment's types.
- API integration tests cover concurrent publication/cancellation, transactional
  rollback, provider failures, dispatch ambiguity and completion monitoring.

The manual `pnpm games:sync [--remote --environment=preview|production]`
administration command writes the same
Postgres game-sync intent shape as Cron. It takes its timestamp from the database and relies on
scheduled recovery for dispatch. It never invokes IGDB outside this Worker and
its success means queued, not completed. Stable Workflow IDs and the catalog lease
apply to it as they do to Cron. Local administrative requests need recovery connected to
the same local Postgres persistence. A remote request must select preview or
production explicitly; each has its own scheduled recovery.

## Preview

`wrangler.preview.jsonc` declares the isolated preview database, private media
bucket, Stream creator namespace and three Workflow names. Deploy preview jobs
before its app from the same CI-verified commit.
