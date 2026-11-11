# Plan 007: Lock message-draft image edits while a selection is processing

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving to the next step. If anything in the "STOP
> conditions" section occurs, stop and report — do not improvise. When done, update the status row
> for this plan in `plans/README.md` — unless a reviewer dispatched you and told you they maintain
> the index.
>
> **Drift check (run first)**:
> `git diff --stat 0c17edd..HEAD -- apps/web/src/components/message-thread.tsx apps/web/src/components/message-thread.dom.test.tsx apps/web/src/components/composer-form.tsx`
> If any of these changed since this plan was written, compare the "Current state" excerpts
> against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: bug
- **Planned at**: commit `0c17edd`, 2026-11-10

## Why this matters

In the private-message composer, picking images starts an asynchronous loop that reads, validates
and re-encodes each file. The loop starts from a copy of the draft's images taken **before** it
awaits anything and, when it finishes, replaces the draft with that copy plus the new images. The
remove button on each draft image stays enabled during that time. So a person who removes a photo
while another selection is still processing sees the removed photo come back when processing
ends — and if they do not notice, it is sent in the private message. The post composer does not
have this bug because it disables its remove and move buttons while a selection is being
validated, and pins that with a test. This plan applies the same lock to the message composer.

## Current state

- `apps/web/src/components/message-thread.tsx:705-748` — the staging loop in the message
  composer (inside `Composer`, which starts at about line 558). It snapshots, awaits, then writes
  the snapshot back:

```tsx
    const selectionId = imageSelectionRef.current + 1;
    imageSelectionRef.current = selectionId;
    setMediaError(null);
    setValidating(true);
    const next = [...images];
    ...
      try {
        accepted = acceptPostImage(await readFileBytes(file), file.type).ok;
    ...
        processed = await createPostAttachment(file);
    ...
    if (selectionId !== imageSelectionRef.current) return;
    if (nextError) setMediaError(nextError);
    setImages(next);
    setValidating(false);
```

- `apps/web/src/components/message-thread.tsx:810-818` — the draft tray; removal is disabled only
  while sending:

```tsx
{
  images.map((attachment) => (
    <MessageImageDraft
      key={attachment.id}
      attachment={attachment}
      disabled={send.isPending}
      onRemove={() => setImages((current) => current.filter((item) => item.id !== attachment.id))}
    />
  ));
}
```

`MessageImageDraft` (line ~946) renders the remove button with
`aria-label={m.messages_attachment_remove()}` and applies `disabled`.

- The media picker is already disabled while validating (`message-thread.tsx:878-886`:
  `disabled={send.isPending || recording || validating || ...}`), so only removal is unguarded.
- The post composer's equivalent, the pattern to match: `apps/web/src/components/composer-form.tsx:387`
  — `disabled={isPending || attachmentsAreValidating}` on the remove button (and the move buttons at
  `:364` and `:375`), pinned by `apps/web/src/components/composer-form.test.tsx:513-545`
  ("locks attachment edits while a selection is being validated").
- Test seam: `installTestPostAttachment(processor)` in `apps/web/src/lib/media.ts:389` swaps the
  processor the composers call (jsdom has no canvas). A deferred processor —
  `(file: File) => new Promise<File>((resolve) => { release = () => resolve(file); })` — holds the
  composer in its validating state until the test calls `release()`.
- Exemplar render for the message composer: `apps/web/src/components/message-thread.dom.test.tsx`
  renders `<MessageThreadPane conversationId={...} />` with `renderWithProviders(..., { store,
queryClient, signedInAs: { id: VIEWER } })`, seeding the thread through the file's `seedThread`
  helper and `fakeClient.message.thread` (lines ~588–622). A valid PNG for image selections is the
  1×1 `VALID_PNG_BYTES` constant pattern in `composer-form.test.tsx:52-57`.

## Commands you will need

