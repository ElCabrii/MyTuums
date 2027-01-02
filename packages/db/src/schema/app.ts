// The Postgres application tables from docs/postgres-design.md, hand-written.
//
// Rules this file follows (the design's table across the top):
// - text IDs; every user reference is text because `user.id` is.
// - instants are `timestamptz(3)` (the `ts` helper below); column defaults use
//   now() (transaction start). Code that reads a clock after taking a lock uses
//   clock_timestamp() itself — see the design's "Writes at the same time".
// - jsonb for JSON, text[] for lists of text.
// - CHECK constraints, not enums.
// - list indexes are declared ascending: a btree is read backwards for the
//   DESC keyset walks, and a DESC index was ignored by the planner on D1.
// - every foreign key column either leads an index or has its own, so deleting
//   an account's rows never scans a table.
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { session, user } from "./auth.js";

/** Millisecond-precision instants; see docs/postgres-design.md. */
const ts = (name: string) => timestamp(name, { withTimezone: true, precision: 3, mode: "date" });

/** Committed scheduling obligations survive request crashes and owner deletion. */
export const jobIntent = pgTable(
  "job_intent",
  {
    id: text("id").primaryKey(),
    kind: text("kind").$type<"video" | "game-sync" | "maintenance">().notNull(),
    entityId: text("entity_id").notNull(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: ts("next_attempt_at").notNull().defaultNow(),
    dispatchedAt: ts("dispatched_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("job_intent_due_idx").on(t.dispatchedAt, t.nextAttemptAt),
    check("job_intent_kind", sql`${t.kind} in ('video', 'game-sync', 'maintenance')`),
  ],
);

/**
 * Moderation notices commit with their actions and survive an interrupted sender.
 *
 * `json_valid(content)` from D1 is gone on purpose: the column is jsonb, which
 * cannot hold invalid JSON.
 */
export const moderationEmail = pgTable(
  "moderation_email",
  {
    sequence: integer("sequence").primaryKey().generatedAlwaysAsIdentity(),
    id: text("id").notNull().unique(),
    sourceId: text("source_id").notNull(),
    // Deleted accounts no longer receive notices; actor/post deletion is independent.
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    locale: text("locale", { enum: ["en", "fr"] }).notNull(),
    content: jsonb("content").$type<unknown>().notNull(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: ts("next_attempt_at").notNull().defaultNow(),
    leaseId: text("lease_id"),
    leaseUntil: ts("lease_until"),
    failedAt: ts("failed_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    expiresAt: ts("expires_at")
      .notNull()
      .default(sql`now() + interval '1 day'`),
  },
  (t) => [
    uniqueIndex("moderation_email_source_user_unique").on(t.sourceId, t.userId),
    index("moderation_email_due_idx").on(t.failedAt, t.nextAttemptAt),
    index("moderation_email_expiry_idx").on(t.expiresAt),
    index("moderation_email_user_sequence_idx").on(t.userId, t.sequence),
    check("moderation_email_locale", sql`${t.locale} in ('en', 'fr')`),
    check("moderation_email_attempts", sql`${t.attempts} >= 0`),
    check("moderation_email_lease", sql`(${t.leaseId} is null) = (${t.leaseUntil} is null)`),
  ],
);

/**
 * Durable upload/cleanup intents. This is also where `post_media_upload` went
 * (the design's merge): a post's pending keys are a `kind = 'upload'` row whose
 * scope is `post:<id>`, and the partial unique index keeps that table's old
 * "one row per post" primary key. Other upload scopes may hold several rows.
 */
export const mediaIntent = pgTable(
  "media_intent",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    scope: text("scope").notNull(),
    kind: text("kind", { enum: ["upload", "cleanup"] }).notNull(),
    paths: text("paths").array().$type<(string | null)[]>().notNull(),
    // Uploads can commit only before this deadline; cleanup becomes eligible at it.
    readyAt: ts("ready_at").notNull(),
  },
  (t) => [
    index("media_intent_ready_idx").on(t.readyAt),
    index("media_intent_scope_ready_idx").on(t.scope, t.readyAt),
    uniqueIndex("media_intent_post_upload_key")
      .on(t.scope)
      .where(sql`${t.kind} = 'upload' and ${t.scope} like 'post:%'`),
    check("media_intent_kind", sql`${t.kind} in ('upload', 'cleanup')`),
  ],
);

/**
 * A single status update — a top-level post, or a reply threaded under
 * `parentId`. Read and written by the `post` procedures in packages/api.
 *
 * `parent_id` is ON DELETE CASCADE, unlike the D1 NO ACTION: the design replaces
 * the `user_delete_post_tree` trigger with Postgres's own recursive cascade, so
 * hard-deleting a post (only account deletion does that; `post.delete` stays a
 * tombstone) removes its whole reply subtree in one statement. Account deletion
 * first keeps every post other people replied to as an author-less tombstone
 * (`user_posts_tombstoned`, migration 0012), so the cascade only ever reaches
 * posts with nobody else beneath them.
 */
export const post = pgTable(
  "post",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    // `user.id` is text (BetterAuth's own id format), so the FK must be too.
    // Null only on an account tombstone (migration 0011): the purged author's
    // post kept because other people replied to it. A CHECK ties it to
    // `deleted_at` and an empty `content`, and the `user` delete trigger is the
    // only writer.
    authorId: text("author_id").references(() => user.id, { onDelete: "cascade" }),
    content: text("content").notNull(),
    // A self-reference needs the explicit callback return type for the same
    // reason as on D1: without it the inferred type refers to `post` while
    // `post` is still being defined.
    parentId: text("parent_id").references((): AnyPgColumn => post.id, {
      onDelete: "cascade",
    }),
    // A quote is a reference, not a thread edge: no FK, so deleting the quoted
    // post never deletes the quoting author's post.
    quotedPostId: text("quoted_post_id"),
    // The removal tombstone (issue #38): a removed post is never deleted.
    removedAt: ts("removed_at"),
    removedBy: text("removed_by").references(() => user.id, { onDelete: "set null" }),
    removedReason: text("removed_reason"),
    // The author's own delete (issue #148) — a second, independent tombstone.
    deletedAt: ts("deleted_at"),
    // The author's own last edit (issue #264); null means never edited.
    editedAt: ts("edited_at"),
    isPrivate: boolean("is_private").default(false).notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    // The home timelines are top-level only, so the index is partial; `id`
    // breaks ties between posts sharing a millisecond.
    index("post_created_idx")
      .on(t.createdAt, t.id)
      .where(sql`${t.parentId} is null`),
    // Profile feeds include replies, so this one is not partial.
    index("post_author_created_idx").on(t.authorId, t.createdAt, t.id),
    // The reply list under a single post.
    index("post_parent_created_idx").on(t.parentId, t.createdAt, t.id),
    // The posts that may carry a tag (migration 0018 creates the function). A post without one is
    // not in the index.
    index("post_hashtags_idx")
      .using("gin", sql`public.mytuums_hashtags(${t.content})`)
      .where(sql`public.mytuums_hashtags(${t.content}) is not null`),
    // Text search (migration 0023 adds `pg_trgm` and the statistics this index must not be without).
    // The three conditions are the ones every post search repeats.
    index("post_search_idx")
      .using("gin", sql`public.mytuums_search_fold(${t.content}) public.gin_trgm_ops`)
      .where(sql`${t.parentId} is null and ${t.removedAt} is null and ${t.deletedAt} is null`),
    index("post_removed_by_idx").on(t.removedBy),
    check(
      "post_account_tombstone",
      sql`${t.authorId} is not null or (${t.deletedAt} is not null and ${t.content} = '' and ${t.removedAt} is null and not ${t.isPrivate})`,
    ),
  ],
);

/**
 * One superseded version of a post's text (issue #264). Each row stores the
 * content as it stood BEFORE the edit that replaced it.
 */
export const postEdit = pgTable(
  "post_edit",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    postId: text("post_id")
      .notNull()
      .references(() => post.id, { onDelete: "cascade" }),
    content: text("content").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("post_edit_post_created_idx").on(t.postId, t.createdAt, t.id)],
);

/**
 * Durable media ownership exists BEFORE any upload or worker writes to storage.
 * An account/post cascade nulls its reference so cleanup can still find every
 * object. Submitted text lives separately and cascades with its author.
 *
 * The D1 `playback` JSON column is four columns here (design: "Playback details
 * become columns"): the ready-metadata check is a plain comparison instead of
 * json_type/json_extract.
 */
export const video = pgTable(
  "video",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    authorId: text("author_id").references(() => user.id, { onDelete: "set null" }),
    postId: text("post_id").references(() => post.id, { onDelete: "set null" }),
    state: text("state")
      .$type<
        | "uploading"
        | "uploaded"
        | "queued"
        | "processing"
        | "ready"
        | "published"
        | "failed"
        | "cancelled"
        | "deleted"
      >()
      .notNull()
      .default("uploading"),
    byteSize: integer("byte_size").notNull(),
    streamCreatorId: text("stream_creator_id").notNull(),
    streamUid: text("stream_uid"),
    uploadUrl: text("upload_url"),
    playbackWidth: integer("playback_width"),
    playbackHeight: integer("playback_height"),
    playbackDurationSeconds: doublePrecision("playback_duration_seconds"),
    playbackCaptionLanguage: text("playback_caption_language"),
    expiresAt: ts("expires_at").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("video_post_idx").on(t.postId),
    uniqueIndex("video_stream_uid_idx").on(t.streamUid),
    index("video_state_expiry_idx").on(t.state, t.expiresAt),
    index("video_author_created_idx").on(t.authorId, t.createdAt, t.id),
    check(
      "video_state",
      sql`${t.state} in ('uploading', 'uploaded', 'queued', 'processing', 'ready', 'published', 'failed', 'cancelled', 'deleted')`,
    ),
    check("video_byte_size", sql`${t.byteSize} > 0 and ${t.byteSize} <= 500000000`),
    check(
      "video_ready_metadata",
      // The coalesce keeps a missing playback column a refusal, not a NULL
      // CHECK that passes — the same guard the D1 json_type check had.
      sql`${t.state} not in ('ready', 'published') or (${t.streamUid} is not null
        and coalesce(${t.playbackWidth} > 0, false)
        and coalesce(${t.playbackHeight} > 0, false)
        and coalesce(${t.playbackDurationSeconds} > 0 and ${t.playbackDurationSeconds} <= 300, false))`,
    ),
  ],
);

