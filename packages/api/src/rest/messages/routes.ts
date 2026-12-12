import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import { AppError } from "../../errors.js";
import {
  acceptRequestAndPublish,
  createGroupAndPublish,
  declineRequestAndPublish,
  deleteMessageAndNotify,
  hideConversationAndPublish,
  inviteAndPublish,
  joinAndPublish,
  leaveAndPublish,
  markReadAndPublish,
  removeMemberAndPublish,
  renameAndPublish,
  sendMessageWithMedia,
} from "../../message-service.js";
import {
  conversationWithUser,
  getMessageThread,
  listConversations,
  listMessageRequests,
  messageUnreadCount,
} from "../../messages.js";
import { RATE_LIMITS, type RateLimitPolicy } from "../../rate-limit.js";
import {
  noNulInput,
  rateLimit,
  requireLegalConsent,
  requireOnboarding,
  requireSignedIn,
  type RestEnv,
} from "../middleware.js";
import {
  acceptMessageRequestRoute,
  conversationWithUserRoute,
  createGroupRoute,
  declineMessageRequestRoute,
  deleteMessageRoute,
  hideConversationRoute,
  inviteToGroupRoute,
  joinGroupRoute,
  leaveGroupRoute,
  listConversationsRoute,
  listMessageRequestsRoute,
  listThreadRoute,
  markReadRoute,
  removeGroupMemberRoute,
  renameGroupRoute,
  sendMessageRoute,
  unreadCountRoute,
} from "./contract.js";
import {
  wireConversation,
  wireDeletedMessage,
  wireMessageRequest,
  wireReadCursor,
  wireSentMessage,
  wireThread,
} from "./wire.js";

function member(c: Context<RestEnv>) {
  const user = c.get("user");
  if (!user) throw new AppError("UNAUTHORIZED");
  return user;
}

/**
 * Message routes carry the oRPC `message.*` gates exactly: session, consent,
 * onboarding, the same rate-limit policy, the NUL refusal. There is no
 * `refuseBanned`: oRPC never had one here, a banned sender's send answers
 * "Your account can't send messages." from the shared service, and the group
 * writes refuse an ineligible account themselves.
 */
