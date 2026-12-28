import { atom, type PrimitiveAtom } from "jotai";
import { atomFamily } from "jotai-family";
import { atomWithMutation, queryClientAtom } from "jotai-tanstack-query";
import { getListPendingVideosQueryKey } from "@/api/generated/api";
import type { CreatePostBody } from "@/api/generated/model";
import { postListQueryKeyPrefix, threadQueryKeyPrefix } from "@/lib/query-definitions";
import { store } from "@/lib/store";
import { isStillAuthor, viewerIdAtom } from "@/atoms/session";
import { clearPostCardDraft, publishPost } from "@/atoms/post-card-draft";
import { clearVideoDraft } from "@/atoms/video-upload";
import type { ComposerAttachment } from "./composer.js";

/**
 * A half-typed reply, per parent post.
 *
 * Deliberately in-memory, unlike `composerDraftAtom` in `atoms/composer.ts`
 * which persists to `localStorage`. That one is a single draft under a single
 * key, so it can be written unconditionally and read back forever. A *family*
 * of persisted drafts is a different proposition: it would accumulate one
 * storage key per post the viewer ever started replying to, with nothing in
 * the app that could ever evict them — `localStorage` has no TTL and the app
 * has no list of which keys it once wrote. Keeping these in memory bounds
 * them by the session instead.
 */
export const replyDraftAtomFamily = atomFamily<string, PrimitiveAtom<string>>(() => atom(""));

/** Selected reply images are session-local and keyed by their parent post. */
export const replyAttachmentsAtomFamily = atomFamily<string, PrimitiveAtom<ComposerAttachment[]>>(
  () => atom<ComposerAttachment[]>([]),
);

/** One parent's publish in the mutation cache. See `createPostKey`. */
export const createReplyKey = (parentId: string) => ["create-reply", parentId];

/**
 * `POST /api/v1/posts` scoped to one parent. Like `createPostAtom` this has no
 * `scope` and no optimistic patch — there is no existing row to flip, and a
 * synthesised reply would need a server-assigned id and a position in a
 * keyset-ordered list to be spliced correctly.
 *
 * `onSuccess` reaches the store directly rather than closing over a `set`,
 * for the same reason `createPostAtom` does: `atomWithMutation`'s options
 * factory is handed a `Getter` only. As with `createPostAtom`, this is safe
 * only because the app has one store; a component in scope should reset
 * through its provider-bound `set` (see `resetAppealReasonEffect`).
 */
export const createReplyAtomFamily = atomFamily((parentId: string) =>
  atomWithMutation<unknown, CreatePostBody, Error, { authorId: string | undefined }>((get) => {
    const queryClient = get(queryClientAtom);

    return {
      mutationKey: createReplyKey(parentId),
      mutationFn: (body: CreatePostBody) => publishPost(`reply:${parentId}`, body),
      onMutate: () => ({ authorId: get(viewerIdAtom) }),
      onSuccess: async (_post, _body, { authorId }) => {
        if (isStillAuthor(get, authorId)) {
          store.set(replyDraftAtomFamily(parentId), "");
          store.set(replyAttachmentsAtomFamily(parentId), []);
          clearVideoDraft(`reply:${parentId}`);
          clearPostCardDraft(`reply:${parentId}`);
        }

        // Two prefixes, because a reply lands in two different caches:
        //
        // - the post lists hold the reply list under this parent, and the
        //   author's profile feed (which opts into replies).
        // - the thread cache holds the parent's own `replyCount`, and the same
        //   count on every ancestor above it if this reply is itself nested.
        //
        // Invalidate rather than splice, for the same reason as
        // `createPostAtom`: where the new row belongs is server-ordered, and
        // guessing means guessing a cursor position.
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: postListQueryKeyPrefix }),
          queryClient.invalidateQueries({ queryKey: threadQueryKeyPrefix }),
          queryClient.invalidateQueries({ queryKey: getListPendingVideosQueryKey() }),
        ]);
      },
    };
  }),
);

/** Drops every entry these families have created. See `clearPostFeedFamily`. */
export function clearReplyFamilies(): void {
  for (const key of replyDraftAtomFamily.getParams()) replyDraftAtomFamily.remove(key);
  for (const key of replyAttachmentsAtomFamily.getParams()) replyAttachmentsAtomFamily.remove(key);
  for (const key of createReplyAtomFamily.getParams()) createReplyAtomFamily.remove(key);
}