/** A pending post is absent from the published post table and all its readers. */
export const videoSubmission = pgTable(
  "video_submission",
  {
    videoId: text("video_id")
      .primaryKey()
      .references(() => video.id, { onDelete: "cascade" }),
    authorId: text("author_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    postId: text("post_id")
      .notNull()
      .$defaultFn(() => crypto.randomUUID()),
    content: text("content").notNull(),
    // Resolve these again when publishing. Cascading them would silently erase a
    // pending reply without leaving the worker a chance to notify its author.
    parentId: text("parent_id"),
    quotedPostId: text("quoted_post_id"),
    isPrivate: boolean("is_private").notNull(),
    caption: text("caption"),
    captionLanguage: text("caption_language"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("video_submission_post_idx").on(t.postId),
    index("video_submission_author_idx").on(t.authorId, t.createdAt),
    check("video_submission_target", sql`${t.parentId} is null or ${t.quotedPostId} is null`),
  ],
);

/**
 * Storage deletion is not transactional. These obligations survive every FK
 * cascade and retain only opaque keys.
 *
 * `video_id` is the key and the D1 `id`/`prefix` columns are gone (design); the
 * prefix was always `stream-upload/<video_id>`, so the trigger no longer stores
 * a second copy of the id.
 */
export const videoCleanup = pgTable(
  "video_cleanup",
  {
    videoId: text("video_id").primaryKey(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: ts("next_attempt_at").notNull().defaultNow(),
    createdAt: ts("created_at").notNull().defaultNow(),
    streamUid: text("stream_uid"),
  },
  (t) => [index("video_cleanup_next_attempt_idx").on(t.nextAttemptAt)],
);

/**
 * An image or processed video attached to a post or reply. The object lives in
 * the private media bucket; this relation is the authoritative projection.
 *
 * `media_path` is unique (design): the media gate searches by it and had no
 * index on D1.
 */
export const postAttachment = pgTable(
  "post_attachment",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    postId: text("post_id")
      .notNull()
      .references(() => post.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    mediaPath: text("media_path").notNull(),
    contentType: text("content_type").notNull(),
    videoId: text("video_id").references(() => video.id),
    byteSize: integer("byte_size").notNull(),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("post_attachment_position_idx").on(t.postId, t.position),
    uniqueIndex("post_attachment_media_path_idx").on(t.mediaPath),
    uniqueIndex("post_attachment_video_idx").on(t.videoId),
    check("post_attachment_position", sql`${t.position} >= 0`),
    check("post_attachment_byte_size", sql`${t.byteSize} > 0`),
    check("post_attachment_dimensions", sql`${t.width} > 0 and ${t.height} > 0`),
    check(
      "post_attachment_content_type",
      sql`(${t.videoId} is null and ${t.contentType} in ('image/png', 'image/jpeg', 'image/webp', 'image/gif')) or (${t.videoId} is not null and ${t.contentType} = 'application/vnd.apple.mpegurl' and ${t.position} = 0)`,
    ),
  ],
);

/** A like — the composite primary key *is* the "one like per user per post" rule. */
export const postLike = pgTable(
  "post_like",
  {
    postId: text("post_id")
      .notNull()
      .references(() => post.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.postId, t.userId] }),
    index("post_like_user_created_idx").on(t.userId, t.createdAt, t.postId),
  ],
);

/**
 * A repost (issue #261) — one row per (post, user) pair, mirroring `post_like`.
 * A repost is an event, not a post: it carries no text and no images.
 */
export const postRepost = pgTable(
  "post_repost",
  {
    postId: text("post_id")
      .notNull()
      .references(() => post.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.postId, t.userId] }),
    index("post_repost_created_idx").on(t.createdAt, t.postId, t.userId),
    index("post_repost_user_created_idx").on(t.userId, t.createdAt, t.postId),
  ],
);

