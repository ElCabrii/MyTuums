import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { createPgTestDatabase, type PgTestDatabase } from "./testing/index.js";
import {
  insertConversation,
  insertMessage,
  insertMessageAttachment,
  insertPost,
  insertPostAttachment,
  insertUser,
  insertVideo,
  insertModerationAction,
} from "./test-support.js";

let db: PgTestDatabase;
before(async () => {
  db = await createPgTestDatabase();
});
after(async () => {
  await db.drop();
});

/** A CHECK refusal is 23514; a unique refusal is 23505. */
async function refuses(sql: string, values: unknown[] = [], code = "23514") {
  await assert.rejects(
    () => db.pool.query(sql, values),
    (error: { code?: string }) => error.code === code,
  );
}

async function accepts(sql: string, values: unknown[] = []) {
  await db.pool.query(sql, values);
}

/** The full renames: per-table CHECK constraints and every unique key's shape. */
void test("the schema carries every CHECK the design keeps, and nothing else", async () => {
  const { rows } = await db.pool.query<{ table: string; name: string }>(
    `select c.relname as table, con.conname as name
     from pg_constraint con
     join pg_class c on c.oid = con.conrelid
     join pg_namespace n on n.oid = c.relnamespace
     where con.contype = 'c' and n.nspname = 'public'`,
  );
  const actual = rows.map((row) => `${row.table}.${row.name}`).sort();

  const expected = [
    "appeal.appeal_status",
    "conversation.conversation_pair_ordered",
    "conversation_participant.conversation_participant_status",
    "environment_identity.environment_identity_name",
    "environment_identity.environment_identity_singleton",
    "feed_rank_snapshot.feed_rank_snapshot_scope",
    "follow.follow_not_self",
    "follow_request.follow_request_not_self",
    "game_catalog_lease.game_catalog_lease_fence_pair",
    "game_catalog_lease.game_catalog_lease_singleton",
    "gaming_link_attempt.gaming_link_attempt_provider",
    "gaming_link_attempt.gaming_link_attempt_status",
    "gaming_sync_intent.gaming_sync_intent_attempts",
    "gaming_sync_intent.gaming_sync_intent_revision",
    "gaming_sync_intent.gaming_sync_intent_state",
    "job_intent.job_intent_kind",
    "link_card.link_card_title",
    "media_intent.media_intent_kind",
    "message.message_body_length",
    "message_attachment.message_attachment_kind",
    "message_attachment.message_attachment_media_size",
    "moderation_action.moderation_action_action",
    "moderation_action.moderation_action_target_type",
    "moderation_email.moderation_email_attempts",
    "moderation_email.moderation_email_lease",
    "moderation_email.moderation_email_locale",
    "native_authorization_code.native_authorization_code_platform",
    "notification.notification_action_ref",
    "notification.notification_not_self",
    "notification.notification_post_ref",
    "notification.notification_type",
    "notification.notification_video_actor",
    "notification.notification_video_ref",
    "post.post_account_tombstone",
    "post_attachment.post_attachment_byte_size",
    "post_attachment.post_attachment_content_type",
    "post_attachment.post_attachment_dimensions",
    "post_attachment.post_attachment_position",
    "post_match_card.post_match_card_game",
    "post_steam_game_card.post_steam_game_card_achievements",
    "report.report_not_self",
    "report.report_reason",
    "report.report_target_type",
    "user_badge.user_badge_badge",
    "user_block.user_block_not_self",
    "user_gaming_account.user_gaming_account_achievements",
    "user_gaming_account.user_gaming_account_dota2",
    "user_gaming_account.user_gaming_account_game_pages",
    "user_gaming_account.user_gaming_account_provider",
    "user_gaming_account.user_gaming_account_revision",
    "user_gaming_account.user_gaming_account_visibility",
    "video.video_byte_size",
    "video.video_ready_metadata",
    "video.video_state",
    "video_submission.video_submission_target",
  ].sort();

  // Deliberately absent (in addition to the per-table CHECKs the design changed):
  // moderation_email.content (json_valid) -> jsonb cannot hold invalid JSON;
  // moderation_action.one_target / target_match -> one target_id column left;
  // video's json_type/json_extract check -> the playback columns replaced it.
  assert.deepEqual(actual, expected);
});

