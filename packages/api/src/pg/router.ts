import { RATE_LIMITS } from "../rate-limit.js";
import { protectedProcedure, rateLimit } from "./procedures.js";
import { gameRouter } from "./routers/games.js";

/** The Postgres router. Each area joins here when its integration tests pass on Postgres. */
export const appRouter = {
  /** The caller's own session user, email included. Requires a session. */
  me: protectedProcedure.use(rateLimit(RATE_LIMITS.read)).handler(({ context }) => {
    return context.user;
  }),
  game: gameRouter,
};
