import { getTableName, sql, type AnyColumn } from "drizzle-orm";

import type { PgDatabase } from "@my-tuums/db";
import { message, messageAttachment, video } from "@my-tuums/db/schema";
import { mediaPathFor } from "./image.js";
import {
  MESSAGE_IMAGE_MAX_BYTES,
  MESSAGE_IMAGE_MAX_TOTAL_BYTES,
  MESSAGE_VOICE_INPUT_TYPES,
  MESSAGE_VOICE_MAX_BYTES,
  type AllowedImageType,
} from "./constants.js";
import { acceptPostImage, type ImageRejection } from "./post-image.js";
import { USER_ROLES } from "./roles.js";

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

export interface MessageImageInput {
  bytes: Uint8Array;
  type: AllowedImageType;
  width: number;
  height: number;
}

/** A voice note as the procedure accepts it: sniffed type, bytes, declared duration. */
export interface MessageVoiceInput {
  bytes: Uint8Array;
  type: MessageVoiceType;
  /** The composer's measured recording length; the byte cap bounds any lie. */
  durationMs: number;
}

export type MessageVoiceType = (typeof MESSAGE_VOICE_INPUT_TYPES)[number];

const VOICE_EXTENSION = {
  "audio/webm": "webm",
  "audio/mp4": "m4a",
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/aac": "aac",
  "audio/wav": "wav",
} satisfies Record<MessageVoiceType, string>;

const IMAGE_EXTENSION = {
  "image/webp": "webp",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
} satisfies Record<AllowedImageType, string>;

/**
 * Attachment object keys are scoped by the MESSAGE id alone. The conversation
 * id is deliberately absent: on a first send the pair's conversation row is
 * minted idempotently and a concurrent first sender can lose its own minted
 * id to the unique-pair race, so only the message id — fresh and exclusive to
 * this send — is stable at key-minting time. Authorization is row-based, not
 * path-based, so the shorter key loses nothing. Messages derive no image
 * variants (no `messages/` entry in MEDIA_VARIANT_WIDTHS): a bubble renders
 * at bubble size, and a fullscreen view is rare enough to pay the original
 * bytes.
 */
export function messageMediaObjectKey(
  messageId: string,
  attachmentId: string,
  type: AllowedImageType | MessageVoiceType,
): string {
  const extensions = { ...IMAGE_EXTENSION, ...VOICE_EXTENSION };
  const extension = extensions[type];
  return `messages/${messageId}/${attachmentId}.${extension}`;
}

/**
 * The video attachment's stored path — the Stream manifest, exactly the
 * `postAttachment` convention (`stream-publication.ts`), so the playback
 * projection and the media gate treat both identically.
 */
export function messageVideoMediaPath(videoId: string): string {
  return `/media/videos/${videoId}/master.m3u8`;
}

/**
 * Reads and validates the image files before any object is written. The same
 * three rejections as posts — per-file size, sniffed type, batch total — with
 * the message module owning its error surface (the composer shows its own
 * copy, which must not be pinned to post wording).
 */
export function readMessageImages(
  files: readonly File[],
  reject: (reason: ImageRejection | "total") => never,
): Promise<MessageImageInput[]> {
  let declaredTotal = 0;
  for (const file of files) {
    if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > MESSAGE_IMAGE_MAX_BYTES) {
      reject("size");
    }
    declaredTotal += file.size;
    if (declaredTotal > MESSAGE_IMAGE_MAX_TOTAL_BYTES) reject("total");
  }

  return Promise.all(
    files.map(async (file) => {
      const bytes = new Uint8Array(await file.arrayBuffer());
      // File.size is declared at the boundary; the bytes are the authority.
      if (bytes.byteLength !== file.size) reject("size");
      const verdict = acceptPostImage(bytes, file.type);
      if (
        !verdict.ok ||
        !verdict.type ||
        verdict.width === undefined ||
        verdict.height === undefined
      ) {
        reject(verdict.reason ?? "content");
      }
      return { bytes, type: verdict.type, width: verdict.width, height: verdict.height };
    }),
  );
}

/**
 * Whether these bytes may be stored as a voice note, sniffed from the
 * container's own leading bytes — the declared MIME is never trusted (the
 * same rule as `sniffImageType`). The size check runs first so a hostile
 * upload is refused on a cheap comparison.
 */
type VoiceVerdict = { ok: true; type: MessageVoiceType } | { ok: false; reason: "size" | "type" };

export function acceptVoiceAudio(bytes: Uint8Array, declaredType: string): VoiceVerdict {
  if (bytes.byteLength <= 0 || bytes.byteLength > MESSAGE_VOICE_MAX_BYTES)
    return { ok: false, reason: "size" };
  if (!MESSAGE_VOICE_INPUT_TYPES.some((type) => type === declaredType))
    return { ok: false, reason: "type" };

  const type = sniffAudioType(bytes);
  if (!type) return { ok: false, reason: "type" };
  return { ok: true, type };
}

function sniffAudioType(bytes: Uint8Array): MessageVoiceType | null {
  const ascii = (offset: number, text: string) =>
    Array.from(text, (character, index) => bytes[offset + index] === character.charCodeAt(0)).every(
      Boolean,
    );
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  ) {
    return "audio/webm";
  }
  // `ftyp` at offset 4 is the ISO BMFF family — every browser's mp4/AAC
  // voice container lands here, whatever the major brand spells.
  if (bytes.length >= 8 && ascii(4, "ftyp")) return "audio/mp4";
  if (bytes.length >= 4 && ascii(0, "OggS")) return "audio/ogg";
  if (bytes.length >= 12 && ascii(0, "RIFF") && ascii(8, "WAVE")) return "audio/wav";
  if (bytes.length >= 3 && ascii(0, "ID3")) return "audio/mpeg";
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) {
    // ADTS AAC frames sync on 0xFFF1/0xFFF9; bare MPEG frame syncs are wider.
    if (bytes[1] === 0xf1 || bytes[1] === 0xf9) return "audio/aac";
    return "audio/mpeg";
  }
  return null;
}
