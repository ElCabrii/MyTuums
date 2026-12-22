import { atom } from "jotai";
import { atomWithStorage, RESET } from "jotai/utils";
import { jsonStorage } from "@/lib/json-storage";
import { z } from "zod";
import { atomWithMutation, queryClientAtom } from "jotai-tanstack-query";
import { createPost, getListPendingVideosQueryKey } from "@/api/generated/api";
import type { CreatePostBody } from "@/api/generated/model";
import { postListQueryKeyPrefix } from "@/lib/query-definitions";
import { store } from "@/lib/store";
import { viewerIdAtom } from "@/atoms/session";
import { clearVideoDraft } from "@/atoms/video-upload";

const STORAGE_KEY = "my-tuums.composer-draft";

/**
 * The raw persisted value. Typed `unknown` on purpose, matching
 * `feed-scope.ts`: `localStorage` is user-editable and outlives deploys, so
 * nothing read back out of it is trustworthy — `composerDraftAtom` below is
 * the only sanctioned way in.
 *
 * `getOnInit` is load-bearing for the same reason as `feed-scope.ts`:
 * without it the atom yields the initial value on the first render and the
 * stored draft only afterwards, so a half-typed post would flash empty and
 * then reappear a frame later instead of just being there.
 */
const storedComposerDraftAtom = atomWithStorage<unknown>(STORAGE_KEY, "", jsonStorage(), {
  getOnInit: true,
});

/**
 * A half-typed post, kept across navigation and reload — previously a bare
 * `useState` in `post-composer.tsx`, lost the moment the user navigated away.
 *
 * The draft is stored with its owner's id and reads as empty for anyone else.
 * It survives an expired session, for its owner; a deliberate sign-out erases it
 * (`clearSavedDraft` in `atoms/session-teardown.ts`). A value without an owner
 * (saved before 0.10.7, or edited by hand) could be anyone's, so it reads as
 * empty too.
 *
 * shortcut: one slot per browser, so another account's draft replaces it; key
 * the slot by owner if shared devices need both.
 */
export const composerDraftAtom = atom(
  (get): string => {
    const draft = storedDraftSchema.safeParse(get(storedComposerDraftAtom));
    return draft.success && draft.data.ownerId === get(viewerIdAtom) ? draft.data.text : "";
  },
  (get, set, text: string) => {
    const ownerId = get(viewerIdAtom);
    if (ownerId && text) set(storedComposerDraftAtom, { ownerId, text });
    else set(eraseDraftAtom, ownerId);
  },
);

const storedDraftSchema = z.object({ ownerId: z.string(), text: z.string() });

/** Erases the stored draft unless it is someone else's. */
const eraseDraftAtom = atom(null, (get, set, ownerId: string | undefined) => {
  const draft = storedDraftSchema.safeParse(get(storedComposerDraftAtom));
  if (draft.success && draft.data.ownerId !== ownerId) return;
  set(storedComposerDraftAtom, RESET);
});

export function clearComposerDraft(ownerId: string | undefined): void {
  store.set(eraseDraftAtom, ownerId);
}

/** Selected post images stay in memory until the mutation succeeds or the user removes them. */
export type ComposerAttachment = { id: string; file: File };
export const composerAttachmentsAtom = atom<ComposerAttachment[]>([]);

export function clearComposerAttachments(): void {
  store.set(composerAttachmentsAtom, []);
}

/**
 * The composer's followers-only override (issue #328): null means "follow the
 * account default", set means this post only. In-memory like the attachments
 * — one composer, bounded lifetime — and cleared on publish alongside the
 * draft, so flipping it affects only the post it was flipped for.
 */
export const composerPrivacyAtom = atom<boolean | null>(null);

export function clearComposerPrivacy(): void {
  store.set(composerPrivacyAtom, null);
}

/**
 * Names the publish in the mutation cache. The composer reads "still
 * publishing" and "it failed" from there (`usePublishState`) because a mutation
 * atom forgets its request when its component unmounts: leaving and returning
 * re-enabled the button, and a second press published the post twice.
 */
export const createPostKey = ["create-post"];

/**
 * `POST /api/v1/posts` as a mutation atom. Unlike like/follow this has no `scope`,
 * no optimistic update, and no rollback.
 *
 * `onSuccess` can't reach `set` — `atomWithMutation`'s `getOptions` is only
 * handed a `Getter` — so the draft reset goes through the module-scope
 * `store` the same way `main.tsx` does. That is safe only because the app has
 * one store; a component in scope should reset through its provider-bound
 * `set` instead (see `resetAppealReasonEffect` in `atoms/moderation.ts`).
 */
export const createPostAtom = atomWithMutation<
  unknown,
  CreatePostBody,
  Error,
  { authorId: string | undefined }
>((get) => {
  const queryClient = get(queryClientAtom);
  return {
    mutationKey: createPostKey,
    mutationFn: (body: CreatePostBody) => createPost(body),
    onMutate: () => ({ authorId: get(viewerIdAtom) }),
    onSuccess: async (_post, _body, { authorId }) => {
      // The author may have left meanwhile: what is in the composer now is
      // then the next account's. With nobody signed in it is still the author's.
      clearComposerDraft(authorId);
      const viewerId = get(viewerIdAtom);
      if (!viewerId || viewerId === authorId) {
        clearComposerAttachments();
        clearVideoDraft("post");
        clearComposerPrivacy();
      }
      // A new post belongs at the top of every feed it qualifies for, and
      // its position depends on server ordering — refetch rather than
      // guess where to splice it in.
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: postListQueryKeyPrefix }),
        queryClient.invalidateQueries({ queryKey: getListPendingVideosQueryKey() }),
      ]);
    },
  };
});
