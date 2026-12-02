import { gameRouter } from "./games.js";
import { messageRouter } from "./messages.js";
import { moderationRouter } from "./moderation.js";
import { pushRouter } from "./push.js";
import { notificationRouter } from "./notifications.js";
import { postRouter } from "./posts.js";
import { searchRouter } from "./search.js";
import { userRouter } from "./users.js";
import { videoRouter } from "./videos.js";
import { protectedProcedure, rateLimit } from "./procedures.js";
import { RATE_LIMITS } from "./rate-limit.js";

/**
 * The oRPC router: `me`, plus the `post`, `user`, `game`, `search`,
 * `notification`, `push`, `message`, `moderation` and `video` procedure groups.
 *
 * Liveness (GET /live) and database health (GET /health) are plain HTTP in
 * apps/server/src/worker-request-handler.ts, so probes need no oRPC client and
 * the check skips oRPC request matching. There is deliberately no RPC-level
 * health check — two health checks with different shapes was one too many.
 */
export const appRouter = {
  /** The caller's own session user, email included. Requires a session. */
  me: protectedProcedure.use(rateLimit(RATE_LIMITS.read)).handler(({ context }) => {
    return context.user;
  }),
  post: postRouter,
  user: userRouter,
  game: gameRouter,
  search: searchRouter,
  notification: notificationRouter,
  push: pushRouter,
  message: messageRouter,
  moderation: moderationRouter,
  video: videoRouter,
};

/** The inferred router type, for callers that import the contract (tests, the client). */
export type AppRouter = typeof appRouter;