| Purpose        | Command                                                                                  | Expected on success |
| -------------- | ---------------------------------------------------------------------------------------- | ------------------- |
| Install, build | `pnpm install` then `pnpm build`                                                         | exit 0              |
| This test file | `pnpm --filter @my-tuums/web exec vitest run src/components/message-thread.dom.test.tsx` | all pass            |
| Lint / types   | `pnpm lint` then `pnpm typecheck`                                                        | exit 0              |
| Format / gate  | `pnpm format` then `pnpm verify`                                                         | exit 0              |

## Scope

**In scope** (the only files you should modify):

- `apps/web/src/components/message-thread.tsx` (the `disabled` prop in the draft tray only)
- `apps/web/src/components/message-thread.dom.test.tsx`

**Out of scope** (do NOT touch, even though they look related):

- `apps/web/src/components/composer-form.tsx` — already correct.
- The staging loop itself. Extracting the duplicated loop into one shared helper is a worthwhile
  follow-up (see Maintenance notes) but is not part of this fix.
- Voice and video drafts.

## Git workflow

- Branch: `advisor/007-lock-message-image-edits-while-processing`
- Commit style: conventional, e.g. `fix(web): lock message image edits while a selection processes`.
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Write the failing test

Add to `apps/web/src/components/message-thread.dom.test.tsx`
`it("locks draft image removal while a selection is still processing", ...)`:

1. Install an identity processor (`installTestPostAttachment((file: File) => Promise.resolve(file))`),
   render the thread pane as the exemplar does, open the media picker and select one PNG; wait for
   its draft (the remove button named `m.messages_attachment_remove()`) to appear.
2. Install a deferred processor (see Current state) and select a second PNG.
3. While it is held, expect every remove button to be disabled.
4. Call `release()`, then `await waitFor(...)` until the remove buttons are enabled again and two
   drafts are shown.
5. Restore the identity processor in `afterEach` so other tests are unaffected.

Use the same media-picker interaction the file already uses for image sends (find the picker by its
accessible name; the post composer test uses `m.post_add_media()` and `m.post_media_choose()` —
check `ComposerMediaDialog` for the labels the message composer passes).

**Verify**: `pnpm build`, then
`pnpm --filter @my-tuums/web exec vitest run src/components/message-thread.dom.test.tsx` → the new
test FAILS at step 3 (the button is enabled); all existing tests pass.

### Step 2: Apply the lock

In the draft tray, change `disabled={send.isPending}` to `disabled={send.isPending || validating}`.

**Verify**: the command from Step 1 → all tests pass, including the new one.

### Step 3: Full gate

**Verify**: `pnpm format` then `pnpm verify` → exit 0.

## Test plan

- One DOM test pinning that draft images cannot be removed while a selection is processing, and
  can be again once it finishes — the message-composer twin of
  `composer-form.test.tsx:513` ("locks attachment edits while a selection is being validated").

## Done criteria

- [ ] `pnpm --filter @my-tuums/web exec vitest run src/components/message-thread.dom.test.tsx`
      exits 0 with the new test listed
- [ ] `grep -n "disabled={send.isPending || validating}" apps/web/src/components/message-thread.tsx`
      prints one line
- [ ] `pnpm verify` exits 0
- [ ] No files outside the in-scope list are modified (`git status`)
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- A removal path other than the draft tray's button exists for message images (for example a
  keyboard shortcut or the media dialog), which the lock would not cover.
- The deferred processor does not hold the composer in its validating state (the remove button is
  never disabled even after the fix) — the seam may not reach this composer.
- A step's verification fails twice after a reasonable fix attempt.

## Maintenance notes

- Follow-up worth planning separately: the post composer (`composer-form.tsx:223-287`) and this
  composer (`message-thread.tsx:705-748`) carry the same staging loop and two private copies of
  `readFileBytes`; a pure `stageImages(files, existing, limits)` helper beside
  `createPostAttachment` in `apps/web/src/lib/media.ts` would let both share one tested
  implementation.
- Reviewers: removal must stay possible after processing completes and after a failed selection
  (the loop always ends with `setValidating(false)` unless a newer selection superseded it).
