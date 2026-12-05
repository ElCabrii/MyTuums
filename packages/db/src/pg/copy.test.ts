import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import pg from "pg";
import type { PgTestDatabase } from "./testing.js";
import { assertMigratedTarget, CopyError, copyD1ToPg } from "./copy/index.js";
import { createCopierTestDatabase, copyTestUrl, createD1SourceFile } from "./copy/testing.js";
import {
  gameCatalogLeaseRow,
  moderationTarget,
  postMediaUploadIntent,
  reportSnapshot,
  TARGET_TABLES,
  toBoolean,
  toJsonb,
  toMilliseconds,
  toTextArray,
  videoPlaybackColumns,
  type JsonValue,
  type SourceValue,
  type TargetValue,
} from "./copy/tables.js";
import { canonicalValue } from "./copy/checksum.js";

/**
 * The copy tool against a real local Postgres and a SQLite file shaped like a
 * `wrangler d1 export`. The rich fixture touches every D1 table and every
 * changed shape; the refusals, the resume path and the 200k-row run each get
 * their own source.
 */

const HOST = "127.0.0.1";
const confirm = () => Promise.resolve(HOST);
const BASE = Date.UTC(2026, 0, 1, 12, 0, 0);
const at = (offset: number) => BASE + offset;
const DAY = 86_400_000;
const FUTURE = Date.now() + DAY;
const PAST = Date.now() - DAY;

let shared: PgTestDatabase;
let emptyTarget: PgTestDatabase;
let richPath = "";
const temporaryDirectories: string[] = [];

before(async () => {
  shared = await createCopierTestDatabase();
  emptyTarget = await createCopierTestDatabase();
});

after(async () => {
  await shared.drop();
  await emptyTarget.drop();
  await Promise.all(
    temporaryDirectories.map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function sourcePath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "mytuums-copy-"));
  temporaryDirectories.push(directory);
  return join(directory, "d1.sqlite");
}

async function newSource(seed: (database: DatabaseSync) => void): Promise<string> {
  const path = await sourcePath();
  const database = createD1SourceFile(path);
  try {
    seed(database);
  } finally {
    database.close();
  }
  return path;
}

function seedMinimalUser(database: DatabaseSync): void {
  database.exec(`insert into "user" (id, name, email, username, created_at, updated_at)
    values ('u-test', 'Test User', 'test@example.test', 'tester', ${at(1)}, ${at(1)})`);
}

async function copy(
  path: string,
  target: PgTestDatabase,
  options: { resume?: boolean; log?: (line: string) => void } = {},
) {
  return copyD1ToPg({
    sourcePath: path,
    databaseUrl: copyTestUrl(target.name),
    environment: "test",
    resume: options.resume,
    confirm,
    log: options.log ?? (() => {}),
  });
}

/** Every constraint and user trigger in pg_catalog, as comparable text. */
async function catalogLines(pool: pg.Pool): Promise<string[]> {
  const { rows } = await pool.query<{ line: string }>(
    `select line from (
       select 'constraint ' || c.relname || ' ' || con.conname || ' ' || con.contype::text || ' ' ||
              con.condeferrable::text || ' ' || con.condeferred::text || ' ' ||
              con.convalidated::text || ' ' || pg_get_constraintdef(con.oid) as line
       from pg_constraint con
       join pg_class c on c.oid = con.conrelid
       join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relname = any($1::text[])
       union all
       select 'trigger ' || c.relname || ' ' || t.tgname || ' ' || t.tgenabled::text || ' ' ||
              pg_get_triggerdef(t.oid)
       from pg_trigger t
       join pg_class c on c.oid = t.tgrelid
       join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and not t.tgisinternal and c.relname = any($1::text[])
     ) lines
     order by line`,
    [TARGET_TABLES],
  );
  return rows.map((row) => row.line);
}

// --- One tested function per changed shape. ---

void test("value transforms state each changed shape", () => {
  const instant = toMilliseconds("created_at", at(123));
  assert.equal(instant.getTime(), at(123));
  assert.throws(() => toMilliseconds("created_at", "1"), /expected integer epoch milliseconds/);

  assert.equal(toBoolean("is_private", 1), true);
  assert.equal(toBoolean("is_private", 0), false);
  assert.throws(() => toBoolean("is_private", "1"), /expected 0 or 1/);

  assert.deepEqual(toJsonb("items", '{"b":1,"a":[true,null]}'), { b: 1, a: [true, null] });
  assert.throws(() => toJsonb("items", "{oops"), /not valid JSON/);
  assert.throws(() => toJsonb("items", '"\u0000"'), /NUL/);
  assert.throws(() => toJsonb("items", '"\\u0000"'), /NUL/);

  assert.deepEqual(toTextArray("genres", '["Adventure",null]'), ["Adventure", null]);
  assert.throws(() => toTextArray("genres", "[1]"), /array of strings/);

  const sourceRow = (values: Record<string, SourceValue>) => new Map(Object.entries(values));
  const emptyVideo = new Map<string, TargetValue>();
  videoPlaybackColumns(emptyVideo, null);
  assert.deepEqual(
    emptyVideo,
    new Map<string, TargetValue>([
      ["playback_width", null],
      ["playback_height", null],
      ["playback_duration_seconds", null],
      ["playback_caption_language", null],
    ]),
  );
  const partialVideo = new Map<string, TargetValue>();
  videoPlaybackColumns(partialVideo, { width: 1 });
  assert.deepEqual(
    partialVideo,
    new Map<string, TargetValue>([
      ["playback_width", 1],
      ["playback_height", null],
      ["playback_duration_seconds", null],
      ["playback_caption_language", null],
    ]),
  );
  const video = new Map<string, TargetValue>();
  videoPlaybackColumns(video, {
    width: 1280,
    height: 720,
    duration: 12.5,
    captionLanguage: "fr",
  });
  assert.deepEqual(
    video,
    new Map<string, TargetValue>([
      ["playback_width", 1280],
      ["playback_height", 720],
      ["playback_duration_seconds", 12.5],
      ["playback_caption_language", "fr"],
    ]),
  );

  assert.equal(
    moderationTarget(
      sourceRow({ target_type: "post", target_post_id: "p-1", target_user_id: null }),
    ),
    "p-1",
  );
  assert.throws(
    () =>
      moderationTarget(
        sourceRow({ target_type: "post", target_post_id: null, target_user_id: null }),
      ),
    /no target_post_id/,
  );

  assert.deepEqual(
    reportSnapshot(sourceRow({ target_type: "post", snapshot_content: '{"looks":"like json"}' })),
    { text: '{"looks":"like json"}', json: null },
  );
  assert.deepEqual(
    reportSnapshot(sourceRow({ target_type: "message", snapshot_content: '{"version":2}' })),
    { text: null, json: { version: 2 } },
  );
  assert.deepEqual(reportSnapshot(sourceRow({ target_type: "user", snapshot_content: null })), {
    text: null,
    json: null,
  });

  assert.deepEqual(
    postMediaUploadIntent(sourceRow({ post_id: "p-1", keys: '["/a"]', expires_at: at(5) })),
    new Map<string, TargetValue>([
      ["id", "post-upload:p-1"],
      ["scope", "post:p-1"],
      ["kind", "upload"],
      ["paths", ["/a"]],
      ["ready_at", new Date(at(5))],
    ]),
  );
  assert.equal(gameCatalogLeaseRow(sourceRow({ last_synced_at: null })), null);
  assert.deepEqual(
    gameCatalogLeaseRow(sourceRow({ last_synced_at: at(9) })),
    new Map<string, TargetValue>([
      ["id", 1],
      ["running_id", null],
      ["lease_until", null],
      ["last_synced_at", new Date(at(9))],
      ["published_running_ids", []],
    ]),
  );

  assert.equal(canonicalValue(new Date(at(1))), `d${at(1)}`);
  assert.equal(canonicalValue({ b: 1, a: 2 }), canonicalValue({ a: 2, b: 1 }));
  assert.notEqual(canonicalValue("null"), canonicalValue(null));
});

