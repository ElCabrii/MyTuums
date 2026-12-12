import { z } from "zod";
import {
  CURSOR_MAX_ENCODED_LENGTH,
  MESSAGE_BODY_MAX_LENGTH,
  MESSAGE_PAGE_SIZE,
  MESSAGE_PAGE_SIZE_MAX,
} from "../constants.js";
import { checkSendMessage, sendMessageFields } from "../message-input.js";
import {
  acceptRequestAndPublish,
  declineRequestAndPublish,
  deleteMessageAndNotify,
  hideConversationAndPublish,
  markReadAndPublish,
  sendMessageWithMedia,
} from "../message-service.js";
import { RATE_LIMITS } from "../rate-limit.js";
import { textInput } from "../text-input.js";
import { messageGroupRouter } from "./message-groups.js";
import {
  conversationWithUser,
  getMessageThread,
  listConversations,
  listMessageRequests,
  messageUnreadCount,
} from "../messages.js";
import { guardedProtectedProcedure, rateLimit } from "../procedures.js";

/** The `message` procedure group on Postgres: send, lists, thread, actions. */
const pagedInput = z.object({
  cursor: z.string().max(CURSOR_MAX_ENCODED_LENGTH).optional(),
  limit: z.number().int().min(1).max(MESSAGE_PAGE_SIZE_MAX).default(MESSAGE_PAGE_SIZE),
});

const sendInput = z
  .object({
    ...sendMessageFields,
    body: textInput(z.string().trim().max(MESSAGE_BODY_MAX_LENGTH)).default(""),
  })
  .superRefine(checkSendMessage);

export const messageRouter = {
  ...messageGroupRouter,

  /** Sends one message; `sendMessageWithMedia` is shared with REST `POST /messages`. */
  send: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.messageSend))
    .input(sendInput)
    .handler(({ input, context }) => sendMessageWithMedia(context, context.user.id, input)),

  /** The caller's inbox: active conversations, newest activity first. */
  conversations: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.read))
    .input(pagedInput)
    .handler(({ input, context }) =>
      listConversations(context.db, { ...input, viewerId: context.user.id }),
    ),

  /** The caller's pending message requests, newest activity first. */
  requests: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.read))
    .input(pagedInput)
    .handler(({ input, context }) =>
      listMessageRequests(context.db, { ...input, viewerId: context.user.id }),
    ),

  /** One conversation's messages, newest first, for an authorized participant. */
  thread: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.read))
    .input(pagedInput.extend({ conversationId: z.uuid() }))
    .handler(({ input, context }) =>
      getMessageThread(context.db, { ...input, viewerId: context.user.id }),
    ),

  /** The badge and the requests entry, in one statement. */
  unreadCount: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.read))
    .input(z.object({}))
    .handler(({ context }) => messageUnreadCount(context.db, context.user.id)),

  /** Moves a pending conversation into the inbox. */
  accept: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.follow))
    .input(z.object({ conversationId: z.uuid() }))
    .handler(({ input, context }) =>
      acceptRequestAndPublish(context, context.user.id, input.conversationId),
    ),

  /** Declines a message request; the conversation hides for the caller only. */
  decline: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.follow))
    .input(z.object({ conversationId: z.uuid() }))
    .handler(({ input, context }) =>
      declineRequestAndPublish(context, context.user.id, input.conversationId),
    ),

  /** Hides a conversation from the caller's inbox; idempotent. */
  hide: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.follow))
    .input(z.object({ conversationId: z.uuid() }))
    .handler(({ input, context }) =>
      hideConversationAndPublish(context, context.user.id, input.conversationId),
    ),

  /** The conversation with one user, if any; null across a block. */
  conversationWith: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.read))
    .input(z.object({ userId: z.string().min(1) }))
    .handler(({ input, context }) =>
      conversationWithUser(context.db, context.user.id, input.userId),
    ),

  /** Advances the caller's read cursor through one seen message, never backwards. */
  markRead: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.markRead))
    .input(z.object({ conversationId: z.uuid(), lastSeenMessageId: z.uuid() }))
    .handler(({ input, context }) =>
      markReadAndPublish(context, { ...input, viewerId: context.user.id }),
    ),

  /** Tombstones one of the caller's own messages; idempotent. */
  deleteMessage: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.messageSend))
    .input(z.object({ messageId: z.uuid() }))
    .handler(({ input, context }) =>
      deleteMessageAndNotify(context, context.user.id, input.messageId),
    ),
};
