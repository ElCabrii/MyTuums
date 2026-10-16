import { accountRouter } from "./account.js";
import { appAuthRouter } from "./app-auth.js";
import { clientRouter } from "./client.js";
import { gameRouter } from "./games.js";
import { messageRouter } from "./messages.js";
import { moderationRouter } from "./moderation.js";
import { pushRouter } from "./push.js";
import { notificationRouter } from "./notifications.js";
import { postRouter } from "./posts.js";
import { searchRouter } from "./search.js";
import { sessionRouter } from "./sessions.js";
import { userRouter } from "./users.js";
import { videoRouter } from "./videos.js";
import { protectedProcedure, rateLimit } from "./procedures.js";
import { RATE_LIMITS } from "./rate-limit.js";
import { SessionUser } from "./outputs.js";

/**
 * The oRPC router: `me`, plus the `post`, `user`, `game`, `search`,
 * `notification`, `message` and `moderation` procedure groups.
 *
 * Liveness/readiness is served over plain HTTP at GET /health (see
 * apps/server/src/index.ts) so orchestrators (Docker, k8s) that can't speak
 * oRPC can probe it directly, and so it checks the DB without paying for
 * oRPC request matching. There is deliberately no RPC-level health check —
 * two health checks with different shapes was one too many.
 */
export const appRouter = {
  /** The caller's own session user, email included. Requires a session. */
  me: protectedProcedure
    .use(rateLimit(RATE_LIMITS.read))
    .output(SessionUser)
    .handler(({ context }) => {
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
  client: clientRouter,
  appAuth: appAuthRouter,
  session: sessionRouter,
  account: accountRouter,
};

/** The inferred router type, for callers that import the contract (tests, the client). */
export type AppRouter = typeof appRouter;