// --- The rich fixture. ---

const RICH = `
insert into "user"
  (id, name, email, email_verified, username, display_username, role, banned, ban_reason,
   ban_expires, two_factor_enabled, last_login_method, date_of_birth, bio, banner_image,
   image, image_original, banner_image_original, theme_preference, locale_preference,
   legal_accepted_at, legal_version, is_private, created_at, updated_at)
values
  ('u-alice', 'Alice 🎧', 'alice@example.test', 1, 'Alice', 'Alice', null, 0, null, null,
   0, 'google', ${at(3)}, 'Bio with newline\nand 日本語 🚀', '/media/banner-alice.png',
   '/media/avatar-alice.png', '/media/avatar-alice-original.png', null, 'dark', 'fr',
   ${at(4)}, '2026-01', 0, ${at(1)}, ${at(2)}),
  ('u-bob', 'Bob "Quoted"', 'bob@example.test', 0, 'Bob', 'Bob', null, 0, null, null,
   1, 'password', null, 'A long bio ' || hex(randomblob(40)), '/media/old-banner.png',
   null, null, null, 'light', 'en', null, null, 1, ${at(1)}, ${at(2)}),
  ('u-carol', 'Carol', 'carol@example.test', 1, 'Carol', 'Carol', null, 1, 'fixture ban',
   ${FUTURE}, 0, null, null, null, null, null, null, null, null, null, null, null, 0,
   ${at(1)}, ${at(2)}),
  ('u-dave', 'Dave', 'dave@example.test', 1, 'Dave', 'Dave', null, 1, 'an old ban',
   ${PAST}, 0, null, null, null, null, null, null, null, null, null, null, null, 0,
   ${at(1)}, ${at(2)}),
  ('u-erin', 'Erin', 'erin@example.test', 1, 'Erin', 'Erin', 'moderator', 0, null, null,
   0, null, null, null, null, null, null, null, null, null, null, null, 0, ${at(1)}, ${at(2)});

insert into session (id, expires_at, token, created_at, updated_at, ip_address, user_agent,
  user_id, impersonated_by)
values
  ('s-alice', ${FUTURE}, 'token-alice', ${at(1)}, ${at(1)}, '203.0.113.1', 'UA/1.0', 'u-alice',
   null),
  ('s-carol', ${FUTURE}, 'token-carol', ${at(1)}, ${at(1)}, null, null, 'u-carol', null),
  ('s-dave', ${PAST}, 'token-dave', ${at(1)}, ${at(1)}, null, null, 'u-dave', null);

insert into account (id, account_id, provider_id, user_id, access_token, refresh_token, id_token,
  access_token_expires_at, refresh_token_expires_at, scope, password, created_at, updated_at)
values
  ('acc-alice', 'alice@example.test', 'credential', 'u-alice', null, null, null, null, null,
   null, 'hashed', ${at(1)}, ${at(2)}),
  ('acc-bob', 'bob-google', 'google', 'u-bob', 'access', 'refresh', 'id', ${at(3)}, ${at(4)},
   'openid', null, ${at(1)}, ${at(2)});

insert into two_factor (id, secret, backup_codes, user_id, verified, failed_verification_count,
  locked_until)
values ('tf-alice', 'secret', '["a","b"]', 'u-alice', 1, 2, null);

insert into passkey (id, name, public_key, user_id, credential_id, counter, device_type,
  backed_up, transports, created_at, aaguid)
values ('pk-alice', 'Laptop', 'public', 'u-alice', 'credential', 7, 'singleDevice', 1,
  '["internal"]', ${at(1)}, 'aaguid');

insert into verification (id, identifier, value, expires_at, created_at, updated_at)
values ('ver-1', 'alice@example.test', 'code', ${FUTURE}, ${at(1)}, ${at(2)});

insert into game (igdb_id, slug, hashtag_key, name, summary, cover_media_path, cover_image_id,
  first_release_year, genres, platforms, popularity_rank, favorite_count, hype_count,
  first_release_date, last_synced_at, created_at)
values
  (42, 'the-game', 'thegame', 'The Game 🎮', 'Summary with ünïcode', '/media/games/42.webp',
   'cover-42', 2020, '["Adventure","Rôle","日本"]', '["PC","Switch"]', 10, 0, 99,
   ${Math.floor(at(0) / 1000)}, ${at(5)}, ${at(1)}),
  (43, 'tba-game', 'tbagame', 'TBA Game', null, null, null, null, '[]', '[]', null, 0, 0,
   null, ${at(5)}, ${at(1)});

insert into game_summary_translation (game_id, locale, source_summary, summary)
values (42, 'fr', 'Summary with ünïcode', 'Résumé avec ünïcode');

insert into game_favorite (game_id, user_id, created_at)
values (42, 'u-alice', ${at(1)}), (42, 'u-bob', ${at(2)}), (43, 'u-alice', ${at(3)});

insert into game_catalog_version (id, synced_at, published_at)
values ('v-1', ${at(100)}, ${at(200)}), ('v-2', ${at(300)}, null);
insert into game_catalog_row (version_id, igdb_id, payload)
values ('v-1', 42, '{"igdbId":42}'), ('v-2', 44, '{"igdbId":44}');
insert into game_catalog_state (id, active_version, running_version, lease_until)
values (1, 'v-1', 'v-2', ${FUTURE});

insert into job_intent (id, kind, entity_id, attempts, next_attempt_at, dispatched_at, created_at)
values
  ('job-1', 'video', 'v-uploading', 0, ${at(10)}, null, ${at(1)}),
  ('job-2', 'game-sync', 'catalog', 6, ${PAST}, ${PAST - DAY}, ${at(1)});

insert into media_intent (id, scope, kind, paths, ready_at)
values
  ('mi-upload', 'profile:u-alice', 'upload', '["/media/new-avatar.png",null]', ${FUTURE}),
  ('mi-cleanup', 'profile:u-alice', 'cleanup', '["/media/old-avatar.png",null]', ${at(5)});

insert into post_media_upload (post_id, keys, expires_at)
values ('p-root', '["/media/pending.png"]', ${FUTURE});

insert into post (id, author_id, content, parent_id, quoted_post_id, removed_at, removed_by,
  removed_reason, deleted_at, edited_at, is_private, created_at)
values
  ('p-root', 'u-alice', 'Hello 🌍 ' || hex(randomblob(80)), null, null, null, null, null, null,
   null, 0, ${at(100)}),
  ('p-reply', 'u-bob', 'A reply with an apostrophe ''quoted'' and emoji 🎉', 'p-root', null,
   null, null, null, null, null, 0, ${at(200)}),
  ('p-quote', 'u-alice', 'Quoting this', null, 'p-root', null, null, null, null, null, 0,
   ${at(300)}),
  ('p-removed', 'u-bob', 'Reported post', null, null, ${at(400)}, 'u-erin', 'harassment', null,
   null, 0, ${at(150)}),
  ('p-deleted', 'u-alice', 'Deleted by author', null, null, null, null, null, ${at(500)}, null,
   0, ${at(160)}),
  ('p-private', 'u-bob', 'Followers only', null, null, null, null, null, null, null, 1,
   ${at(170)}),
  ('p-json', 'u-bob', '{"looks":"like json"}', null, null, null, null, null, null, null, 0,
   ${at(180)}),
  ('p-tied-a', 'u-alice', 'Tied one', null, null, null, null, null, null, null, 0, ${at(190)}),
  ('p-tied-b', 'u-alice', 'Tied two', null, null, null, null, null, null, null, 0, ${at(190)});

insert into post_edit (id, post_id, content, created_at)
values ('pe-1', 'p-root', 'Older text of the root', ${at(90)});

insert into post_like (post_id, user_id, created_at)
values ('p-root', 'u-bob', ${at(201)}), ('p-root', 'u-alice', ${at(202)}),
  ('p-quote', 'u-bob', ${at(203)});
insert into post_repost (post_id, user_id, created_at)
values ('p-root', 'u-bob', ${at(204)});
insert into post_bookmark (post_id, user_id, created_at)
values ('p-root', 'u-alice', ${at(205)});

insert into follow (follower_id, following_id, created_at)
values ('u-alice', 'u-bob', ${at(210)}), ('u-bob', 'u-alice', ${at(211)}),
  ('u-dave', 'u-alice', ${at(212)});
insert into follow_request (requester_id, target_id, created_at)
values ('u-dave', 'u-bob', ${at(213)});
insert into user_block (blocker_id, blocked_id, created_at)
values ('u-alice', 'u-dave', ${at(214)});
insert into user_badge (user_id, badge, earned_at)
values ('u-alice', 'popular', ${at(215)}), ('u-alice', 'founder', ${at(216)}),
  ('u-bob', 'early_access', ${at(217)});

insert into video (id, author_id, post_id, state, byte_size, stream_creator_id, stream_uid,
  upload_url, playback, expires_at, created_at)
values
  ('v-uploading', 'u-alice', null, 'uploading', 1000, 'creator', null,
   'https://upload.example/1', null, ${FUTURE}, ${at(1)}),
  ('v-uploaded', 'u-alice', null, 'uploaded', 1001, 'creator', 'uid-uploaded', null,
   null, ${FUTURE}, ${at(1)}),
  ('v-queued', 'u-bob', null, 'queued', 1002, 'creator', 'uid-queued', null, null,
   ${FUTURE}, ${at(1)}),
  ('v-processing', 'u-bob', null, 'processing', 1003, 'creator', 'uid-processing', null,
   null, ${FUTURE}, ${at(1)}),
  ('v-ready', 'u-alice', null, 'ready', 1004, 'creator', 'uid-ready', null,
   '{"width":640,"height":360,"duration":9.5,"captionLanguage":null}', ${FUTURE}, ${at(1)}),
  ('v-published', 'u-alice', 'p-root', 'published', 1005, 'creator', 'uid-published', null,
   '{"width":1280,"height":720,"duration":30,"captionLanguage":"fr"}', ${FUTURE}, ${at(1)}),
  ('v-failed', 'u-bob', null, 'failed', 1006, 'creator', 'uid-failed', null, null,
   ${FUTURE}, ${at(1)}),
  ('v-cancelled', 'u-bob', null, 'cancelled', 1007, 'creator', null, null, null,
   ${FUTURE}, ${at(1)}),
  ('v-deleted', 'u-alice', null, 'deleted', 1008, 'creator', null, null, null,
   ${FUTURE}, ${at(1)}),
  ('v-orphan', null, null, 'deleted', 1009, 'creator', null, null, null,
   ${FUTURE}, ${at(1)}),
  ('v-msg', 'u-bob', null, 'published', 1010, 'creator', 'uid-msg', null,
   '{"width":320,"height":240,"duration":4,"captionLanguage":"en"}', ${FUTURE}, ${at(1)}),
  ('v-temp', 'u-bob', null, 'uploading', 1011, 'creator', 'uid-temp',
   'https://upload.example/temp', null, ${FUTURE}, ${at(1)});

update video set state = 'failed' where id = 'v-temp';

insert into video_submission (video_id, author_id, post_id, content, parent_id, quoted_post_id,
  is_private, caption, caption_language, created_at)
values ('v-uploading', 'u-alice', 'pending-post', 'Pending video text', null, null, 0,
  'Caption 🎬', 'en', ${at(2)});

insert into video_cleanup (id, video_id, prefix, attempts, next_attempt_at, created_at, stream_uid)
values ('vc-manual', 'v-failed', 'stream-upload/v-failed', 12, ${PAST}, ${at(1)}, null);

insert into post_attachment (id, post_id, position, media_path, content_type, video_id, byte_size,
  width, height, created_at)
values
  ('pa-image', 'p-root', 0, '/media/posts/pa-image.png', 'image/png', null, 1234, 100, 80,
   ${at(1)}),
  ('pa-video', 'p-reply', 0, '/media/videos/v-published/master.m3u8',
   'application/vnd.apple.mpegurl', 'v-published', 2000, 1280, 720, ${at(1)});

insert into moderation_action (id, action, actor_id, target_type, target_post_id, target_user_id,
  reason, note, details, created_at)
values
  ('a-removed', 'post_removed', 'u-erin', 'post', 'p-root', null, 'harassment', 'note',
   '{}', ${at(401)}),
  ('a-suspend', 'user_suspended', 'u-erin', 'user', null, 'u-carol', 'spam', null,
   '{"durationSeconds":86400}', ${at(402)}),
  ('a-role', 'role_changed', null, 'user', null, 'u-carol', null, null,
   '{"oldRole":"user","newRole":"moderator"}', ${at(403)}),
  ('a-case', 'case_resolved', 'u-erin', 'post', 'p-removed', null, 'harassment', null,
   '{"reporterCount":2,"outcome":"actioned"}', ${at(404)});

insert into appeal (id, action_id, appellant_id, token_nonce, reason, status, reviewed_by,
  review_note, created_at, reviewed_at)
values
  ('ap-open', 'a-removed', 'u-alice', 'nonce-1', 'Please review', 'open', null, null,
   ${at(405)}, null),
  ('ap-upheld', 'a-suspend', 'u-carol', 'nonce-2', 'It was not me', 'upheld', 'u-erin',
   'Upheld', ${at(406)}, ${at(407)}),
  ('ap-withdrawn', 'a-case', 'u-bob', 'nonce-3', 'Never mind', 'withdrawn', null, null,
   ${at(408)}, null);

insert into push_subscription (id, user_id, session_id, endpoint, application_server_key)
values ('sub-alice', 'u-alice', 's-alice', 'https://push.example/alice', 'key-alice'),
  ('sub-carol', 'u-carol', 's-carol', 'https://push.example/carol', 'key-carol');

insert into notification (id, recipient_id, actor_id, type, post_id, action_id, video_id,
  created_at)
values
  ('n-like', 'u-bob', 'u-alice', 'like', 'p-root', null, null, ${at(500)}),
  ('n-follow', 'u-alice', 'u-bob', 'follow', null, null, null, ${at(501)}),
  ('n-moderation', 'u-bob', null, 'moderation', null, 'a-removed', null, ${at(502)}),
  ('n-video', 'u-bob', null, 'video_failed', null, null, 'v-failed', ${at(503)}),
  ('n-quote', 'u-alice', 'u-bob', 'quote', 'p-quote', null, null, ${at(504)}),
  ('n-carol', 'u-carol', 'u-bob', 'follow', null, null, null, ${at(505)});

insert into notification_last_seen (recipient_id, seen_at)
values ('u-alice', ${at(400)});

insert into moderation_email (id, source_id, user_id, locale, content, attempts,
  next_attempt_at, lease_id, lease_until, failed_at, created_at, expires_at)
values
  ('me-1', 'a-removed', 'u-alice', 'en', '{"subject":"Notice","body":"Body"}', 0,
   ${at(1)}, null, null, null, ${at(1)}, ${FUTURE + DAY}),
  ('me-2', 'a-suspend', 'u-carol', 'fr', '{"subject":"Avis","body":"Corps"}', 1,
   ${at(1)}, null, null, ${PAST}, ${at(1)}, ${PAST});

insert into report (reporter_id, target_type, target_id, reason, snapshot_content, created_at,
  resolved_at, resolved_by, resolved_outcome, resolution_note)
values
  ('u-alice', 'post', 'p-json', 'spam', '{"looks":"like json"}', ${at(600)}, null, null,
   null, null),
  ('u-bob', 'message', 'm-one', 'harassment',
   '{"version":2,"reportedMessageId":"m-one","messages":[]}', ${at(601)}, null, null, null,
   null),
  ('u-alice', 'user', 'u-carol', 'impersonation', null, ${at(602)}, ${at(603)}, 'u-erin',
   'actioned', 'Handled');

insert into link_card (id, url, domain, title, description, image_media_path, fetched_at,
  purged_at, purged_by, purged_reason)
values
  ('lc-positive', 'https://example.test/article', 'example.test', 'Title', 'Description',
   '/media/link-cards/lc-positive.png', ${at(1)}, null, null, null),
  ('lc-negative', 'https://example.test/missing', null, null, null, null, ${at(1)}, null,
   null, null),
  ('lc-purged', 'https://example.test/hostile', null, null, null, null, ${at(1)}, ${at(2)},
   'u-erin', 'hostile');

insert into conversation (id, user_a_id, user_b_id, kind, name, created_at, last_message_at)
values
  ('c-direct', 'u-alice', 'u-bob', 'direct', null, ${at(1)}, ${at(704)}),
  ('c-group', null, null, 'group', 'Group ✨', ${at(1)}, ${at(705)});

insert into conversation_participant (conversation_id, user_id, status, membership, invited_by,
  invited_at, departed_at, last_read_at, created_at)
values
  ('c-direct', 'u-alice', 'active', 'joined', null, null, null, ${at(700)}, ${at(1)}),
  ('c-direct', 'u-bob', 'active', 'joined', null, null, null, null, ${at(1)}),
  ('c-group', 'u-alice', 'active', 'joined', null, null, null, null, ${at(1)}),
  ('c-group', 'u-carol', 'pending', 'invited', 'u-alice', ${at(701)}, null, null, ${at(1)}),
  ('c-group', 'u-dave', 'hidden', 'left', null, null, ${at(702)}, null, ${at(1)});

insert into message (id, conversation_id, sender_id, body, created_at, deleted_at)
values
  ('m-one', 'c-direct', 'u-alice', 'Hello 👋 with a long tail ' || hex(randomblob(30)),
   ${at(700)}, null),
  ('m-two', 'c-direct', 'u-bob', '', ${at(701)}, null),
  ('m-three', 'c-direct', 'u-alice', 'Tombstoned', ${at(702)}, ${at(703)}),
  ('m-four', 'c-direct', 'u-bob', 'Video message', ${at(704)}, null);

insert into message_attachment (id, message_id, position, kind, media_path, content_type,
  video_id, byte_size, width, height, duration_ms, created_at)
values
  ('ma-image', 'm-two', 0, 'image', '/media/messages/ma-image.png', 'image/png', null, 1234,
   10, 10, null, ${at(1)}),
  ('ma-voice', 'm-three', 0, 'voice', '/media/messages/ma-voice.webm', 'audio/webm', null, 2345,
   null, null, 500, ${at(1)}),
  ('ma-video', 'm-four', 0, 'video', '/media/videos/v-msg/master.m3u8',
   'application/vnd.apple.mpegurl', 'v-msg', 3456, null, null, null, ${at(1)});

insert into feed_rank_snapshot (id, viewer_id, scope, q, game_slug, game_hashtag_key, items,
  has_interests, created_at, expires_at)
values ('frs-1', 'u-alice', 'global', null, null, null,
  '[{"postId":"p-root","reposterId":null,"eventAt":"2026-01-01T12:00:03.300Z"}]', 1,
  ${at(1)}, ${FUTURE});

insert into rate_limit (id, key, count, last_request)
values ('rl-1', 'k', 3, ${at(1)});
`;

