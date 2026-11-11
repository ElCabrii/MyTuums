# Plan 002: Pin the daily media inventory's reference query against committed content

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving to the next step. If anything in the "STOP
> conditions" section occurs, stop and report — do not improvise. When done, update the status row
> for this plan in `plans/README.md` — unless a reviewer dispatched you and told you they maintain
> the index.
>
> **Drift check (run first)**:
> `git diff --stat 0c17edd..HEAD -- packages/api/src/media-intents.ts packages/api/src/reconcile-media.ts packages/api/src/media-intents.int.test.ts packages/api/src/testing/harness.ts`
> If any of these changed since this plan was written, compare the "Current state" excerpts
> against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: tests
- **Planned at**: commit `0c17edd`, 2026-11-10

## Why this matters

Every day at 03:00 UTC the jobs Worker lists six R2 prefixes and deletes every object that one
raw-SQL query does not return as referenced. There is no undo and no plausibility bound. The query
is SQL text, so the type checker does not see it, and today no test runs it against **committed**
profile images, post attachments, message images or voice notes, or link-card images: the
integration tests that execute it only cover pending uploads, upload intents and game covers.
Dropping one `union all` arm, adding a media-bearing column without extending the query, or
changing how one table stores its path would delete every live object under that prefix the next
night — with all suites green. This plan adds one integration test that commits real content in
each of those tables, adds one orphan per prefix, runs the real sweep against the real local D1
query, and asserts that exactly the orphans are gone. Test-only; no production code changes.

## Current state

- `packages/api/src/reconcile-media.ts` — the sweep. It lists the prefixes, then reads references
  once, then deletes the rest (lines 23 and 63–70):

```ts
const PREFIXES = ["avatars/", "banners/", "posts/", "messages/", "link-cards/", "games/"] as const;
...
  for (const prefix of PREFIXES) {
    const keys = listedByPrefix.get(prefix)!;
    const orphans = keys.filter((key) => !referenced.has(key));
    if (orphans.length > 0) {
      const removed = await storage.removeMany(orphans);
```

A reference whose path does not parse through `objectKeyFromMediaPath` (it must start with
`/media/`) is silently dropped (lines 57–58), which makes its object an orphan.

- `packages/api/src/media-intents.ts:28-45` — the single reference snapshot:

```ts
export function readMediaReferences(db: Database) {
  // Nest the single-path tables to stay within D1's compound-SELECT term limit.
  return db.all<{ mediaPath: string | null }>(sql`
    select profile.value as mediaPath from user,
      json_each(json_array(image, image_original, banner_image, banner_image_original)) as profile
    union all select media_path from (
      select media_path from post_attachment
      union all select media_path from message_attachment
      union all select image_media_path from link_card
      union all select cover_media_path from game
    )
    union all select '/media/' || pending.value
      from post_media_upload, json_each(post_media_upload.keys) as pending
    union all select pending.value
      from media_intent, json_each(media_intent.paths) as pending
      where media_intent.kind = 'upload'
  `);
}
```

- `apps/jobs/src/index.ts:325-328` files the `inventory-<timestamp>` job daily at 03:00 UTC, and
  `:197-203` runs `reconcileMedia({ storage: createR2Storage(this.env.MEDIA), readReferences: () => readMediaReferences(db) })`.
- Existing executions of the real query, none of which commits the content this plan covers:
  `packages/api/src/posts.int.test.ts:413-418` (pending post upload),
  `packages/api/src/media-intents.int.test.ts:36-48` (profile upload intent before the row
  commits), `packages/api/src/game-catalog.int.test.ts:165` (game covers and intents).
  `packages/api/src/reconcile-media.test.ts` is a unit test with injected fake references; it never
  runs the SQL.
- The file this plan extends, `packages/api/src/media-intents.int.test.ts`, already has the setup
  to reuse (lines 1–36): `beforeEach(truncateAll)`, `afterAll(closeDb)`, `db` from
  `"./testing/runtime.js"`, `createTestUser`, `contextFor`, `testStorage`, `testStorageObjects` from
  `"./testing/harness.js"`, `replaceProfileMedia` and a 2×2 PNG `png` plus an avatar `ReplaceInput`
  named `image`, `readMediaReferences`, `reconcileMedia`, and the `post`, `postAttachment`,
  `linkCard`, `user` tables. `testStorage` is an in-memory bucket whose `listByPrefix` and
  `removeMany` behave like R2's for this purpose; `testStorageObjects` is its backing `Map`, cleared
  before every test (`packages/api/src/testing/harness.ts:207-210`).
