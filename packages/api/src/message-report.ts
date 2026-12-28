import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { PgDatabase } from "@my-tuums/db";
import { message, messageAttachment, report, user, video } from "@my-tuums/db/schema";
import { messageAttachmentsSelection } from "./message-media.js";
import { textIn } from "./sql.js";

/**
 * The frozen evidence copy a message report stores, and the reads a resolved
 * case makes of it.
 *
 * The snapshot lives in `report.snapshot_json`, written and read as a real JSON
 * document: a versioned object parsed through a zod schema.
 */

/** The JSON document the driver returns from `report.snapshot_json`. */
export type StoredMessageReportSnapshot = MessageReportSnapshot | null;

/** Parse a stored snapshot with the shared versioned schema. */
export function parseStoredMessageReportSnapshot(
  value: StoredMessageReportSnapshot,
): MessageReportSnapshot | null {
  if (value === null) return null;
  const parsed = messageReportSnapshot.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * Builds the snapshot for one message: the message itself plus up to
 * `MESSAGE_REPORT_CONTEXT` messages before it in the thread's keyset order,
 * reversed to reading order (oldest first). Null when the message is gone.
 *
 * The caller authorizes the reporter first (`reportContent`); this read is
 * the evidence.
 */
export async function buildMessageReportSnapshot(
  db: Pick<PgDatabase, "select">,
  messageId: string,
): Promise<MessageReportSnapshot | null> {
  const [target] = await db
    .select({ conversationId: message.conversationId, createdAt: message.createdAt })
    .from(message)
    .where(eq(message.id, messageId))
    .limit(1);
  if (!target) return null;

  const rows = await db
    .select({
      id: message.id,
      senderId: message.senderId,
      senderHandle: user.username,
      body: message.body,
      createdAt: message.createdAt,
      attachments: messageAttachmentsSelection(true),
    })
    .from(message)
    .innerJoin(user, eq(user.id, message.senderId))
    .where(
      and(
        eq(message.conversationId, target.conversationId),
        sql`(${message.createdAt}, ${message.id}) <= (${sql.param(target.createdAt, message.createdAt)}, ${messageId})`,
      ),
    )
    .orderBy(desc(message.createdAt), desc(message.id))
    .limit(MESSAGE_REPORT_CONTEXT + 1);

  return {
    version: 2,
    reportedMessageId: messageId,
    messages: rows.reverse().map((row) => ({
      id: row.id,
      senderId: row.senderId,
      senderHandle: row.senderHandle,
      body: row.body,
      createdAt: row.createdAt.toISOString(),
      attachments: row.attachments,
    })),
  };
}

/**
 * Evidence is immutable, but an already captured video's processing can finish
 * later. Takes every snapshot of a case at once: one lookup, however many reports.
 */
export async function refreshMessageReportVideos<
  Evidence extends { snapshot: MessageReportSnapshot },
>(db: Pick<PgDatabase, "select">, evidence: Evidence[]): Promise<Evidence[]> {
  const ids = new Set(
    evidence.flatMap(({ snapshot }) =>
      snapshot.version === 2
        ? snapshot.messages.flatMap((entry) =>
            entry.attachments.filter((item) => item.kind === "video").map((item) => item.id),
          )
        : [],
    ),
  );
  if (ids.size === 0) return evidence;
  const rows = await db
    .select({
      id: messageAttachment.id,
      state: video.state,
      width: video.playbackWidth,
      height: video.playbackHeight,
      duration: video.playbackDurationSeconds,
    })
    .from(messageAttachment)
    .innerJoin(video, eq(video.id, messageAttachment.videoId))
    .where(textIn(messageAttachment.id, [...ids]));
  const byId = new Map(rows.map((row) => [row.id, row]));
  return evidence.map((item) => {
    const { snapshot } = item;
    if (snapshot.version !== 2) return item;
    const messages = snapshot.messages.map((entry) => ({
      ...entry,
      attachments: entry.attachments.map((attachment) => {
        if (attachment.kind !== "video") return attachment;
        const current = byId.get(attachment.id);
        return {
          ...attachment,
          width: current?.width ?? attachment.width,
          height: current?.height ?? attachment.height,
          video:
            current && attachment.video
              ? {
                  ...attachment.video,
                  state: current.state,
                  duration: current.duration ?? 0,
                }
              : null,
        };
      }),
    }));
    return { ...item, snapshot: { ...snapshot, messages } };
  });
}

/**
 * Who a resolved message case is recorded against: the reported message's
 * sender. The live row first; when the message (or its sender) is gone, the
 * newest report's own snapshot keeps the attribution.
 */
export async function messageCaseSender(
  db: Pick<PgDatabase, "select">,
  messageId: string,
): Promise<string | null> {
  const [live] = await db
    .select({ senderId: message.senderId })
    .from(message)
    .where(eq(message.id, messageId))
    .limit(1);
  if (live) return live.senderId;

  const [newest] = await db
    .select({
      snapshotJson: sql<MessageReportSnapshot | null>`${report.snapshotJson}`,
    })
    .from(report)
    .where(and(eq(report.targetType, "message"), eq(report.targetId, messageId)))
    .orderBy(desc(report.createdAt))
    .limit(1);
  const snapshot = parseStoredMessageReportSnapshot(newest?.snapshotJson ?? null);
  return snapshot?.messages.find((row) => row.id === snapshot.reportedMessageId)?.senderId ?? null;
}

/**
 * Whether `userId` participates in the conversation of `messageId` — the
 * authorization for reporting it. Hiding or blocking does not stand in the way.
 */
export function messageParticipationExists(userId: string) {
  return sql`exists (select 1 from conversation_participant
    where conversation_participant.conversation_id = ${message.conversationId}
      and conversation_participant.user_id = ${userId}
      and conversation_participant.membership = 'joined')`;
}

/** How many messages precede the reported one in the snapshot. */
export const MESSAGE_REPORT_CONTEXT = 10;

export const messageAttachmentSchema = z.object({
  id: z.string(),
  kind: z.enum(["image", "voice", "video"]),
  url: z.string(),
  contentType: z.string(),
  byteSize: z.number(),
  position: z.number(),
  width: z.number().nullable(),
  height: z.number().nullable(),
  durationMs: z.number().nullable(),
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
      // The post video object's shape, mirrored so one player renders both
      // (a DM video carries no captions — these stay null).
      captionUrl: z.string().nullable(),
      captionLanguage: z.string().nullable(),
    })
    .nullable(),
});

/** The stored snapshot: reported message plus its context window, oldest first. */
export const messageReportSnapshot = z.discriminatedUnion("version", [
  z.object({
    version: z.literal(1),
    reportedMessageId: z.uuid(),
    messages: z.array(
      z.object({
        id: z.uuid(),
        senderId: z.string().min(1),
        /** The sender's handle when the snapshot was taken; null never renders. */
        senderHandle: z.string().nullable(),
        /** The retained body — read regardless of any later deletion. */
        body: z.string(),
        createdAt: z.iso.datetime(),
      }),
    ),
  }),
  z.object({
    version: z.literal(2),
    reportedMessageId: z.uuid(),
    messages: z.array(
      z.object({
        id: z.uuid(),
        senderId: z.string().min(1),
        senderHandle: z.string().nullable(),
        body: z.string(),
        createdAt: z.iso.datetime(),
        /** Empty for text-only messages. */
        attachments: z.array(messageAttachmentSchema),
      }),
    ),
  }),
]);

export type MessageReportSnapshot = z.infer<typeof messageReportSnapshot>;
