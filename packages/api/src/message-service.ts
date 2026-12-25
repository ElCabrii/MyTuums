import { containsNullCharacter, NULL_CHARACTER_MESSAGE } from "@my-tuums/auth/rules";
import { and, eq, sql } from "drizzle-orm";
import { conversation, user, video } from "@my-tuums/db/schema";
import type { ApiServices } from "./context.js";
import { AppError } from "./errors.js";
import { mediaPathFor } from "./image.js";
import { beginMediaUpload } from "./media-intents.js";
import { publishMessageEvent } from "./message-events.js";
import type { SendMessageInput } from "./message-input.js";
import {
  createGroup,
  inviteToGroup,
  joinGroup,
  leaveGroup,
  removeGroupMember,
  renameGroup,
} from "./message-groups.js";
import {
  acceptVoiceAudio,
  messageMediaObjectKey,
  readMessageImages,
  type MessageVoiceType,
} from "./message-media.js";
import { joinedGroup, notifyConversation, publishToMembers } from "./message-shared.js";
import {
  acceptMessageRequest,
  declineMessageRequest,
  deleteMessage,
  hideConversation,
  markMessageRead,
  sendMessage,
} from "./messages.js";
import { requireStorage } from "./profile-media.js";
import { blockedBetween, deactivated, effectivelyBanned } from "./visibility.js";

/**
 * The message writes the REST `/api/v1` routes call (the test API wrapper calls
 * them too): the courtesy checks and media staging of a send, and every
 * action's after-commit event. One implementation, so callers cannot drift.
 */

type SendServices = Pick<ApiServices, "db" | "storage" | "videoJobs" | "messageNotifier">;
type EventServices = Pick<ApiServices, "db" | "messageNotifier">;

/**
 * Sends one message — text, image group, voice note or Stream video — to a
 * joined group by conversationId, or a direct recipient. Media validation
 * and storage happen here, behind a durable intent; the conversation,
 * participants, message, attachments and ordering cursor commit in the
 * Postgres transaction. The video job dispatches after that commit.
 */
