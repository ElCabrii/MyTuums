import { getTableName, sql, type AnyColumn, type SQL, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { PgDatabase } from "@my-tuums/db/pg";
import { post, postAttachment, user, video } from "@my-tuums/db/pg/schema";
import { USER_ROLES } from "../roles.js";
import { mediaVariantKeys } from "../constants.js";
import { mediaPathFor } from "../image.js";
import type { ObjectStorage } from "../object-storage.js";
import { cleanupMediaIntents } from "./media-intents.js";
import { invisibleAuthorOf, privatePostHiddenOf } from "./visibility.js";

/**
 * The Postgres port of the read half of `../post-media.ts`: the shared
 * attachment aggregate and the one media-permission query.
 *
 * `jsonb` replaces D1's `json_function` calls, and the driver returns the
 * object already parsed — no JSON string to decode. The pg `video.playback`
 * object became four columns (the design), so the playback projection reads
 * them directly.
 */

const EXTENSION = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
} satisfies Record<"image/png" | "image/jpeg" | "image/webp" | "image/gif", string>;

export interface PostAttachmentInput {
  bytes: Uint8Array;
  type: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  width: number;
  height: number;
}

/** A storage object plus the row that will point at it after the post commits. */
export interface PreparedPostAttachment {
  id: string;
  postId: string;
  position: number;
  key: string;
  mediaPath: string;
  contentType: PostAttachmentInput["type"];
  byteSize: number;
  width: number;
  height: number;
  bytes: Uint8Array;
}

/** A fresh, owner-scoped key; no filename or client URL participates. */
export function postImageObjectKey(
  authorId: string,
  postId: string,
  attachmentId: string,
  type: PostAttachmentInput["type"],
): string {
  return `posts/${authorId}/${postId}/${attachmentId}.${EXTENSION[type]}`;
}

/** The same preparation as D1: keys minted here, written after the intent. */
export function preparePostAttachments(
  authorId: string,
  postId: string,
  inputs: readonly PostAttachmentInput[],
): PreparedPostAttachment[] {
  return inputs.map((input, position) => {
    const id = crypto.randomUUID();
    const key = postImageObjectKey(authorId, postId, id, input.type);
    return {
      id,
      postId,
      position,
      key,
      mediaPath: mediaPathFor(key),
      contentType: input.type,
      byteSize: input.bytes.byteLength,
      width: input.width,
      height: input.height,
      bytes: input.bytes,
    };
  });
}

/** Uploads every prepared object; a failure cleans the partial batch. */
export async function writePostAttachments(
  storage: ObjectStorage,
  prepared: readonly PreparedPostAttachment[],
): Promise<void> {
  const written: PreparedPostAttachment[] = [];
  for (const attachment of prepared) {
    try {
      await storage.put(attachment.key, attachment.bytes, attachment.contentType);
      written.push(attachment);
    } catch (error) {
      await discardPostAttachments(storage, [...written, attachment]);
      throw error;
    }
  }
}

/** Best-effort cleanup for objects that are not (or no longer) referenced. */
export async function discardPostAttachments(
  storage: ObjectStorage,
  attachments: readonly Pick<PreparedPostAttachment, "key">[],
): Promise<void> {
  await Promise.all(
    attachments.flatMap(({ key }) => {
      const keys = [key, ...mediaVariantKeys(key)];
      return keys.map(async (objectKey) => {
        try {
          await storage.remove(objectKey);
        } catch {
          console.error({ event: "post_attachment_cleanup_deferred" });
        }
      });
    }),
  );
}

/** The row shape inserted after the post row exists. */
export function postAttachmentRows(
  prepared: readonly PreparedPostAttachment[],
): (typeof postAttachment.$inferInsert)[] {
  return prepared.map(
    ({ id, postId, position, mediaPath, contentType, byteSize, width, height }) => ({
      id,
      postId,
      position,
      mediaPath,
      contentType,
      byteSize,
      width,
      height,
    }),
  );
}

/** One served attachment — the same wire shape `../post-media.ts` defines. */
export interface PostAttachment {
  id: string;
  url: string;
  position: number;
  contentType: string;
  byteSize: number;
  width: number;
  height: number;
  video?: {
    duration: number;
    posterUrl: string;
    previewUrl: string;
    captionUrl: string | null;
    captionLanguage: string | null;
  };
}

/**
 * The outer post's columns, always table-qualified. A correlated subquery
 * resolves an unqualified `id` against its own inner table, so every
 * reference to the outer `post` spells the table out.
 */
export function outerPost(
  column: "id" | "removed_at" | "deleted_at" | "quoted_post_id" | "parent_id",
) {
  return sql`${sql.identifier(getTableName(post))}.${sql.identifier(column)}`;
}

/** Qualify a column's own table (or alias) so a nested scope cannot capture it. */
function qualified(column: AnyColumn) {
  return sql`${sql.identifier(getTableName(column.table))}.${sql.identifier(column.name)}`;
}

/**
 * The post row a correlated attachment aggregate resolves against: the id the
 * rows attach to and the two tombstones that decide whether they render.
 * Defaults to the outer `post`; the quoted preview passes its aliased columns.
 */
export interface AttachmentOwnerPost {
  id: SQLWrapper;
  removedAt: SQLWrapper;
  deletedAt: SQLWrapper;
}