void test("the environment marker is one row naming a known environment", async () => {
  await accepts("insert into environment_identity (id, environment) values (true, 'preview')");
  await refuses(
    "insert into environment_identity (id, environment) values (true, 'production')",
    [],
    "23505",
  );
  await refuses("insert into environment_identity (id, environment) values (false, 'preview')");
  await accepts("update environment_identity set environment = 'production'");
  await refuses("update environment_identity set environment = 'staging'");
  await db.pool.query("delete from environment_identity");
});

void test("follow, block and follow-request CHECKs accept a real edge and refuse a self edge", async () => {
  const a = await insertUser(db.pool);
  const b = await insertUser(db.pool);
  await accepts("insert into follow (follower_id, following_id) values ($1, $2)", [a, b]);
  await refuses("insert into follow (follower_id, following_id) values ($1, $1)", [a]);
  await accepts("insert into user_block (blocker_id, blocked_id) values ($1, $2)", [a, b]);
  await refuses("insert into user_block (blocker_id, blocked_id) values ($1, $1)", [a]);
  await accepts("insert into follow_request (requester_id, target_id) values ($1, $2)", [a, b]);
  await refuses("insert into follow_request (requester_id, target_id) values ($1, $1)", [a]);
});

void test("conversation_pair_ordered accepts ordered direct and named groups, refuses the rest", async () => {
  const a = await insertUser(db.pool);
  const b = await insertUser(db.pool);
  const directId = await insertConversation(db.pool, a, b);
  await refuses(
    "insert into conversation (id, user_a_id, user_b_id, kind) values ($1, $2, $3, 'direct')",
    [randomUUID(), b > a ? b : a, b > a ? a : b],
  );
  await accepts("insert into conversation (id, kind, name) values ($1, 'group', 'group chat')", [
    randomUUID(),
  ]);
  await refuses(
    "insert into conversation (id, user_a_id, user_b_id, kind, name) values ($1, $2, $3, 'group', 'group chat')",
    [randomUUID(), a, b],
  );
  await refuses("insert into conversation (id, kind, name) values ($1, 'group', '   ')", [
    randomUUID(),
  ]);
  await refuses(
    "insert into conversation_participant (conversation_id, user_id, status) values ($1, $2, 'bogus')",
    [directId, a],
  );
});

void test("message and message-attachment CHECKs hold", async () => {
  const a = await insertUser(db.pool);
  const b = await insertUser(db.pool);
  const conversationId = await insertConversation(db.pool, a, b);
  const messageId = await insertMessage(db.pool, { conversationId, senderId: a });
  await accepts(
    "insert into message (id, conversation_id, sender_id, body) values ($1, $2, $3, $4)",
    [randomUUID(), conversationId, a, "x".repeat(2000)],
  );
  await refuses(
    "insert into message (id, conversation_id, sender_id, body) values ($1, $2, $3, $4)",
    [randomUUID(), conversationId, a, "x".repeat(2001)],
  );
  await accepts(
    "insert into message_attachment (id, message_id, position, kind, media_path, content_type, byte_size) values ($1, $2, 0, 'image', $3, 'image/png', 1)",
    [randomUUID(), messageId, `/media/messages/${randomUUID()}.webp`],
  );
  await refuses(
    "insert into message_attachment (id, message_id, position, kind, media_path, content_type, byte_size) values ($1, $2, 1, 'bogus', $3, 'image/png', 1)",
    [randomUUID(), messageId, `/media/messages/${randomUUID()}.webp`],
  );
  await refuses(
    "insert into message_attachment (id, message_id, position, kind, media_path, content_type, byte_size) values ($1, $2, 2, 'image', $3, 'image/png', 0)",
    [randomUUID(), messageId, `/media/messages/${randomUUID()}.webp`],
  );
});