/** A bookmark — the caller's private saved list (issue #262). */
export const postBookmark = pgTable(
  "post_bookmark",
  {
    postId: text("post_id")
      .notNull()
      .references(() => post.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.postId, t.userId] }),
    index("post_bookmark_user_created_idx").on(t.userId, t.createdAt, t.postId),
  ],
);

/** A directed follow edge from `followerId` to `followingId`. */
export const follow = pgTable(
  "follow",
  {
    followerId: text("follower_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    followingId: text("following_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.followerId, t.followingId] }),
    check("follow_not_self", sql`${t.followerId} <> ${t.followingId}`),
    index("follow_following_created_idx").on(t.followingId, t.createdAt, t.followerId),
    index("follow_follower_created_idx").on(t.followerId, t.createdAt, t.followingId),
  ],
);

/** A pending follow request against a private account (issue #328). */
export const followRequest = pgTable(
  "follow_request",
  {
    requesterId: text("requester_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    targetId: text("target_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.requesterId, t.targetId] }),
    check("follow_request_not_self", sql`${t.requesterId} <> ${t.targetId}`),
    index("follow_request_target_created_idx").on(t.targetId, t.createdAt, t.requesterId),
    index("follow_request_requester_created_idx").on(t.requesterId, t.createdAt, t.targetId),
  ],
);

/**
 * A report of a post, user, or private message (issue #38, #408).
 *
 * The design splits the one `snapshot_content` column: post text goes to
 * `snapshot_text`, the message evidence window (a JSON object) to
 * `snapshot_json`. A post reported again after an edit also keeps the text it was
 * first reported with, as `{firstText}` in `snapshot_json`. User-target reports
 * carry none.
 * `targetId` deliberately has NO foreign key — reports are evidence and must
 * survive their target's deletion.
 */
