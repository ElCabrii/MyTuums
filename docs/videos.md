# Videos

How video upload, processing, playback and cleanup run in production and
preview. Stream stores and encodes video; Cloudflare Workflows coordinate
processing. Owners: [apps/jobs/CONTEXT.md](../apps/jobs/CONTEXT.md) for the
Workflows and Cron, [packages/api/CONTEXT.md](../packages/api/CONTEXT.md) for the
adapter and lifecycle rules, and
[architecture.md](architecture.md#video-lifecycle-and-playback) for the flow.

## Runtime

The jobs Worker handles video processing, game sync and maintenance. It has no
HTTP handler; workers.dev and preview URLs are disabled in its configuration.
Each hosted environment has an isolated EU PlanetScale Postgres branch, private EU R2 bucket,
Stream creator namespace and required secret bindings. The minute Cron trigger is
in committed configuration for both environments; keep it there.

Each submitted video commits a stable Workflow intent with its private pending
post. A Workflow polls Stream and publishes only while the database still permits it.
Selection and upload completion are not author consent to publish. Processing
expires after thirty minutes; abandoned uploads expire after twenty-four hours.
An account holds at most three videos that are not posted (`uploading` or
`uploaded`, and not expired). Starting another one discards the account's oldest
finished-but-unposted one (the usual cancel, with its Stream cleanup record), so a
draft lost to a reload never locks anyone out and stored video stays bounded;
three uploads still in progress refuse a fourth. The insert in `begin`
(`POST /api/v1/videos`) enforces it under the author row lock. A submitted video
(`queued` onward) no longer counts. A failed Stream request is cancelled at once, so it frees its place while
its cleanup record stays. Minute maintenance enforces deadlines even
when the original Workflow never ran.

Monitoring removes completed intents, restarts errored instances under the same
ID and retries unconfirmed creation/status without inventing a replacement ID.
An errored minute-recovery intent (`recover-*`) is retired after three restarts,
because Cron files a fresh one every minute (`packages/api/src/jobs.ts`). Paused
and terminated instances remain under operator control. A video still has its
database processing deadline while paused. Inspect identifiers, statuses and
counts; do not log captions, drafts or raw SQL/provider errors.

## Storage, playback and cleanup

Stream owns encoded video and source retention. The schema keeps no FFmpeg-style
codec, frame-rate, rendition, probe or source-deletion guarantees; the composer's
local preflight and Stream's own limits are what bound an upload.

Playback requires current application authorization before a signed Stream
capability is issued; preview also requires Access before token issuance. A
holder can use an issued playback capability directly until its one-hour expiry.

Postgres records durable Stream cleanup obligations before owning rows disappear.
Retries survive post/account deletion, cancellation and ambiguous provider calls.
R2 stores images and covers privately. Minute maintenance drains cleanup intents;
a daily inventory lists objects before reading a consistent Postgres reference snapshot.
Keep the database, R2 bucket and Stream namespace isolated by environment. Do not
clear debt by deleting lifecycle or outbox rows. After a database restore, pause cleanup
until the restored database and provider inventories are reconciled. The daily
inventory also checks itself: if at least 20 listed objects have no reference and
that is more than half of all listed objects, it deletes nothing, logs
`media_reconcile_refused` with the two counts and the Workflow run errors. The job
monitor then restarts the errored inventory with backoff (capped at one hour; only
`recover-*` runs are retired), so it keeps listing the bucket and logging the
refusal until the database is right or an operator who has checked it runs
`reconcile:media --force`; the scheduled run has no override. The guard stops a
wipe (more than half, at least 20), not a partial loss: after a restore, pausing
cleanup first remains the real protection.

## Migrations

Use committed migrations in `packages/db/drizzle-pg`. Builds and Worker startup
must not apply migrations; the deployment command applies the selected
environment's migrations before replacing its Workers
([operations](operations.md#migrations)).

## Local development and verification

With `pnpm dev` running, `pnpm jobs:dev` requests a maintenance Workflow through
the separate loopback development entrypoint. It shares that app's isolated
persistent local Postgres data, R2
and captured mail, with no hosted credentials. Use the compiled runtime suite
for a self-contained synthetic experiment:

```bash
pnpm --filter @my-tuums/jobs test:unit
pnpm --filter @my-tuums/jobs typecheck
pnpm --filter @my-tuums/jobs lint
```

The test script first builds through Wrangler, then runs the real local
Workflows/Postgres/R2 engine with synthetic Stream and catalog responses. It covers
video publication/captions, replay, cancellation/deadlines, cleanup, multi-batch
pruning, a 5,000-game catalog and absence of HTTP access. A separate
`pnpm --filter @my-tuums/jobs build` performs a deployment dry run only: it
creates no resources, applies no migrations and deploys nothing. API
lifecycle tests stay in `packages/api`. Local fixture responses do not prove
hosted Stream behavior; that needs a deployed check.

The earlier FFmpeg-based video worker is preserved at
[commit 9365342](https://github.com/ElCabrii/MyTuums/tree/936534256487531ac426cae222399904dd59e0a9/apps/video-worker).