void test("report CHECKs accept a message report and refuse a bad type, reason or self report", async () => {
  const reporter = await insertUser(db.pool);
  const insert = `insert into report (reporter_id, target_type, target_id, reason) values ($1, $2, $3, $4)`;
  await accepts(insert, [reporter, "message", randomUUID(), "spam"]);
  await refuses(insert, [reporter, "bogus", randomUUID(), "spam"]);
  await refuses(insert, [reporter, "post", randomUUID(), "bogus"]);
  await refuses(insert, [reporter, "user", reporter, "spam"]);
});

void test("moderation-action CHECKs allow only the known actions and post/user targets", async () => {
  const postId = await insertPost(db.pool, { authorId: await insertUser(db.pool) });
  const actor = await insertUser(db.pool);
  const insert = `insert into moderation_action (id, action, actor_id, target_type, target_id) values ($1, $2, $3, $4, $5)`;
  await accepts(insert, [randomUUID(), "post_removed", actor, "post", postId]);
  await refuses(insert, [randomUUID(), "bogus", actor, "post", postId]);
  // The design keeps only post/user targets; message cases are recorded against
  // the sender as a user action.
  await refuses(insert, [randomUUID(), "post_removed", actor, "message", postId]);
});

void test("appeal_status CHECK accepts every documented state and refuses anything else", async () => {
  const postId = await insertPost(db.pool, { authorId: await insertUser(db.pool) });
  const actionId = await insertModerationAction(db.pool, { targetId: postId });
  const secondAction = await insertModerationAction(db.pool, { targetId: postId });
  const appellant = await insertUser(db.pool);
  const insert = `insert into appeal (id, action_id, appellant_id, token_nonce, reason, status) values ($1, $2, $3, $4, 'why', $5)`;
  await accepts(insert, [randomUUID(), actionId, appellant, randomUUID(), "open"]);
  await refuses(insert, [randomUUID(), secondAction, appellant, randomUUID(), "bogus"]);
});

void test("video CHECKs enforce the state list, the byte cap and the ready metadata", async () => {
  const userId = await insertUser(db.pool);
  const insert = `insert into video (id, author_id, state, byte_size, stream_creator_id, stream_uid, playback_width, playback_height, playback_duration_seconds, expires_at) values ($1, $2, $3, $4, 'creator', $5, $6, $7, $8, now() + interval '1 hour')`;
  await accepts(insert, [randomUUID(), userId, "uploading", 1, null, null, null, null]);
  await refuses(insert, [randomUUID(), userId, "bogus", 1, null, null, null, null]);
  await refuses(insert, [randomUUID(), userId, "uploading", 0, null, null, null, null]);
  await refuses(insert, [randomUUID(), userId, "uploading", 500000001, null, null, null, null]);
  await refuses(insert, [randomUUID(), userId, "ready", 1, "uid", null, null, null]);
  await accepts(insert, [randomUUID(), userId, "ready", 1, "uid", 1920, 1080, 12.5]);
  await refuses(insert, [randomUUID(), userId, "ready", 1, "uid2", 1920, 1080, 301]);
});

void test("post-attachment CHECKs accept a real image and refuse bad sizes, kinds and positions", async () => {
  const author = await insertUser(db.pool);
  const postId = await insertPost(db.pool, { authorId: author });
  const insert = `insert into post_attachment (id, post_id, position, media_path, content_type, video_id, byte_size, width, height) values ($1, $2, $3, $4, $5, $6, 10, 10, 10)`;
  await accepts(insert, [
    randomUUID(),
    postId,
    0,
    `/media/posts/${randomUUID()}.png`,
    "image/png",
    null,
  ]);
  await refuses(insert, [
    randomUUID(),
    postId,
    -1,
    `/media/posts/${randomUUID()}.png`,
    "image/png",
    null,
  ]);
  await refuses(insert, [
    randomUUID(),
    postId,
    0,
    `/media/posts/${randomUUID()}.png`,
    "text/html",
    null,
  ]);

  const videoId = await insertVideo(db.pool, {});
  // A video attachment must be the HLS manifest at position 0.
  const videoPost = await insertPost(db.pool, { authorId: author });
  await accepts(insert, [
    randomUUID(),
    videoPost,
    0,
    `/media/videos/${videoId}/master.m3u8`,
    "application/vnd.apple.mpegurl",
    videoId,
  ]);
  await refuses(insert, [
    randomUUID(),
    videoPost,
    1,
    `/media/videos/${videoId}/master.m3u8`,
    "application/vnd.apple.mpegurl",
    videoId,
  ]);
  const wrongTypePost = await insertPost(db.pool, { authorId: author });
  await refuses(insert, [
    randomUUID(),
    wrongTypePost,
    0,
    `/media/videos/${videoId}/master.m3u8`,
    "image/png",
    videoId,
  ]);

  const sizePost = await insertPost(db.pool, { authorId: author });
  const bad = `insert into post_attachment (id, post_id, position, media_path, content_type, byte_size, width, height) values ($1, $2, 0, $3, 'image/png', $4, $5, 10)`;
  await refuses(bad, [randomUUID(), sizePost, `/media/posts/${randomUUID()}.png`, 0, 10]);
  await refuses(bad, [randomUUID(), sizePost, `/media/posts/${randomUUID()}.png`, 10, 0]);
});