export const report = pgTable(
  "report",
  {
    reporterId: text("reporter_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    targetType: text("target_type").notNull(),
    targetId: text("target_id").notNull(),
    reason: text("reason").notNull(),
    snapshotText: text("snapshot_text"),
    snapshotJson: jsonb("snapshot_json").$type<unknown>(),
    createdAt: ts("created_at").notNull().defaultNow(),
    resolvedAt: ts("resolved_at"),
    resolvedBy: text("resolved_by").references(() => user.id, { onDelete: "set null" }),
    resolvedOutcome: text("resolved_outcome"),
    resolutionNote: text("resolution_note"),
  },
  (t) => [
    primaryKey({ columns: [t.reporterId, t.targetType, t.targetId] }),
    check("report_target_type", sql`${t.targetType} in ('post', 'user', 'message')`),
    check(
      "report_reason",
      sql`${t.reason} in ('spam', 'harassment', 'hate_speech', 'misinformation', 'self_harm', 'illegal_content', 'nsfw', 'impersonation', 'underage')`,
    ),
    check("report_not_self", sql`${t.reporterId} <> ${t.targetId}`),
    // The queue: unresolved reports, newest first.
    index("report_open_idx")
      .on(t.createdAt, t.targetType, t.targetId)
      .where(sql`${t.resolvedAt} is null`),
    // The case view's full history, resolved rows included.
    index("report_target_idx").on(t.targetType, t.targetId, t.createdAt),
    index("report_resolved_by_idx").on(t.resolvedBy),
  ],
);

/**
 * A stamped profile badge (issue #308) — one row per (user, badge), never
 * withdrawn. The `badge` check repeats BADGE_IDS from `@my-tuums/api/badges`
 * because this package cannot import the API; keep the two in step.
 */
export const userBadge = pgTable(
  "user_badge",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    badge: text("badge").notNull(),
    earnedAt: ts("earned_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.badge] }),
    check(
      "user_badge_badge",
      sql`${t.badge} in ('popular', 'rising_star', 'star', 'superstar', 'supernova', 'noticed', 'trendy', 'big', 'exploding', 'giant', 'founder', 'super_early_access', 'early_access')`,
    ),
  ],
);

/** A directed block edge from `blockerId` to `blockedId` (issue #38). */
export const userBlock = pgTable(
  "user_block",
  {
    blockerId: text("blocker_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    blockedId: text("blocked_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.blockerId, t.blockedId] }),
    check("user_block_not_self", sql`${t.blockerId} <> ${t.blockedId}`),
    // Account deletion walks both directions; the PK only covers the first.
    index("user_block_blocked_idx").on(t.blockedId),
  ],
);

/** The action-specific extras the moderation writers put in `details`. */
export interface ModerationActionDetails {
  oldRole?: string;
  newRole?: string;
  durationSeconds?: number;
  outcome?: string;
  reporterCount?: number;
}

/**
 * The audit log (issue #38) — one row per moderation action, append-only.
 *
 * The design collapses `target_post_id`/`target_user_id` into one `target_id`:
 * `target_type` already says which table it names, so `one_target` and
 * `target_match` have nothing left to enforce and are gone. There is still no
 * FK, for the same evidence-retention reason as `report.target_id`.
 */
export const moderationAction = pgTable(
  "moderation_action",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    action: text("action").notNull(),
    actorId: text("actor_id").references(() => user.id, { onDelete: "set null" }),
    targetType: text("target_type").notNull(),
    targetId: text("target_id").notNull(),
    reason: text("reason"),
    note: text("note"),
    // Action-specific extras: `{oldRole, newRole}`, `{durationSeconds}`, ...
    details: jsonb("details").$type<ModerationActionDetails>().notNull().default({}),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    check(
      "moderation_action_action",
      sql`${t.action} in ('post_removed', 'post_restored', 'user_suspended', 'user_unsuspended', 'user_banned', 'user_unbanned', 'role_changed', 'case_resolved', 'appeal_resolved')`,
    ),
    check("moderation_action_target_type", sql`${t.targetType} in ('post', 'user')`),
    index("moderation_action_created_idx").on(t.createdAt, t.id),
    index("moderation_action_target_idx").on(t.targetType, t.targetId, t.createdAt),
    index("moderation_action_actor_idx").on(t.actorId),
  ],
);

/**
 * An appeal against a moderation action (issue #38).
 *
 * The design makes it "one appeal per action, always": the D1 partial unique
 * index (open appeals only) becomes a plain unique index on `action_id`.
 */
export const appeal = pgTable(
  "appeal",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    actionId: text("action_id")
      .notNull()
      .references(() => moderationAction.id, { onDelete: "cascade" }),
    appellantId: text("appellant_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    tokenNonce: text("token_nonce").notNull().unique(),
    reason: text("reason").notNull(),
    status: text("status").default("open").notNull(),
    reviewedBy: text("reviewed_by").references(() => user.id, { onDelete: "set null" }),
    reviewNote: text("review_note"),
    createdAt: ts("created_at").notNull().defaultNow(),
    reviewedAt: ts("reviewed_at"),
  },
  (t) => [
    check(
      "appeal_status",
      sql`${t.status} in ('open', 'upheld', 'overturned', 'reversed', 'superseded', 'withdrawn')`,
    ),
    index("appeal_open_idx")
      .on(t.status, t.createdAt)
      .where(sql`${t.status} = 'open'`),
    uniqueIndex("appeal_action_idx").on(t.actionId),
    index("appeal_appellant_idx").on(t.appellantId),
    index("appeal_reviewed_by_idx").on(t.reviewedBy),
  ],
);

