import { messageRouter } from "./routers/messages.js";
import { moderationRouter } from "./routers/moderation.js";
import { postRouter } from "./routers/posts.js";
import { videoRouter } from "./videos.js";

/** The Postgres router. Each area joins here when its integration tests pass on Postgres. */
export const appRouter = {
  post: postRouter,
  message: messageRouter,
  moderation: moderationRouter,
  video: videoRouter,
};

/** The inferred Postgres router type, for callers that import the contract. */
export type AppRouter = typeof appRouter;
