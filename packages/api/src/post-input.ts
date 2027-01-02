import { z } from "zod";
import {
  CURSOR_MAX_ENCODED_LENGTH,
  GAME_SLUG_MAX_LENGTH,
  LINK_CARD_URL_MAX_LENGTH,
  MATCH_CARD_TOKEN_MAX_LENGTH,
  POST_ATTACHMENT_MAX_COUNT,
  POST_MAX_LENGTH,
  POST_PAGE_SIZE,
  POST_PAGE_SIZE_MAX,
  SEARCH_QUERY_MAX_LENGTH,
} from "./constants.js";

// Keep the same UTF-16 length as the composer.
export const postContent = z
  .string()
  .trim()
  .max(POST_MAX_LENGTH)
  .refine((value) => value.length <= POST_MAX_LENGTH);

export const postFiles = z.array(z.instanceof(File)).max(POST_ATTACHMENT_MAX_COUNT).default([]);

export const createPostFields = {
  content: postContent,
  parentId: z.uuid().optional(),
  quotedPostId: z.uuid().optional(),
  attachments: postFiles,
  videoId: z.uuid().optional(),
  isPrivate: z.boolean().optional(),
  /** From `createMatchCardToken` or the two beside it, CS2 and Dota 2: the match to show under the post. */
  matchCardToken: z.string().max(MATCH_CARD_TOKEN_MAX_LENGTH).optional(),
  /** From `createSteamGameCardToken`: the Steam game to show instead of a match. */
  steamGameCardToken: z.string().max(MATCH_CARD_TOKEN_MAX_LENGTH).optional(),
};
export const createPostInput = z.object(createPostFields);

export function checkPostCreate(
  {
    content,
    parentId,
    quotedPostId,
    attachments,
    videoId,
    matchCardToken,
    steamGameCardToken,
  }: z.output<typeof createPostInput>,
  ctx: z.RefinementCtx,
) {
  // A card alone is not a post: unlinking deletes the card and would leave nothing.
  if (!content && !attachments.length && !videoId) {
    ctx.addIssue({ code: "custom", message: "Post cannot be empty.", path: ["content"] });
  }
  if (parentId && quotedPostId) {
    ctx.addIssue({
      code: "custom",
      message: "A reply cannot also be a quote.",
      path: ["quotedPostId"],
    });
  }
  if (videoId && attachments.length) {
    ctx.addIssue({
      code: "custom",
      message: "A post can contain one video or up to four images.",
      path: ["attachments"],
    });
  }
  // A video's post is published later, by a job. Until then a copy of the card would
  // have to wait where neither an unlink nor the 13 months would delete it.
  if (videoId && matchCardToken) {
    ctx.addIssue({
      code: "custom",
      message: "A post with a video cannot show a match.",
      path: ["matchCardToken"],
    });
  }
  // The same wait would keep achievement counts after they were turned off.
  if (videoId && steamGameCardToken) {
    ctx.addIssue({
      code: "custom",
      message: "A post with a video cannot show a game.",
      path: ["steamGameCardToken"],
    });
  }
  if (matchCardToken && steamGameCardToken) {
    ctx.addIssue({
      code: "custom",
      message: "A post can show a match or a game, not both.",
      path: ["steamGameCardToken"],
    });
  }
}

export const postListPageInput = {
  cursor: z.string().max(CURSOR_MAX_ENCODED_LENGTH).optional(),
  limit: z.number().int().min(1).max(POST_PAGE_SIZE_MAX).default(POST_PAGE_SIZE),
};

export const postFeedFilters = {
  q: z.string().trim().min(1).max(SEARCH_QUERY_MAX_LENGTH).optional(),
  gameSlug: z.string().trim().min(1).max(GAME_SLUG_MAX_LENGTH).optional(),
};

export const postKind = z.enum(["posts", "replies", "all", "shares"]);
export const linkCardInput = z.object({
  url: z.url({ protocol: /^https?$/ }).max(LINK_CARD_URL_MAX_LENGTH),
});