void test("copies every table and every changed shape, then compares", async () => {
  richPath = await newSource((database) => database.exec(RICH));
  const path = richPath;
  const logs: string[] = [];
  const result = await copy(path, shared, { log: (line) => logs.push(line) });

  // Every target table has the expected rows; skipped tables have none.
  assert.equal(result.target.rate_limit, undefined);
  assert.equal(result.target.game_catalog_lease.rows, 1);
  assert.equal(result.target.media_intent.rows, 3);
  assert.equal(result.target.video_cleanup.rows, 2);
  assert.equal(result.target.session.rows, 2);
  assert.equal(result.target.account.rows, 2);
  assert.equal(result.target.report.rows, 3);
  assert.equal(result.target.notification.rows, 6);
  assert.equal(result.target.push_delivery.rows, 2);
  assert.equal(result.sourceRows.rate_limit, 1);
  assert.match(logs.join("\n"), /session: 1 rows belong to a banned account/);
  assert.match(logs.join("\n"), /push_subscription: 1 rows belong to a banned account/);
  assert.match(logs.join("\n"), /push_delivery: 1 rows belong to a banned account/);
  assert.match(logs.join("\n"), /rate_limit: 1 rows are not copied/);
  assert.match(logs.join("\n"), /Copy complete/);

  const one = async <T extends pg.QueryResultRow>(
    sql: string,
    values: (string | number)[] = [],
  ): Promise<T> => {
    const { rows } = await shared.pool.query<T>(sql, values);
    return rows[0];
  };

  const alice = await one<{
    email_verified: boolean;
    banned: boolean;
    is_private: boolean;
    name: string;
  }>(`select email_verified, banned, is_private, name from "user" where id = 'u-alice'`);
  assert.equal(alice.email_verified, true);
  assert.equal(alice.banned, false);
  assert.equal(alice.is_private, false);
  assert.equal(alice.name, "Alice 🎧");

  const game = await one<{ genres: string[]; platforms: string[]; favorite_count: number }>(
    `select genres, platforms, favorite_count from game where igdb_id = 42`,
  );
  assert.deepEqual(game.genres, ["Adventure", "Rôle", "日本"]);
  assert.deepEqual(game.platforms, ["PC", "Switch"]);
  assert.equal(game.favorite_count, 2);

  const video = await one<{
    playback_width: number;
    playback_height: number;
    playback_duration_seconds: number;
    playback_caption_language: string;
  }>(
    `select playback_width, playback_height, playback_duration_seconds,
       playback_caption_language from video where id = 'v-published'`,
  );
  assert.deepEqual(video, {
    playback_width: 1280,
    playback_height: 720,
    playback_duration_seconds: 30,
    playback_caption_language: "fr",
  });

  const action = await one<{ target_id: string }>(
    `select target_id from moderation_action where id = 'a-removed'`,
  );
  assert.equal(action.target_id, "p-root");
  const suspended = await one<{ target_id: string }>(
    `select target_id from moderation_action where id = 'a-suspend'`,
  );
  assert.equal(suspended.target_id, "u-carol");

  const merged = await one<{
    id: string;
    scope: string;
    kind: string;
    paths: (string | null)[];
  }>(`select id, scope, kind, paths from media_intent where scope = 'post:p-root'`);
  assert.deepEqual(merged, {
    id: "post-upload:p-root",
    scope: "post:p-root",
    kind: "upload",
    paths: ["/media/pending.png"],
  });
  const cleanupPaths = await one<{ paths: (string | null)[] }>(
    `select paths from media_intent where id = 'mi-cleanup'`,
  );
  assert.deepEqual(cleanupPaths.paths, ["/media/old-avatar.png", null]);

  const cleanup = await shared.pool.query<{ video_id: string; stream_uid: string | null }>(
    `select video_id, stream_uid from video_cleanup order by video_id`,
  );
  assert.deepEqual(cleanup.rows, [
    { video_id: "v-failed", stream_uid: null },
    { video_id: "v-temp", stream_uid: "uid-temp" },
  ]);

  const messageReport = await one<{ snapshot_text: string | null; snapshot_json: JsonValue }>(
    `select snapshot_text, snapshot_json from report where target_type = 'message'`,
  );
  assert.equal(messageReport.snapshot_text, null);
  assert.deepEqual(messageReport.snapshot_json, {
    version: 2,
    reportedMessageId: "m-one",
    messages: [],
  });
  const postReport = await one<{ snapshot_text: string | null; snapshot_json: JsonValue }>(
    `select snapshot_text, snapshot_json from report where target_id = 'p-json'`,
  );
  assert.equal(postReport.snapshot_text, '{"looks":"like json"}');
  assert.equal(postReport.snapshot_json, null);

  const lease = await one<{ id: number; last_synced_at: Date }>(
    `select id, last_synced_at from game_catalog_lease`,
  );
  assert.equal(lease.id, 1);
  assert.equal(lease.last_synced_at.getTime(), at(100));

  const bannedSession = await shared.pool.query(`select 1 from session where user_id = 'u-carol'`);
  assert.equal(bannedSession.rowCount, 0);
  const bannedSubscription = await shared.pool.query(
    `select 1 from push_subscription where user_id = 'u-carol'`,
  );
  assert.equal(bannedSubscription.rowCount, 0);
  const bannedDelivery = await shared.pool.query(
    `select 1 from push_delivery where notification_id = 'n-carol'`,
  );
  assert.equal(bannedDelivery.rowCount, 0);
  const expiredSession = await shared.pool.query(`select 1 from session where id = 's-dave'`);
  assert.equal(expiredSession.rowCount, 1);

  const rateLimitTable = await shared.pool.query(
    `select 1 from information_schema.tables where table_name = 'rate_limit'`,
  );
  assert.equal(rateLimitTable.rowCount, 0);

  const { rows: pushed } = await shared.pool.query<{
    subscription_id: string;
    notification_id: string;
  }>(`select subscription_id, notification_id from push_delivery order by notification_id`);
  assert.deepEqual(pushed, [
    { subscription_id: "sub-alice", notification_id: "n-follow" },
    { subscription_id: "sub-alice", notification_id: "n-quote" },
  ]);

  // The identity sequence continues past the copied rows.
  const inserted = await shared.pool.query<{ sequence: number }>(
    `insert into moderation_email (id, source_id, user_id, locale, content)
     values ('me-new', 'a-case', 'u-alice', 'en', '{}') returning sequence`,
  );
  assert.ok(inserted.rows[0].sequence > 2);
  await shared.pool.query(`delete from moderation_email where id = 'me-new'`);
});

