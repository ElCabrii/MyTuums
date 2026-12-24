import type { OpenAPIHono } from "@hono/zod-openapi";
import { readCachedLinkCard, resolveLinkCard } from "../../link-card.js";
import { editPost } from "../../post-mutations.js";
import {
  addPostBookmark,
  addPostReaction,
  removePostBookmark,
  removePostReaction,
} from "../../post-reactions.js";
import { createPost, deletePostAndCleanUp } from "../../post-service.js";
import { getThread, listBookmarkedPosts, listPosts } from "../../posts.js";
import { RATE_LIMITS } from "../../rate-limit.js";
import {
  member,
  memberGates,
  noNulInput,
  publicRateLimit,
  publicReadGates,
  requireSignedIn,
  type RestEnv,
} from "../middleware.js";
import {
  bookmarkPostRoute,
  createFeedSnapshotRoute,
  createPostRoute,
  deletePostRoute,
  editPostRoute,
  getLinkCardRoute,
  getPostThreadRoute,
  likePostRoute,
  listBookmarksRoute,
  listFeedRoute,
  listPostRepliesRoute,
  listRankedFeedRoute,
  listReplyContinuationRoute,
  listUserPostsRoute,
  repostPostRoute,
  resolveLinkCardRoute,
  unbookmarkPostRoute,
  unlikePostRoute,
  unrepostPostRoute,
} from "./contract.js";
import { wireCreatedPost, wireLinkCard, wirePost, wirePostPage, wireRanking } from "./wire.js";

