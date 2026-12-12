import { z } from "zod";
import {
  checkPostCreate,
  createPostInput,
  linkCardInput,
  postContent,
  postFeedFilters,
  postKind,
  postListPageInput,
} from "../post-input.js";
import { RATE_LIMITS } from "../rate-limit.js";
import { textInput } from "../text-input.js";
import { resolveLinkCard } from "../link-card.js";
import {
  guardedProtectedProcedure,
  publicRateLimit,
  guardedPublicReadProcedure,
  publicReadProcedure,
  rateLimit,
} from "../procedures.js";
import { getThread, listPosts } from "../posts.js";
import { editPost } from "../post-mutations.js";
import { createPost, deletePostAndCleanUp } from "../post-service.js";
import {
  addPostReaction,
  addPostBookmark,
  removePostBookmark,
  removePostReaction,
} from "../post-reactions.js";

/**
 * The `post` procedure group on Postgres: create (posts, replies and quotes),
 * edit, delete, list, thread, like/unlike, repost/unrepost, bookmark/unbookmark
 * and the link preview. Inputs, rate limits, guards and responses are D1's;
 * the database work is the Postgres layer.
 */

const postContentInput = textInput(postContent);

export const postRouter = {
  /**
   * Creates a post, or a reply when `parentId` is set, or a quote when
   * `quotedPostId` is set. Requires a session.
   */
  create: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.write))
    .input(
      createPostInput
        .extend({
          content: postContentInput,
          // Reject obsolete clients explicitly instead of silently dropping their subtitles.
          captions: z.never().optional(),
          captionLanguage: z.never().optional(),
        })
        .superRefine(checkPostCreate),
    )
    .handler(({ input, context }) => createPost(context, context.user, input)),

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
    .handler(({ input, context }) => deletePostAndCleanUp(context, context.user.id, input.postId)),

  /**
   * Lists posts: every chronological mode, the bookmarks page and the ranked
   * feeds. Session-optional for the public thread's reply modes only.
   */
  list: publicReadProcedure
    .use(publicRateLimit(RATE_LIMITS.read))
    .input(
      z
        .object({
          ...postListPageInput,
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
          kind: postKind.optional(),
          /**
           * Free-text substring on the post's own text — the Discover search
           * box. Composes with `gameSlug` as AND. Top-level feeds only; the
           * refine below refuses it beside reply, profile and bookmarks modes
           * so a filtered Discover stays one surface with one ordering.
           */
          /**
           * A game's URL slug — the Discover game filter and the hashtag's
           * click target (`/discover?game=slug`). Resolved server-side to the
           * catalog's hashtag key, then matched as `#key` against post text,
           * the same substring rule the `#tag` search link uses. Unknown slugs
           * answer an empty page, never NOT_FOUND, so a stale shared URL
           * renders Discover's empty state instead of an error card.
           */
          ...postFeedFilters,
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
    .input(linkCardInput)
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
