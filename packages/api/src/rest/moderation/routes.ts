import type { OpenAPIHono } from "@hono/zod-openapi";
import { localeFromRequest } from "@my-tuums/auth";
import type { Context } from "hono";
import { checkAppeal, openAppeal } from "../../appeal-intake.js";
import { reviewAppeal } from "../../appeal-review.js";
import {
  banUser,
  type ModerationContext,
  removePost,
  restorePost,
  setRole,
  suspendUser,
  unbanUser,
} from "../../moderation-actions.js";
import { previewAppeal } from "../../moderation-appeals.js";
import {
  getModerationCase,
  listModerationCaseReports,
  listModerationQueue,
  resolveModerationCase,
} from "../../moderation-queue.js";
import {
  blockUser,
  listAuditLog,
  listBlockedUsers,
  listModerationTeam,
  purgeLinkCard,
  reportContent,
  searchModerationUsers,
  unblockUser,
} from "../../moderation.js";
import { RATE_LIMITS, rateLimitCapability } from "../../rate-limit.js";
import type { UserRole } from "../../roles.js";
import {
  member,
  noNulInput,
  rateLimit,
  requireLegalConsent,
  requireOnboarding,
  requireRole,
  requireSignedIn,
  type RestEnv,
} from "../middleware.js";
import {
  banUserRoute,
  blockUserRoute,
  checkAppealRoute,
  getCaseRoute,
  listAuditLogRoute,
  listBlockedRoute,
  listCaseReportsRoute,
  listCasesRoute,
  listTeamRoute,
  openAppealRoute,
  previewAppealRoute,
  purgeLinkCardRoute,
  removePostRoute,
  reportRoute,
  resolveCaseRoute,
  restorePostRoute,
  reviewAppealRoute,
  searchModerationUsersRoute,
  setRoleRoute,
  suspendUserRoute,
  unbanUserRoute,
  unblockUserRoute,
} from "./contract.js";
import {
  wireAppealPreview,
  wireAuditLog,
  wireBlocked,
  wireCase,
  wireCaseReports,
  wireQueue,
  wireRoster,
} from "./wire.js";

/** What the effect helpers need; the caller's headers pick the email locale. */
function moderationContext(c: Context<RestEnv>): ModerationContext {
  const { db, emailSender, webOrigin, appealToken } = c.get("services");
  return {
    db,
    emailSender,
    webOrigin,
    appealToken,
    requestId: c.get("requestId"),
    headers: c.req.raw.headers,
  };
}

/** The acting moderator: id, the session's role, and their request's context. */
function actor(c: Context<RestEnv>) {
  const user = member(c);
  return { actorId: user.id, actorRole: user.role ?? "user", context: moderationContext(c) };
}