void test("a second run without --resume is refused and writes nothing", async () => {
  const before = await shared.pool.query<{ n: number }>(`select count(*)::int as n from post`);
  const path = await newSource((database) => database.exec(RICH));
  await assert.rejects(
    () => copy(path, shared),
    (cause: unknown) =>
      cause instanceof CopyError && /not empty; nothing was written/i.test(cause.message),
  );
  const after = await shared.pool.query<{ n: number }>(`select count(*)::int as n from post`);
  assert.deepEqual(after.rows, before.rows);
});

void test("--resume on a complete copy skips every table and compares", async () => {
  const logs: string[] = [];
  await copy(richPath, shared, { resume: true, log: (line) => logs.push(line) });
  assert.match(logs.join("\n"), /every table already matches/);
});

// --- The role and the catalog the migrations create. ---

void test("the copy role is PlanetScale-shaped and cannot set session_replication_role", async () => {
  const { rows } = await shared.pool.query<{
    rolsuper: boolean;
    rolcreatedb: boolean;
    rolcreaterole: boolean;
    rolreplication: boolean;
    rolbypassrls: boolean;
  }>(
    `select rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
     from pg_roles where rolname = current_user`,
  );
  assert.deepEqual(rows[0], {
    rolsuper: false,
    rolcreatedb: true,
    rolcreaterole: true,
    rolreplication: true,
    rolbypassrls: true,
  });
  await assert.rejects(
    () => shared.pool.query("set session_replication_role = replica"),
    (cause: unknown) => cause instanceof Error && "code" in cause && cause.code === "42501",
  );
});

