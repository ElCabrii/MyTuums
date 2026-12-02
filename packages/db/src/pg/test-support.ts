import { randomUUID } from "node:crypto";
import type pg from "pg";

/** Rows the Postgres tests insert directly; each helper fills required columns. */

export async function insertUser(
  pool: pg.Pool,
  overrides: {
    id?: string;
    username?: string | null;
    image?: string | null;
    bannerImage?: string | null;
  } = {},
): Promise<string> {
  const id = overrides.id ?? randomUUID();
  const username =
    overrides.username === null
      ? null
      : (overrides.username ?? `u_${id.replaceAll("-", "").slice(0, 12)}`);
  await pool.query(
    `insert into "user" (id, name, email, email_verified, username, image, banner_image)
     values ($1, $2, $3, true, $4, $5, $6)`,
    [
      id,
      username ?? "Test user",
      `${id}@example.test`,
      username,
      overrides.image ?? null,
      overrides.bannerImage ?? null,
    ],
  );
  return id;
}

export async function insertPost(
  pool: pg.Pool,
  input: {
    authorId: string;
    id?: string;
    parentId?: string | null;
    content?: string;
    createdAt?: Date;
    quotedPostId?: string | null;
  },
): Promise<string> {
  const id = input.id ?? randomUUID();
  await pool.query(
    `insert into post (id, author_id, content, parent_id, quoted_post_id, created_at)
     values ($1, $2, $3, $4, $5, coalesce($6, now()))`,
    [
      id,
      input.authorId,
      input.content ?? "a post",
      input.parentId ?? null,
      input.quotedPostId ?? null,
      input.createdAt ?? null,
    ],
  );
  return id;
}

export async function insertGame(
  pool: pg.Pool,
  input: { igdbId: number; name?: string; coverMediaPath?: string | null },
): Promise<number> {
  await pool.query(
    `insert into game (igdb_id, slug, hashtag_key, name, cover_media_path)
     values ($1, $2, $3, $4, $5)`,
    [
      input.igdbId,
      `game-${input.igdbId}`,
      `game${input.igdbId}`,
      input.name ?? `Game ${input.igdbId}`,
      input.coverMediaPath ?? null,
    ],
  );
  return input.igdbId;
}

export async function insertConversation(
  pool: pg.Pool,
  userA: string,
  userB: string,
  kind: "direct" | "group" = "direct",
  name: string | null = null,
): Promise<string> {
  const id = randomUUID();
  if (kind === "direct") {
    await pool.query(
      `insert into conversation (id, user_a_id, user_b_id, kind)
       values ($1, least($2, $3), greatest($2, $3), 'direct')`,
      [id, userA, userB],
    );
  } else {
    await pool.query(`insert into conversation (id, kind, name) values ($1, 'group', $2)`, [
      id,
      name,
    ]);
  }
  return id;
}

export async function insertMessage(
  pool: pg.Pool,
  input: { conversationId: string; senderId: string; body?: string; createdAt?: Date },
): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `insert into message (id, conversation_id, sender_id, body, created_at)
     values ($1, $2, $3, $4, coalesce($5, now()))`,
    [id, input.conversationId, input.senderId, input.body ?? "hello", input.createdAt ?? null],
  );
  return id;
}

export async function insertVideo(
  pool: pg.Pool,
  input: {
    authorId?: string | null;
    postId?: string | null;
    state?: string;
    streamUid?: string | null;
    uploadUrl?: string | null;
    byteSize?: number;
  } = {},
): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `insert into video (id, author_id, post_id, state, byte_size, stream_creator_id, stream_uid, upload_url, expires_at)
     values ($1, $2, $3, $4, $5, 'creator', $6, $7, now() + interval '1 hour')`,
    [
      id,
      input.authorId ?? null,
      input.postId ?? null,
      input.state ?? "uploading",
      input.byteSize ?? 1024,
      input.streamUid ?? null,
      input.uploadUrl ?? "https://upload.example.test",
    ],
  );
  return id;
}

export async function insertPostAttachment(
  pool: pg.Pool,
  input: {
    postId: string;
    mediaPath?: string;
    contentType?: string;
    position?: number;
    videoId?: string | null;
  },
): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `insert into post_attachment (id, post_id, position, media_path, content_type, video_id, byte_size, width, height)
     values ($1, $2, $3, $4, $5, $6, 100, 10, 10)`,
    [
      id,
      input.postId,
      input.position ?? 0,
      input.mediaPath ?? `/media/posts/${id}.webp`,
      input.contentType ?? "image/png",
      input.videoId ?? null,
    ],
  );
  return id;
}

export async function insertMessageAttachment(
  pool: pg.Pool,
  input: {
    messageId: string;
    kind?: "image" | "voice" | "video";
    mediaPath?: string;
    position?: number;
    videoId?: string | null;
  },
): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `insert into message_attachment (id, message_id, position, kind, media_path, content_type, video_id, byte_size)
     values ($1, $2, $3, $4, $5, $6, $7, 100)`,
    [
      id,
      input.messageId,
      input.position ?? 0,
      input.kind ?? "image",
      input.mediaPath ?? `/media/messages/${id}.webp`,
      input.kind === "video" ? "application/vnd.apple.mpegurl" : "image/png",
      input.videoId ?? null,
    ],
  );
  return id;
}

export async function insertModerationAction(
  pool: pg.Pool,
  input: { actorId?: string | null; targetType?: "post" | "user"; targetId: string },
): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `insert into moderation_action (id, action, actor_id, target_type, target_id, reason)
     values ($1, 'post_removed', $2, $3, $4, 'test')`,
    [id, input.actorId ?? null, input.targetType ?? "post", input.targetId],
  );
  return id;
}
