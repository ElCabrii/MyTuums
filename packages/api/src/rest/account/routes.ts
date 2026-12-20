import type { OpenAPIHono } from "@hono/zod-openapi";
import { localeFromRequest } from "@my-tuums/auth";
import {
  ACCOUNT_DELETION_FRESH_LOGIN_MESSAGE,
  ACCOUNT_DELETION_STAFF_MESSAGE,
} from "@my-tuums/auth/rules";
import { requestAccountDeletion } from "../../account-deletion.js";
import { AppError } from "../../errors.js";
import { deliverModerationEmails } from "../../moderation-email.js";
import { requireFreshLogin } from "../../native-auth.js";
import { RATE_LIMITS } from "../../rate-limit.js";
import { roleAtLeast } from "../../roles.js";
import { noNulInput, rateLimit, requireSignedIn, type RestEnv } from "../middleware.js";
import { requestAccountDeletionRoute } from "./contract.js";

export function registerAccountDeletionRoutes(app: OpenAPIHono<RestEnv>) {
  // No consent, onboarding or ban gate on purpose: an account that never
  // finished signing up must still be deletable, and a banned account has no session.
  const gates = [requireSignedIn(), rateLimit(RATE_LIMITS.accountDeletion), noNulInput()];

  app.openapi({ ...requestAccountDeletionRoute, middleware: gates }, async (c) => {
    const user = c.get("user");
    const current = c.get("session");
    if (!user || !current) throw new AppError("UNAUTHORIZED");
    // Before the fresh-login step: a signed-in moderator gains nothing from signing in again.
    if (roleAtLeast(user.role ?? "user", "moderator")) {
      throw new AppError("FORBIDDEN", { message: ACCOUNT_DELETION_STAFF_MESSAGE });
    }
    requireFreshLogin(current.session.createdAt, ACCOUNT_DELETION_FRESH_LOGIN_MESSAGE);
    const services = c.get("services");
    const result = await requestAccountDeletion(services.db, {
      userId: user.id,
      fallbackLocale: localeFromRequest(c.req.raw.headers),
    });
    // After the commit, outside any transaction; the minute duty retries a failure.
    if (result.emailSourceId) {
      await deliverModerationEmails(
        {
          db: services.db,
          emailSender: services.emailSender,
          webOrigin: services.webOrigin,
          appealToken: services.appealToken,
          requestId: c.get("requestId"),
        },
        result.emailSourceId,
      );
    }
    return c.json(
      {
        requestedAt: result.requestedAt.toISOString(),
        scheduledFor: result.scheduledFor.toISOString(),
      },
      200,
    );
  });
}