/** An in-app notification (issue #259). */
export const notification = pgTable(
  "notification",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    recipientId: text("recipient_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    actorId: text("actor_id").references(() => user.id, { onDelete: "set null" }),
    type: text("type")
      .$type<
        | "like"
        | "reply"
        | "repost"
        | "quote"
        | "follow"
        | "follow_request"
        | "moderation"
        | "video_failed"
      >()
      .notNull(),
    postId: text("post_id").references(() => post.id, { onDelete: "cascade" }),
    actionId: text("action_id").references(() => moderationAction.id, { onDelete: "cascade" }),
    // No FK: the notice must outlive the failed video and submission.
    videoId: text("video_id"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    check(
      "notification_type",
      sql`${t.type} in ('like', 'reply', 'repost', 'quote', 'follow', 'follow_request', 'moderation', 'video_failed')`,
    ),
    check(
      "notification_post_ref",
      sql`(${t.type} in ('like', 'reply', 'repost', 'quote')) = (${t.postId} is not null)`,
    ),
    check("notification_action_ref", sql`(${t.type} = 'moderation') = (${t.actionId} is not null)`),
    check("notification_video_ref", sql`(${t.type} = 'video_failed') = (${t.videoId} is not null)`),
    check("notification_video_actor", sql`${t.type} <> 'video_failed' or ${t.actorId} is null`),
    check("notification_not_self", sql`${t.actorId} is null or ${t.actorId} <> ${t.recipientId}`),
    uniqueIndex("notification_video_idx").on(t.videoId),
    index("notification_recipient_created_idx").on(t.recipientId, t.createdAt, t.id),
    // Account deletion clears the actor and cascades the post/action links.
    index("notification_actor_idx").on(t.actorId),
    index("notification_post_idx").on(t.postId),
    index("notification_action_idx").on(t.actionId),
  ],
);

/** The read-state cursor for one recipient's notifications (issue #259). */
export const notificationLastSeen = pgTable("notification_last_seen", {
  recipientId: text("recipient_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  seenAt: ts("seen_at").notNull().defaultNow(),
});

/**
 * A direct or group conversation. Direct pairs retain their canonical ordered
 * unique identity; groups have no pair or owner.
 */
export const conversation = pgTable(
  "conversation",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userAId: text("user_a_id").references(() => user.id, { onDelete: "cascade" }),
    userBId: text("user_b_id").references(() => user.id, { onDelete: "cascade" }),
    kind: text("kind").$type<"direct" | "group">().notNull().default("direct"),
    name: text("name"),
    createdAt: ts("created_at").notNull().defaultNow(),
    lastMessageAt: ts("last_message_at").notNull().defaultNow(),
  },
  (t) => [
    check(
      "conversation_pair_ordered",
      sql`(${t.kind} = 'direct' and ${t.userAId} is not null and ${t.userBId} is not null and ${t.userAId} < ${t.userBId} and ${t.name} is null) or (${t.kind} = 'group' and ${t.userAId} is null and ${t.userBId} is null and ${t.name} is not null and length(trim(${t.name})) between 1 and 80)`,
    ),
    // Postgres treats NULLs as distinct, so many group rows (a NULL pair) fit.
    uniqueIndex("conversation_pair_unique").on(t.userAId, t.userBId),
    index("conversation_user_b_idx").on(t.userBId),
  ],
);

/** One user's side of a conversation (issue #408). */
export const conversationParticipant = pgTable(
  "conversation_participant",
  {
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversation.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    status: text("status").$type<"pending" | "active" | "hidden">().notNull(),
    membership: text("membership")
      .$type<"joined" | "invited" | "declined" | "left" | "removed">()
      .notNull()
      .default("joined"),
    invitedBy: text("invited_by"),
    invitedAt: ts("invited_at"),
    departedAt: ts("departed_at"),
    lastReadAt: ts("last_read_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.conversationId, t.userId] }),
    check("conversation_participant_status", sql`${t.status} in ('pending', 'active', 'hidden')`),
    index("conversation_participant_user_idx").on(t.userId, t.status, t.conversationId),
    index("conversation_participant_inviter_idx").on(t.invitedBy, t.invitedAt),
  ],
);

/**
 * One direct message (issue #408). Timestamps strictly increase within a
 * conversation (the send path assigns `max(clock, lastMessageAt + 1ms)`), so the
 * participant's timestamp-only `lastReadAt` cursor cannot consume a later message.
 */
export const message = pgTable(
  "message",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversation.id, { onDelete: "cascade" }),
    senderId: text("sender_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    body: text("body").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    deletedAt: ts("deleted_at"),
  },
  (t) => [
    check("message_body_length", sql`length(trim(${t.body})) <= 2000`),
    index("message_conversation_created_idx").on(t.conversationId, t.createdAt, t.id),
    // Account deletion cascades the sender's messages; the thread index leads
    // with the conversation, not the sender.
    index("message_sender_idx").on(t.senderId),
  ],
);

/**
 * One media attachment of a direct message (issue #408). `position` is unique
 * within a message (design): the message composer's order has no duplicates.
 */
export const messageAttachment = pgTable(
  "message_attachment",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    messageId: text("message_id")
      .notNull()
      .references(() => message.id, { onDelete: "cascade" }),
    position: integer("position").notNull().default(0),
    kind: text("kind").$type<"image" | "voice" | "video">().notNull(),
    mediaPath: text("media_path").notNull(),
    contentType: text("content_type").notNull(),
    videoId: text("video_id").references(() => video.id, { onDelete: "set null" }),
    byteSize: integer("byte_size").notNull(),
    width: integer("width"),
    height: integer("height"),
    durationMs: integer("duration_ms"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    check("message_attachment_kind", sql`${t.kind} in ('image', 'voice', 'video')`),
    check("message_attachment_media_size", sql`${t.byteSize} > 0`),
    uniqueIndex("message_attachment_position_idx").on(t.messageId, t.position),
    uniqueIndex("message_attachment_media_path_idx").on(t.mediaPath),
    uniqueIndex("message_attachment_video_idx").on(t.videoId),
  ],
);

/** A resolved link preview card, keyed by the normalized URL it describes. */
export const linkCard = pgTable(
  "link_card",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    url: text("url").notNull(),
    domain: text("domain"),
    title: text("title"),
    description: text("description"),
    imageMediaPath: text("image_media_path"),
    fetchedAt: ts("fetched_at").notNull().defaultNow(),
    purgedAt: ts("purged_at"),
    purgedBy: text("purged_by").references(() => user.id, { onDelete: "set null" }),
    purgedReason: text("purged_reason"),
  },
  (t) => [
    uniqueIndex("link_card_url_key").on(t.url),
    check(
      "link_card_title",
      sql`(${t.title} is null and ${t.domain} is null) or (${t.title} is not null and ${t.domain} is not null)`,
    ),
    index("link_card_purged_by_idx").on(t.purgedBy),
  ],
);

