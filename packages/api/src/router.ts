import { protectedProcedure, rateLimit } from "./procedures.js";
import { RATE_LIMITS } from "./rate-limit.js";
import { gameRouter } from "./routers/games.js";
import { messageRouter } from "./routers/messages.js";
import { moderationRouter } from "./routers/moderation.js";
import { notificationRouter } from "./routers/notifications.js";
import { postRouter } from "./routers/posts.js";
import { pushRouter } from "./routers/push.js";
import { searchRouter } from "./routers/search.js";
import { userRouter } from "./routers/users.js";
import { videoRouter } from "./videos.js";

/** The Postgres router. Each area joins here when its integration tests pass on Postgres. */
export const appRouter = {
  post: postRouter,
  message: messageRouter,
  moderation: moderationRouter,
  video: videoRouter,

  // shortcut: legacy oRPC bridge for pre-REST tabs, remove once production tabs are on the REST bundle
  me: protectedProcedure.use(rateLimit(RATE_LIMITS.read)).handler(({ context }) => context.user),
  game: gameRouter,
  notification: notificationRouter,
  push: pushRouter,
  search: searchRouter,
  user: userRouter,
};

/** The inferred Postgres router type, for callers that import the contract. */
export type AppRouter = typeof appRouter;