function outerPostOwner(): AttachmentOwnerPost {
  return {
    id: outerPost("id"),
    removedAt: outerPost("removed_at"),
    deletedAt: outerPost("deleted_at"),
  };
}

/**
 * Attachments are ordered in one correlated aggregate so every post surface
 * shares one shape. A video attachment merges its playback object into the
 * same JSON object, exactly like D1's `json_set`.
 */
export function postAttachmentsSelection(
  includeTombstones = false,
  owner: AttachmentOwnerPost = outerPostOwner(),
): SQL<PostAttachment[]> {
  const image = sql`jsonb_build_object(
    'id', ${qualified(postAttachment.id)},
    'url', ${qualified(postAttachment.mediaPath)},
    'position', ${qualified(postAttachment.position)},
    'contentType', ${qualified(postAttachment.contentType)},
    'byteSize', ${qualified(postAttachment.byteSize)},
    'width', ${qualified(postAttachment.width)},
    'height', ${qualified(postAttachment.height)}
  )`;
  const playback = sql`jsonb_build_object(
    'duration', ${qualified(video.playbackDurationSeconds)},
    'posterUrl', replace(${qualified(postAttachment.mediaPath)}, 'master.m3u8', 'cover.jpg'),
    'previewUrl', replace(${qualified(postAttachment.mediaPath)}, 'master.m3u8', 'previews.vtt'),
    'captionUrl', case when ${qualified(video.playbackCaptionLanguage)} is not null
      then replace(${qualified(postAttachment.mediaPath)}, 'master.m3u8', 'captions.vtt') else null end,
    'captionLanguage', ${qualified(video.playbackCaptionLanguage)}
  )`;
  return sql<PostAttachment[]>`coalesce((
    select jsonb_agg(
      case when ${qualified(postAttachment.videoId)} is null then ${image}
        else ${image} || jsonb_build_object('video', ${playback}) end
      order by ${qualified(postAttachment.position)}
    )
    from ${postAttachment}
    left join ${video} on ${qualified(video.id)} = ${qualified(postAttachment.videoId)}
    where ${qualified(postAttachment.postId)} = ${owner.id}
      ${
        includeTombstones
          ? sql``
          : sql`and ${owner.removedAt} is null and ${owner.deletedAt} is null`
      }
  ), '[]'::jsonb)`;
}

export const postAttachments = postAttachmentsSelection();

// The media query joins the same tables more than once, so each role gets an
// alias and the visibility builders take those aliased columns.
const attachment = alias(postAttachment, "attachment");
const attachmentPost = alias(post, "attachment_post");
const attachmentAuthor = alias(user, "attachment_author");
const attachmentViewer = alias(user, "attachment_viewer");

/** True when the viewer's role ranks at least `moderator`, in SQL, from one list. */
const viewerIsModerator = sql<boolean>`(
  coalesce(array_position(${sql.param([...USER_ROLES])}::text[], ${attachmentViewer.role}), 0)
    >= ${USER_ROLES.indexOf("moderator") + 1}
)`.mapWith(Boolean);

/**
 * Authorizes a `/media/` request for one post attachment in a single query.
 *
 * The viewer's role, the post, its author and the attachment are joined in
 * one statement; a moderator bypasses every content gate, an ordinary caller
 * gets the same visibility predicate feeds use, and the author's only extra
 * permission is the moderation-removal tombstone (never an author deletion,
 * whose files are reaped). A named viewer whose account row is gone stays
 * fail-closed: the anonymous branch is reachable only for a null viewer id.
 */
export async function canViewPostMedia(
  db: Pick<PgDatabase, "select">,
  key: string,
  viewerId: string | null,
): Promise<boolean> {
  const path = mediaPathFor(key);
  const [found] = await db
    .select({ id: attachment.id })
    .from(attachment)
    .innerJoin(attachmentPost, sql`${attachmentPost.id} = ${attachment.postId}`)
    .innerJoin(attachmentAuthor, sql`${attachmentAuthor.id} = ${attachmentPost.authorId}`)
    .leftJoin(attachmentViewer, sql`${attachmentViewer.id} = ${viewerId}`)
    .where(
      sql`${attachment.mediaPath} = ${path}
        and (${viewerId}::text is null or ${attachmentViewer.id} is not null)
        and (
          ${viewerIsModerator}
          or (
            ${attachmentPost.deletedAt} is null
            and not ${invisibleAuthorOf(viewerId, attachmentPost.authorId, attachmentAuthor)}
            and not ${privatePostHiddenOf(viewerId, attachmentPost, attachmentAuthor)}
            and (${attachmentPost.removedAt} is null
              or (${viewerId}::text is not null and ${attachmentPost.authorId} = ${viewerId}))
          )
        )`,
    )
    .limit(1);
  return found !== undefined;
}

/**
 * Retry the image cleanup the author's tombstone recorded (the attachment
 * delete trigger wrote `post:<id>` cleanup intents). Files are removed outside
 * any transaction, and a failure leaves the intent for the next pass.
 */
export async function cleanupDeletedPostAttachments(
  db: PgDatabase,
  storage: Pick<ObjectStorage, "remove"> | null,
  postId: string,
): Promise<void> {
  if (!storage) return;
  await cleanupMediaIntents(db, storage, `post:${postId}`).catch(() => {
    console.error({ event: "post_media_cleanup_deferred" });
  });
}