void test("notification CHECKs tie each type to its reference and refuse self-notification", async () => {
  const recipient = await insertUser(db.pool);
  const actor = await insertUser(db.pool);
  const postId = await insertPost(db.pool, { authorId: recipient });
  const insert = `insert into notification (id, recipient_id, actor_id, type, post_id, action_id, video_id) values ($1, $2, $3, $4, $5, $6, $7)`;
  await accepts(insert, [randomUUID(), recipient, actor, "like", postId, null, null]);
  await refuses(insert, [randomUUID(), recipient, actor, "like", null, null, null]);
  await refuses(insert, [randomUUID(), recipient, actor, "moderation", null, null, null]);
  await refuses(insert, [randomUUID(), recipient, actor, "video_failed", null, null, null]);
  await refuses(insert, [randomUUID(), recipient, actor, "bogus", postId, null, null]);
  await refuses(insert, [randomUUID(), recipient, recipient, "like", postId, null, null]);

  const actionId = await insertModerationAction(db.pool, { targetId: postId });
  await accepts(insert, [randomUUID(), recipient, null, "moderation", null, actionId, null]);
  await refuses(insert, [randomUUID(), recipient, actor, "video_failed", null, null, randomUUID()]);
});

void test("badge, job, media and catalog CHECKs hold", async () => {
  const userId = await insertUser(db.pool);
  await accepts("insert into user_badge (user_id, badge) values ($1, 'founder')", [userId]);
  await refuses("insert into user_badge (user_id, badge) values ($1, 'bogus')", [userId]);

  await accepts("insert into job_intent (id, kind, entity_id) values ($1, 'video', 'x')", [
    randomUUID(),
  ]);
  await refuses("insert into job_intent (id, kind, entity_id) values ($1, 'bogus', 'x')", [
    randomUUID(),
  ]);

  await accepts(
    "insert into media_intent (id, scope, kind, paths, ready_at) values ($1, 'profile:x', 'upload', array['/media/a.png'], now())",
    [randomUUID()],
  );
  await refuses(
    "insert into media_intent (id, scope, kind, paths, ready_at) values ($1, 'profile:x', 'bogus', array['/media/a.png'], now())",
    [randomUUID()],
  );

  await accepts("insert into game_catalog_lease (id) values (1)");
  await refuses("insert into game_catalog_lease (id) values (2)");
});