export function registerMessageRoutes(app: OpenAPIHono<RestEnv>) {
  const gated = (policy: RateLimitPolicy) => [
    requireSignedIn(),
    requireLegalConsent(),
    requireOnboarding(),
    rateLimit(policy),
    noNulInput(),
  ];
  const read = gated(RATE_LIMITS.read);
  const act = gated(RATE_LIMITS.follow);

  app.openapi({ ...sendMessageRoute, middleware: gated(RATE_LIMITS.messageSend) }, async (c) =>
    c.json(
      wireSentMessage(
        await sendMessageWithMedia(c.get("services"), member(c).id, c.req.valid("form")),
      ),
      200,
    ),
  );

  app.openapi({ ...listConversationsRoute, middleware: read }, async (c) => {
    const page = await listConversations(c.get("services").db, {
      ...c.req.valid("query"),
      viewerId: member(c).id,
    });
    return c.json({ items: page.items.map(wireConversation), nextCursor: page.nextCursor }, 200);
  });

  app.openapi({ ...listMessageRequestsRoute, middleware: read }, async (c) => {
    const page = await listMessageRequests(c.get("services").db, {
      ...c.req.valid("query"),
      viewerId: member(c).id,
    });
    return c.json({ items: page.items.map(wireMessageRequest), nextCursor: page.nextCursor }, 200);
  });

  app.openapi({ ...listThreadRoute, middleware: read }, async (c) => {
    const { conversationId } = c.req.valid("param");
    const thread = await getMessageThread(c.get("services").db, {
      ...c.req.valid("query"),
      conversationId,
      viewerId: member(c).id,
    });
    return c.json(wireThread(thread), 200);
  });

  app.openapi({ ...unreadCountRoute, middleware: read }, async (c) => {
    const { unreadCount, requestCount } = await messageUnreadCount(
      c.get("services").db,
      member(c).id,
    );
    return c.json({ unreadCount, requestCount }, 200);
  });

  app.openapi({ ...conversationWithUserRoute, middleware: read }, async (c) => {
    const { userId } = c.req.valid("param");
    const found = await conversationWithUser(c.get("services").db, member(c).id, userId);
    return c.json(
      {
        conversationId: found.conversationId,
        hidden: found.hidden,
        user: found.user
          ? {
              id: found.user.id,
              name: found.user.name,
              username: found.user.username,
              displayUsername: found.user.displayUsername,
              image: found.user.image,
            }
          : null,
      },
      200,
    );
  });

  app.openapi({ ...acceptMessageRequestRoute, middleware: act }, async (c) => {
    const { conversationId } = c.req.valid("param");
    const accepted = await acceptRequestAndPublish(c.get("services"), member(c).id, conversationId);
    return c.json({ conversationId: accepted.conversationId }, 200);
  });

  app.openapi({ ...declineMessageRequestRoute, middleware: act }, async (c) => {
    const { conversationId } = c.req.valid("param");
    const declined = await declineRequestAndPublish(
      c.get("services"),
      member(c).id,
      conversationId,
    );
    return c.json({ conversationId: declined.conversationId }, 200);
  });

  app.openapi({ ...hideConversationRoute, middleware: act }, async (c) => {
    const { conversationId } = c.req.valid("param");
    const hidden = await hideConversationAndPublish(
      c.get("services"),
      member(c).id,
      conversationId,
    );
    return c.json({ conversationId: hidden.conversationId }, 200);
  });

  app.openapi({ ...markReadRoute, middleware: gated(RATE_LIMITS.markRead) }, async (c) => {
    const { conversationId } = c.req.valid("param");
    const { lastSeenMessageId } = c.req.valid("json");
    const result = await markReadAndPublish(c.get("services"), {
      viewerId: member(c).id,
      conversationId,
      lastSeenMessageId,
    });
    return c.json(wireReadCursor(result), 200);
  });

  app.openapi({ ...deleteMessageRoute, middleware: gated(RATE_LIMITS.messageSend) }, async (c) => {
    const { messageId } = c.req.valid("param");
    const row = await deleteMessageAndNotify(c.get("services"), member(c).id, messageId);
    return c.json(wireDeletedMessage(row), 200);
  });

  app.openapi({ ...createGroupRoute, middleware: act }, async (c) => {
    const created = await createGroupAndPublish(
      c.get("services"),
      member(c).id,
      c.req.valid("json"),
    );
    return c.json({ conversationId: created.conversationId }, 200);
  });

  app.openapi({ ...renameGroupRoute, middleware: act }, async (c) => {
    const { conversationId } = c.req.valid("param");
    const { name } = c.req.valid("json");
    const renamed = await renameAndPublish(c.get("services"), member(c).id, {
      conversationId,
      name,
    });
    return c.json({ conversationId: renamed.conversationId }, 200);
  });

  app.openapi({ ...inviteToGroupRoute, middleware: act }, async (c) => {
    const invited = await inviteAndPublish(c.get("services"), member(c).id, c.req.valid("param"));
    return c.json({ conversationId: invited.conversationId }, 200);
  });

  app.openapi({ ...joinGroupRoute, middleware: act }, async (c) => {
    const { conversationId } = c.req.valid("param");
    const { confirmBlocked } = c.req.valid("json");
    const joined = await joinAndPublish(c.get("services"), member(c).id, {
      conversationId,
      confirmBlocked,
    });
    return c.json(
      { conversationId: joined.conversationId, requiresConfirmation: joined.requiresConfirmation },
      200,
    );
  });

  // Registered before the `{userId}` route so "me" is never read as a user id.
  app.openapi({ ...leaveGroupRoute, middleware: act }, async (c) => {
    const { conversationId } = c.req.valid("param");
    const left = await leaveAndPublish(c.get("services"), member(c).id, conversationId);
    return c.json({ conversationId: left.conversationId }, 200);
  });

  app.openapi({ ...removeGroupMemberRoute, middleware: act }, async (c) => {
    const removed = await removeMemberAndPublish(
      c.get("services"),
      member(c).id,
      c.req.valid("param"),
    );
    return c.json({ conversationId: removed.conversationId }, 200);
  });
}
