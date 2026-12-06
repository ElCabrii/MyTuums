import { ORPCError } from "@orpc/server";
import { and, eq, sql } from "drizzle-orm";
import { conversation, user, video } from "@my-tuums/db/pg/schema";
import { z } from "zod";
import {
  CURSOR_MAX_ENCODED_LENGTH,
  MESSAGE_BODY_MAX_LENGTH,
  MESSAGE_IMAGE_MAX_COUNT,
  MESSAGE_PAGE_SIZE,
  MESSAGE_PAGE_SIZE_MAX,
  MESSAGE_VOICE_MAX_DURATION_MS,
} from "../../constants.js";
import {
  acceptVoiceAudio,
  messageMediaObjectKey,
  readMessageImages,
  type MessageVoiceType,
} from "../../message-media.js";
import { publishMessageEvent } from "../../message-events.js";
import { mediaPathFor } from "../../image.js";
import { RATE_LIMITS } from "../../rate-limit.js";
import { textInput } from "../../text-input.js";
import { beginMediaUpload } from "../media-intents.js";
import { messageGroupRouter } from "./message-groups.js";
import {
  acceptMessageRequest,
  conversationWithUser,
  declineMessageRequest,
  deleteMessage,
  getMessageThread,
  hideConversation,
  listConversations,
  listMessageRequests,
  markMessageRead,
  messageUnreadCount,
  sendMessage,
} from "../messages.js";
import { joinedGroup, notifyConversation } from "../message-shared.js";
import { requireStorage } from "../profile-media.js";
import { blockedBetween, effectivelyBanned } from "../visibility.js";
import { guardedProtectedProcedure, rateLimit } from "../procedures.js";

/** The `message` procedure group on Postgres: send, lists, thread, actions. */
const pagedInput = z.object({
  cursor: z.string().max(CURSOR_MAX_ENCODED_LENGTH).optional(),
  limit: z.number().int().min(1).max(MESSAGE_PAGE_SIZE_MAX).default(MESSAGE_PAGE_SIZE),
});

const sendInput = z
  .object({
    recipientId: z.string().min(1).optional(),
    conversationId: z.uuid().optional(),
    body: textInput(z.string().trim().max(MESSAGE_BODY_MAX_LENGTH)).default(""),
    images: z.array(z.instanceof(File)).max(MESSAGE_IMAGE_MAX_COUNT).default([]),
    voice: z.instanceof(File).optional(),
    voiceDurationMs: z
      .number()
      .int()
      .min(1)
      .max(MESSAGE_VOICE_MAX_DURATION_MS + 2000)
      .optional(),
    videoId: z.uuid().optional(),
  })
  .refine(({ recipientId, conversationId }) => Boolean(recipientId || conversationId), {
    error: "Choose a conversation.",
    path: ["conversationId"],
  })
  .refine(
    ({ images, voice, videoId }) =>
      Number(images.length > 0) + Number(Boolean(voice)) + Number(Boolean(videoId)) <= 1,
    { error: "A message can contain one media kind.", path: ["images"] },
  )
  .refine(
    ({ body, images, voice, videoId }) =>
      Boolean(body) || images.length > 0 || Boolean(voice) || Boolean(videoId),
    {
      error: "Write a message or attach media.",
      path: ["body"],
    },
  )
  .refine(({ voice, voiceDurationMs }) => !voice || voiceDurationMs !== undefined, {
    error: "A voice note needs its recorded duration.",
    path: ["voiceDurationMs"],
  });