export function registerModerationRoutes(app: OpenAPIHono<RestEnv>) {
  // The order is: session, consent, onboarding, role,
  // NUL refusal, then the per-account budget. A banned user holds no session.
  const gates = (minimum?: UserRole) => [
    requireSignedIn(),
    requireLegalConsent(),
    requireOnboarding(),
    ...(minimum ? [requireRole(minimum)] : []),
  ];
  const limited = (policy: Parameters<typeof rateLimit>[0], minimum?: UserRole) => [
    ...gates(minimum),
    noNulInput(),
    rateLimit(policy),
  ];
  const moderator = limited(RATE_LIMITS.moderate, "moderator");
  const staff = limited(RATE_LIMITS.moderate, "staff");

  app.openapi({ ...reportRoute, middleware: limited(RATE_LIMITS.report) }, async (c) => {
    const input = c.req.valid("json");
    const result = await reportContent(c.get("services").db, {
      reporterId: member(c).id,
      targetType: input.targetType,
      targetId: input.targetId,
      reason: input.reason,
    });
    return c.json({ reported: result.reported }, 200);
  });

  app.openapi({ ...listBlockedRoute, middleware: limited(RATE_LIMITS.block) }, async (c) =>
    c.json(wireBlocked(await listBlockedUsers(c.get("services").db, member(c).id)), 200),
  );
  for (const route of [blockUserRoute, unblockUserRoute]) {
    app.openapi({ ...route, middleware: limited(RATE_LIMITS.block) }, async (c) => {
      const { userId } = c.req.valid("param");
      const change = route.method === "put" ? blockUser : unblockUser;
      const result = await change(c.get("services").db, member(c).id, userId);
      return c.json({ userId: result.userId, blocked: result.blocked }, 200);
    });
  }

  // The one signed-out write. No session gate and no per-account budget: the
  // emailed capability is the proof and `openAppeal` charges its own budget at
  // the point the capability's key exists (`report:appeal:<nonce|actionId>`).
  app.openapi({ ...openAppealRoute, middleware: [noNulInput()] }, async (c) => {
    const services = c.get("services");
    const result = await openAppeal(services.db, {
      ...c.req.valid("json"),
      sessionUserId: c.get("session")?.user.id,
      appealToken: services.appealToken,
      charge: (key) => rateLimitCapability(services, RATE_LIMITS.report, key),
    });
    return c.json({ appealId: result.appealId, status: result.status }, 200);
  });

  // Signed out for the same reason. It spends the read budget of the same key,
  // so reloading the page never uses up the tries at submitting.
  app.openapi({ ...checkAppealRoute, middleware: [noNulInput()] }, async (c) => {
    const services = c.get("services");
    const result = await checkAppeal(services.db, {
      ...c.req.valid("json"),
      sessionUserId: c.get("session")?.user.id,
      appealToken: services.appealToken,
      charge: (key) => rateLimitCapability(services, RATE_LIMITS.read, key),
    });
    return c.json({ appealable: result.appealable }, 200);
  });

  app.openapi({ ...previewAppealRoute, middleware: limited(RATE_LIMITS.read) }, async (c) => {
    const services = c.get("services");
    const result = await previewAppeal(
      services.db,
      services.appealToken,
      member(c).id,
      c.req.valid("query"),
    );
    return c.json(wireAppealPreview(result), 200);
  });

  app.openapi({ ...reviewAppealRoute, middleware: moderator }, async (c) => {
    const { appealId } = c.req.valid("param");
    const { outcome, note } = c.req.valid("json");
    const { actorId, actorRole, context } = actor(c);
    const result = await reviewAppeal(context, {
      appealId,
      outcome,
      note,
      actorId,
      actorRole,
      emailLocale: localeFromRequest(c.req.raw.headers),
    });
    return c.json({ appealId: result.appealId, status: result.status }, 200);
  });

  app.openapi({ ...listCasesRoute, middleware: moderator }, async (c) => {
    const { cursor, limit } = c.req.valid("query");
    const page = await listModerationQueue(c.get("services").db, {
      viewerId: member(c).id,
      cursor,
      limit,
    });
    return c.json(wireQueue(page), 200);
  });

  app.openapi({ ...getCaseRoute, middleware: moderator }, async (c) => {
    const target = c.req.valid("param");
    const result = await getModerationCase(c.get("services").db, target, member(c).id);
    return c.json(wireCase(result), 200);
  });

  app.openapi({ ...listCaseReportsRoute, middleware: moderator }, async (c) => {
    const { targetType, targetId } = c.req.valid("param");
    const { cursor, limit } = c.req.valid("query");
    const page = await listModerationCaseReports(c.get("services").db, {
      targetType,
      targetId,
      viewerId: member(c).id,
      cursor,
      limit,
    });
    return c.json(wireCaseReports(page), 200);
  });

  app.openapi({ ...resolveCaseRoute, middleware: moderator }, async (c) => {
    const { targetType, targetId } = c.req.valid("param");
    const { outcome, note } = c.req.valid("json");
    const { actorId, context } = actor(c);
    const result = await resolveModerationCase(context, {
      targetType,
      targetId,
      outcome,
      note,
      actorId,
      emailLocale: localeFromRequest(c.req.raw.headers),
    });
    return c.json(
      { targetType: result.targetType, targetId: result.targetId, resolved: result.resolved },
      200,
    );
  });

  app.openapi({ ...removePostRoute, middleware: moderator }, async (c) => {
    const { postId } = c.req.valid("param");
    const { reason } = c.req.valid("json");
    const { context, ...who } = actor(c);
    await removePost(context, { postId, reason, ...who });
    return c.json({ postId, removed: true as const }, 200);
  });

  app.openapi({ ...restorePostRoute, middleware: moderator }, async (c) => {
    const { postId } = c.req.valid("param");
    const { note } = c.req.valid("json");
    const { context, ...who } = actor(c);
    await restorePost(context, { postId, note, ...who });
    return c.json({ postId, restored: true as const }, 200);
  });

  app.openapi({ ...purgeLinkCardRoute, middleware: moderator }, async (c) => {
    const { url, reason } = c.req.valid("json");
    const services = c.get("services");
    const result = await purgeLinkCard(services.db, services.storage, {
      url,
      reason,
      actorId: member(c).id,
    });
    return c.json({ url: result.url, purged: result.purged }, 200);
  });

  app.openapi({ ...suspendUserRoute, middleware: moderator }, async (c) => {
    const { userId } = c.req.valid("param");
    const { reason, durationSeconds } = c.req.valid("json");
    const { context, ...who } = actor(c);
    const banExpires = await suspendUser(context, { userId, reason, durationSeconds, ...who });
    return c.json({ userId, suspended: true as const, banExpires: banExpires.toISOString() }, 200);
  });

  app.openapi({ ...banUserRoute, middleware: staff }, async (c) => {
    const { userId } = c.req.valid("param");
    const { reason } = c.req.valid("json");
    const { context, ...who } = actor(c);
    await banUser(context, { userId, reason, ...who });
    return c.json({ userId, banned: true as const }, 200);
  });

  app.openapi({ ...unbanUserRoute, middleware: staff }, async (c) => {
    const { userId } = c.req.valid("param");
    const { note } = c.req.valid("json");
    const { context, ...who } = actor(c);
    await unbanUser(context, { userId, note, ...who });
    return c.json({ userId, unbanned: true as const }, 200);
  });

  app.openapi({ ...setRoleRoute, middleware: staff }, async (c) => {
    const { userId } = c.req.valid("param");
    const { role } = c.req.valid("json");
    const { context, ...who } = actor(c);
    await setRole(context, { userId, role, ...who });
    return c.json({ userId, role }, 200);
  });

  app.openapi({ ...listTeamRoute, middleware: staff }, async (c) =>
    c.json(wireRoster(await listModerationTeam(c.get("services").db, member(c).id)), 200),
  );

  // No `noNulInput`: a NUL in `q` answers no accounts, not a refusal.
  app.openapi(
    {
      ...searchModerationUsersRoute,
      middleware: [...gates("staff"), rateLimit(RATE_LIMITS.search)],
    },
    async (c) => {
      const { q } = c.req.valid("query");
      const result = await searchModerationUsers(c.get("services").db, q, member(c).id);
      return c.json(wireRoster(result), 200);
    },
  );

  app.openapi({ ...listAuditLogRoute, middleware: staff }, async (c) => {
    const { cursor, limit } = c.req.valid("query");
    const page = await listAuditLog(c.get("services").db, {
      cursor,
      limit,
      viewerId: member(c).id,
    });
    return c.json(wireAuditLog(page), 200);
  });
}