export async function sendMessageWithMedia(
  services: SendServices,
  senderId: string,
  input: SendMessageInput,
) {
  if (containsNullCharacter(input.body) || containsNullCharacter(input.recipientId ?? "")) {
    throw new AppError("BAD_REQUEST", { message: NULL_CHARACTER_MESSAGE });
  }
  const { db } = services;
  const recipientId = input.recipientId ?? "";
  if (recipientId === senderId) {
    throw new AppError("BAD_REQUEST", { message: "You can't message yourself." });
  }

  // The courtesy read, before any byte is stored: banned sender, then a direct
  // recipient that is missing or blocked, then group membership. A text-only
  // send stores nothing, and the transaction refuses it for the same reasons.
  if (input.images.length > 0 || input.voice || input.videoId) {
    const groupId = input.recipientId ? undefined : input.conversationId;
    const [state] = await db
      .select({
        recipientExists:
          sql<boolean>`exists (select 1 from ${user} where ${user.id} = ${recipientId} and not ${deactivated})`.mapWith(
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
      throw new AppError("FORBIDDEN", { message: "Your account can't send messages." });
    }
    if (!groupId && (!state.recipientExists || state.blocked)) {
      // One message for both: a block must not be revealed.
      throw new AppError("NOT_FOUND", { message: "No such user." });
    }
    if (groupId) {
      const [membership] = await db
        .select({ id: conversation.id })
        .from(conversation)
        .where(and(eq(conversation.id, groupId), joinedGroup(groupId, senderId)));
      if (!membership) throw new AppError("NOT_FOUND");
    }
  }

  const messageId = crypto.randomUUID();
  const stagedImages = input.images.length
    ? (
        await readMessageImages(input.images, (reason) => {
          throw new AppError("BAD_REQUEST", {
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
      throw new AppError("BAD_REQUEST", {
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

  // The courtesy video read before the transaction: an unowned, not
  // uploaded or expired video refuses with BAD_REQUEST here, while a
  // cancellation that lands after this read is the transaction's
  // NOT_FOUND.
  if (input.videoId) {
    const [row] = await db
      .select({
        id: video.id,
        state: video.state,
        expiresAt: video.expiresAt,
      })
      .from(video)
      .where(and(eq(video.id, input.videoId), eq(video.authorId, senderId)))
      .limit(1);
    if (!row || row.state !== "uploaded" || row.expiresAt.getTime() <= Date.now()) {
      throw new AppError("BAD_REQUEST", {
        message: "That video is no longer available. Upload it again.",
      });
    }
  }

  const stagedBlobs = [...stagedImages, ...(stagedVoice ? [stagedVoice] : [])];
  const storage = stagedBlobs.length > 0 ? requireStorage(services) : null;
  const uploadId =
    stagedBlobs.length > 0
      ? await beginMediaUpload(
          db,
          `message:${messageId}`,
          stagedBlobs.map(({ key }) => mediaPathFor(key)),
        )
      : null;
  if (storage) {
    try {
      await Promise.all(stagedBlobs.map((blob) => storage.put(blob.key, blob.bytes, blob.type)));
    } catch {
      // The intent survives for recovery to clean every key half an hour later,
      // long after a write still in flight here has ended.
      throw new AppError("INTERNAL_SERVER_ERROR", {
        message: "Failed to store the attachment.",
      });
    }
  }

  const { audience, ...sent } = await sendMessage(db, {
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
    await services.videoJobs?.dispatch(`video-${input.videoId}`).catch(() => {
      console.error({ event: "job_dispatch_deferred", jobId: `video-${input.videoId}` });
    });
  }

  await publishToMembers(services, audience, sent.conversationId, "message");
  return sent;
}

function publishConversation(services: EventServices, userId: string, conversationId: string) {
  return publishMessageEvent(services.messageNotifier, userId, {
    kind: "conversation",
    conversationId,
  });
}

/** Moves a pending conversation into the inbox. */
export async function acceptRequestAndPublish(
  services: EventServices,
  viewerId: string,
  conversationId: string,
) {
  const accepted = await acceptMessageRequest(services.db, viewerId, conversationId);
  await publishConversation(services, viewerId, conversationId);
  return accepted;
}

/** Declines a message request; the conversation hides for the caller only. */
export async function declineRequestAndPublish(
  services: EventServices,
  viewerId: string,
  conversationId: string,
) {
  const declined = await declineMessageRequest(services.db, viewerId, conversationId);
  await publishConversation(services, viewerId, conversationId);
  return declined;
}

/** Hides a conversation from the caller's inbox; idempotent. */
export async function hideConversationAndPublish(
  services: EventServices,
  viewerId: string,
  conversationId: string,
) {
  const hidden = await hideConversation(services.db, viewerId, conversationId);
  await publishConversation(services, viewerId, conversationId);
  return hidden;
}

/** Advances the read cursor; only an advance tells the caller's other tabs. */
export async function markReadAndPublish(
  services: EventServices,
  args: { viewerId: string; conversationId: string; lastSeenMessageId: string },
) {
  const read = await markMessageRead(services.db, args);
  if (read.advanced) {
    await publishMessageEvent(services.messageNotifier, args.viewerId, {
      kind: "read",
      conversationId: args.conversationId,
    });
  }
  return read;
}

/** Tombstones one of the caller's own messages; idempotent. */
export async function deleteMessageAndNotify(
  services: EventServices,
  viewerId: string,
  messageId: string,
) {
  const row = await deleteMessage(services.db, viewerId, messageId);
  await notifyConversation(services, row.conversationId, "message");
  return row;
}

export async function createGroupAndPublish(
  services: EventServices,
  creatorId: string,
  args: { name: string; recipientIds: string[] },
) {
  const recipientIds = [...new Set(args.recipientIds)];
  const created = await createGroup(services.db, { creatorId, name: args.name, recipientIds });
  await Promise.all(
    [creatorId, ...recipientIds].map((userId) =>
      publishConversation(services, userId, created.conversationId),
    ),
  );
  return created;
}

export async function inviteAndPublish(
  services: EventServices,
  actorId: string,
  args: { conversationId: string; userId: string },
) {
  const invited = await inviteToGroup(services.db, { ...args, actorId });
  if (invited.changed) await publishConversation(services, args.userId, args.conversationId);
  return { conversationId: invited.conversationId };
}

export async function joinAndPublish(
  services: EventServices,
  userId: string,
  args: { conversationId: string; confirmBlocked: boolean },
) {
  const joined = await joinGroup(services.db, { ...args, userId });
  if (!joined.requiresConfirmation) {
    await notifyConversation(services, args.conversationId, "conversation");
  }
  return joined;
}

export async function renameAndPublish(
  services: EventServices,
  actorId: string,
  args: { conversationId: string; name: string },
) {
  const renamed = await renameGroup(services.db, { ...args, actorId });
  await notifyConversation(services, args.conversationId, "conversation");
  return renamed;
}

export async function leaveAndPublish(
  services: EventServices,
  actorId: string,
  conversationId: string,
) {
  const left = await leaveGroup(services.db, conversationId, actorId);
  await publishMessageEvent(services.messageNotifier, actorId, {
    kind: "revoked",
    conversationId,
  });
  await notifyConversation(services, conversationId, "conversation");
  return left;
}

export async function removeMemberAndPublish(
  services: EventServices,
  actorId: string,
  args: { conversationId: string; userId: string },
) {
  const removed = await removeGroupMember(services.db, args.conversationId, actorId, args.userId);
  await publishMessageEvent(services.messageNotifier, args.userId, {
    kind: "revoked",
    conversationId: args.conversationId,
  });
  await notifyConversation(services, args.conversationId, "conversation");
  return removed;
}