void test("the copied catalog is exactly a freshly migrated database's", async () => {
  const target = await createCopierTestDatabase();
  const reference = await createCopierTestDatabase();
  try {
    const path = await newSource((database) => database.exec(RICH));
    await copy(path, target);
    assert.deepEqual(await catalogLines(target.pool), await catalogLines(reference.pool));
  } finally {
    await target.drop();
    await reference.drop();
  }
});

void test("leftover disabled triggers refuse a fresh run, and --resume re-enables them", async () => {
  const target = await createCopierTestDatabase();
  const reference = await createCopierTestDatabase();
  try {
    await target.pool.query(`alter table "user" disable trigger user`);
    const path = await newSource((database) => database.exec(RICH));
    await assert.rejects(
      () => copy(path, target),
      (cause: unknown) =>
        cause instanceof CopyError && /left user triggers disabled/.test(cause.message),
    );
    const logs: string[] = [];
    await copy(path, target, { resume: true, log: (line) => logs.push(line) });
    assert.match(
      logs.join("\n"),
      /previous interrupted run left 3 user triggers disabled; --resume re-enabled them/,
    );
    assert.deepEqual(await catalogLines(target.pool), await catalogLines(reference.pool));
  } finally {
    await target.drop();
    await reference.drop();
  }
});

