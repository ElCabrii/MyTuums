import { useMutationState } from "@tanstack/react-query";
import type { CreatePostBody } from "@/api/generated/model";
import type { ComposerAttachment } from "@/atoms/composer";

/**
 * A composer's publish as the mutation cache knows it. The cache outlives the
 * composer; its mutation atom does not, so after leaving and returning only
 * the cache still knows that a post is on its way, or that it failed.
 *
 * `isDraft` says whether the composer still holds what failed. If it does not,
 * the error is about something else and stays hidden.
 */
export function usePublishState(
  mutationKey: readonly string[],
  isDraft: (body: CreatePostBody) => boolean,
) {
  const publishes = useMutationState({
    filters: { mutationKey },
    select: ({ state }) => ({
      status: state.status,
      error: state.error,
      // SAFETY: only `createPost` mutations carry the composers' keys.
      body: state.variables as CreatePostBody,
    }),
  });
  const latest = publishes.at(-1);

  return {
    isPending: publishes.some(({ status }) => status === "pending"),
    error: latest && isDraft(latest.body) ? latest.error : null,
  };
}

/** Whether a composer's text, images and video are the ones `body` tried to publish. */
export function draftIsBody(
  draft: {
    content: string;
    attachments: ComposerAttachment[];
    video: { videoId: string | null } | null;
  },
  body: CreatePostBody,
): boolean {
  const content = draft.content.trim();
  const isEmpty = !content && draft.attachments.length === 0 && !draft.video;
  return (
    !isEmpty &&
    body.content === content &&
    (body.attachments?.length ?? 0) === draft.attachments.length &&
    body.videoId === draft.video?.videoId
  );
}