/**
 * The game catalog the IGDB sync maintains (issue #314). Keyed by IGDB's id.
 * `last_synced_at` is gone (design); the sync's stamp lives on the lease row.
 */
export const game = pgTable(
  "game",
  {
    igdbId: integer("igdb_id").primaryKey(),
    slug: text("slug").notNull().unique(),
    hashtagKey: text("hashtag_key").notNull().unique(),
    name: text("name").notNull(),
    summary: text("summary"),
    coverMediaPath: text("cover_media_path"),
    coverImageId: text("cover_image_id"),
    firstReleaseYear: integer("first_release_year"),
    // Display labels replaced wholesale by each sync; no read queries by genre
    // or platform, so a flat text[] rather than catalog tables.
    genres: text("genres").array().$type<string[]>().notNull().default([]),
    platforms: text("platforms").array().$type<string[]>().notNull().default([]),
    popularityRank: integer("popularity_rank"),
    // Maintained by the favorite-count triggers, including account cascades.
    favoriteCount: integer("favorite_count").notNull().default(0),
    // IGDB `hypes`; NOT NULL so the upcoming keyset stays total.
    hypeCount: integer("hype_count").notNull().default(0),
    // IGDB `first_release_date` as unix seconds; null means TBA.
    firstReleaseDate: integer("first_release_date"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    // The `/games` index cursors, one per sort, ascending like every list index
    // here; a DESC order reads them backwards. The coalesce pins null keys and
    // keeps the row-value cursor comparison total.
    index("game_popularity_idx").on(sql`coalesce(${t.popularityRank}, 2147483647)`, t.igdbId),
    index("game_year_idx").on(sql`coalesce(${t.firstReleaseYear}, 0)`, t.igdbId),
    index("game_name_idx").on(t.name, t.igdbId),
    index("game_favorite_count_idx").on(t.favoriteCount, t.igdbId),
    index("game_hype_idx").on(t.hypeCount, t.igdbId),
  ],
);

/** Derived descriptions stay separate from the IGDB-owned catalog projection. */
export const gameSummaryTranslation = pgTable(
  "game_summary_translation",
  {
    gameId: integer("game_id")
      .notNull()
      .references(() => game.igdbId, { onDelete: "cascade" }),
    locale: text("locale").$type<"fr">().notNull(),
    sourceSummary: text("source_summary").notNull(),
    summary: text("summary").notNull(),
  },
  (t) => [primaryKey({ columns: [t.gameId, t.locale] })],
);

/** A game favorite — a user's public stamp on a game (issue #314). */
export const gameFavorite = pgTable(
  "game_favorite",
  {
    gameId: integer("game_id")
      .notNull()
      .references(() => game.igdbId, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.gameId, t.userId] }),
    index("game_favorite_user_created_idx").on(t.userId, t.createdAt, t.gameId),
  ],
);

/**
 * A frozen ranked-feed ordering (issue #305) — one viewer's snapshot, so pages
 * stay stable while new posts land. IDs and attribution only, never content.
 */
export interface FeedRankSnapshotItem {
  postId: string;
  reposterId: string | null;
  /** ISO instant of the event (the post's or the repost's `created_at`). */
  eventAt: string;
}

export const feedRankSnapshot = pgTable(
  "feed_rank_snapshot",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    viewerId: text("viewer_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    scope: text("scope").notNull(),
    q: text("q"),
    gameSlug: text("game_slug"),
    gameHashtagKey: text("game_hashtag_key"),
    items: jsonb("items").$type<FeedRankSnapshotItem[]>().notNull().default([]),
    hasInterests: boolean("has_interests").default(false).notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    expiresAt: ts("expires_at").notNull(),
  },
  (t) => [
    check("feed_rank_snapshot_scope", sql`${t.scope} in ('global', 'following', 'discover')`),
    index("feed_rank_snapshot_viewer_expires_idx").on(t.viewerId, t.expiresAt),
    index("feed_rank_snapshot_expires_idx").on(t.expiresAt),
  ],
);

/** A browser subscription belongs to one login; revocation cascades on sign-out. */
export const pushSubscription = pgTable(
  "push_subscription",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    sessionId: text("session_id")
      .notNull()
      .references(() => session.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull(),
    applicationServerKey: text("application_server_key").notNull(),
  },
  (t) => [
    uniqueIndex("push_subscription_endpoint_idx").on(t.endpoint),
    uniqueIndex("push_subscription_session_idx").on(t.sessionId),
    index("push_subscription_user_idx").on(t.userId),
  ],
);

/**
 * A one-minute, single-use code that a signed-in browser issues for a native
 * app (docs/native-auth.md). Only the SHA-256 of the code is stored; redeeming
 * it deletes the row, so a code works once whether or not the exchange succeeds.
 */
export const nativeAuthorizationCode = pgTable(
  "native_authorization_code",
  {
    codeHash: text("code_hash").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    codeChallenge: text("code_challenge").notNull(),
    redirectUri: text("redirect_uri").notNull(),
    platform: text("platform").notNull(),
    deviceName: text("device_name"),
    createdAt: ts("created_at").notNull().defaultNow(),
    expiresAt: ts("expires_at").notNull(),
  },
  (t) => [
    check(
      "native_authorization_code_platform",
      sql`${t.platform} in ('ios', 'android', 'desktop')`,
    ),
    index("native_authorization_code_user_idx").on(t.userId),
    index("native_authorization_code_expires_idx").on(t.expiresAt),
  ],
);