void test("loads a reply chain deeper than one batch, parents first", async () => {
  const target = await createCopierTestDatabase();
  try {
    const path = await newSource((database) => {
      seedMinimalUser(database);
      const insert = database.prepare(
        `insert into post (id, author_id, content, parent_id, created_at) values (?, 'u-test', ?, ?, ?)`,
      );
      database.exec("begin");
      insert.run("p-0", "root", null, at(1));
      for (let index = 1; index <= 750; index += 1) {
        insert.run(`p-${index}`, `reply ${index}`, `p-${index - 1}`, at(index + 1));
      }
      database.exec("commit");
    });
    const result = await copy(path, target);
    assert.equal(result.target.post.rows, 751);
  } finally {
    await target.drop();
  }
});

// --- Step-1 refusals: each one names the table and a row reference. ---

async function expectRefusal(
  seed: (database: DatabaseSync) => void,
  pattern: RegExp,
): Promise<void> {
  const path = await newSource(seed);
  await assert.rejects(
    () => copy(path, emptyTarget),
    (cause: unknown) => {
      if (!(cause instanceof CopyError)) return false;
      return pattern.test([cause.message, ...cause.details].join("\n"));
    },
  );
}

void test("refuses case-insensitive duplicate handles", async () => {
  await expectRefusal((database) => {
    database.exec(`drop trigger user_normalize_handle_insert`);
    database.exec(`drop trigger user_normalize_handle_update`);
    seedMinimalUser(database);
    database.exec(`insert into "user" (id, name, email, username, created_at, updated_at)
        values ('u-dup', 'Dup', 'dup@example.test', 'Dup', ${at(1)}, ${at(1)})`);
    database.exec(`insert into "user" (id, name, email, username, created_at, updated_at)
        values ('u-dup2', 'Dup Two', 'dup2@example.test', 'dup', ${at(1)}, ${at(1)})`);
  }, /user: duplicate lowercased username across rows \d+\.\.\d+ \(2 rows\)/);
});

void test("refuses one appeal per action, always", async () => {
  await expectRefusal((database) => {
    seedMinimalUser(database);
    database.exec(`insert into moderation_action
        (id, action, target_type, target_post_id, details, created_at)
        values ('a-1', 'post_removed', 'post', 'p-missing', '{}', ${at(1)})`);
    database.exec(`insert into appeal (id, action_id, appellant_id, token_nonce, reason, status,
        created_at) values
        ('ap-1', 'a-1', 'u-test', 'nonce-a', 'one', 'upheld', ${at(1)}),
        ('ap-2', 'a-1', 'u-test', 'nonce-b', 'two', 'withdrawn', ${at(2)})`);
  }, /appeal: duplicate action \(one appeal per action, always\)/);
});

void test("refuses NUL in text", async () => {
  await expectRefusal((database) => {
    seedMinimalUser(database);
    database
      .prepare(`insert into post (id, author_id, content, created_at) values (?, ?, ?, ?)`)
      .run("p-nul", "u-test", "before\u0000after", at(1));
  }, /post row 1: content: contains a NUL character/);
});

void test("refuses JSON that does not parse", async () => {
  await expectRefusal((database) => {
    seedMinimalUser(database);
    database.exec(`insert into media_intent (id, scope, kind, paths, ready_at)
        values ('mi-bad', 'scope', 'upload', '{oops', ${at(1)})`);
  }, /media_intent row 1: paths: not valid JSON/);
});

