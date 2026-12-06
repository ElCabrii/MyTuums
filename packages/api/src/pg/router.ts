import { RATE_LIMITS } from "../rate-limit.js";
import { protectedProcedure, rateLimit } from "./procedures.js";
import { gameRouter } from "./routers/games.js";
import { messageRouter } from "./routers/messages.js";
import { moderationRouter } from "./routers/moderation.js";
import { notificationRouter } from "./routers/notifications.js";
import { pushRouter } from "./routers/push.js";
import { postRouter } from "./routers/posts.js";
import { searchRouter } from "./routers/search.js";
import { userRouter } from "./routers/users.js";
import { videoRouter } from "./videos.js";

/** The Postgres router. Each area joins here when its integration tests pass on Postgres. */
export const appRouter = {
  /** The caller's own session user, email included. Requires a session. */
  me: protectedProcedure.use(rateLimit(RATE_LIMITS.read)).handler(({ context }) => {
    return context.user;
  }),
  post: postRouter,
  user: userRouter,
  game: gameRouter,
  search: searchRouter,
  message: messageRouter,
  notification: notificationRouter,
  push: pushRouter,
  moderation: moderationRouter,
  video: videoRouter,
};

/** The inferred Postgres router type, for callers that import the contract. */
export type AppRouter = typeof appRouter;
