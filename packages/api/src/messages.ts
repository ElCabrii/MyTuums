import { AppError } from "./errors.js";
import { and, desc, eq, isNull, ne, sql, type SQL } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import { conversation, conversationParticipant, message, user } from "@my-tuums/db/schema";
import { z } from "zod";
import {
  CURSOR_MAX_ENCODED_LENGTH,
  MESSAGE_PAGE_SIZE,
  MESSAGE_PAGE_SIZE_MAX,
} from "./constants.js";
import { createCursorCodec } from "./cursor.js";
import { messageVideoMediaPath } from "./message-media.js";
import {
  messageAttachmentsSelection,
  previewMediaKind,
  type MessageAttachment,
} from "./message-media.js";
import {
  directClosed,
  groupMembersSelection,
  otherOfConversation,
  requestVisible,
} from "./message-shared.js";
import { keysetPage } from "./pagination.js";
import { lockGroup, lockUsers, withTransactionRetry } from "./transactions.js";
import { userCardColumns } from "./users.js";
import { bannedOf, blockedBetween, deactivated } from "./visibility.js";

/**
 * The Postgres port of `../messages.ts`: send, the inbox, requests, the thread,
 * the badge, the participant actions and the read cursor.
 *
 * Every write locks in the design's order — users by ID, then the conversation,
 * then the video — and rechecks eligibility under those locks, so a block,
 * departure or cancelled video that commits first refuses the write cleanly.
 * The direct pair's conversation identity is serialized by the two user locks;
 * a group's ordering is serialized by its conversation row lock, so two sends
 * can never share an order position or move backwards in time.
 */

const pagedInput = z.object({
  cursor: z.string().max(CURSOR_MAX_ENCODED_LENGTH).optional(),
  limit: z.number().int().min(1).max(MESSAGE_PAGE_SIZE_MAX).default(MESSAGE_PAGE_SIZE),
});

export type MessagePageInput = z.input<typeof pagedInput>;

const conversationCursor = createCursorCodec(z.uuid());
const requestCursor = createCursorCodec(z.uuid());
const threadCursor = createCursorCodec(z.uuid());

