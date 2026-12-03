import { getTableName, sql, type AnyColumn } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db/pg";
import { message, messageAttachment, video } from "@my-tuums/db/pg/schema";
import { mediaPathFor } from "../image.js";
import { USER_ROLES } from "../roles.js";

/**
 * The Postgres port of the read half of `../message-media.ts`: the shared
 * attachment aggregate and the one media-permission query.
 *
 * `jsonb` replaces D1's `json_object`/`json_group_array`, and the driver
 * returns the object already parsed. The `video.playback` JSON became columns
 * (the design), so width, height and duration read them directly.
 */

/** One served attachment — the same wire shape `../message-media.ts` defines. */
export interface MessageAttachment {
  id: string;
  kind: "image" | "voice" | "video";
  url: string;
  contentType: string;
  byteSize: number;
  position: number;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  video: {
    state:
      | "uploading"
      | "uploaded"
      | "queued"
      | "processing"
      | "ready"
      | "published"
      | "failed"
      | "cancelled"
      | "deleted";
    duration: number;
    posterUrl: string;
    previewUrl: string;
    captionUrl: string | null;
    captionLanguage: string | null;
  } | null;
}

/**
 * A correlated subquery resolves an unqualified `id` against its own inner
 * table, so every reference to the outer message spells the table out.
 */
function qualified(column: AnyColumn) {
  return sql`${sql.identifier(getTableName(column.table))}.${sql.identifier(column.name)}`;
}

function outerMessage(column: "id" | "deleted_at") {
  return sql`${sql.identifier("message")}.${sql.identifier(column)}`;
}

/**
 * Every attachment of one message as a single correlated aggregate, shared by
 * the thread walk, the inbox previews and the report snapshots. Tombstoned
 * messages expose no attachments; the report path asks for them explicitly.
 */
export function messageAttachmentsSelection(includeDeleted = false) {
  const attachment = sql`jsonb_build_object(
    'id', ${qualified(messageAttachment.id)},
    'kind', ${qualified(messageAttachment.kind)},
    'url', ${qualified(messageAttachment.mediaPath)},
    'contentType', ${qualified(messageAttachment.contentType)},
    'byteSize', ${qualified(messageAttachment.byteSize)},
    'position', ${qualified(messageAttachment.position)},
    'width', coalesce(${qualified(messageAttachment.width)}, ${qualified(video.playbackWidth)}),
    'height', coalesce(${qualified(messageAttachment.height)}, ${qualified(video.playbackHeight)}),
    'durationMs', ${qualified(messageAttachment.durationMs)},
    'video', case when ${qualified(video.id)} is null then null else jsonb_build_object(
      'state', ${qualified(video.state)},
      'duration', coalesce(${qualified(video.playbackDurationSeconds)}, 0),
      'posterUrl', replace(${qualified(messageAttachment.mediaPath)}, 'master.m3u8', 'cover.jpg'),
      'previewUrl', replace(${qualified(messageAttachment.mediaPath)}, 'master.m3u8', 'previews.vtt'),
      'captionUrl', null,
      'captionLanguage', null
    ) end
  )`;
  return sql<MessageAttachment[]>`coalesce((
    select jsonb_agg(${attachment} order by ${qualified(messageAttachment.position)})
    from ${messageAttachment}
    left join ${video} on ${qualified(video.id)} = ${qualified(messageAttachment.videoId)}
    where ${qualified(messageAttachment.messageId)} = ${outerMessage("id")}
      and ${includeDeleted ? sql`true` : sql`${outerMessage("deleted_at")} is null`}
  ), '[]'::jsonb)`;
}

/**
 * The preview line's media marker: the newest live message's first attachment
 * kind, or null for a text message. The caller gates on the message's own
 * deletion stamp.
 */
export function previewMediaKind() {
  return sql<string | null>`(
    select ${qualified(messageAttachment.kind)} from ${messageAttachment}
    where ${qualified(messageAttachment.messageId)} = ${outerMessage("id")}
    order by ${qualified(messageAttachment.position)}
    limit 1
  )`;
}

const moderatorRank = USER_ROLES.indexOf("moderator") + 1;

/**
 * Authorizes a `/media/` request for a message attachment in one query.
 *
 * A current member of the conversation may see a live message's attachment.
 * A moderator may see only paths captured in a submitted message report's
 * evidence, including its bounded context — a report never unlocks the rest of
 * the conversation. A named viewer whose account row is gone stays fail-closed;
 * an anonymous caller does not query at all.
 */
export async function canViewMessageMedia(
  db: Pick<PgDatabase, "execute">,
  key: string,
  viewerId: string | null,
): Promise<boolean> {
  if (!viewerId) return false;
  const path = mediaPathFor(key);
  const result = await db.execute<{ allowed: boolean }>(sql`
    select (
      -- CASE, not AND: Postgres may run an AND's report scan before its role check.
      case when coalesce(array_position(${sql.param([...USER_ROLES])}::text[],
          (select coalesce(viewer.role, 'user') from "user" viewer where viewer.id = ${viewerId})),
          0) >= ${moderatorRank}
      then exists (
        select 1 from ${sql.identifier("report")} r
        cross join lateral jsonb_array_elements(
          case when jsonb_typeof(r.snapshot_json -> 'messages') = 'array'
            then r.snapshot_json -> 'messages' else '[]'::jsonb end) entry
        cross join lateral jsonb_array_elements(
          case when jsonb_typeof(entry -> 'attachments') = 'array'
            then entry -> 'attachments' else '[]'::jsonb end) attachment
        where r.target_type = 'message' and attachment ->> 'url' = ${path}
      ) else false end
      or exists (
        select 1 from message_attachment a
        inner join ${message} m on m.id = a.message_id
        where a.media_path = ${path}
          and m.deleted_at is null
          and exists (
            select 1 from conversation_participant p
            where p.conversation_id = m.conversation_id
              and p.user_id = ${viewerId}
              and p.membership = 'joined'
          )
      )
    ) as allowed`);
  return result.rows[0]?.allowed === true;
}
