import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Context as HonoContext, MiddlewareHandler } from "hono";
import { localeFromRequest } from "@my-tuums/auth";
import {
  ACCOUNT_DELETION_FRESH_LOGIN_MESSAGE,
  ACCOUNT_DELETION_STAFF_MESSAGE,
  EMAIL_CHANGE_FRESH_LOGIN_MESSAGE,
  isLocalePreference,
} from "@my-tuums/auth/rules";
import { requestAccountDeletion } from "../../account-deletion.js";
import {
  approveEmailChange,
  confirmEmailChange,
  readEmailChangeApproval,
  requestEmailChange,
} from "../../email-change.js";
import { AppError } from "../../errors.js";
import { deliverModerationEmails } from "../../moderation-email.js";
import { requireFreshLogin } from "../../native-auth.js";
import { RATE_LIMITS } from "../../rate-limit.js";
import { roleAtLeast } from "../../roles.js";
import {
  member,
  memberGates,
  noNulInput,
  rateLimit,
  requireSignedIn,
  type RestEnv,
} from "../middleware.js";
import {
  approveEmailChangeRoute,
  checkEmailChangeApprovalRoute,
  confirmEmailChangeRoute,
  requestAccountDeletionRoute,
  requestEmailChangeRoute,
} from "./contract.js";

export function registerAccountRoutes(app: OpenAPIHono<RestEnv>) {
  registerEmailChangeRoutes(app);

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

/** Who asks, and the language to write to them in. */
function emailChangeCaller(c: HonoContext<RestEnv>) {
  const { id, localePreference } = member(c);
  return {
    userId: id,
    locale: isLocalePreference(localePreference)
      ? localePreference
      : localeFromRequest(c.req.raw.headers),
    requestId: c.get("requestId"),
  };
}

/**
 * The Worker refuses a bearer token on these paths (`COOKIE_ONLY_REST_PATHS`), but
 * an app's token is a signed session token, so it also works as the cookie.
 */
function refuseNativeLogin(): MiddlewareHandler<RestEnv> {
  return async (c, next) => {
    if (c.get("session")?.session.clientPlatform) throw new AppError("FORBIDDEN");
    return next();
  };
}

function registerEmailChangeRoutes(app: OpenAPIHono<RestEnv>) {
  const askGates = [refuseNativeLogin(), ...memberGates(RATE_LIMITS.emailChange)];
  // One budget for both links: a change opens each of them once.
  const linkGates = [refuseNativeLogin(), ...memberGates(RATE_LIMITS.emailChangeConfirm)];

  app.openapi({ ...requestEmailChangeRoute, middleware: askGates }, async (c) => {
    const login = c.get("session");
    if (!login) throw new AppError("UNAUTHORIZED");
    requireFreshLogin(login.session.createdAt, EMAIL_CHANGE_FRESH_LOGIN_MESSAGE);
    const { step, expiresAt } = await requestEmailChange(
      c.get("services"),
      emailChangeCaller(c),
      c.req.valid("json").email,
    );
    c.header("Cache-Control", "private, no-store");
    return c.json({ step, expiresAt: expiresAt.toISOString() }, 200);
  });

  app.openapi({ ...checkEmailChangeApprovalRoute, middleware: linkGates }, async (c) => {
    const { token } = c.req.valid("json");
    const { email } = await readEmailChangeApproval(c.get("services"), member(c).id, token);
    c.header("Cache-Control", "private, no-store");
    return c.json({ email }, 200);
  });

  app.openapi({ ...approveEmailChangeRoute, middleware: linkGates }, async (c) => {
    const { expiresAt } = await approveEmailChange(
      c.get("services"),
      emailChangeCaller(c),
      c.req.valid("json").token,
    );
    c.header("Cache-Control", "private, no-store");
    return c.json({ expiresAt: expiresAt.toISOString() }, 200);
  });

  app.openapi({ ...confirmEmailChangeRoute, middleware: linkGates }, async (c) => {
    const { email } = await confirmEmailChange(
      c.get("services"),
      emailChangeCaller(c),
      c.req.valid("json").token,
    );
    c.header("Cache-Control", "private, no-store");
    return c.json({ email }, 200);
  });
}