void test("refuses values outside the Postgres integer range", async () => {
  await expectRefusal((database) => {
    seedMinimalUser(database);
    database.exec(`insert into job_intent (id, kind, entity_id, attempts)
        values ('job-big', 'video', 'e', 3000000000)`);
  }, /job_intent row 1: attempts: outside the Postgres integer range/);
});

void test("refuses rows whose parent is missing", async () => {
  await expectRefusal((database) => {
    seedMinimalUser(database);
    database.exec("pragma foreign_keys = off");
    database.exec(`insert into post (id, author_id, content, created_at)
        values ('p-orphan', 'u-missing', 'orphan', ${at(1)})`);
  }, /post: rows \d+ reference a missing user\.id/);
});

void test("refuses a duplicate message attachment position", async () => {
  await expectRefusal((database) => {
    seedMinimalUser(database);
    database.exec(`insert into "user" (id, name, email, username, created_at, updated_at)
        values ('u-zz', 'Zed', 'zed@example.test', 'zed', ${at(1)}, ${at(1)})`);
    database.exec(`insert into conversation (id, user_a_id, user_b_id, created_at, last_message_at)
        values ('c-1', 'u-test', 'u-zz', ${at(1)}, ${at(1)})`);
    database.exec(`insert into message (id, conversation_id, sender_id, body, created_at)
        values ('m-1', 'c-1', 'u-test', 'body', ${at(1)})`);
    database.exec(`insert into message_attachment (id, message_id, position, kind, media_path,
        content_type, byte_size, created_at) values
        ('ma-1', 'm-1', 0, 'image', '/media/a.png', 'image/png', 10, ${at(1)}),
        ('ma-2', 'm-1', 0, 'image', '/media/b.png', 'image/png', 10, ${at(1)})`);
  }, /message_attachment: duplicate position within a message/);
});

void test("refuses an invalid video playback object", async () => {
  await expectRefusal((database) => {
    seedMinimalUser(database);
    database.exec(`insert into video (id, author_id, state, byte_size, stream_creator_id,
        stream_uid, playback, expires_at, created_at)
        values ('v-bad', 'u-test', 'uploading', 100, 'creator', 'uid', '{"width":"wide"}',
        ${FUTURE}, ${at(1)})`);
  }, /video row 1: playback\.width: expected an integer/);
});

void test("refuses a duplicate provider and account id", async () => {
  await expectRefusal((database) => {
    seedMinimalUser(database);
    database.exec(`insert into account (id, account_id, provider_id, user_id, created_at, updated_at)
        values ('acc-1', 'same-account', 'google', 'u-test', ${at(1)}, ${at(1)}),
               ('acc-2', 'same-account', 'google', 'u-test', ${at(1)}, ${at(1)})`);
  }, /account: duplicate provider and account id/);
});

void test("refuses a duplicate post attachment media path", async () => {
  await expectRefusal((database) => {
    seedMinimalUser(database);
    database.exec(`insert into post (id, author_id, content, created_at)
        values ('p-a', 'u-test', 'one', ${at(1)}), ('p-b', 'u-test', 'two', ${at(1)})`);
    database.exec(`insert into post_attachment (id, post_id, position, media_path, content_type,
        byte_size, width, height, created_at) values
        ('pa-a', 'p-a', 0, '/media/same.png', 'image/png', 10, 10, 10, ${at(1)}),
        ('pa-b', 'p-b', 0, '/media/same.png', 'image/png', 10, 10, 10, ${at(1)})`);
  }, /post_attachment: duplicate media path/);
});

void test("refuses two upload intents for one post after the merge", async () => {
  await expectRefusal((database) => {
    seedMinimalUser(database);
    database.exec(`insert into media_intent (id, scope, kind, paths, ready_at)
        values ('mi-1', 'post:p-merged', 'upload', '[]', ${at(1)})`);
    database.exec(`insert into post_media_upload (post_id, keys, expires_at)
        values ('p-merged', '[]', ${at(1)})`);
  }, /media_intent: duplicate one upload intent per post/);
});

void test("refuses a derived favorite count that drifted", async () => {
  await expectRefusal((database) => {
    seedMinimalUser(database);
    database.exec(`insert into game (igdb_id, slug, hashtag_key, name, favorite_count,
        last_synced_at) values (42, 'g', 'g', 'G', 5, ${at(1)})`);
    database.exec(`insert into game_favorite (game_id, user_id, created_at)
        values (42, 'u-test', ${at(1)})`);
  }, /game: rows \d+: favorite_count does not match game_favorite/);
});

void test("refuses a parent cycle", async () => {
  await expectRefusal((database) => {
    seedMinimalUser(database);
    database.exec("pragma foreign_keys = off");
    database.exec(`insert into post (id, author_id, content, parent_id, created_at) values
        ('p-a', 'u-test', 'a', 'p-b', ${at(1)}),
        ('p-b', 'u-test', 'b', 'p-a', ${at(2)})`);
    database.exec("pragma foreign_keys = on");
  }, /post: rows [\d, ]+: parent cycle/);
});

void test("refuses a snapshot on a user report", async () => {
  await expectRefusal((database) => {
    seedMinimalUser(database);
    database.exec(`insert into "user" (id, name, email, username, created_at, updated_at)
        values ('u-target', 'Target', 'target@example.test', 'target', ${at(1)}, ${at(1)})`);
    database.exec(`insert into report (reporter_id, target_type, target_id, reason,
        snapshot_content, created_at)
        values ('u-test', 'user', 'u-target', 'spam', 'unexpected', ${at(1)})`);
  }, /report row 1: snapshot_content: a user report carries no snapshot/);
});

void test("refuses a source that is not a complete D1 export", async () => {
  const path = await sourcePath();
  const database = new DatabaseSync(path);
  database.close();
  await assert.rejects(
    () => copy(path, emptyTarget),
    (cause: unknown) =>
      cause instanceof CopyError && /not a complete D1 export/.test(cause.message),
  );
});

// --- The comparison must catch a row that no longer matches the source. ---

void test("the comparison fails, naming the table, when a copied row differs", async () => {
  const target = await createCopierTestDatabase();
  try {
    const path = await newSource((database) => database.exec(RICH));
    // The seam changes the source between the checksum pass and the load: the
    // copy writes the new boolean while the expectation holds the old one.
    await assert.rejects(
      () =>
        copyD1ToPg({
          sourcePath: path,
          databaseUrl: copyTestUrl(target.name),
          environment: "test",
          confirm,
          log: () => {},
          beforeLoad: () => {
            const source = new DatabaseSync(path);
            try {
              source.prepare(`update post set is_private = 0 where id = 'p-private'`).run();
            } finally {
              source.close();
            }
          },
        }),
      (cause: unknown) =>
        cause instanceof CopyError && /post: source .*target/.test(cause.details.join("\n")),
    );
  } finally {
    await target.drop();
  }
});