/** The notification-insert trigger commits delivery obligations with the event. */
export const pushDelivery = pgTable(
  "push_delivery",
  {
    subscriptionId: text("subscription_id")
      .notNull()
      .references(() => pushSubscription.id, { onDelete: "cascade" }),
    notificationId: text("notification_id")
      .notNull()
      .references(() => notification.id, { onDelete: "cascade" }),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: ts("next_attempt_at").notNull().defaultNow(),
    lease: text("lease"),
  },
  (t) => [
    primaryKey({ columns: [t.subscriptionId, t.notificationId] }),
    index("push_delivery_due_idx").on(t.nextAttemptAt),
    index("push_delivery_notification_idx").on(t.notificationId),
  ],
);

/**
 * The one game-sync lease row (design: the three `game_catalog_*` tables become
 * one lease row). Staging is a Postgres transaction now, so only the publisher
 * lease and the last completed sync's stamp survive; the row is created by the
 * first sync.
 */
/** The environment this database belongs to; written only by the deploy tool. */
export const environmentIdentity = pgTable(
  "environment_identity",
  {
    id: boolean("id").primaryKey().default(true),
    environment: text("environment").notNull(),
  },
  (t) => [
    check("environment_identity_singleton", sql`${t.id}`),
    check(
      "environment_identity_name",
      sql`${t.environment} in ('preview', 'production', 'development', 'test')`,
    ),
  ],
);

export const gameCatalogLease = pgTable(
  "game_catalog_lease",
  {
    id: integer("id").primaryKey().default(1),
    // The run that owns the lease. The fence it writes and reads back; a
    // timestamp alone cannot distinguish two runs scheduled at the same
    // instant (Workflow retries).
    runningId: text("running_id"),
    leaseUntil: ts("lease_until"),
    lastSyncedAt: ts("last_synced_at"),
    // Bounded history of runs that committed a publication. A Workflow retry
    // of an already-published run must succeed without writing again, even
    // after its lease was released or a newer run took over.
    publishedRunningIds: text("published_running_ids")
      .array()
      .$type<string[]>()
      .notNull()
      .default([]),
  },
  (t) => [
    check("game_catalog_lease_singleton", sql`${t.id} = 1`),
    check(
      "game_catalog_lease_fence_pair",
      sql`(${t.runningId} is null) = (${t.leaseUntil} is null)`,
    ),
  ],
);

/**
 * A gaming account this user linked. MyTuums-Gaming owns the provider identity
 * and the synced data; Core keeps the consent and who may see what. Triggers
 * (0017, 0020) turn every change Gaming must know into a `gaming_sync_intent`.
 */
