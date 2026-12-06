import { z } from "zod";
import { GROUP_MEMBER_LIMIT, GROUP_NAME_MAX_LENGTH } from "../../constants.js";
import { publishMessageEvent } from "../../message-events.js";
import { RATE_LIMITS } from "../../rate-limit.js";
import { textInput } from "../../text-input.js";
import {
  createGroup,
  inviteToGroup,
  joinGroup,
  leaveGroup,
  removeGroupMember,
  renameGroup,
} from "../message-groups.js";
import { notifyConversation } from "../message-shared.js";
import { guardedProtectedProcedure, rateLimit } from "../procedures.js";

/** The group procedure group on Postgres; the events fire after each commit. */
const groupInput = z.object({ conversationId: z.uuid() });
const groupName = textInput(z.string().trim().min(1).max(GROUP_NAME_MAX_LENGTH));

export const messageGroupRouter = {
  createGroup: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.follow))
    .input(
      z.object({
        name: groupName,
        recipientIds: z
          .array(z.string().min(1))
          .min(1)
          .max(GROUP_MEMBER_LIMIT - 1),
      }),
    )
    .handler(async ({ input, context }) => {
      const created = await createGroup(context.db, {
        creatorId: context.user.id,
        name: input.name,
        recipientIds: [...new Set(input.recipientIds)],
      });
      await Promise.all(
        [context.user.id, ...new Set(input.recipientIds)].map((userId) =>
          publishMessageEvent(context.messageNotifier, userId, {
            kind: "conversation",
            conversationId: created.conversationId,
          }),
        ),
      );
      return created;
    }),

  invite: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.follow))
    .input(groupInput.extend({ userId: z.string().min(1) }))
    .handler(async ({ input, context }) => {
      const invited = await inviteToGroup(context.db, {
        conversationId: input.conversationId,
        actorId: context.user.id,
        userId: input.userId,
      });
      if (invited.changed) {
        await publishMessageEvent(context.messageNotifier, input.userId, {
          kind: "conversation",
          conversationId: input.conversationId,
        });
      }
      return { conversationId: invited.conversationId };
    }),

  join: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.follow))
    .input(groupInput.extend({ confirmBlocked: z.boolean().default(false) }))
    .handler(async ({ input, context }) => {
      const joined = await joinGroup(context.db, {
        conversationId: input.conversationId,
        userId: context.user.id,
        confirmBlocked: input.confirmBlocked,
      });
      if (!joined.requiresConfirmation) {
        await notifyConversation(context, input.conversationId, "conversation");
      }
      return joined;
    }),

  renameGroup: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.follow))
    .input(groupInput.extend({ name: groupName }))
    .handler(async ({ input, context }) => {
      const renamed = await renameGroup(context.db, {
        conversationId: input.conversationId,
        actorId: context.user.id,
        name: input.name,
      });
      await notifyConversation(context, input.conversationId, "conversation");
      return renamed;
    }),

  leaveGroup: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.follow))
    .input(groupInput)
    .handler(async ({ input, context }) => {
      const left = await leaveGroup(context.db, input.conversationId, context.user.id);
      await publishMessageEvent(context.messageNotifier, context.user.id, {
        kind: "revoked",
        conversationId: input.conversationId,
      });
      await notifyConversation(context, input.conversationId, "conversation");
      return left;
    }),

  removeMember: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.follow))
    .input(groupInput.extend({ userId: z.string().min(1) }))
    .handler(async ({ input, context }) => {
      const removed = await removeGroupMember(
        context.db,
        input.conversationId,
        context.user.id,
        input.userId,
      );
      await publishMessageEvent(context.messageNotifier, input.userId, {
        kind: "revoked",
        conversationId: input.conversationId,
      });
      await notifyConversation(context, input.conversationId, "conversation");
      return removed;
    }),
};
