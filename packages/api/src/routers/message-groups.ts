import { z } from "zod";
import { GROUP_MEMBER_LIMIT, GROUP_NAME_MAX_LENGTH } from "../constants.js";
import {
  createGroupAndPublish,
  inviteAndPublish,
  joinAndPublish,
  leaveAndPublish,
  removeMemberAndPublish,
  renameAndPublish,
} from "../message-service.js";
import { RATE_LIMITS } from "../rate-limit.js";
import { textInput } from "../text-input.js";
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
    .handler(({ input, context }) => createGroupAndPublish(context, context.user.id, input)),

  invite: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.follow))
    .input(groupInput.extend({ userId: z.string().min(1) }))
    .handler(({ input, context }) => inviteAndPublish(context, context.user.id, input)),

  join: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.follow))
    .input(groupInput.extend({ confirmBlocked: z.boolean().default(false) }))
    .handler(({ input, context }) => joinAndPublish(context, context.user.id, input)),

  renameGroup: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.follow))
    .input(groupInput.extend({ name: groupName }))
    .handler(({ input, context }) => renameAndPublish(context, context.user.id, input)),

  leaveGroup: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.follow))
    .input(groupInput)
    .handler(({ input, context }) =>
      leaveAndPublish(context, context.user.id, input.conversationId),
    ),

  removeMember: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.follow))
    .input(groupInput.extend({ userId: z.string().min(1) }))
    .handler(({ input, context }) => removeMemberAndPublish(context, context.user.id, input)),
};