function pairOf(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

function pageArgs(args: MessagePageInput) {
  return pagedInput.parse({ cursor: args.cursor, limit: args.limit });
}

/** The DB-authored instant every write in one statement shares. */
const statementNow = sql`date_trunc('milliseconds', statement_timestamp())`;

export interface SendAttachmentInput {
  id: string;
  kind: "image" | "voice" | "video";
  mediaPath: string;
  contentType: string;
  byteSize: number;
  position?: number;
  width?: number | null;
  height?: number | null;
  durationMs?: number | null;
  videoId?: string | null;
}

export interface SendMessageArgs {
  senderId: string;
  messageId?: string;
  recipientId?: string | null;
  conversationId?: string | null;
  body: string;
  attachments?: SendAttachmentInput[];
  uploadId?: string | null;
  videoId?: string | null;
  /** The caller already proved the video live; a later loss is a race, not a refusal. */
  videoPrechecked?: boolean;
}

export interface SentMessage {
  id: string;
  conversationId: string;
  senderId: string;
  createdAt: Date;
  body: string;
  attachments: MessageAttachment[];
}

function wireAttachment(attachment: SendAttachmentInput): MessageAttachment {
  const video =
    attachment.kind === "video" && attachment.videoId
      ? {
          state: "queued" as const,
          duration: 0,
          posterUrl: attachment.mediaPath.replace("master.m3u8", "cover.jpg"),
          previewUrl: attachment.mediaPath.replace("master.m3u8", "previews.vtt"),
          captionUrl: null,
          captionLanguage: null,
        }
      : null;
  return {
    id: attachment.id,
    kind: attachment.kind,
    url: attachment.mediaPath,
    contentType: attachment.contentType,
    byteSize: attachment.byteSize,
    position: attachment.position ?? 0,
    width: attachment.width ?? null,
    height: attachment.height ?? null,
    durationMs: attachment.durationMs ?? null,
    video,
  };
}

function attachmentValues(attachments: SendAttachmentInput[]) {
  return sql.join(
    attachments.map(
      (attachment) => sql`(
        ${attachment.id}::text, ${attachment.position ?? 0}::integer, ${attachment.kind}::text,
        ${attachment.mediaPath}::text, ${attachment.contentType}::text,
        ${attachment.videoId ?? null}::text, ${attachment.byteSize}::integer,
        ${attachment.width ?? null}::integer, ${attachment.height ?? null}::integer,
        ${attachment.durationMs ?? null}::integer
      )`,
    ),
    sql`, `,
  );
}

/**
 * Send one message. Media validation and storage happen in the caller before
 * this call; the durable upload intent (if any) is consumed in the same
 * transaction that inserts the message. A refusal rolls the whole transaction
 * back, so no conversation, participant, ordering cursor or attachment lands.
 */
export async function sendMessage(db: PgDatabase, args: SendMessageArgs): Promise<SentMessage> {
  const senderId = args.senderId;
  const messageId = args.messageId ?? crypto.randomUUID();
  const isGroup = !args.recipientId;
  const recipientId = args.recipientId ?? "";
  if (recipientId === senderId) {
    throw new AppError("BAD_REQUEST", { message: "You can't message yourself." });
  }
  const [userAId, userBId] = pairOf(senderId, recipientId);
  const groupId = isGroup ? (args.conversationId ?? "") : null;
  const uploads = args.attachments ?? [];
  // A video attachment is built below from the sender's own locked video row.
  if (uploads.some((attachment) => attachment.kind === "video")) {
    throw new AppError("BAD_REQUEST", { message: "Send a video by its video ID." });
  }
  if (uploads.length > 0 && !args.uploadId) {
    throw new AppError("BAD_REQUEST", {
      message: "The attachment must be claimed by an upload.",
    });
  }

  return withTransactionRetry(() =>
    db.transaction(async (tx) => {
      // Built inside the retry: a second attempt must not keep the first one's video.
      // Only the video this send locks may carry a video ID.
      const attachments: SendAttachmentInput[] = uploads.map((upload) => ({
        ...upload,
        videoId: null,
      }));
      await lockUsers(tx, isGroup ? [senderId] : [senderId, recipientId]);

      let conversationId: string;
      if (isGroup) {
        // Membership is read after the lock: a departure that commits during the wait must count.
        await lockGroup(tx, groupId ?? "");
        const checked = await tx.execute<{ id: string; sender_eligible: boolean }>(sql`
          select c.id, exists (
            select 1 from "user" where "user".id = ${senderId} and not ${bannedOf(user)}
          ) as sender_eligible
          from conversation c
          inner join conversation_participant p
            on p.conversation_id = c.id and p.user_id = ${senderId} and p.membership = 'joined'
          where c.id = ${groupId}`);
        const row = checked.rows[0];
        if (!row) throw new AppError("NOT_FOUND");
        if (!row.sender_eligible) {
          throw new AppError("FORBIDDEN", { message: "Your account can't send messages." });
        }
        conversationId = row.id;
      } else {
        const checked = await tx.execute<{
          sender_eligible: boolean;
          recipient_exists: boolean;
          blocked: boolean;
          conversation_id: string | null;
        }>(sql`
          select
            exists (
              select 1 from "user" where "user".id = ${senderId} and not ${bannedOf(user)}
            ) as sender_eligible,
            exists (select 1 from "user" where "user".id = ${recipientId}
              and "user".deletion_requested_at is null) as recipient_exists,
            ${blockedBetween(senderId, recipientId)} as blocked,
            (select id from conversation
              where user_a_id = ${userAId} and user_b_id = ${userBId}) as conversation_id`);
        const row = checked.rows[0];
        if (!row || !row.sender_eligible) {
          throw new AppError("FORBIDDEN", { message: "Your account can't send messages." });
        }
        if (!row.recipient_exists || row.blocked) {
          throw new AppError("NOT_FOUND", { message: "No such user." });
        }
        conversationId = row.conversation_id ?? "";
        if (!conversationId) {
          // The given ID only names a new conversation. It must never pick an existing one.
          const newId = args.conversationId ?? crypto.randomUUID();
          const [created] = await tx
            .insert(conversation)
            .values({ id: newId, userAId, userBId, kind: "direct", name: null })
            .onConflictDoNothing()
            .returning({ id: conversation.id });
          if (!created) throw new AppError("NOT_FOUND", { message: "No such user." });
          conversationId = created.id;
        }
      }

      if (args.uploadId) {
        // The live upload is claimed by deleting it; cleanup claims by moving
        // `ready_at` forward, so exactly one of the two can win. The claim
        // returns the paths it recorded, and the message may attach exactly
        // those files — nothing else, nothing missing, no second use.
        const claimed = await tx.execute<{ id: string; paths: (string | null)[] }>(sql`
          delete from media_intent
          where id = ${args.uploadId} and kind = 'upload' and ready_at > clock_timestamp()
          returning id, paths`);
        const intent = claimed.rows[0];
        if (!intent) throw new AppError("NOT_FOUND");
        const expected = new Set(intent.paths.filter((path): path is string => path !== null));
        const actual = new Set(attachments.map((attachment) => attachment.mediaPath));
        if (expected.size !== actual.size || [...expected].some((path) => !actual.has(path))) {
          throw new AppError("BAD_REQUEST", {
            message: "The attachment does not match the upload.",
          });
        }
      }

      if (args.videoId) {
        const owned = await tx.execute<{ byte_size: number }>(sql`
          select byte_size from video
          where id = ${args.videoId} and author_id = ${senderId} and state = 'uploaded'
            and expires_at > clock_timestamp()
          for no key update`);
        const videoRow = owned.rows[0];
        if (!videoRow) {
          // After the procedure's courtesy read, D1's batch latch yields no
          // message row and the send reads as a missing recipient. A direct
          // caller that never checked gets the honest refusal.
          if (args.videoPrechecked) {
            throw new AppError("NOT_FOUND", { message: "No such user." });
          }
          throw new AppError("BAD_REQUEST", {
            message: "That video is no longer available. Upload it again.",
          });
        }
        attachments.push({
          id: crypto.randomUUID(),
          kind: "video",
          mediaPath: messageVideoMediaPath(args.videoId),
          contentType: "application/vnd.apple.mpegurl",
          byteSize: videoRow.byte_size,
          position: 0,
          videoId: args.videoId,
        });
      }

      const ctes: SQL[] = [
        sql`sender_participant as (
          insert into conversation_participant
            (conversation_id, user_id, status, membership, invited_by, invited_at,
             departed_at, last_read_at, created_at)
          values (${conversationId}, ${senderId}, 'active', 'joined', null, null, null, null, ${statementNow})
          on conflict (conversation_id, user_id) do update set status = 'active'
          returning user_id
        )`,
        sql`inserted as (
          insert into message (id, conversation_id, sender_id, body, created_at, deleted_at)
          select ${messageId}, ${conversationId}, ${senderId}, ${args.body},
            greatest(${statementNow}, c.last_message_at + interval '1 millisecond'), null
          from conversation c where c.id = ${conversationId}
          returning id, conversation_id, sender_id, created_at
        )`,
        sql`advanced as (
          update conversation c set last_message_at = (select created_at from inserted)
          where c.id = ${conversationId} and exists (select 1 from inserted)
        )`,
      ];
      if (!isGroup) {
        ctes.splice(
          1,
          0,
          sql`recipient_participant as (
            insert into conversation_participant
              (conversation_id, user_id, status, membership, invited_by, invited_at,
               departed_at, last_read_at, created_at)
            select ${conversationId}, ${recipientId},
              case when exists (
                select 1 from follow where follower_id = ${recipientId} and following_id = ${senderId}
              ) then 'active' else 'pending' end,
              'joined', null, null, null, null, ${statementNow}
            on conflict (conversation_id, user_id) do nothing
            returning user_id
          )`,
        );
      }
      if (attachments.length > 0) {
        ctes.push(sql`attachments as (
          insert into message_attachment
            (id, message_id, position, kind, media_path, content_type, video_id,
             byte_size, width, height, duration_ms, created_at)
          select v.id, inserted.id, v.position, v.kind, v.media_path, v.content_type,
            v.video_id, v.byte_size, v.width, v.height, v.duration_ms, ${statementNow}
          from inserted cross join (values ${attachmentValues(attachments)})
            as v(id, position, kind, media_path, content_type, video_id, byte_size, width, height, duration_ms)
          returning id
        )`);
      }
      if (args.videoId) {
        ctes.push(sql`video_update as (
          update video set state = 'queued', expires_at = ${statementNow} + interval '30 minutes'
          where id = ${args.videoId} and exists (select 1 from inserted)
          returning id
        )`);
        ctes.push(sql`job as (
          insert into job_intent (id, kind, entity_id, attempts, next_attempt_at, created_at)
          select ${`video-${args.videoId}`}, 'video', ${args.videoId}, 0, ${statementNow}, ${statementNow}
          where exists (select 1 from inserted)
          on conflict (id) do nothing
          returning id
        )`);
      }

      const landed = await tx.execute<{
        id: string;
        conversation_id: string;
        sender_id: string;
        created_at: Date;
      }>(sql`
        with ${sql.join(ctes, sql`, `)}
        select id, conversation_id, sender_id, created_at from inserted`);
      const row = landed.rows[0];
      if (!row) {
        throw new AppError("NOT_FOUND", { message: "No such user." });
      }

      return {
        id: row.id,
        conversationId: row.conversation_id,
        senderId: row.sender_id,
        createdAt: new Date(row.created_at),
        body: args.body,
        attachments: attachments.map(wireAttachment),
      };
    }),
  );
}

interface PreviewRow {
  conversationId: string;
  senderId: string;
  body: string | null;
  mediaKind: string | null;
  createdAt: Date;
}

/**
 * The last message of each conversation on a page, as a preview — one query
 * for the whole page, not one per conversation. Tombstoned bodies redact to
 * null; a media-only message previews through its first live attachment kind.
 */
export async function lastMessagePreviews(
  db: Pick<PgDatabase, "execute">,
  conversationIds: string[],
  viewerId: string,
): Promise<Map<string, PreviewRow>> {
  const previews = new Map<string, PreviewRow>();
  if (conversationIds.length === 0) return previews;
  const result = await db.execute<{
    conversation_id: string;
    sender_id: string;
    body: string | null;
    media_kind: string | null;
    created_at: Date | string;
  }>(sql`
    select distinct on (${message.conversationId})
      ${message.conversationId} as conversation_id,
      case when exists (select 1 from ${user} where ${user.id} = ${message.senderId} and ${deactivated})
        then '' else ${message.senderId} end as sender_id,
      case when ${message.deletedAt} is null then ${message.body} end as body,
      case when ${message.deletedAt} is null then ${previewMediaKind()} end as media_kind,
      ${message.createdAt} as created_at
    from ${message}
    where ${message.conversationId} = any(${sql.param(conversationIds)})
      and exists (
        select 1 from conversation_participant p
        where p.conversation_id = ${message.conversationId}
          and p.user_id = ${viewerId} and p.membership = 'joined'
      )
    order by ${message.conversationId}, ${message.createdAt} desc, ${message.id} desc`);
  for (const row of result.rows) {
    previews.set(row.conversation_id, {
      conversationId: row.conversation_id,
      senderId: row.sender_id,
      body: row.body,
      mediaKind: row.media_kind,
      createdAt: new Date(row.created_at),
    });
  }
  return previews;
}

/** The caller's inbox: active conversations, newest activity first. */
export async function listConversations(
  db: Pick<PgDatabase, "select" | "execute">,
  args: { viewerId: string } & MessagePageInput,
) {
  const me = args.viewerId;
  const parsed = pageArgs(args);
  const limit = parsed.limit;
  const selection = {
    conversationId: conversation.id,
    kind: conversation.kind,
    name: conversation.name,
    members: groupMembersSelection(),
    lastMessageAt: conversation.lastMessageAt,
    lastReadAt: conversationParticipant.lastReadAt,
    unreadCount: sql<number>`(select count(*) from ${message}
      where ${message.conversationId} = ${conversation.id}
        and ${message.senderId} <> ${me}
        and ${message.deletedAt} is null
        and (${conversationParticipant.lastReadAt} is null
          or ${message.createdAt} > ${conversationParticipant.lastReadAt}))`.mapWith(Number),
    user: userCardColumns(),
  };
  const page = await keysetPage({
    codec: conversationCursor,
    cursor: parsed.cursor,
    limit,
    selection,
    createdAt: conversation.lastMessageAt,
    createdAtField: "lastMessageAt",
    id: conversation.id,
    idField: "conversationId",
    fetchPage: (cursorFilter) =>
      db
        .select(selection)
        .from(conversationParticipant)
        .innerJoin(conversation, eq(conversation.id, conversationParticipant.conversationId))
        .leftJoin(user, eq(user.id, otherOfConversation(me)))
        .where(
          and(
            eq(conversationParticipant.userId, me),
            eq(conversationParticipant.status, "active"),
            eq(conversationParticipant.membership, "joined"),
            sql`(${conversation.kind} = 'group' or not ${directClosed(me, otherOfConversation(me))})`,
            cursorFilter,
          ),
        )
        .orderBy(desc(conversation.lastMessageAt), desc(conversation.id))
        .limit(limit + 1),
  });
  const previews = await lastMessagePreviews(
    db,
    page.items.map((item) => item.conversationId),
    me,
  );
  return {
    items: page.items.map(({ kind, name, members, ...item }) => ({
      ...item,
      group: kind === "group" ? { name: name!, members } : null,
      lastMessage: previews.get(item.conversationId) ?? null,
    })),
    nextCursor: page.nextCursor,
  };
}

/** The caller's pending message requests, newest activity first. */
export async function listMessageRequests(
  db: Pick<PgDatabase, "select" | "execute">,
  args: { viewerId: string } & MessagePageInput,
) {
  const me = args.viewerId;
  const parsed = pageArgs(args);
  const limit = parsed.limit;
  const selection = {
    conversationId: conversation.id,
    kind: conversation.kind,
    name: conversation.name,
    members: groupMembersSelection(),
    lastMessageAt: conversation.lastMessageAt,
    user: userCardColumns(),
  };
  const page = await keysetPage({
    codec: requestCursor,
    cursor: parsed.cursor,
    limit,
    selection,
    createdAt: conversation.lastMessageAt,
    createdAtField: "lastMessageAt",
    id: conversation.id,
    idField: "conversationId",
    fetchPage: (cursorFilter) =>
      db
        .select(selection)
        .from(conversationParticipant)
        .innerJoin(conversation, eq(conversation.id, conversationParticipant.conversationId))
        .leftJoin(user, eq(user.id, otherOfConversation(me)))
        .where(
          and(
            eq(conversationParticipant.userId, me),
            eq(conversationParticipant.status, "pending"),
            sql`${conversationParticipant.membership} in ('joined', 'invited')`,
            requestVisible(me),
            cursorFilter,
          ),
        )
        .orderBy(desc(conversation.lastMessageAt), desc(conversation.id))
        .limit(limit + 1),
  });
  const previews = await lastMessagePreviews(
    db,
    page.items.filter((item) => item.kind === "direct").map((item) => item.conversationId),
    me,
  );
  return {
    items: page.items.map(({ kind, name, members, ...item }) => ({
      ...item,
      group: kind === "group" ? { name: name!, members } : null,
      lastMessage: previews.get(item.conversationId) ?? null,
    })),
    nextCursor: page.nextCursor,
  };
}

/** One conversation's messages, newest first, for an authorized participant. */
export async function getMessageThread(
  db: Pick<PgDatabase, "select">,
  args: { viewerId: string; conversationId: string } & MessagePageInput,
) {
  const me = args.viewerId;
  const parsed = pageArgs(args);
  const limit = parsed.limit;
  const [header] = await db
    .select({
      conversationId: conversation.id,
      kind: conversation.kind,
      name: conversation.name,
      members: groupMembersSelection(),
      lastReadAt: conversationParticipant.lastReadAt,
      status: conversationParticipant.status,
      user: userCardColumns(),
    })
    .from(conversationParticipant)
    .innerJoin(conversation, eq(conversation.id, conversationParticipant.conversationId))
    .leftJoin(user, eq(user.id, otherOfConversation(me)))
    .where(
      and(
        eq(conversationParticipant.conversationId, args.conversationId),
        eq(conversationParticipant.userId, me),
        eq(conversationParticipant.membership, "joined"),
        sql`(${conversation.kind} = 'group' or not ${directClosed(me, otherOfConversation(me))})`,
      ),
    )
    .limit(1);
  if (!header) {
    throw new AppError("NOT_FOUND", { message: "This conversation doesn't exist." });
  }
  const { status, kind, name, members, ...visible } = header;

  // A deactivated sender is a "Deleted account": no id, no name. The same blank
  // card `unavailable` posts carry; it comes back when the account does.
  const senderDeleted = sql<boolean>`exists (
    select 1 from ${user} where ${user.id} = ${message.senderId} and ${deactivated})`;
  const selection = {
    id: message.id,
    senderId: sql<string>`case when ${senderDeleted} then '' else ${message.senderId} end`,
    senderName: sql<string>`case when ${senderDeleted} then ''
      else (select "user".name from "user" where "user".id = ${message.senderId}) end`,
    senderDeleted: senderDeleted.mapWith(Boolean),
    body: sql<string | null>`case when ${message.deletedAt} is null then ${message.body} end`,
    createdAt: message.createdAt,
    deletedAt: message.deletedAt,
    attachments: messageAttachmentsSelection(),
  };
  const page = await keysetPage({
    codec: threadCursor,
    cursor: parsed.cursor,
    limit,
    selection,
    createdAt: message.createdAt,
    createdAtField: "createdAt",
    id: message.id,
    idField: "id",
    fetchPage: (cursorFilter) =>
      db
        .select(selection)
        .from(message)
        .where(
          and(
            eq(message.conversationId, args.conversationId),
            cursorFilter,
            sql`exists (select 1 from conversation_participant
              where conversation_participant.conversation_id = ${args.conversationId}
                and conversation_participant.user_id = ${me}
                and conversation_participant.membership = 'joined')`,
          ),
        )
        .orderBy(desc(message.createdAt), desc(message.id))
        .limit(limit + 1),
  });
  return {
    ...visible,
    group: kind === "group" ? { name: name!, members } : null,
    hidden: status === "hidden",
    items: page.items,
    nextCursor: page.nextCursor,
  };
}

/** The badge and the requests entry, in one statement. */
export async function messageUnreadCount(db: Pick<PgDatabase, "execute">, viewerId: string) {
  const result = await db.execute<{ unread: number; requests: number }>(sql`
    select
      (select count(*) from ${message}
        inner join ${conversationParticipant}
          on ${conversationParticipant.conversationId} = ${message.conversationId}
          and ${conversationParticipant.userId} = ${viewerId}
        inner join ${conversation}
          on ${conversation.id} = ${message.conversationId}
        where ${conversationParticipant.status} = 'active'
          and ${conversationParticipant.membership} = 'joined'
          and ${message.senderId} <> ${viewerId}
          and ${message.deletedAt} is null
          and (${conversationParticipant.lastReadAt} is null
            or ${message.createdAt} > ${conversationParticipant.lastReadAt})
          and (${conversation.kind} = 'group'
            or not ${directClosed(viewerId, otherOfConversation(viewerId))})
      ) as unread,
      (select count(*) from ${conversationParticipant}
        inner join ${conversation}
          on ${conversation.id} = ${conversationParticipant.conversationId}
        where ${conversationParticipant.userId} = ${viewerId}
          and ${conversationParticipant.status} = 'pending'
          and ${conversationParticipant.membership} in ('joined', 'invited')
          and ${requestVisible(viewerId)}
      ) as requests`);
  const row = result.rows[0];
  return { unreadCount: row?.unread ?? 0, requestCount: row?.requests ?? 0 };
}

export async function acceptMessageRequest(
  db: Pick<PgDatabase, "update">,
  viewerId: string,
  conversationId: string,
) {
  const accepted = await db
    .update(conversationParticipant)
    .set({ status: "active" })
    .where(
      and(
        eq(conversationParticipant.conversationId, conversationId),
        eq(conversationParticipant.userId, viewerId),
        eq(conversationParticipant.status, "pending"),
        eq(conversationParticipant.membership, "joined"),
      ),
    )
    .returning({ conversationId: conversationParticipant.conversationId });
  if (accepted.length === 0) {
    throw new AppError("NOT_FOUND", { message: "No such message request." });
  }
  return { conversationId };
}

export async function declineMessageRequest(
  db: Pick<PgDatabase, "update">,
  viewerId: string,
  conversationId: string,
) {
  const declined = await db
    .update(conversationParticipant)
    .set({
      status: "hidden",
      membership: sql`case when ${conversationParticipant.membership} = 'invited' then 'declined' else ${conversationParticipant.membership} end`,
      departedAt: sql`case when ${conversationParticipant.membership} = 'invited' then ${statementNow} else ${conversationParticipant.departedAt} end`,
    })
    .where(
      and(
        eq(conversationParticipant.conversationId, conversationId),
        eq(conversationParticipant.userId, viewerId),
        eq(conversationParticipant.status, "pending"),
        sql`${conversationParticipant.membership} in ('joined', 'invited')`,
      ),
    )
    .returning({ conversationId: conversationParticipant.conversationId });
  if (declined.length === 0) {
    throw new AppError("NOT_FOUND", { message: "No such message request." });
  }
  return { conversationId };
}

export async function hideConversation(
  db: Pick<PgDatabase, "select" | "update">,
  viewerId: string,
  conversationId: string,
) {
  const hidden = await db
    .update(conversationParticipant)
    .set({ status: "hidden" })
    .where(
      and(
        eq(conversationParticipant.conversationId, conversationId),
        eq(conversationParticipant.userId, viewerId),
        eq(conversationParticipant.membership, "joined"),
        ne(conversationParticipant.status, "hidden"),
      ),
    )
    .returning({ conversationId: conversationParticipant.conversationId });
  if (hidden.length === 0) {
    const [row] = await db
      .select({ userId: conversationParticipant.userId })
      .from(conversationParticipant)
      .where(
        and(
          eq(conversationParticipant.conversationId, conversationId),
          eq(conversationParticipant.userId, viewerId),
          eq(conversationParticipant.membership, "joined"),
        ),
      )
      .limit(1);
    if (!row) {
      throw new AppError("NOT_FOUND", { message: "This conversation doesn't exist." });
    }
  }
  return { conversationId };
}

export async function conversationWithUser(
  db: Pick<PgDatabase, "select">,
  viewerId: string,
  userId: string,
) {
  if (userId === viewerId) return { conversationId: null, user: null, hidden: false };
  const [row] = await db
    .select({
      conversationId: sql<string | null>`(
        select c.id from conversation c
        where exists (
          select 1 from conversation_participant p
          where p.conversation_id = c.id and p.user_id = ${viewerId}
        )
          and ((c.user_a_id = ${viewerId} and c.user_b_id = ${userId})
            or (c.user_a_id = ${userId} and c.user_b_id = ${viewerId}))
        limit 1
      )`,
      hidden: sql<boolean>`(
        select p.status = 'hidden'
        from conversation_participant p
        inner join conversation c on c.id = p.conversation_id
        where p.user_id = ${viewerId}
          and ((c.user_a_id = ${viewerId} and c.user_b_id = ${userId})
            or (c.user_a_id = ${userId} and c.user_b_id = ${viewerId}))
        limit 1
      )`.mapWith(Boolean),
      user: userCardColumns(),
    })
    .from(user)
    .where(and(eq(user.id, userId), sql`not ${directClosed(viewerId, userId)}`))
    .limit(1);
  return {
    conversationId: row?.conversationId ?? null,
    hidden: row?.conversationId ? (row.hidden ?? false) : false,
    user: row?.user ?? null,
  };
}

/** Advance the read cursor through exactly the seen message, never backwards. */
export async function markMessageRead(
  db: Pick<PgDatabase, "select" | "update">,
  args: { viewerId: string; conversationId: string; lastSeenMessageId: string },
) {
  const seenAt = sql`(select ${message.createdAt} from ${message}
    where ${message.id} = ${args.lastSeenMessageId}
      and ${message.conversationId} = ${args.conversationId})`;
  const participation = and(
    eq(conversationParticipant.conversationId, args.conversationId),
    eq(conversationParticipant.userId, args.viewerId),
    eq(conversationParticipant.membership, "joined"),
  );
  const advanced = await db
    .update(conversationParticipant)
    .set({ lastReadAt: seenAt })
    .where(
      and(
        participation,
        sql`${seenAt} is not null`,
        sql`${seenAt} > coalesce(${conversationParticipant.lastReadAt}, '-infinity'::timestamptz)`,
      ),
    )
    .returning({ lastReadAt: conversationParticipant.lastReadAt });
  if (advanced[0]) {
    return { lastReadAt: advanced[0].lastReadAt, advanced: true };
  }
  const [row] = await db
    .select({
      lastReadAt: conversationParticipant.lastReadAt,
      seen: sql<boolean>`exists (select 1 from ${message}
        where ${message.id} = ${args.lastSeenMessageId}
          and ${message.conversationId} = ${args.conversationId})`.mapWith(Boolean),
    })
    .from(conversationParticipant)
    .where(participation)
    .limit(1);
  if (!row || !row.seen) {
    throw new AppError("NOT_FOUND", { message: "This conversation doesn't exist." });
  }
  return { lastReadAt: row.lastReadAt, advanced: false };
}

/** Tombstone one of the caller's own messages; idempotent. */
export async function deleteMessage(
  db: Pick<PgDatabase, "select" | "update">,
  viewerId: string,
  messageId: string,
) {
  const tombstoned = await db
    .update(message)
    .set({ deletedAt: sql`date_trunc('milliseconds', clock_timestamp())` })
    .where(
      and(eq(message.id, messageId), eq(message.senderId, viewerId), isNull(message.deletedAt)),
    )
    .returning({
      id: message.id,
      conversationId: message.conversationId,
      deletedAt: message.deletedAt,
    });
  const row =
    tombstoned[0] ??
    (
      await db
        .select({
          id: message.id,
          conversationId: message.conversationId,
          deletedAt: message.deletedAt,
        })
        .from(message)
        .where(and(eq(message.id, messageId), eq(message.senderId, viewerId)))
        .limit(1)
    )[0];
  if (!row) {
    throw new AppError("NOT_FOUND", { message: "This message doesn't exist." });
  }
  return row;
}