- Exemplar for sending message media through the real procedure:
  `packages/api/src/messages.int.test.ts:1073-1083` (image) and `:1217-1229` (voice):

```ts
await call(appRouter.user.follow, { userId: sender.id }, { context: contextFor(recipient) });
const sent = await call(
  appRouter.message.send,
  { recipientId: recipient.id, body: "two photos", images: [pngFile(), pngFile("b.png")] },
  { context: contextFor(sender) },
);
```

with `pngFile = (name = "photo.png") => new File([MESSAGE_PNG], name, { type: "image/png" })` and
`voiceFile = () => new File([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02, 0x03, 0x04])], "note.webm", { type: "audio/webm" })`,
`voice: voiceFile(), voiceDurationMs: 4200`. `call` is imported from `@orpc/server` and
`appRouter` from `"./router.js"` in that file.

- Table shapes for direct inserts: `postAttachment` needs `postId`, `position`, `mediaPath`,
  `contentType`, `byteSize`, `width`, `height` (`packages/db/src/schema/app.ts:420-436`);
  `linkCard` needs `url` and optionally `domain`, `title`, `imageMediaPath`
  (`packages/db/src/schema/app.ts:1382-1402`). `seedPosts(authorId, 1)` in the harness creates a
  post row. No database trigger runs on inserts into these tables.

Testing rules that apply (`TESTING_STRATEGY.md`): integration tests are `*.int.test.ts` in
`packages/api`; object storage is deliberately faked with `testStorage`; name the invariant in the
test title; no new fixture or factory.

## Commands you will need

| Purpose        | Command                                                                                           | Expected on success |
| -------------- | ------------------------------------------------------------------------------------------------- | ------------------- |
| Install        | `pnpm install`                                                                                    | exit 0              |
| Test database  | `pnpm db:test:setup`                                                                              | exit 0              |
| This test file | `pnpm --filter @my-tuums/api exec vitest run --project integration src/media-intents.int.test.ts` | all pass            |
| Lint / types   | `pnpm lint` then `pnpm typecheck`                                                                 | exit 0              |
| Format         | `pnpm format` then `pnpm format:check`                                                            | exit 0              |
| Full gate      | `pnpm verify`                                                                                     | exit 0              |

## Scope

**In scope** (the only file you should modify):

- `packages/api/src/media-intents.int.test.ts`

**Out of scope** (do NOT touch, even though they look related):

- `packages/api/src/media-intents.ts` and `packages/api/src/reconcile-media.ts` — this plan pins
  their current behaviour; Step 3 edits `media-intents.ts` only temporarily and reverts it.
- Adding a plausibility bound (for example "refuse to delete more than N% of a prefix") — an
  operations decision for the owner, not part of this plan.
- `apps/jobs` — the schedule is not under test here.

## Git workflow

- Branch: `advisor/002-pin-media-inventory-references`
- One commit, conventional style, e.g. `test(api): pin the media inventory against committed content`.
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Add the test

Add to `packages/api/src/media-intents.int.test.ts` (imports: `call` from `@orpc/server`,
`appRouter` from `"./router.js"`, `seedPosts` from `"./testing/harness.js"`; reuse `png` and `image`):

