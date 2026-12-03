import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db/pg";
import { message, messageAttachment, report, user, video } from "@my-tuums/db/pg/schema";
import {
  MESSAGE_REPORT_CONTEXT,
  messageReportSnapshot,
  type MessageReportSnapshot,
} from "../message-report.js";
import { messageAttachmentsSelection } from "./message-media.js";

/**
 * The Postgres port of `../message-report.ts`: the frozen evidence copy a
 * message report stores, and the reads a resolved case makes of it.
 *
 * D1 stored the snapshot in one text column; here it is `report.snapshot_json`
 * (the design's split), so it is written and read as a real JSON document. The
 * shape is the same versioned object, parsed through the same zod schema.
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
 * The caller authorizes the reporter first (`moderation.report`); this read is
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

/** Evidence is immutable, but an already captured video's processing can finish later. */
export async function refreshMessageReportVideos(
  db: Pick<PgDatabase, "select">,
  snapshot: MessageReportSnapshot,
): Promise<MessageReportSnapshot> {
  if (snapshot.version !== 2) return snapshot;
  const ids = snapshot.messages.flatMap((entry) =>
    entry.attachments.filter((item) => item.kind === "video").map((item) => item.id),
  );
  if (ids.length === 0) return snapshot;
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
    .where(inArray(messageAttachment.id, ids));
  const byId = new Map(rows.map((row) => [row.id, row]));
  return {
    ...snapshot,
    messages: snapshot.messages.map((entry) => ({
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
    })),
  };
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
