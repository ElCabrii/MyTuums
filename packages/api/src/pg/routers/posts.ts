import { ORPCError } from "@orpc/server";
import { z } from "zod";
import {
  CURSOR_MAX_ENCODED_LENGTH,
  GAME_SLUG_MAX_LENGTH,
  LINK_CARD_URL_MAX_LENGTH,
  POST_ATTACHMENT_MAX_BYTES,
  POST_ATTACHMENT_MAX_COUNT,
  POST_ATTACHMENT_MAX_TOTAL_BYTES,
  POST_MAX_LENGTH,
  POST_PAGE_SIZE,
  POST_PAGE_SIZE_MAX,
  SEARCH_QUERY_MAX_LENGTH,
} from "../../constants.js";
import { acceptPostImage, type ImageRejection } from "../../post-image.js";
import { RATE_LIMITS } from "../../rate-limit.js";
import { textInput } from "../../text-input.js";
import { resolveLinkCard } from "../link-card.js";
import {
  guardedProtectedProcedure,
  publicRateLimit,
  guardedPublicReadProcedure,
  publicReadProcedure,
  rateLimit,
} from "../procedures.js";
import { getThread, listPosts } from "../posts.js";
import { accountPrivacyDefault } from "../users.js";
import { editPost, deletePost } from "../post-mutations.js";
import {
  addPostReaction,
  addPostBookmark,
  removePostBookmark,
  removePostReaction,
} from "../post-reactions.js";
import { publishPost, resolvePostTarget } from "../post-publication.js";
import { beginPostMediaUpload } from "../post-media-upload.js";
import {
  cleanupDeletedPostAttachments,
  postAttachmentRows,
  preparePostAttachments,
  writePostAttachments,
  type PostAttachmentInput,
} from "../post-media.js";
import { requireStorage } from "../profile-media.js";
import { requireVideoUploads, videoAction } from "../videos.js";

/**
 * The `post` procedure group on Postgres: create (posts, replies and quotes),
 * edit, delete, list, thread, like/unlike, repost/unrepost, bookmark/unbookmark
 * and the link preview. Inputs, rate limits, guards and responses are D1's;
 * the database work is the Postgres layer.
 */

/** The image refusals, byte-identical with D1's `../posts.ts`. */
const POST_IMAGE_REJECTIONS = {
  type: "That image format isn't supported. Use a PNG, JPEG, WebP or GIF.",
  size: "That image is too large.",
  content: "That file doesn't look like an image.",
} satisfies Record<ImageRejection, string>;

function rejectPostImage(reason: ImageRejection): never {
  throw new ORPCError("BAD_REQUEST", { message: POST_IMAGE_REJECTIONS[reason] });
}

/** Reads and validates the files before any object is written. */
async function readPostAttachments(files: readonly File[]): Promise<PostAttachmentInput[]> {
  let declaredTotal = 0;
  for (const file of files) {
    if (
      !Number.isSafeInteger(file.size) ||
      file.size <= 0 ||
      file.size > POST_ATTACHMENT_MAX_BYTES
    ) {
      rejectPostImage("size");
    }
    declaredTotal += file.size;
    if (declaredTotal > POST_ATTACHMENT_MAX_TOTAL_BYTES) rejectPostImage("size");
  }

  const attachments: PostAttachmentInput[] = [];
  let actualTotal = 0;
  for (const file of files) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.byteLength !== file.size) rejectPostImage("size");
    actualTotal += bytes.byteLength;
    if (actualTotal > POST_ATTACHMENT_MAX_TOTAL_BYTES) rejectPostImage("size");

    const verdict = acceptPostImage(bytes, file.type);
    if (
      !verdict.ok ||
      !verdict.type ||
      verdict.width === undefined ||
      verdict.height === undefined
    ) {
      rejectPostImage(verdict.reason ?? "content");
    }
    attachments.push({
      bytes,
      type: verdict.type,
      width: verdict.width,
      height: verdict.height,
    });
  }
  return attachments;
}

/** The text of a post, shared by create and edit; D1's one definition. */
const postContentInput = textInput(z.string().trim().max(POST_MAX_LENGTH));