```ts
it("the daily inventory keeps every committed media object and deletes only orphans", async () => {
  // 1. Profile media: avatar and banner, each a display object plus an original.
  const owner = await createTestUser();
  await replaceProfileMedia(db, testStorage, owner.id, image);
  await replaceProfileMedia(db, testStorage, owner.id, { ...image, kind: "banner" });

  // 2. A committed post attachment.
  const [seeded] = await seedPosts(owner.id, 1);
  const postKey = `posts/${seeded.id}/${crypto.randomUUID()}.png`;
  await testStorage.put(postKey, png, "image/png");
  await db.insert(postAttachment).values({
    postId: seeded.id,
    position: 0,
    mediaPath: `/media/${postKey}`,
    contentType: "image/png",
    byteSize: png.byteLength,
    width: 2,
    height: 2,
  });

  // 3. A message image and a voice note, through the real procedure.
  const recipient = await createTestUser();
  await call(appRouter.user.follow, { userId: owner.id }, { context: contextFor(recipient) });
  await call(
    appRouter.message.send,
    {
      recipientId: recipient.id,
      body: "photo",
      images: [new File([png], "a.png", { type: "image/png" })],
    },
    { context: contextFor(owner) },
  );
  await call(
    appRouter.message.send,
    {
      recipientId: recipient.id,
      body: "listen",
      voice: new File(
        [new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02, 0x03, 0x04])],
        "note.webm",
        { type: "audio/webm" },
      ),
      voiceDurationMs: 4200,
    },
    { context: contextFor(owner) },
  );

  // 4. A committed link-card image.
  const cardKey = `link-cards/${crypto.randomUUID()}.png`;
  await testStorage.put(cardKey, png, "image/png");
  await db.insert(linkCard).values({
    url: "https://example.test/article",
    domain: "example.test",
    title: "Article",
    imageMediaPath: `/media/${cardKey}`,
  });

  const live = new Set(testStorageObjects.keys());
  // One orphan per prefix the inventory sweeps (games/ is pinned by game-catalog.int.test.ts).
  const orphans = [
    `avatars/${crypto.randomUUID()}.png`,
    `banners/${crypto.randomUUID()}.png`,
    `posts/${crypto.randomUUID()}/${crypto.randomUUID()}.png`,
    `messages/${crypto.randomUUID()}/${crypto.randomUUID()}.png`,
    `link-cards/${crypto.randomUUID()}.png`,
  ];
  for (const key of orphans) await testStorage.put(key, png, "image/png");

  const result = await reconcileMedia({
    storage: testStorage,
    readReferences: () => readMediaReferences(db),
  });

  expect(result.deleted).toBe(orphans.length);
  expect(new Set(testStorageObjects.keys())).toEqual(live);
  // Every media-bearing table contributed at least one live object.
  for (const prefix of ["avatars/", "banners/", "posts/", "messages/", "link-cards/"]) {
    expect(
      [...live].some((key) => key.startsWith(prefix)),
      prefix,
    ).toBe(true);
  }
});
```

Adjust only what the type checker requires (for example the exact `ReplaceInput` kind value if it
is not `"banner"` — read `ImageKind` in `packages/api/src/image.ts`); keep the assertions.

**Verify**: `pnpm db:test:setup` → exit 0; then
`pnpm --filter @my-tuums/api exec vitest run --project integration src/media-intents.int.test.ts`
→ all pass, including the new test.

### Step 2: Prove the test bites (temporary change, then revert)

Temporarily delete the line `union all select media_path from message_attachment` from
`readMediaReferences` in `packages/api/src/media-intents.ts`, run the test file again, and confirm
the new test fails (message objects are deleted). Then restore the line exactly.

**Verify**: with the line removed, the command from Step 1 → the new test FAILS; after restoring,
`git diff --stat -- packages/api/src/media-intents.ts` → prints nothing, and the command from
Step 1 → all pass.

### Step 3: Full gate

**Verify**: `pnpm format` then `pnpm verify` → exit 0.

## Test plan

- One new integration test in `packages/api/src/media-intents.int.test.ts` covering the user
  profile arm (four columns), `post_attachment`, `message_attachment` (image and voice) and
  `link_card`, plus one orphan per swept prefix.
- Pattern: the existing tests in the same file and `messages.int.test.ts:1073`.
- Step 2 is the mutation check that proves the test fails when an arm is dropped.

## Done criteria

- [ ] `pnpm --filter @my-tuums/api exec vitest run --project integration src/media-intents.int.test.ts`
      exits 0 and lists the new test title
- [ ] Step 2's temporary removal made the new test fail (state it in your report)
- [ ] `git diff --stat 0c17edd -- packages/api/src/media-intents.ts packages/api/src/reconcile-media.ts`
      prints nothing
- [ ] `pnpm verify` exits 0
- [ ] No files outside the in-scope list are modified (`git status`)
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- The new test fails in Step 1 for a reason other than a setup typo — for example a committed
  object is deleted. That would be a **live production bug** in the inventory (objects deleted
  nightly); report the failing prefix immediately instead of adjusting the test.
- Sending message media fails because of a gate the excerpt did not show (for example a required
  relationship other than the follow); report the error instead of rewriting the setup.
- Any production file would have to change to make the test pass.

## Maintenance notes

- Any future media-bearing table or column must be added to `readMediaReferences` **and** get one
  committed object in this test; reviewers should ask for both in the same PR.
- The test title names the invariant so a failing run explains itself in CI.
- Deferred: a plausibility bound on deletions per prefix. If the owner wants one, it is a separate
  plan touching `reconcile-media.ts`.