void test("moderation-email, link-card, feed and submission CHECKs hold", async () => {
  const userId = await insertUser(db.pool);
  const insertEmail = `insert into moderation_email (id, source_id, user_id, locale, content) values ($1, $2, $3, $4, $5::jsonb)`;
  await accepts(insertEmail, [randomUUID(), "src", userId, "en", "{}"]);
  await refuses(insertEmail, [randomUUID(), randomUUID(), userId, "de", "{}"]);
  await refuses(
    "insert into moderation_email (id, source_id, user_id, locale, content, attempts) values ($1, $2, $3, 'en', '{}'::jsonb, -1)",
    [randomUUID(), randomUUID(), userId],
  );
  await refuses(
    "insert into moderation_email (id, source_id, user_id, locale, content, lease_id) values ($1, $2, $3, 'en', '{}'::jsonb, 'lease')",
    [randomUUID(), randomUUID(), userId],
  );

  await accepts("insert into link_card (id, url) values ($1, 'https://example.test/none')", [
    randomUUID(),
  ]);
  await refuses(
    "insert into link_card (id, url, title) values ($1, 'https://example.test/x', 't')",
    [randomUUID()],
  );

  await accepts(
    "insert into feed_rank_snapshot (id, viewer_id, scope, items, expires_at) values ($1, $2, 'global', '[]'::jsonb, now())",
    [randomUUID(), userId],
  );
  await refuses(
    "insert into feed_rank_snapshot (id, viewer_id, scope, items, expires_at) values ($1, $2, 'bogus', '[]'::jsonb, now())",
    [randomUUID(), userId],
  );

  const videoId = await insertVideo(db.pool, { authorId: userId });
  const submission = `insert into video_submission (video_id, author_id, post_id, content, is_private, parent_id, quoted_post_id) values ($1, $2, $3, 'text', false, $4, $5)`;
  await refuses(submission, [videoId, userId, randomUUID(), randomUUID(), randomUUID()]);
});

void test("the design's new unique keys accept the first row and refuse the duplicate", async () => {
  const one = await insertUser(db.pool);
  const two = await insertUser(db.pool);

  // account (provider_id, account_id)
  const insertAccount = `insert into account (id, account_id, provider_id, user_id) values ($1, $2, 'google', $3)`;
  await accepts(insertAccount, [randomUUID(), "external-1", one]);
  await refuses(insertAccount, [randomUUID(), "external-1", two], "23505");

  // post_attachment.media_path
  const postId = await insertPost(db.pool, { authorId: one });
  const mediaPath = `/media/posts/${randomUUID()}.png`;
  await insertPostAttachment(db.pool, { postId, mediaPath });
  await refuses(
    "insert into post_attachment (id, post_id, position, media_path, content_type, byte_size, width, height) values ($1, $2, 1, $3, 'image/png', 10, 10, 10)",
    [randomUUID(), postId, mediaPath],
    "23505",
  );

  // message_attachment (message_id, position)
  const conversationId = await insertConversation(db.pool, one, two);
  const messageId = await insertMessage(db.pool, { conversationId, senderId: one });
  await insertMessageAttachment(db.pool, { messageId, kind: "image" });
  await refuses(
    "insert into message_attachment (id, message_id, position, kind, media_path, content_type, byte_size) values ($1, $2, 0, 'image', $3, 'image/png', 1)",
    [randomUUID(), messageId, `/media/messages/${randomUUID()}.png`],
    "23505",
  );

  // appeal one per action, even after the first is resolved
  const actionId = await insertModerationAction(db.pool, { targetId: postId });
  const first = randomUUID();
  await accepts(
    "insert into appeal (id, action_id, appellant_id, token_nonce, reason, status) values ($1, $2, $3, $4, 'why', 'upheld')",
    [first, actionId, one, randomUUID()],
  );
  await refuses(
    "insert into appeal (id, action_id, appellant_id, token_nonce, reason) values ($1, $2, $3, $4, 'again')",
    [randomUUID(), actionId, one, randomUUID()],
    "23505",
  );

  // media_intent: one pending post upload per post, but other upload scopes and
  // cleanup rows are not constrained.
  const insertIntent = `insert into media_intent (id, scope, kind, paths, ready_at) values ($1, $2, $3, array['/media/x.png'], now())`;
  await accepts(insertIntent, [randomUUID(), "post:p1", "upload"]);
  await refuses(insertIntent, [randomUUID(), "post:p1", "upload"], "23505");
  await accepts(insertIntent, [randomUUID(), "post:p1", "cleanup"]);
  await accepts(insertIntent, [randomUUID(), "profile:u1", "upload"]);
  await accepts(insertIntent, [randomUUID(), "profile:u1", "upload"]);
});