export const messageRouter = {
  ...messageGroupRouter,

  /**
   * Sends one message — text, image group, voice note or Stream video — to a
   * joined group by conversationId, or a direct recipient. Media validation
   * and storage happen here, behind a durable intent; the conversation,
   * participants, message, attachments and ordering cursor commit in the
   * Postgres transaction. The video job dispatches after that commit.
   */
  send: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.messageSend))
    .input(sendInput)
    .handler(async ({ input, context }) => {
      const senderId = context.user.id;
      const recipientId = input.recipientId ?? "";
      if (recipientId === senderId) {
        throw new ORPCError("BAD_REQUEST", { message: "You can't message yourself." });
      }

      // D1's courtesy read, in its order: banned sender, then a direct
      // recipient that is missing or blocked, then group membership. Every
      // one of these refuses before any byte is stored.
      const groupId = input.recipientId ? undefined : input.conversationId;
      const [state] = await context.db
        .select({
          recipientExists:
            sql<boolean>`exists (select 1 from ${user} where ${user.id} = ${recipientId})`.mapWith(
              Boolean,
            ),
          blocked: blockedBetween(senderId, recipientId).mapWith(Boolean),
          senderBanned:
            sql<boolean>`exists (select 1 from ${user} where ${user.id} = ${senderId} and ${effectivelyBanned})`.mapWith(
              Boolean,
            ),
        })
        .from(user)
        .where(eq(user.id, senderId))
        .limit(1);
      if (!state || state.senderBanned) {
        throw new ORPCError("FORBIDDEN", { message: "Your account can't send messages." });
      }
      if (!groupId && (!state.recipientExists || state.blocked)) {
        // One message for both: a block must not be revealed.
        throw new ORPCError("NOT_FOUND", { message: "No such user." });
      }
      if (groupId) {
        const [membership] = await context.db
          .select({ id: conversation.id })
          .from(conversation)
          .where(and(eq(conversation.id, groupId), joinedGroup(groupId, senderId)));
        if (!membership) throw new ORPCError("NOT_FOUND");
      }

      const messageId = crypto.randomUUID();
      const stagedImages = input.images.length
        ? (
            await readMessageImages(input.images, (reason) => {
              throw new ORPCError("BAD_REQUEST", {
                message:
                  reason === "size" || reason === "total"
                    ? "Those images are too large."
                    : reason === "type"
                      ? "That image format isn't supported."
                      : "That file doesn't look like an image.",
              });
            })
          ).map((image) => {
            const attachmentId = crypto.randomUUID();
            return {
              ...image,
              attachmentId,
              key: messageMediaObjectKey(messageId, attachmentId, image.type),
            };
          })
        : [];
      let stagedVoice: {
        attachmentId: string;
        key: string;
        bytes: Uint8Array;
        type: MessageVoiceType;
        durationMs: number;
      } | null = null;
      if (input.voice) {
        const bytes = new Uint8Array(await input.voice.arrayBuffer());
        const verdict = acceptVoiceAudio(bytes, input.voice.type);
        if (!verdict.ok || !verdict.type || input.voiceDurationMs === undefined) {
          throw new ORPCError("BAD_REQUEST", {
            message:
              !verdict.ok && verdict.reason === "size"
                ? "That voice message is too large."
                : "That file doesn't look like a voice message.",
          });
        }
        const attachmentId = crypto.randomUUID();
        stagedVoice = {
          attachmentId,
          key: messageMediaObjectKey(messageId, attachmentId, verdict.type),
          bytes,
          type: verdict.type,
          durationMs: input.voiceDurationMs,
        };
      }

      // The courtesy video read D1 does before its batch: an unowned, not
      // uploaded or expired video refuses with BAD_REQUEST here, while a
      // cancellation that lands after this read is the transaction's
      // NOT_FOUND (matching D1's latch).
      if (input.videoId) {
        const [row] = await context.db
          .select({
            id: video.id,
            state: video.state,
            expiresAt: video.expiresAt,
          })
          .from(video)
          .where(and(eq(video.id, input.videoId), eq(video.authorId, senderId)))
          .limit(1);
        if (!row || row.state !== "uploaded" || row.expiresAt.getTime() <= Date.now()) {
          throw new ORPCError("BAD_REQUEST", {
            message: "That video is no longer available. Upload it again.",
          });
        }
      }

      const stagedBlobs = [...stagedImages, ...(stagedVoice ? [stagedVoice] : [])];
      const storage = stagedBlobs.length > 0 ? requireStorage(context) : null;
      const uploadId =
        stagedBlobs.length > 0
          ? await beginMediaUpload(
              context.db,
              `message:${messageId}`,
              stagedBlobs.map(({ key }) => mediaPathFor(key)),
            )
          : null;
      if (storage) {
        try {
          for (const blob of stagedBlobs) {
            await storage.put(blob.key, blob.bytes, blob.type);
          }
        } catch {
          // The intent survives for recovery to clean every attempted key.
          throw new ORPCError("INTERNAL_SERVER_ERROR", {
            message: "Failed to store the attachment.",
          });
        }
      }

      const sent = await sendMessage(context.db, {
        senderId,
        messageId,
        recipientId: input.recipientId ?? null,
        conversationId: input.conversationId ?? null,
        body: input.body,
        attachments: [
          ...stagedImages.map((image, position) => ({
            id: image.attachmentId,
            kind: "image" as const,
            mediaPath: mediaPathFor(image.key),
            contentType: image.type,
            byteSize: image.bytes.byteLength,
            position,
            width: image.width,
            height: image.height,
          })),
          ...(stagedVoice
            ? [
                {
                  id: stagedVoice.attachmentId,
                  kind: "voice" as const,
                  mediaPath: mediaPathFor(stagedVoice.key),
                  contentType: stagedVoice.type,
                  byteSize: stagedVoice.bytes.byteLength,
                  position: 0,
                  durationMs: stagedVoice.durationMs,
                },
              ]
            : []),
        ],
        uploadId,
        videoId: input.videoId ?? null,
        videoPrechecked: Boolean(input.videoId),
      });

      // Commit first; the Workflow's own recovery owns a missing dispatch.
      if (input.videoId) {
        await context.videoJobs?.dispatch(`video-${input.videoId}`).catch(() => {
          console.error({ event: "job_dispatch_deferred", jobId: `video-${input.videoId}` });
        });
      }

      await notifyConversation(context, sent.conversationId, "message");
      return sent;
    }),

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
    .handler(async ({ input, context }) => {
      const accepted = await acceptMessageRequest(
        context.db,
        context.user.id,
        input.conversationId,
      );
      await publishMessageEvent(context.messageNotifier, context.user.id, {
        kind: "conversation",
        conversationId: input.conversationId,
      });
      return accepted;
    }),

  /** Declines a message request; the conversation hides for the caller only. */
  decline: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.follow))
    .input(z.object({ conversationId: z.uuid() }))
    .handler(async ({ input, context }) => {
      const declined = await declineMessageRequest(
        context.db,
        context.user.id,
        input.conversationId,
      );
      await publishMessageEvent(context.messageNotifier, context.user.id, {
        kind: "conversation",
        conversationId: input.conversationId,
      });
      return declined;
    }),

  /** Hides a conversation from the caller's inbox; idempotent. */
  hide: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.follow))
    .input(z.object({ conversationId: z.uuid() }))
    .handler(async ({ input, context }) => {
      const hidden = await hideConversation(context.db, context.user.id, input.conversationId);
      await publishMessageEvent(context.messageNotifier, context.user.id, {
        kind: "conversation",
        conversationId: input.conversationId,
      });
      return hidden;
    }),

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
    .handler(async ({ input, context }) => {
      const read = await markMessageRead(context.db, {
        viewerId: context.user.id,
        conversationId: input.conversationId,
        lastSeenMessageId: input.lastSeenMessageId,
      });
      if (read.advanced) {
        await publishMessageEvent(context.messageNotifier, context.user.id, {
          kind: "read",
          conversationId: input.conversationId,
        });
      }
      return read;
    }),

  /** Tombstones one of the caller's own messages; idempotent. */
  deleteMessage: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.messageSend))
    .input(z.object({ messageId: z.uuid() }))
    .handler(async ({ input, context }) => {
      const row = await deleteMessage(context.db, context.user.id, input.messageId);
      await notifyConversation(context, row.conversationId, "message");
      return row;
    }),
};