// --- Interruption and resume, through the real CLI process. ---

const cli = fileURLToPath(new URL("../../scripts/copy-d1-to-pg.ts", import.meta.url));

void test(
  "an interrupted load resumes from the first unfinished table",
  { timeout: 120_000 },
  async () => {
    const target = await createCopierTestDatabase();
    try {
      const path = await newSource((database) => {
        seedMinimalUser(database);
        const insert = database.prepare(
          `insert into job_intent (id, kind, entity_id) values (?, 'video', ?)`,
        );
        // One transaction: 100,000 autocommits are 100,000 disk syncs, which
        // block the event loop for minutes on a real disk, past every timeout.
        database.exec("begin");
        for (let index = 0; index < 100_000; index += 1) {
          insert.run(`job-${index}`, `entity-${index}`);
        }
        database.exec("commit");
      });

      const child = spawn(process.execPath, ["--import", "tsx", cli, path, "--environment=test"], {
        env: { ...process.env, DATABASE_URL: copyTestUrl(target.name) },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
      child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
      child.stdin.write(`${HOST}\n`);

      const observer = new pg.Client({ connectionString: copyTestUrl(target.name) });
      await observer.connect();
      try {
        const deadline = Date.now() + 60_000;
        let seen = 0;
        while (Date.now() < deadline) {
          const { rows } = await observer.query<{ n: number }>(
            `select count(*)::int as n from job_intent`,
          );
          seen = rows[0]?.n ?? 0;
          if (seen > 0) break;
          if (child.exitCode !== null) break;
          await new Promise((resolve) => setTimeout(resolve, 2));
        }
        assert.ok(seen > 0, `the child never wrote a row; output:\n${output}`);
        assert.ok(seen < 100_000, "the child finished before it could be interrupted");
      } finally {
        child.kill("SIGKILL");
        if (child.exitCode === null && child.signalCode === null) {
          await new Promise((resolve) => child.once("exit", resolve));
        }
        await observer.end();
      }

      const logs: string[] = [];
      const result = await copy(path, target, { resume: true, log: (line) => logs.push(line) });
      assert.match(logs.join("\n"), /Resume: continuing from/);
      assert.match(logs.join("\n"), /user triggers disabled; --resume re-enabled them/);
      assert.equal(result.target.job_intent.rows, 100_000);
      assert.match(logs.join("\n"), /Copy complete/);
    } finally {
      await target.drop();
    }
  },
);

// --- 200,000 rows: bounded memory and measured time. ---

void test(
  "copies 200,000 rows without loading the table into memory",
  { timeout: 300_000 },
  async () => {
    const target = await createCopierTestDatabase();
    try {
      const path = await newSource((database) => {
        seedMinimalUser(database);
        const insert = database.prepare(
          `insert into job_intent (id, kind, entity_id) values (?, 'video', ?)`,
        );
        const payload = "x".repeat(1024);
        database.exec("begin");
        for (let index = 0; index < 200_000; index += 1) {
          insert.run(`job-${index}`, `${index}:${payload}`);
        }
        database.exec("commit");
      });

      const startRss = process.memoryUsage().rss;
      let peakRss = startRss;
      const timer = setInterval(() => {
        peakRss = Math.max(peakRss, process.memoryUsage().rss);
      }, 5);
      const started = performance.now();
      let result;
      try {
        result = await copy(path, target);
      } finally {
        clearInterval(timer);
      }
      const elapsed = Math.round(performance.now() - started);
      const growthMb = Math.round((peakRss - startRss) / (1024 * 1024));
      console.log(
        `200k rows: ${elapsed} ms, peak RSS growth ${growthMb} MB, checksum ${result.target.job_intent.checksum}`,
      );
      assert.equal(result.target.job_intent.rows, 200_000);
      assert.ok(growthMb < 384, `peak RSS grew ${growthMb} MB; the table was materialized`);
    } finally {
      await target.drop();
    }
  },
);

void test("a PlanetScale login whose user name carries the branch id still owns its tables", async () => {
  // PlanetScale routes by `<role>.<branch id>` in the user name, while the
  // database knows the role as `<role>`: ownership must come from the server.
  const client = new pg.Client({ connectionString: copyTestUrl(shared.name) });
  await client.connect();
  try {
    client.user = `${client.user ?? ""}.5cvdpl88im3b`;
    await assert.doesNotReject(assertMigratedTarget(client));
  } finally {
    await client.end();
  }
});

void test(
  "a failure while disabling triggers re-enables the ones already disabled",
  async () => {
    const target = await createCopierTestDatabase();
    try {
      const path = await newSource((database) => database.exec(RICH));
      const order = new Map(TARGET_TABLES.map((table, index) => [table, index]));
      const triggers = await target.pool.query<{ table_name: string }>(
        `select distinct c.relname as table_name
       from pg_trigger t
       join pg_class c on c.oid = t.tgrelid
       join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and not t.tgisinternal
         and c.relname = any($1::text[])`,
        [TARGET_TABLES],
      );
      // The last trigger-bearing table in disable order: every earlier trigger
      // table is disabled before its ALTER fails.
      const triggerTables = [...new Set(triggers.rows.map((row) => row.table_name))].sort(
        (a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0),
      );
      assert.ok(triggerTables.length > 1, "the fixture must create at least two trigger tables");
      const victim = triggerTables.at(-1)!;
      await assert.rejects(
        () =>
          copyD1ToPg({
            sourcePath: path,
            databaseUrl: copyTestUrl(target.name),
            environment: "test",
            confirm,
            log: () => {},
            beforeLoad: async () => {
              await target.pool.query(`alter table "${victim}" rename to "${victim}_moved"`);
            },
          }),
        (cause: unknown) => cause instanceof Error,
      );
      const { rows } = await target.pool.query<{ table_name: string; enabled: string }>(
        `select c.relname as table_name, t.tgenabled as enabled
       from pg_trigger t
       join pg_class c on c.oid = t.tgrelid
       join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and not t.tgisinternal
         and c.relname = any($1::text[])`,
        [TARGET_TABLES],
      );
      assert.deepEqual(
        rows.filter((row) => row.enabled !== "O"),
        [],
        "every trigger on a table that still exists must be enabled again",
      );
    } finally {
      await target.drop();
    }
  },
  { timeout: 120_000 },
);