export const postRouter = {
  /**
   * Creates a post, or a reply when `parentId` is set, or a quote when
   * `quotedPostId` is set. Requires a session.
   */
  create: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.write))
    .input(
      z
        .object({
          // The shared content field (see `postContentInput`): trim first so
          // whitespace never persists as fake content. An empty body is legal
          // only when at least one attachment rides along — the cross-field
          // rule below is what keeps a fully empty submission out.
          content: postContentInput,
          /** Omit for a top-level post; set to reply to an existing one. */
          parentId: z.uuid().optional(),
          /**
           * Set to quote an existing post (issue #261). A quote is a normal
           * post — every text/image rule above applies unchanged — plus this
           * reference. Quoting your own post is allowed; a quote may itself be
           * quoted. Mutually exclusive with `parentId`: a quote is a top-level
           * post form, and a row that was both would have to render two
           * embedded posts.
           */
          quotedPostId: z.uuid().optional(),
          /** The same ordered image capability is available to posts and replies. */
          attachments: z.array(z.instanceof(File)).max(POST_ATTACHMENT_MAX_COUNT).default([]),
          videoId: z.uuid().optional(),
          // Reject obsolete clients explicitly instead of silently dropping their subtitles.
          captions: z.never().optional(),
          captionLanguage: z.never().optional(),
          /**
           * Followers-only visibility (issue #328). Omitted inherits the
           * author's account default. The flag is one-way while the account
           * is private: an explicitly opened post from a private account is
           * still gated by the author flag — only followers see it. The stored
           * value matters if the account later goes public, at which point old
           * private-by-default posts stay followers-only. Replies may carry it
           * like top-level posts; the thread gates on both the focused post
           * and each reply independently.
           */
          isPrivate: z.boolean().optional(),
        })
        // The one invariant neither field can hold alone (issue #202): a post
        // must carry text, images, or both. Keeping `content` string-shaped
        // and non-null means every reader stays a plain string — no nullable
        // column, no null handling spread across the projections.
        .refine(
          ({ content, attachments, videoId }) =>
            content.length > 0 || attachments.length > 0 || Boolean(videoId),
          {
            error: "Post cannot be empty.",
            path: ["content"],
          },
        )
        .refine(({ parentId, quotedPostId }) => !(parentId && quotedPostId), {
          error: "A reply cannot also be a quote.",
          path: ["quotedPostId"],
        })
        .refine(({ videoId, attachments }) => !videoId || attachments.length === 0, {
          error: "A post can contain one video or up to four images.",
          path: ["attachments"],
        }),
    )
    .handler(async ({ input, context }) => {
      // A hidden parent or quoted post reads as nonexistent, never hints it
      // exists; a removed one stays replyable/quotable.
      const parent = input.parentId
        ? await resolvePostTarget(context.db, context.user.id, input.parentId)
        : undefined;
      const parentAuthorId = parent?.authorId;
      if (input.parentId && !parent) {
        throw new ORPCError("NOT_FOUND", {
          message: "The post you replied to no longer exists.",
        });
      }

      const quoted = input.quotedPostId
        ? await resolvePostTarget(context.db, context.user.id, input.quotedPostId)
        : undefined;
      const quotedAuthorId = quoted?.authorId;
      if (input.quotedPostId && !quoted) {
        throw new ORPCError("NOT_FOUND", {
          message: "The post you quoted no longer exists.",
        });
      }

      const mediaInputs = await readPostAttachments(input.attachments);
      const postId = crypto.randomUUID();
      const prepared = preparePostAttachments(context.user.id, postId, mediaInputs);
      const storage = prepared.length > 0 ? requireStorage(context) : null;

      // Account-default privacy: an omitted flag inherits the author's.
      const isPrivate =
        input.isPrivate ?? (await accountPrivacyDefault(context.db, context.user.id));

      const responseDefaults = {
        removed: false,
        deleted: false,
        removedReason: null,
        editedAt: null,
        unavailable: false,
        private: false,
        author: {
          id: context.user.id,
          name: context.user.name,
          username: context.user.username ?? null,
          displayUsername: context.user.displayUsername ?? null,
          image: context.user.image ?? null,
        },
        likeCount: 0,
        replyCount: 0,
        repostCount: 0,
        viewerHasLiked: false,
        viewerHasReposted: false,
        viewerHasBookmarked: false,
        repostedBy: null,
      };

      const videoId = input.videoId;
      if (videoId) {
        const submitted = await videoAction(() =>
          requireVideoUploads(context).submit({
            videoId,
            authorId: context.user.id,
            content: input.content,
            parentId: input.parentId ?? null,
            quotedPostId: input.quotedPostId ?? null,
            isPrivate,
            caption: null,
            captionLanguage: null,
          }),
        );
        return {
          ...submitted,
          content: input.content,
          parentId: input.parentId ?? null,
          quotedPostId: input.quotedPostId ?? null,
          createdAt: new Date(),
          ...responseDefaults,
          attachments: [],
        };
      }

      if (storage) {
        await beginPostMediaUpload(
          context.db,
          postId,
          prepared.map(({ key }) => key),
        );
        try {
          await writePostAttachments(storage, prepared);
        } catch {
          throw new ORPCError("INTERNAL_SERVER_ERROR", {
            message: "Failed to store post images.",
          });
        }
      }

      // Never delete objects on an ambiguous response: a failed transaction
      // leaves the intent for recovery, a committed one leaves live rows.
      const created = await publishPost(context.db, {
        postId,
        authorId: context.user.id,
        content: input.content,
        parentId: input.parentId ?? null,
        quotedPostId: input.quotedPostId ?? null,
        isPrivate,
        attachments: postAttachmentRows(prepared),
        parentAuthorId,
        quotedAuthorId,
        imageUpload: storage !== null,
      });

      return {
        ...created,
        ...responseDefaults,
        attachments: prepared.map(
          ({ id, mediaPath, position, contentType, byteSize, width, height }) => ({
            id,
            url: mediaPath,
            position,
            contentType,
            byteSize,
            width,
            height,
          }),
        ),
      };
    }),

  /** Edits the text of the caller's own post or reply. */
  edit: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.write))
    .input(z.object({ postId: z.uuid(), content: postContentInput }))
    .handler(({ input, context }) =>
      editPost(context.db, context.user.id, input.postId, input.content),
    ),

  /** Deletes the caller's own post as a tombstone, then reaps its images. */
  delete: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.write))
    .input(z.object({ postId: z.uuid() }))
    .handler(async ({ input, context }) => {
      const result = await deletePost(context.db, context.user.id, input.postId);
      await cleanupDeletedPostAttachments(context.db, context.storage, input.postId);
      return result;
    }),

  /**
   * Lists posts: every chronological mode, the bookmarks page and the ranked
   * feeds. Session-optional for the public thread's reply modes only.
   */
  list: publicReadProcedure
    .use(publicRateLimit(RATE_LIMITS.read))
    .input(
      z
        .object({
          cursor: z.string().max(CURSOR_MAX_ENCODED_LENGTH).optional(),
          limit: z.number().int().min(1).max(POST_PAGE_SIZE_MAX).default(POST_PAGE_SIZE),
          /**
           * Omit for the global feed; set to scope the feed to one author.
           * Composes with `feed` as AND — "posts by X, if I follow X" — which is
           * coherent if degenerate. The UI never sends both.
           */
          authorId: z.string().optional(),
          /**
           * An enum rather than a boolean because this axis will grow (a ranked
           * "for you", lists), and each new value should be a widening here
           * rather than another orthogonal flag with undefined interactions.
           *
           * `bookmarks` (issue #262) is the caller's private saved list: it
           * selects posts joined to their own `post_bookmark` rows and pages
           * on the *bookmark's* creation time (see the handler branch), which
           * is why it cannot compose with the scoping filters below.
           *
           * `discover` is the ranked-only community feed: originals by other
           * authors, including accounts the viewer follows. It has no
           * chronological mode — the UI never offers one — so a non-ranked
           * `discover` call is refused below.
           */
          feed: z.enum(["global", "following", "bookmarks", "discover"]).default("global"),
          /**
           * Serves the feed ranked (issue #305) instead of reverse-chronological:
           * the first page freezes the scope's scored order into a snapshot and
           * later pages resume it. Applies to the `global` (For you),
           * `following`, and `discover` feeds only; profile feeds, replies,
           * search, and bookmarks stay strictly chronological. `q`/`gameSlug`
           * compose as candidate filters. Defaults off so every existing
           * caller keeps its chronological feed byte-for-byte.
           */
          ranked: z.boolean().default(false),
          /**
           * Resumes the SAME snapshot from its first page — what the client
           * sends on refetch to keep the order stable instead of building a
           * fresh one. Without a cursor the page starts at offset zero; with
           * one the cursor's snapshot must match this id. Unknown, foreign,
           * differently-scoped, differently-filtered, or expired ids are an
           * explicit error, never a silent restart.
           */
          snapshotId: z.uuid().optional(),
          /**
           * Set to list one post's direct replies. This is deliberately a mode
           * of `list` rather than its own `post.replies` procedure: the web
           * app's optimistic like sweeps every cached `post.list` query by key
           * prefix (see apps/web/src/lib/post-cache.ts), so a separate
           * procedure would sit outside that sweep and likes on replies would
           * silently stop updating. Sharing the procedure means the reply list
           * inherits the cursor, the feed atom family, and the sweep.
           *
           * Composes with `authorId`/`feed` as AND — "replies to X, by someone
           * I follow" — which is coherent if degenerate. The UI never sends
           * both, same as `authorId` and `feed`.
           */
          parentId: z.uuid().optional(),
          /**
           * Continues the original-author branch beneath one direct reply. It
           * remains a `post.list` mode so continuation rows share the same query
           * prefix as feeds and direct replies for optimistic cache sweeps.
           */
          continuationRootId: z.uuid().optional(),
          /**
           * Replies are excluded by default, which is what keeps the home
           * timelines top-level only. A profile feed opts in, because a
           * person's profile is their whole activity.
           *
           * An explicit flag rather than inferring it from `authorId` keeps the
           * two axes independent — it is what a profile's "Both" view uses.
           */
          includeReplies: z.boolean().default(false),
          /**
           * Reposts stay out of a profile feed unless this is set — the same
           * opt-in shape `includeReplies` uses, so the two activity axes stay
           * independent and existing `authorId` callers keep their feed. The
           * home feeds carry repost events unconditionally (a home timeline IS
           * the merged event stream), so the flag is a no-op without
           * `authorId`. Under `kind: "replies"` the arm never runs — an
           * amplification is not a reply — the same precedence `kind` already
           * holds over `includeReplies`.
           */
          includeReposts: z.boolean().default(false),
          /**
           * The profile feed's activity filter. `shares` selects the owner's
           * quotes and repost events, regardless of `includeReposts`.
           * `includeReplies` is retained for existing clients and means
           * `all` when true; `kind`
           * takes precedence when both are supplied. Keeping the legacy field
           * avoids changing existing query-key/input shapes during rollout.
           */
          kind: z.enum(["posts", "replies", "all", "shares"]).optional(),
          /**
           * Free-text substring on the post's own text — the Discover search
           * box. Composes with `gameSlug` as AND. Top-level feeds only; the
           * refine below refuses it beside reply, profile and bookmarks modes
           * so a filtered Discover stays one surface with one ordering.
           */
          q: z.string().trim().min(1).max(SEARCH_QUERY_MAX_LENGTH).optional(),
          /**
           * A game's URL slug — the Discover game filter and the hashtag's
           * click target (`/discover?game=slug`). Resolved server-side to the
           * catalog's hashtag key, then matched as `#key` against post text,
           * the same substring rule the `#tag` search link uses. Unknown slugs
           * answer an empty page, never NOT_FOUND, so a stale shared URL
           * renders Discover's empty state instead of an error card.
           */
          gameSlug: z.string().trim().min(1).max(GAME_SLUG_MAX_LENGTH).optional(),
        })
        .superRefine((input, refinement) => {
          if (input.kind === "shares" && (!input.authorId || input.parentId)) {
            refinement.addIssue({
              code: "custom",
              message: "Quotes and reposts require a profile feed.",
            });
          }
          if (
            input.continuationRootId &&
            (input.parentId ||
              input.authorId ||
              input.feed === "following" ||
              input.includeReplies ||
              input.includeReposts ||
              input.kind)
          ) {
            refinement.addIssue({
              code: "custom",
              message: "A continuation cannot be combined with feed filters.",
            });
          }
          if (
            (input.q || input.gameSlug) &&
            (input.parentId ||
              input.continuationRootId ||
              input.authorId ||
              input.feed === "bookmarks" ||
              input.includeReplies ||
              input.includeReposts ||
              input.kind)
          ) {
            refinement.addIssue({
              code: "custom",
              message: "Discover filters apply to the top-level feeds only.",
            });
          }
          if (
            input.feed === "bookmarks" &&
            (input.parentId ||
              input.authorId ||
              input.continuationRootId ||
              input.includeReplies ||
              input.includeReposts ||
              input.kind)
          ) {
            refinement.addIssue({
              code: "custom",
              message: "The bookmarks feed cannot be combined with scoping filters.",
            });
          }
          if (
            input.ranked &&
            (input.authorId ||
              input.parentId ||
              input.continuationRootId ||
              input.feed === "bookmarks" ||
              input.includeReplies ||
              input.includeReposts ||
              input.kind)
          ) {
            refinement.addIssue({
              code: "custom",
              message: "Ranked feeds cannot be combined with scoping filters.",
            });
          }
          if (!input.ranked && input.feed === "discover") {
            refinement.addIssue({
              code: "custom",
              message: "The discover feed is ranked-only.",
            });
          }
        }),
    )
    .handler(({ input, context }) =>
      listPosts(context.db, { ...input, viewerId: context.user?.id ?? null }),
    ),

  /** One post plus the conversation above it — the public permalink. */
  thread: guardedPublicReadProcedure
    .use(publicRateLimit(RATE_LIMITS.read))
    .input(z.object({ postId: z.uuid() }))
    .handler(({ input, context }) =>
      getThread(context.db, { postId: input.postId, viewerId: context.user?.id ?? null }),
    ),

  /**
   * Resolves the link preview card for one absolute http(s) URL. A signed-out
   * caller is served only cached cards; a cache miss fetches only for a
   * signed-in member.
   */
  linkCard: guardedPublicReadProcedure
    .use(publicRateLimit(RATE_LIMITS.linkCard))
    .input(
      z.object({
        url: z.url({ protocol: /^https?$/ }).max(LINK_CARD_URL_MAX_LENGTH),
      }),
    )
    .handler(async ({ input, context }) => {
      return {
        card: await resolveLinkCard(
          {
            db: context.db,
            storage: context.storage,
            linkTransport: context.linkTransport,
          },
          input.url,
          // During the copy even a signed-in reader only sees the stored card:
          // a fetch would write `link_card` and possibly an object.
          { fetchOnMiss: context.writesBlocked ? false : context.user !== undefined },
        ),
      };
    }),

  /** Likes a post for the caller. Requires a session. */
  like: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.like))
    .input(z.object({ postId: z.uuid() }))
    .handler(async ({ input, context }) => {
      const likeCount = await addPostReaction(context.db, {
        postId: input.postId,
        actorId: context.user.id,
        kind: "like",
      });
      return { postId: input.postId, likeCount, viewerHasLiked: true };
    }),

  /** Removes the caller's like; a saved like stays removable after losing visibility. */
  unlike: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.like))
    .input(z.object({ postId: z.uuid() }))
    .handler(async ({ input, context }) => {
      const likeCount = await removePostReaction(context.db, {
        postId: input.postId,
        actorId: context.user.id,
        kind: "like",
      });
      return { postId: input.postId, likeCount, viewerHasLiked: false };
    }),

  /** Reposts a post for the caller. Requires a session. */
  repost: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.repost))
    .input(z.object({ postId: z.uuid() }))
    .handler(async ({ input, context }) => {
      const repostCount = await addPostReaction(context.db, {
        postId: input.postId,
        actorId: context.user.id,
        kind: "repost",
      });
      return { postId: input.postId, repostCount, viewerHasReposted: true };
    }),

  /** Removes the caller's repost; a no-op when it isn't there. */
  unrepost: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.repost))
    .input(z.object({ postId: z.uuid() }))
    .handler(async ({ input, context }) => {
      const repostCount = await removePostReaction(context.db, {
        postId: input.postId,
        actorId: context.user.id,
        kind: "repost",
      });
      return { postId: input.postId, repostCount, viewerHasReposted: false };
    }),

  /** Saves a post to the caller's private bookmarks. Requires a session. */
  bookmark: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.bookmark))
    .input(z.object({ postId: z.uuid() }))
    .handler(({ input, context }) => addPostBookmark(context.db, input.postId, context.user.id)),

  /** Removes the post from the caller's bookmarks; deliberately no target check. */
  unbookmark: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.bookmark))
    .input(z.object({ postId: z.uuid() }))
    .handler(({ input, context }) => removePostBookmark(context.db, input.postId, context.user.id)),
};
