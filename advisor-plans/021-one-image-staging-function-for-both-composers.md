# Plan 021: The post composer and the message composer stage picked images through one function

> **Executor instructions**: Follow the steps in order and run every
> verification. This is a no-behaviour-change refactor: the existing tests of
> both composers are the proof and must pass unedited. If a STOP condition
> occurs, stop and report.
>
> **Depends on plan 011** (same file, `message-thread.tsx`). Work on top of its branch.
>
> **Drift check (run first)**: `git diff --stat 132fd0b..HEAD -- apps/web/src/components/composer-form.tsx apps/web/src/components/message-thread.tsx apps/web/src/lib/media.ts`
> Plan 011's change to the mark-read effect near the top of
> `message-thread.tsx` is expected; the composer part must match the excerpts.

## Status

- **Priority**: P3 · **Effort**: M · **Risk**: MED (upload gating in two composers) · **Depends on**: 011 · **Category**: tech-debt
- **Planned at**: commit `132fd0b`, 2026-12-20

## Why this matters

Picking images for a post and for a private message runs the same pipeline:
check each file's size, stop at the count limit, verify the bytes are a real
image, re-encode it (which strips location metadata), and keep the batch under
a total size. That loop is written twice, about 45 lines each, with only the
three limits differing, and a byte-reading helper is written twice as well
(a third variant lives in `apps/web/src/lib/media.ts`). A change to what images are
accepted, or a fix to the metadata-stripping step, has to be made in two
places, and the post copy carries the explanatory comments while the message
copy has none.

## Current state

- `apps/web/src/components/composer-form.tsx`
  - `readFileBytes` (lines 62-73): `FileReader` → `Uint8Array`.
  - `handleAttachmentSelection` (lines 200-287): a video branch, then the image
    loop using `POST_ATTACHMENT_MAX_BYTES`, `POST_ATTACHMENT_MAX_COUNT`,
    `POST_ATTACHMENT_MAX_TOTAL_BYTES`, `acceptPostImage`, `createPostAttachment`,
    messages `m.post_image_invalid()` and `m.post_image_limit()`, building
    `next` from `attachments` and reporting `nextError`. It ends:
    ```ts
    if (selectionId !== attachmentSelectionRef.current) return;
    if (nextError) setAttachmentError(nextError);
    if (next.length !== attachments.length) onAttachmentsChange(next);
    setAttachmentsAreValidating(false);
    ```
- `apps/web/src/components/message-thread.tsx`
  - `readFileBytes` (around line 551 at the planned commit): identical.
  - `handleMediaSelection` (around lines 696-761): the same video branch shape
    (with `preflightVideo` hard-coded and an extra `videoDraft` check), then the
    same image loop with `MESSAGE_IMAGE_MAX_BYTES`, `MESSAGE_IMAGE_MAX_COUNT`,
    `MESSAGE_IMAGE_MAX_TOTAL_BYTES`, ending:
    ```ts
    if (selectionId !== imageSelectionRef.current) return;
    if (nextError) setMediaError(nextError);
    setImages(next);
    setValidating(false);
    ```
- The loop body is the same in both, statement for statement: per-file size
  check (`nextError ??= invalid; continue`), count check (`nextError = limit; break`),
  `acceptPostImage(await readFileBytes(file), file.type)` in a try (failure =
  invalid), `createPostAttachment(file)` in a try (failure = invalid), total
  check against the processed size (`limit; break`), push
  `{ id: crypto.randomUUID(), file: processed }`.
- `apps/web/src/lib/media.ts` owns `createPostAttachment` and has its own
  `FileReader` wrapper around line 139 (read it: it may return a different
  type, e.g. a data URL or an `HTMLImageElement` source).
- Tests that pin today's behaviour: `apps/web/src/components/composer-form.test.tsx`,
  `post-composer.test.tsx`, `message-thread.dom.test.tsx`, `apps/web/src/lib/media.dom.test.ts`.
- Conventions: strict TypeScript; no new dependency; lib modules are plain
  functions with a doc comment each; never hand-format.

## Scope

**In scope**: `apps/web/src/components/composer-form.tsx`,
`apps/web/src/components/message-thread.tsx` (composer part only),
`apps/web/src/lib/media.ts` (or one new apps/web/src/lib/image-staging.ts if
`media.ts` would otherwise import UI messages), one small test file for the
extracted function.

**Out of scope**: the video branches (they differ in real ways: leave both);
voice drafts; the upload/submit code; the limits' values; the mark-read effect
at the top of `message-thread.tsx`; `components/ui`; any visual change.

## Steps

1. Run the four test files listed above and record the pass counts.
2. Extract one async function (name it for what it does, e.g. `stageImages`)
   taking the picked files, the already staged attachments and the three limits,
   and returning `{ next, error }` where `error` is `"invalid" | "limit" | null`
   (the callers map it to the two existing messages, so the lib stays free of
   UI copy). Move the explanatory comments from the post composer into it,
   once. It must preserve exactly: the order of checks, `??=` versus `=` for
   the error (the first "invalid" is kept, a "limit" overrides and stops), and
   that staging continues after an invalid file.
3. Move `readFileBytes` next to it (one copy). If the wrapper already in
   `apps/web/src/lib/media.ts` can serve the same purpose without changing behaviour, use
   it; if it returns something else, leave it and say so.
4. Replace both loops with a call. Keep each caller's own state handling as it
   is today (the selection-id guard, which setter runs, `if (next.length !== attachments.length)`
   in the post composer versus the unconditional `setImages(next)` in the
   message composer): those differences are behaviour, not duplication.
   **Verify**: the four test files pass with the same counts, unedited.
5. Add a small test file for the extracted function covering what no component
   test states directly: an invalid file between two valid ones (both valid
   staged, error "invalid"); the count limit (stops, error "limit", earlier
   files kept); the total-size limit measured on the processed file; a
   processing failure treated as invalid. Follow `media.dom.test.ts` for how
   image bytes and `createPostAttachment` are faked today; do not add new
   test utilities.
6. `pnpm format`, then the repo gate your operator specified.

## Done criteria

- [ ] `grep -c "function readFileBytes" apps/web/src/components/*.tsx` → 0 in both composers
- [ ] `grep -c "acceptPostImage(" apps/web/src/components/composer-form.tsx apps/web/src/components/message-thread.tsx` → 0 each
- [ ] the four existing test files pass unedited with the recorded counts; the new test file passes
- [ ] web lint, typecheck and build pass
- [ ] the two components together are at least 70 lines shorter

## STOP conditions

- An existing composer test fails and the cause is a behaviour difference
  between the two loops that this plan did not list: report the difference
  instead of choosing one.
- The extraction needs a UI message or React state inside the lib function.

## Maintenance notes

- Reviewer: diff the extracted loop against BOTH originals line by line.
- Browser check before merge: attach images to a post and to a message, at
  the count limit and with one non-image file renamed to `.png`.
