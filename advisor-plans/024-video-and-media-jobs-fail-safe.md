# Plan 024: A short outage no longer fails a video for good, the upload cap bounds stored video, and media cleanup refuses to delete everything

> **Executor instructions**: Three independent fixes, one commit each,
> test-first. Confirm each from the code before fixing. If a STOP condition
> occurs for an item, skip that item and report; the others still go ahead.

## Status

- **Priority**: P1 · **Effort**: S each · **Risk**: LOW–MED · **Depends on**: none · **Category**: bug
- **Planned at**: the release branch with plans 006–021 merged, 2026-12-20 (second audit pass)

## Item A: a 35-second outage permanently fails a video and erases the draft

`apps/jobs/src/index.ts`, the video Workflow's `run` (about lines 120-176):

```ts
    try {
      for (let poll = 0; poll < 90; poll += 1) {
        const result = await step.do(
          `process-${poll}`,
          { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "2 minutes" },
          async () => { … advanceStreamVideo(…) … },
        );
        if (result === "done") return { videoId: id };
        await step.sleep(`wait-${poll}`, "20 seconds");
      }
    } catch {
      // Retry exhaustion also needs the atomic failure/notice/cleanup transition.
    }
    await step.do("fail-unfinished-video", async () => {
      … await withDb(this.env, (db) => failStreamVideo(db, id)); …
    });
```

One poll step whose three retries all fail (5 s, 10 s, 20 s: about 35 seconds
of Stream or database trouble) throws out of the loop, and the video is then
failed at once: `failStreamVideo(db, id)` without its third argument ignores
the deadline (`packages/api/src/stream-processing.ts`, parameter `onlyExpired`),
deletes the pending post text and sends a "video failed" notice. The intended
budget is 90 polls over 30 minutes (`docs/videos.md`: "Processing expires after
thirty minutes").

**Fix**: catch a failed poll step INSIDE the loop, sleep and continue with the
next poll, so one bad poll costs 20 seconds, not the video. After the loop
ends (or on an error that is not a poll failure), fail the video as today.
Keep step names unique and deterministic (Workflow steps are replayed by
name). Do not change `advanceStreamVideo` or `failStreamVideo`.

**Test**: `apps/jobs/tests/workflows.test.ts` drives Workflows against a real
local Postgres with a synthetic Stream; add a case where the Stream status call
fails for more than one whole poll (all retries) and then recovers: the video
must end `ready`/published, not `failed`, and no failure notice exists. Follow
the file's existing video cases for setup. If the test harness cannot make one
poll's retries fail (inspect how it fakes Stream), say so and test the loop's
decision at the lowest level that can.

## Item B: the three-upload cap does not bound stored video

`packages/api/src/video-uploads.ts`, in `begin` (about lines 88-95):

```ts
const counted = await tx.execute<{ n: number }>(sql`
            select count(*)::int as n from video
            where author_id = ${authorId} and state = 'uploading'
              and expires_at > ${timestamp}`);
if ((counted.rows[0]?.n ?? 0) >= VIDEO_MAX_UNFINISHED_UPLOADS) return null;
```

`finish` moves a row to `uploaded`, which frees the place, and an `uploaded`
video that is never posted lives 24 hours. So an account can loop
begin → upload → finish without limit, leaving a 100 MB Stream asset per cycle
for a day. `docs/videos.md` words the cap as "three unfinished uploads
(`uploading` and not expired)".

**Fix**: count videos that are not yet attached to a submitted post or message:
`state in ('uploading', 'uploaded')` and not expired. Read the video state
machine first (`packages/db/src/schema/app.ts` `video` table and its state
check constraint; `docs/videos.md`) and name exactly which states mean "the
person still holds this as a draft"; a video already submitted (processing,
ready, failed) must not count. Update the sentence in `docs/videos.md`.

**Test** (`packages/api/src/videos.int.test.ts` or the file that already tests
the cap): three finished-but-unposted uploads refuse a fourth `begin` with the
existing `VIDEO_UPLOAD_LIMIT` error; posting or cancelling one frees a place.
Check existing tests that rely on finishing to free a place (for example a
composer flow that uploads several in sequence) and report any that needed
changing: that would be a behaviour the product relies on (STOP for item B).

This changes a documented limit: the PR must say so under "Needs the owner's
approval".

## Item C: the daily media cleanup deletes every object when the database looks empty

`packages/api/src/reconcile-media.ts` (about lines 43-72): it lists every
object under the media prefixes, reads the set of referenced paths from the
database, and deletes every listed object that is not referenced. Nothing
checks that the reference set is plausible. A database that is correctly
labelled for the environment but empty or far behind (a restore from an old
backup, a partial restore) makes the 03:00 inventory Workflow delete every
avatar, post image, message image and game cover. `docs/videos.md` says to
pause cleanup after a restore; nothing enforces it.

**Fix**: before deleting, compare counts across all prefixes: if objects are
listed and the number to delete is more than half of them (and more than a
small absolute floor, so a tiny bucket in tests and local development is not
blocked: choose the floor from the existing tests' sizes and name it as a
constant with a comment), delete nothing, log one content-free event with the
counts (`{ event: "media_reconcile_refused", listed, orphaned }`), and report
the refusal to the caller so the Workflow run is marked failed (read how the
inventory duty and the `reconcile:media` CLI consume the result; the CLI should
print the refusal and exit non-zero). Add an explicit override for an operator
who has checked: a `--force` flag on the CLI only, never on the scheduled run.

**Test** (`packages/api/src/tools.int.test.ts` or wherever `reconcileMedia` is
tested today): many objects, empty reference set → nothing deleted, refusal
reported; a normal run with a few orphans still deletes them; the override
deletes.

## Scope

**In scope**: the files named per item, their tests, `docs/videos.md`,
`docs/operations.md` (the maintenance section, for item C's override),
`apps/jobs/CONTEXT.md` if it describes these duties.

**Out of scope**: `advanceStreamVideo`, `failStreamVideo`, the Stream client;
the purge duty in the same Workflow file (another open change edits it);
`packages/api/src/account-deletion.ts`, `moderation-email.ts`; the upload
size limits; R2 lifecycle rules.

## Done criteria

- [ ] three commits, each with a test that failed before and passes after
- [ ] `pnpm --filter @my-tuums/jobs test:unit` (with the test database URL) and the affected API integration files pass
- [ ] `docs/videos.md` states the new cap and the cleanup refusal
- [ ] the PR body has "Needs the owner's approval" for item B and for item C's threshold

## STOP conditions

- Item A: the Workflow runtime does not allow continuing after a step threw
  (then report how retries could be raised instead).
- Item B: an existing product flow needs more than three finished-unposted videos.
- Item C: a legitimate scheduled run routinely deletes more than half of all
  objects (check the tests and the docs for such a case).
