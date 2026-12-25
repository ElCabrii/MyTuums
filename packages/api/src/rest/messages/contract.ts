import { createRoute, z } from "@hono/zod-openapi";
import { isReadableName } from "@my-tuums/auth/rules";
import {
  CURSOR_ID_MAX_LENGTH,
  CURSOR_MAX_ENCODED_LENGTH,
  GROUP_MEMBER_LIMIT,
  GROUP_NAME_MAX_LENGTH,
  MESSAGE_IMAGE_MAX_COUNT,
  MESSAGE_PAGE_SIZE,
  MESSAGE_PAGE_SIZE_MAX,
} from "../../constants.js";
import { checkSendMessage, sendMessageFields } from "../../message-input.js";
import { withoutEmptyParts } from "../posts/contract.js";
import { errorResponse, isoDateTime, jsonResponse, pageOf } from "../schema.js";
import { userCardSchema } from "../user-card.js";

const attachmentSchema = z.object({
  id: z.string(),
  kind: z.enum(["image", "voice", "video"]),
  url: z.string(),
  contentType: z.string(),
  byteSize: z.number().int(),
  position: z.number().int(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  durationMs: z.number().int().nullable(),
  video: z
    .object({
      state: z.enum([
        "uploading",
        "uploaded",
        "queued",
        "processing",
        "ready",
        "published",
        "failed",
        "cancelled",
        "deleted",
      ]),
      duration: z.number(),
      posterUrl: z.string(),
      previewUrl: z.string(),
      captionUrl: z.string().nullable(),
      captionLanguage: z.string().nullable(),
    })
    .nullable(),
});

/** The group a conversation is, or null for a one-to-one chat. */
const groupSchema = z.object({ name: z.string(), members: z.array(userCardSchema) }).nullable();

const lastMessageSchema = z
  .object({
    conversationId: z.string(),
    senderId: z.string(),
    /** Null once the message is deleted. */
    body: z.string().nullable(),
    /** The first live attachment's kind; null for text or a deleted message. */
    mediaKind: z.string().nullable(),
    createdAt: isoDateTime,
  })
  .nullable();

export const sentMessageSchema = z.object({
  id: z.string(),
  conversationId: z.string(),
  senderId: z.string(),
  createdAt: isoDateTime,
  body: z.string(),
  attachments: z.array(attachmentSchema),
});

const conversationItem = z.object({
  conversationId: z.string(),
  lastMessageAt: isoDateTime,
  lastReadAt: isoDateTime.nullable(),
  unreadCount: z.number().int(),
  user: userCardSchema.nullable(),
  group: groupSchema,
  lastMessage: lastMessageSchema,
});
export const conversationPageSchema = pageOf(conversationItem);

const requestItem = z.object({
  conversationId: z.string(),
  lastMessageAt: isoDateTime,
  user: userCardSchema.nullable(),
  group: groupSchema,
  lastMessage: lastMessageSchema,
});
export const messageRequestPageSchema = pageOf(requestItem);

const threadMessage = z.object({
  id: z.string(),
  senderId: z.string(),
  senderName: z.string(),
  /** The sender's account is deactivated or deleted: `senderId` and `senderName` are blank. */
  senderDeleted: z.boolean(),
  /** Null once the message is deleted. */
  body: z.string().nullable(),
  createdAt: isoDateTime,
  deletedAt: isoDateTime.nullable(),
  attachments: z.array(attachmentSchema),
});
export const threadPageSchema = pageOf(threadMessage).extend({
  conversationId: z.string(),
  lastReadAt: isoDateTime.nullable(),
  user: userCardSchema.nullable(),
  group: groupSchema,
  hidden: z.boolean(),
});

export const unreadCountSchema = z.object({
  unreadCount: z.number().int(),
  requestCount: z.number().int(),
});
export const conversationRefSchema = z.object({ conversationId: z.string() });
export const conversationWithUserSchema = z.object({
  conversationId: z.string().nullable(),
  hidden: z.boolean(),
  user: userCardSchema.nullable(),
});
export const readCursorSchema = z.object({
  lastReadAt: isoDateTime.nullable(),
  advanced: z.boolean(),
});
export const deletedMessageSchema = z.object({
  id: z.string(),
  conversationId: z.string(),
  deletedAt: isoDateTime.nullable(),
});
export const joinResultSchema = z.object({
  conversationId: z.string(),
  /** True when a block between you and a member needs `confirmBlocked` to join. */
  requiresConfirmation: z.boolean(),
});

const pageQuery = z.object({
  cursor: z.string().max(CURSOR_MAX_ENCODED_LENGTH).optional(),
  limit: z.coerce.number().int().min(1).max(MESSAGE_PAGE_SIZE_MAX).default(MESSAGE_PAGE_SIZE),
});
const conversationParam = z.object({ conversationId: z.uuid() });
const userIdValue = z.string().min(1).max(CURSOR_ID_MAX_LENGTH);
const memberParams = conversationParam.extend({ userId: userIdValue });
const groupName = z
  .string()
  .trim()
  .min(1)
  .max(GROUP_NAME_MAX_LENGTH)
  .refine((value) => value.length <= GROUP_NAME_MAX_LENGTH) // UTF-16 units, as the composer counts
  .refine(isReadableName);

/** One send: text, up to four images, a voice note or a video id; never two kinds. */
const sendForm = z.preprocess(
  withoutEmptyParts("body"),
  z
    .strictObject({
      ...sendMessageFields,
      recipientId: userIdValue.optional(),
      body: sendMessageFields.body.default(""),
      images: z
        .preprocess((value) => (value instanceof File ? [value] : value), sendMessageFields.images)
        .openapi({
          type: "array",
          items: { type: "string", format: "binary" },
          maxItems: MESSAGE_IMAGE_MAX_COUNT,
          description: "Ordered images, each sent as a separate images part.",
        }),
      voice: z.optional(sendMessageFields.voice).openapi({ type: "string", format: "binary" }),
      voiceDurationMs: z.coerce
        .number()
        .pipe(sendMessageFields.voiceDurationMs.unwrap())
        .optional()
        .openapi({ type: "integer", description: "Recorded length; required with a voice file." }),
    })
    .superRefine(checkSendMessage),
);

const tags = ["messages"];
const readErrors = {
  400: errorResponse("Invalid input or cursor"),
  401: errorResponse("Not signed in"),
  403: errorResponse("Legal consent or onboarding required"),
  429: errorResponse("Rate limited"),
};
const writeErrors = {
  ...readErrors,
  403: errorResponse("Cross-origin write refused, or consent or onboarding required"),
  503: errorResponse("Writes paused"),
};
const hiddenConversation = errorResponse("No such conversation, or one the caller is not in");

export const sendMessageRoute = createRoute({
  method: "post",
  path: "/api/v1/messages",
  operationId: "sendMessage",
  summary: "Send a direct message (recipientId) or a group message (conversationId)",
  tags,
  request: { body: { content: { "multipart/form-data": { schema: sendForm } }, required: true } },
  responses: {
    200: jsonResponse(sentMessageSchema, "The stored message"),
    ...writeErrors,
    403: errorResponse("Banned sender, cross-origin write, or consent/onboarding required"),
    404: errorResponse("No such user (also a block), or a group the caller has not joined"),
    413: errorResponse("Body too large"),
    501: errorResponse("Image storage not configured"),
  },
});

export const listConversationsRoute = createRoute({
  method: "get",
  path: "/api/v1/conversations",
  operationId: "listConversations",
  summary: "The inbox: active conversations, newest activity first",
  tags,
  request: { query: pageQuery },
  responses: { 200: jsonResponse(conversationPageSchema, "One page"), ...readErrors },
});

export const listMessageRequestsRoute = createRoute({
  method: "get",
  path: "/api/v1/message-requests",
  operationId: "listMessageRequests",
  summary: "Pending message requests and group invitations",
  tags,
  request: { query: pageQuery },
  responses: { 200: jsonResponse(messageRequestPageSchema, "One page"), ...readErrors },
});

export const listThreadRoute = createRoute({
  method: "get",
  path: "/api/v1/conversations/{conversationId}/messages",
  operationId: "listThread",
  summary: "One conversation's messages, newest first",
  tags,
  request: { params: conversationParam, query: pageQuery },
  responses: {
    200: jsonResponse(threadPageSchema, "The header and one page of messages"),
    ...readErrors,
    404: hiddenConversation,
  },
});

export const unreadCountRoute = createRoute({
  method: "get",
  path: "/api/v1/messages/unread-count",
  operationId: "getMessageUnreadCount",
  summary: "The unread badge and the pending-request count",
  tags,
  responses: { 200: jsonResponse(unreadCountSchema, "Both counts"), ...readErrors },
});

export const conversationWithUserRoute = createRoute({
  method: "get",
  path: "/api/v1/users/{userId}/conversation",
  operationId: "getConversationWithUser",
  summary: "The one-to-one conversation with a user, if any (null across a block)",
  tags,
  request: { params: z.object({ userId: userIdValue }) },
  responses: {
    200: jsonResponse(conversationWithUserSchema, "The conversation id, if any"),
    ...readErrors,
  },
});

export const acceptMessageRequestRoute = createRoute({
  method: "put",
  path: "/api/v1/message-requests/{conversationId}/accept",
  operationId: "acceptMessageRequest",
  summary: "Move a pending request into the inbox",
  tags,
  request: { params: conversationParam },
  responses: {
    200: jsonResponse(conversationRefSchema, "The accepted conversation"),
    ...writeErrors,
    404: errorResponse("No such message request"),
  },
});

export const declineMessageRequestRoute = createRoute({
  method: "delete",
  path: "/api/v1/message-requests/{conversationId}",
  operationId: "declineMessageRequest",
  summary: "Decline a request; it hides for the caller only",
  tags,
  request: { params: conversationParam },
  responses: {
    200: jsonResponse(conversationRefSchema, "The declined conversation"),
    ...writeErrors,
    404: errorResponse("No such message request"),
  },
});

export const hideConversationRoute = createRoute({
  method: "delete",
  path: "/api/v1/conversations/{conversationId}",
  operationId: "hideConversation",
  summary: "Hide a conversation from the caller's inbox (idempotent)",
  tags,
  request: { params: conversationParam },
  responses: {
    200: jsonResponse(conversationRefSchema, "The hidden conversation"),
    ...writeErrors,
    404: hiddenConversation,
  },
});

export const markReadRoute = createRoute({
  method: "put",
  path: "/api/v1/conversations/{conversationId}/read-cursor",
  operationId: "markConversationRead",
  summary: "Advance the read cursor through one seen message, never backwards",
  tags,
  request: {
    params: conversationParam,
    body: {
      ...jsonResponse(z.object({ lastSeenMessageId: z.uuid() }), "The last message seen"),
      required: true,
    },
  },
  responses: {
    200: jsonResponse(readCursorSchema, "The cursor and whether it moved"),
    ...writeErrors,
    404: hiddenConversation,
  },
});

export const deleteMessageRoute = createRoute({
  method: "delete",
  path: "/api/v1/messages/{messageId}",
  operationId: "deleteMessage",
  summary: "Tombstone one of the caller's own messages (idempotent)",
  tags,
  request: { params: z.object({ messageId: z.uuid() }) },
  responses: {
    200: jsonResponse(deletedMessageSchema, "The tombstoned message"),
    ...writeErrors,
    404: errorResponse("No such message of the caller's"),
  },
});

export const createGroupRoute = createRoute({
  method: "post",
  path: "/api/v1/groups",
  operationId: "createGroup",
  summary: "Create a group and invite its first members",
  tags,
  request: {
    body: {
      ...jsonResponse(
        z.object({
          name: groupName,
          recipientIds: z
            .array(userIdValue)
            .min(1)
            .max(GROUP_MEMBER_LIMIT - 1),
        }),
        "Name and invitees",
      ),
      required: true,
    },
  },
  responses: {
    200: jsonResponse(conversationRefSchema, "The new group's conversation"),
    ...writeErrors,
  },
});

export const renameGroupRoute = createRoute({
  method: "patch",
  path: "/api/v1/groups/{conversationId}",
  operationId: "renameGroup",
  summary: "Rename a group the caller has joined",
  tags,
  request: {
    params: conversationParam,
    body: { ...jsonResponse(z.object({ name: groupName }), "The new name"), required: true },
  },
  responses: {
    200: jsonResponse(conversationRefSchema, "The renamed group"),
    ...writeErrors,
    404: errorResponse("No such group, or one the caller has not joined"),
  },
});

export const inviteToGroupRoute = createRoute({
  method: "put",
  path: "/api/v1/groups/{conversationId}/invitations/{userId}",
  operationId: "inviteToGroup",
  summary: "Invite a user to a group (idempotent)",
  tags,
  request: { params: memberParams },
  responses: {
    200: jsonResponse(conversationRefSchema, "The group"),
    ...writeErrors,
    404: errorResponse("No such group, or one the caller has not joined"),
  },
});

export const joinGroupRoute = createRoute({
  method: "put",
  path: "/api/v1/groups/{conversationId}/members/me",
  operationId: "joinGroup",
  summary: "Accept a group invitation",
  tags,
  request: {
    params: conversationParam,
    body: {
      ...jsonResponse(
        z.object({ confirmBlocked: z.boolean().default(false) }),
        "Whether to join despite a blocked member",
      ),
      required: true,
    },
  },
  responses: {
    200: jsonResponse(joinResultSchema, "Joined, or asking for confirmBlocked"),
    ...writeErrors,
    409: errorResponse("The invitation is gone or the group is full"),
  },
});

export const leaveGroupRoute = createRoute({
  method: "delete",
  path: "/api/v1/groups/{conversationId}/members/me",
  operationId: "leaveGroup",
  summary: "Leave a group",
  tags,
  request: { params: conversationParam },
  responses: {
    200: jsonResponse(conversationRefSchema, "The group left"),
    ...writeErrors,
    404: errorResponse("No such group, or one the caller has not joined"),
  },
});

export const removeGroupMemberRoute = createRoute({
  method: "delete",
  path: "/api/v1/groups/{conversationId}/members/{userId}",
  operationId: "removeGroupMember",
  summary: "Remove a member from a group the caller has joined",
  tags,
  request: { params: memberParams },
  responses: {
    200: jsonResponse(conversationRefSchema, "The group"),
    ...writeErrors,
    404: errorResponse("No such group or member"),
  },
});

export const messageRoutes = [
  sendMessageRoute,
  listConversationsRoute,
  listMessageRequestsRoute,
  listThreadRoute,
  unreadCountRoute,
  conversationWithUserRoute,
  acceptMessageRequestRoute,
  declineMessageRequestRoute,
  hideConversationRoute,
  markReadRoute,
  deleteMessageRoute,
  createGroupRoute,
  renameGroupRoute,
  inviteToGroupRoute,
  joinGroupRoute,
  leaveGroupRoute,
  removeGroupMemberRoute,
] as const;