export function registerPostRoutes(app: OpenAPIHono<RestEnv>) {
  const publicRead = [publicReadGates(), publicRateLimit(RATE_LIMITS.read)];
  const feedRead = [requireSignedIn(), ...publicRead];
  const buildSnapshot = [
    requireSignedIn(),
    publicReadGates(),
    publicRateLimit(RATE_LIMITS.feedSnapshot),
  ];
  const writePost = memberGates(RATE_LIMITS.write);

  app.openapi({ ...listFeedRoute, middleware: feedRead }, async (c) => {
    const { feed } = c.req.valid("param");
    const page = await listPosts(c.get("services").db, {
      ...c.req.valid("query"),
      feed,
      viewerId: member(c).id,
    });
    return c.json(wirePostPage(page), 200);
  });

  app.openapi({ ...listRankedFeedRoute, middleware: feedRead }, async (c) => {
    const { feed } = c.req.valid("param");
    const page = await listPosts(c.get("services").db, {
      ...c.req.valid("query"),
      feed,
      ranked: true,
      viewerId: member(c).id,
    });
    return c.json({ ...wirePostPage(page), ranking: wireRanking(page.ranking) }, 200);
  });

  app.openapi({ ...createFeedSnapshotRoute, middleware: buildSnapshot }, async (c) => {
    const { feed } = c.req.valid("param");
    const page = await listPosts(c.get("services").db, {
      ...c.req.valid("json"),
      feed,
      ranked: true,
      viewerId: member(c).id,
    });
    return c.json({ ...wirePostPage(page), ranking: wireRanking(page.ranking) }, 200);
  });

  app.openapi({ ...listUserPostsRoute, middleware: feedRead }, async (c) => {
    const { userId } = c.req.valid("param");
    const page = await listPosts(c.get("services").db, {
      ...c.req.valid("query"),
      feed: "global",
      authorId: userId,
      viewerId: member(c).id,
    });
    return c.json(wirePostPage(page), 200);
  });

  app.openapi({ ...listBookmarksRoute, middleware: feedRead }, async (c) => {
    const { cursor, limit } = c.req.valid("query");
    const page = await listBookmarkedPosts(c.get("services").db, {
      cursor,
      limit,
      viewerId: member(c).id,
    });
    return c.json(
      {
        items: page.items.map((item) => ({
          ...wirePost(item),
          bookmarkedAt: item.bookmarkedAt.toISOString(),
        })),
        nextCursor: page.nextCursor,
        gameMentions: page.gameMentions,
        ranking: page.ranking,
      },
      200,
    );
  });

  app.openapi({ ...listPostRepliesRoute, middleware: publicRead }, async (c) => {
    const { postId } = c.req.valid("param");
    const page = await listPosts(c.get("services").db, {
      ...c.req.valid("query"),
      parentId: postId,
      viewerId: c.get("user")?.id ?? null,
    });
    const result = wirePostPage(page);
    if (!("continuations" in page)) return c.json(result, 200);
    return c.json(
      {
        ...result,
        continuations: page.continuations.map((branch) => ({
          rootPostId: branch.rootPostId,
          items: branch.items.map(wirePost),
          nextCursor: branch.nextCursor,
        })),
      },
      200,
    );
  });

  app.openapi({ ...listReplyContinuationRoute, middleware: publicRead }, async (c) => {
    const { postId } = c.req.valid("param");
    const page = await listPosts(c.get("services").db, {
      ...c.req.valid("query"),
      continuationRootId: postId,
      viewerId: c.get("user")?.id ?? null,
    });
    return c.json(wirePostPage(page), 200);
  });

  app.openapi({ ...getPostThreadRoute, middleware: [...publicRead, noNulInput()] }, async (c) => {
    const { postId } = c.req.valid("param");
    const thread = await getThread(c.get("services").db, {
      postId,
      viewerId: c.get("user")?.id ?? null,
    });
    return c.json(
      {
        post: wirePost(thread.post),
        ancestors: thread.ancestors.map(wirePost),
        truncated: thread.truncated,
        gameMentions: thread.gameMentions,
      },
      200,
    );
  });

  app.openapi(
    {
      ...getLinkCardRoute,
      middleware: [publicReadGates(), publicRateLimit(RATE_LIMITS.linkCard), noNulInput()],
    },
    async (c) => {
      const { url } = c.req.valid("query");
      return c.json(wireLinkCard(await readCachedLinkCard(c.get("services").db, url)), 200);
    },
  );

  app.openapi(
    {
      ...resolveLinkCardRoute,
      middleware: memberGates(RATE_LIMITS.linkCard),
    },
    async (c) => {
      const { url } = c.req.valid("json");
      const services = c.get("services");
      const policy = RATE_LIMITS.linkCardFetch;
      const card = await resolveLinkCard(services, url, {
        chargeFetch: async () => {
          const key = `${policy.name}:user:${member(c).id}`;
          return (await services.rateLimiter.consume(key, policy)).allowed;
        },
      });
      return c.json(wireLinkCard(card), 200);
    },
  );

  app.openapi({ ...createPostRoute, middleware: writePost }, async (c) =>
    c.json(
      wireCreatedPost(await createPost(c.get("services"), member(c), c.req.valid("form"))),
      200,
    ),
  );
  app.openapi({ ...editPostRoute, middleware: writePost }, async (c) => {
    const { postId } = c.req.valid("param");
    const { content } = c.req.valid("json");
    const result = await editPost(c.get("services").db, member(c).id, postId, content);
    return c.json(
      {
        postId: result.postId,
        content: result.content,
        editedAt: result.editedAt?.toISOString() ?? null,
      },
      200,
    );
  });
  app.openapi({ ...deletePostRoute, middleware: writePost }, async (c) => {
    const { postId } = c.req.valid("param");
    const result = await deletePostAndCleanUp(c.get("services"), member(c).id, postId);
    return c.json({ postId: result.postId, deletedAt: result.deletedAt.toISOString() }, 200);
  });

  for (const route of [likePostRoute, unlikePostRoute]) {
    app.openapi({ ...route, middleware: memberGates(RATE_LIMITS.like) }, async (c) => {
      const { postId } = c.req.valid("param");
      const adding = route.method === "put";
      const react = adding ? addPostReaction : removePostReaction;
      const likeCount = await react(c.get("services").db, {
        postId,
        actorId: member(c).id,
        kind: "like",
      });
      return c.json({ postId, likeCount, viewerHasLiked: adding }, 200);
    });
  }
  for (const route of [repostPostRoute, unrepostPostRoute]) {
    app.openapi({ ...route, middleware: memberGates(RATE_LIMITS.repost) }, async (c) => {
      const { postId } = c.req.valid("param");
      const adding = route.method === "put";
      const react = adding ? addPostReaction : removePostReaction;
      const repostCount = await react(c.get("services").db, {
        postId,
        actorId: member(c).id,
        kind: "repost",
      });
      return c.json({ postId, repostCount, viewerHasReposted: adding }, 200);
    });
  }
  for (const route of [bookmarkPostRoute, unbookmarkPostRoute]) {
    app.openapi({ ...route, middleware: memberGates(RATE_LIMITS.bookmark) }, async (c) => {
      const { postId } = c.req.valid("param");
      const save = route.method === "put" ? addPostBookmark : removePostBookmark;
      const result = await save(c.get("services").db, postId, member(c).id);
      return c.json(
        { postId: result.postId, viewerHasBookmarked: result.viewerHasBookmarked },
        200,
      );
    });
  }
}