export const userGamingAccount = pgTable(
  "user_gaming_account",
  {
    linkId: text("link_id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    provider: text("provider").$type<"steam" | "riot" | "chesscom" | "faceit">().notNull(),
    /** Shown when Gaming cannot be reached. */
    displayName: text("display_name").notNull(),
    visibility: text("visibility")
      .$type<"everyone" | "followers" | "only_me">()
      .notNull()
      .default("only_me"),
    showRanks: boolean("show_ranks").notNull().default(true),
    showLibrary: boolean("show_library").notNull().default(false),
    showMatches: boolean("show_matches").notNull().default(false),
    publicStatsProfile: boolean("public_stats_profile").notNull().default(false),
    /** Gaming applies only a newer revision; a trigger keeps it rising. */
    revision: integer("revision").notNull().default(1),
    consentedAt: ts("consented_at").notNull(),
    consentVersion: text("consent_version").notNull(),
    /** Steam only: achievements are on while this is set, so the setting and its consent cannot disagree. */
    achievementsConsentedAt: ts("achievements_consented_at"),
    achievementsConsentVersion: text("achievements_consent_version"),
    /**
     * Steam only: followers may see this account on game pages while this is set, under the same
     * rule. Core alone decides that, so no trigger sends it to Gaming.
     */
    gamePagesConsentedAt: ts("game_pages_consented_at"),
    gamePagesConsentVersion: text("game_pages_consent_version"),
    /** Steam only: Dota 2 matches are read while this is set, under the same rule as achievements. */
    dota2ConsentedAt: ts("dota2_consented_at"),
    dota2ConsentVersion: text("dota2_consent_version"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    check(
      "user_gaming_account_provider",
      sql`${t.provider} in ('steam', 'riot', 'chesscom', 'faceit')`,
    ),
    check(
      "user_gaming_account_visibility",
      sql`${t.visibility} in ('everyone', 'followers', 'only_me')`,
    ),
    check("user_gaming_account_revision", sql`${t.revision} >= 1`),
    check(
      "user_gaming_account_achievements",
      sql`(${t.achievementsConsentedAt} is null) = (${t.achievementsConsentVersion} is null) and (${t.achievementsConsentedAt} is null or ${t.provider} = 'steam')`,
    ),
    check(
      "user_gaming_account_game_pages",
      sql`(${t.gamePagesConsentedAt} is null) = (${t.gamePagesConsentVersion} is null) and (${t.gamePagesConsentedAt} is null or ${t.provider} = 'steam')`,
    ),
    check(
      "user_gaming_account_dota2",
      sql`(${t.dota2ConsentedAt} is null) = (${t.dota2ConsentVersion} is null) and (${t.dota2ConsentedAt} is null or ${t.provider} = 'steam')`,
    ),
    index("user_gaming_account_user_idx").on(t.userId, t.createdAt, t.linkId),
  ],
);

/**
 * The Riot, CS2 or Dota 2 match a post shows, copied once so that no post ever waits for Gaming.
 * It is still the player's data: it goes with the link (an unlink, an opt-out, the
 * account), with the post, deleted or tombstoned (a trigger on `post.deleted_at`),
 * and 13 months after the match. A trigger refuses every update (both in 0019). A Dota 2
 * one also goes when its owner turns Dota 2 off (a trigger in 0028).
 */
export const postMatchCard = pgTable(
  "post_match_card",
  {
    postId: text("post_id")
      .primaryKey()
      .references(() => post.id, { onDelete: "cascade" }),
    linkId: text("link_id")
      .notNull()
      .references(() => userGamingAccount.linkId, { onDelete: "cascade" }),
    /** The shape of `card`: 1 for a Riot match, 2 for a CS2 map from FACEIT, 3 for a Dota 2 match from Steam. */
    version: smallint("version").notNull(),
    game: text("game").$type<"lol" | "tft" | "cs2" | "dota2">().notNull(),
    matchId: text("match_id").notNull(),
    /** What the 13 months count from, whenever the card was posted. For `cs2`, when the map ended: FACEIT gives no start. */
    matchStartedAt: ts("match_started_at").notNull(),
    card: jsonb("card").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    check("post_match_card_game", sql`${t.game} in ('lol', 'tft', 'cs2', 'dota2')`),
    index("post_match_card_link_idx").on(t.linkId),
    index("post_match_card_started_idx").on(t.matchStartedAt),
  ],
);

/**
 * The Steam game a post shows, copied once so that no post ever waits for Gaming. It goes with the link
 * (an unlink, the account) and with the post, deleted or tombstoned. Triggers (0022) refuse every update
 * but one: turning achievements off erases both counts. Never store the Steam name or ID here.
 */
export const postSteamGameCard = pgTable(
  "post_steam_game_card",
  {
    postId: text("post_id")
      .primaryKey()
      .references(() => post.id, { onDelete: "cascade" }),
    linkId: text("link_id")
      .notNull()
      .references(() => userGamingAccount.linkId, { onDelete: "cascade" }),
    appId: integer("app_id").notNull(),
    /** The game's name on Steam. */
    name: text("name").notNull(),
    /** No foreign key: the catalog may not have the game yet, and the card does not depend on it. */
    igdbId: integer("igdb_id"),
    playtimeMinutes: integer("playtime_minutes").notNull(),
    achievementsUnlocked: integer("achievements_unlocked"),
    achievementsTotal: integer("achievements_total"),
    /** When Gaming read the data from Steam. */
    capturedAt: ts("captured_at").notNull(),
    consentVersion: text("consent_version").notNull(),
    /** Also when the consent was given. */
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    check(
      "post_steam_game_card_achievements",
      sql`(${t.achievementsUnlocked} is null) = (${t.achievementsTotal} is null) and (${t.achievementsTotal} is null or (${t.achievementsTotal} > 0 and ${t.achievementsUnlocked} between 0 and ${t.achievementsTotal}))`,
    ),
    index("post_steam_game_card_link_idx").on(t.linkId),
  ],
);

/**
 * A sign-in at a gaming provider that has not finished. Publishing the link
 * inserts `user_gaming_account` first, then deletes this row: deleting a
 * `verifying` row without a published link tells Gaming to undo it.
 */
export const gamingLinkAttempt = pgTable(
  "gaming_link_attempt",
  {
    linkId: text("link_id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    sessionId: text("session_id")
      .notNull()
      .references(() => session.id, { onDelete: "cascade" }),
    provider: text("provider").$type<"steam" | "riot" | "faceit">().notNull(),
    stateHash: text("state_hash").notNull().unique(),
    providerCodeVerifier: text("provider_code_verifier").notNull(),
    status: text("status")
      .$type<"pending" | "verifying" | "abandoned">()
      .notNull()
      .default("pending"),
    expiresAt: ts("expires_at").notNull(),
    /** The deadline sent to Gaming, which never commits the link after it. */
    commitBefore: ts("commit_before"),
  },
  (t) => [
    check(
      "gaming_link_attempt_provider",
      sql`${t.provider} in ('steam', 'riot', 'chesscom', 'faceit')`,
    ),
    check("gaming_link_attempt_status", sql`${t.status} in ('pending', 'verifying', 'abandoned')`),
    index("gaming_link_attempt_exp_idx").on(t.expiresAt, t.linkId),
    index("gaming_link_attempt_user_idx").on(t.userId),
    index("gaming_link_attempt_session_idx").on(t.sessionId),
  ],
);

/** What Gaming applies to a live link; an `unlinked` intent carries `{}`. */
export interface GamingSyncPayload {
  publicProfile?: boolean;
  syncLibrary?: boolean;
  syncAchievements?: boolean;
  syncDota2?: boolean;
}

/**
 * The latest state Gaming must reach for one link, written by triggers and, for a
 * link only Gaming has, by the daily drift check.
 * No foreign key: the unlink must outlive the account it came from.
 */
export const gamingSyncIntent = pgTable(
  "gaming_sync_intent",
  {
    linkId: text("link_id").primaryKey(),
    desiredState: text("desired_state").$type<"active" | "paused" | "unlinked">().notNull(),
    revision: integer("revision").notNull().default(0),
    payload: jsonb("payload").$type<GamingSyncPayload>().notNull().default({}),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: ts("next_attempt_at").notNull().defaultNow(),
    leaseUntil: ts("lease_until"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    check("gaming_sync_intent_state", sql`${t.desiredState} in ('active', 'paused', 'unlinked')`),
    check("gaming_sync_intent_revision", sql`${t.revision} >= 0`),
    check("gaming_sync_intent_attempts", sql`${t.attempts} >= 0`),
    index("gaming_sync_intent_due_idx").on(t.nextAttemptAt, t.linkId),
  ],
);
