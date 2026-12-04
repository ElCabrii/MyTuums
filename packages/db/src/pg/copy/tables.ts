// The plan for copying D1 (SQLite) rows into the Postgres tables: which source
// table feeds which target, the Postgres columns in schema order, the primary
// key the comparison walks, and the one function that changes a row's shape.
//
// Columns and primary keys come from the committed Postgres schema, so a
// schema change breaks this file at typecheck/build time instead of drifting.
import { getTableColumns } from "drizzle-orm";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import * as schema from "../schema/index.js";

/** What node:sqlite can hand back; these tables have no BLOB columns. */
export type SqliteValue = string | number | bigint | Uint8Array | null;
/** A decoded source cell: the only shapes the D1 columns use. */
export type SourceValue = string | number | null;
/** A parsed JSON document. */
export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
/** A mapped target cell. */
export type TargetValue =
  string | number | boolean | null | Date | TargetValue[] | { [key: string]: TargetValue };

export type SourceRow = Map<string, SourceValue>;
export type TargetRow = Map<string, TargetValue>;

/** A mapped row that fails a Postgres type or check, named without row values. */
export class RowValueError extends Error {}

/** No `typeof`: equality with the boxed primitive is the boundary check. */
export function isText(value: SqliteValue | TargetValue | undefined): value is string {
  return value?.constructor === String;
}

export function isNumber(value: SqliteValue | TargetValue | undefined): value is number {
  return value?.constructor === Number;
}

export function isBoolean(value: TargetValue | undefined): value is boolean {
  return value === true || value === false;
}

export function isJsonObject(value: JsonValue): value is { [key: string]: JsonValue } {
  return (
    value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype
  );
}

export type ColumnKind = "text" | "integer" | "number" | "boolean" | "timestamp" | "json" | "array";

export interface ColumnMeta {
  name: string;
  kind: ColumnKind;
}

export interface PlanQuery {
  text: string;
  params: readonly (string | number)[];
}

export interface TablePlan {
  /** SQLite table the rows are read from. */
  source: string;
  /** Postgres table the rows are written to (may merge several sources). */
  target: string;
  columns: ColumnMeta[];
  primaryKey: string[];
  /** A GENERATED ALWAYS AS IDENTITY key, whose value the insert overrides. */
  identityColumn: string | null;
  query: (now: number) => PlanQuery;
  /** Returns null when the source row produces no target row. */
  map: (row: SourceRow) => TargetRow | null;
  /** Table-specific checks the generic type checks cannot state. */
  validate?: (row: TargetRow) => void;
}

function columnKind(dataType: string, columnType: string): ColumnKind {
  switch (dataType) {
    case "date":
      return "timestamp";
    case "boolean":
      return "boolean";
    case "json":
      return "json";
    case "array":
      return "array";
    case "number":
      return columnType === "PgDoublePrecision" ? "number" : "integer";
    case "string":
      return "text";
    default:
      throw new Error(`copy plan: unsupported Postgres column type ${dataType}/${columnType}`);
  }
}

export function columnsOf(table: PgTable): ColumnMeta[] {
  return Object.values(getTableColumns(table)).map((column) => ({
    name: column.name,
    kind: columnKind(column.dataType, column.columnType),
  }));
}

function primaryKeyOf(table: PgTable): string[] {
  const composite = getTableConfig(table).primaryKeys;
  if (composite.length > 0) return composite[0].columns.map((column) => column.name);
  return Object.values(getTableColumns(table))
    .filter((column) => column.primary)
    .map((column) => column.name);
}

function identityColumnOf(table: PgTable): string | null {
  for (const column of Object.values(getTableColumns(table))) {
    if ("generatedIdentity" in column && column.generatedIdentity !== undefined) {
      return column.name;
    }
  }
  return null;
}

// --- Value conversions: one small function per changed shape. ---

export function toMilliseconds(column: string, value: SourceValue): Date {
  if (!isNumber(value) || !Number.isInteger(value)) {
    throw new RowValueError(`${column}: expected integer epoch milliseconds`);
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new RowValueError(`${column}: outside the Date range`);
  return date;
}

export function toBoolean(column: string, value: SourceValue): boolean {
  if (value !== 0 && value !== 1) throw new RowValueError(`${column}: expected 0 or 1`);
  return value === 1;
}

export function toJsonb(column: string, value: SourceValue | undefined): JsonValue {
  if (!isText(value)) throw new RowValueError(`${column}: expected a JSON text`);
  // jsonb refuses NUL both literally and as a JSON escape.
  if (value.includes("\u0000") || /\\u0000/iu.test(value)) {
    throw new RowValueError(`${column}: JSON contains a NUL character`);
  }
  try {
    // SAFETY: JSON.parse returns a JSON tree; the NUL forms are refused above.
    return JSON.parse(value) as JsonValue;
  } catch {
    throw new RowValueError(`${column}: not valid JSON`);
  }
}

export function toTextArray(column: string, value: SourceValue | undefined): (string | null)[] {
  const parsed = toJsonb(column, value);
  if (!Array.isArray(parsed)) throw new RowValueError(`${column}: expected a JSON array`);
  const out: (string | null)[] = [];
  for (const item of parsed) {
    if (item === null) out.push(null);
    else if (isText(item)) out.push(item);
    else throw new RowValueError(`${column}: expected a JSON array of strings`);
  }
  return out;
}

/** D1 `video.playback` JSON becomes four Postgres columns (written onto `out`). */
export function videoPlaybackColumns(out: TargetRow, playback: JsonValue | undefined): void {
  out.set("playback_width", null);
  out.set("playback_height", null);
  out.set("playback_duration_seconds", null);
  out.set("playback_caption_language", null);
  if (playback === null || playback === undefined) return;
  if (!isJsonObject(playback)) throw new RowValueError("playback: expected a JSON object");
  const width = playback.width ?? null;
  const height = playback.height ?? null;
  const duration = playback.duration ?? null;
  const caption = playback.captionLanguage ?? null;
  if (width !== null && (!isNumber(width) || !Number.isInteger(width))) {
    throw new RowValueError("playback.width: expected an integer");
  }
  if (height !== null && (!isNumber(height) || !Number.isInteger(height))) {
    throw new RowValueError("playback.height: expected an integer");
  }
  if (duration !== null && (!isNumber(duration) || !Number.isFinite(duration))) {
    throw new RowValueError("playback.duration: expected a number");
  }
  if (caption !== null && !isText(caption)) {
    throw new RowValueError("playback.captionLanguage: expected text");
  }
  out.set("playback_width", width);
  out.set("playback_height", height);
  out.set("playback_duration_seconds", duration);
  out.set("playback_caption_language", caption);
}

/** D1's two moderation target columns become one. */
export function moderationTarget(row: SourceRow): string {
  const postId = row.get("target_post_id");
  const userId = row.get("target_user_id");
  if (row.get("target_type") === "post") {
    if (!isText(postId)) throw new RowValueError("target: a post action has no target_post_id");
    if (userId !== null && userId !== undefined) {
      throw new RowValueError("target: a post action also carries target_user_id");
    }
    return postId;
  }
  if (row.get("target_type") === "user") {
    if (!isText(userId)) throw new RowValueError("target: a user action has no target_user_id");
    if (postId !== null && postId !== undefined) {
      throw new RowValueError("target: a user action also carries target_post_id");
    }
    return userId;
  }
  throw new RowValueError("target_type: not post or user");
}

/** The split the Postgres schema stores: one text column, one jsonb column. */
export interface ReportSnapshot {
  text: string | null;
  json: JsonValue;
}

/** D1's one report snapshot becomes text for a post, jsonb for a message. */
export function reportSnapshot(row: SourceRow): ReportSnapshot {
  const content = row.get("snapshot_content");
  if (row.get("target_type") === "post") {
    if (content === null || content === undefined) return { text: null, json: null };
    if (!isText(content)) throw new RowValueError("snapshot_content: expected text");
    return { text: content, json: null };
  }
  if (row.get("target_type") === "message") {
    if (content === null || content === undefined) return { text: null, json: null };
    return { text: null, json: toJsonb("snapshot_content", content) };
  }
  if (row.get("target_type") === "user") {
    if (content !== null && content !== undefined) {
      throw new RowValueError("snapshot_content: a user report carries no snapshot");
    }
    return { text: null, json: null };
  }
  throw new RowValueError("target_type: not post, user or message");
}

/** `post_media_upload` merged into `media_intent` (the design's one upload row per post). */
export function postMediaUploadIntent(row: SourceRow): TargetRow {
  const postId = row.get("post_id");
  if (!isText(postId)) throw new RowValueError("post_id: expected text");
  const out: TargetRow = new Map();
  out.set("id", `post-upload:${postId}`);
  out.set("scope", `post:${postId}`);
  out.set("kind", "upload");
  out.set("paths", toTextArray("keys", row.get("keys")));
  out.set("ready_at", toMilliseconds("expires_at", row.get("expires_at") ?? null));
  return out;
}

/** The sync stamp moves from every game row to the one lease row. */
export function gameCatalogLeaseRow(row: SourceRow): TargetRow | null {
  const syncedAt = row.get("last_synced_at");
  if (syncedAt === null || syncedAt === undefined) return null;
  const out: TargetRow = new Map();
  out.set("id", 1);
  out.set("running_id", null);
  out.set("lease_until", null);
  out.set("last_synced_at", toMilliseconds("synced_at", syncedAt));
  out.set("published_running_ids", []);
  return out;
}

// --- The generic row mapper: same-named column, converted by target type. ---

function baseRow(columns: ColumnMeta[], row: SourceRow): TargetRow {
  const out: TargetRow = new Map();
  for (const column of columns) {
    const raw = row.get(column.name) ?? null;
    switch (column.kind) {
      case "timestamp":
        out.set(column.name, raw === null ? null : toMilliseconds(column.name, raw));
        break;
      case "boolean":
        out.set(column.name, raw === null ? null : toBoolean(column.name, raw));
        break;
      case "json":
        out.set(column.name, raw === null ? null : toJsonb(column.name, raw));
        break;
      case "array":
        out.set(column.name, raw === null ? null : toTextArray(column.name, raw));
        break;
      case "integer":
        if (raw !== null && !isNumber(raw)) {
          throw new RowValueError(`${column.name}: expected an integer`);
        }
        out.set(column.name, raw);
        break;
      case "number":
        if (raw !== null && !isNumber(raw)) {
          throw new RowValueError(`${column.name}: expected a number`);
        }
        out.set(column.name, raw);
        break;
      case "text":
        if (raw !== null && !isText(raw)) {
          throw new RowValueError(`${column.name}: expected text`);
        }
        out.set(column.name, raw);
        break;
    }
  }
  return out;
}

interface PlanOverrides {
  query?: (now: number) => PlanQuery;
  map?: (row: SourceRow, base: TargetRow) => TargetRow | null;
  validate?: (row: TargetRow) => void;
}

function plan(source: string, table: PgTable, overrides: PlanOverrides = {}): TablePlan {
  const columns = columnsOf(table);
  const mapOverride = overrides.map;
  const result: TablePlan = {
    source,
    target: getTableConfig(table).name,
    columns,
    primaryKey: primaryKeyOf(table),
    identityColumn: identityColumnOf(table),
    query: overrides.query ?? (() => ({ text: `select * from "${source}"`, params: [] })),
    map: mapOverride
      ? (row) => mapOverride(row, baseRow(columns, row))
      : (row) => baseRow(columns, row),
  };
  if (overrides.validate) result.validate = overrides.validate;
  return result;
}

const selectAll = (table: string) => () => ({ text: `select * from "${table}"`, params: [] });

// Foreign keys stay enabled (a non-superuser cannot disable them), so posts
// load root-first. A cycle cannot be inserted with immediate FKs at all; the
// report refuses one before anything is written.
const postQuery = (): PlanQuery => ({
  text: `with recursive depth(id, d) as (
      select id, 0 from "post" where parent_id is null
      union all
      select p.id, depth.d + 1 from "post" p join depth on p.parent_id = depth.id
    )
    select p.* from "post" p left join depth d on d.id = p.id
    order by coalesce(d.d, 0), p.id`,
  params: [],
});

// Sessions of a currently banned account are refused by Postgres's own trigger;
// copy only the ones that are still legitimate. Their subscriptions and
// deliveries go with them (a session delete cascades in normal operation).
export const bannedSessionSql = (sessionColumn: string): string => `exists (
  select 1 from "session" sess join "user" u on u.id = sess.user_id
  where sess.id = ${sessionColumn} and u.banned = 1
    and (u.ban_expires is null or u.ban_expires > ?))`;

const sessionQuery = (now: number): PlanQuery => ({
  text: `select s.* from "session" s where not ${bannedSessionSql("s.id")}`,
  params: [now],
});

const pushSubscriptionQuery = (now: number): PlanQuery => ({
  text: `select p.* from "push_subscription" p where not ${bannedSessionSql("p.session_id")}`,
  params: [now],
});

const pushDeliveryQuery = (now: number): PlanQuery => ({
  text: `select d.* from "push_delivery" d where not exists (
    select 1 from "push_subscription" p join "session" s on s.id = p.session_id
    join "user" u on u.id = s.user_id
    where p.id = d.subscription_id and u.banned = 1
      and (u.ban_expires is null or u.ban_expires > ?))`,
  params: [now],
});

/**
 * Parent before child. Foreign keys stay enabled (a PlanetScale role cannot
 * disable them), so `post` loads root-first; a resume deletes from the first
 * mismatched table onward, and this order is also the deletion order.
 */
export const PLANS: TablePlan[] = [
  plan("user", schema.user),
  plan("session", schema.session, { query: sessionQuery }),
  plan("account", schema.account),
  plan("two_factor", schema.twoFactor),
  plan("passkey", schema.passkey),
  plan("verification", schema.verification),
  plan("game", schema.game),
  plan("game_summary_translation", schema.gameSummaryTranslation),
  plan("game_favorite", schema.gameFavorite),
  plan("game_catalog_version", schema.gameCatalogLease, {
    query: () => ({
      text: `select max(synced_at) as last_synced_at from "game_catalog_version"
        where published_at is not null`,
      params: [],
    }),
    map: (row) => gameCatalogLeaseRow(row),
  }),
  plan("job_intent", schema.jobIntent),
  plan("media_intent", schema.mediaIntent),
  plan("post_media_upload", schema.mediaIntent, {
    query: selectAll("post_media_upload"),
    map: (row) => postMediaUploadIntent(row),
  }),
  plan("post", schema.post, { query: postQuery }),
  plan("post_edit", schema.postEdit),
  plan("post_like", schema.postLike),
  plan("post_repost", schema.postRepost),
  plan("post_bookmark", schema.postBookmark),
  plan("video", schema.video, {
    map: (row, out) => {
      const playback = row.get("playback");
      videoPlaybackColumns(out, playback === null ? null : toJsonb("playback", playback));
      return out;
    },
    validate: (row) => {
      const state = row.get("state");
      if (state !== "ready" && state !== "published") return;
      const width = row.get("playback_width");
      const height = row.get("playback_height");
      const duration = row.get("playback_duration_seconds");
      const ok =
        row.get("stream_uid") !== null &&
        isNumber(width) &&
        width > 0 &&
        isNumber(height) &&
        height > 0 &&
        isNumber(duration) &&
        duration > 0 &&
        duration <= 300;
      if (!ok) {
        throw new RowValueError("state: a ready/published video lacks valid playback metadata");
      }
    },
  }),
  plan("post_attachment", schema.postAttachment),
  plan("video_submission", schema.videoSubmission),
  plan("video_cleanup", schema.videoCleanup),
  plan("moderation_action", schema.moderationAction, {
    map: (row, out) => {
      out.set("target_id", moderationTarget(row));
      return out;
    },
  }),
  plan("appeal", schema.appeal),
  plan("notification", schema.notification),
  plan("notification_last_seen", schema.notificationLastSeen),
  plan("push_subscription", schema.pushSubscription, { query: pushSubscriptionQuery }),
  plan("push_delivery", schema.pushDelivery, { query: pushDeliveryQuery }),
  plan("link_card", schema.linkCard),
  plan("conversation", schema.conversation),
  plan("conversation_participant", schema.conversationParticipant),
  plan("message", schema.message),
  plan("message_attachment", schema.messageAttachment),
  plan("moderation_email", schema.moderationEmail),
  plan("report", schema.report, {
    map: (row, out) => {
      const snapshot = reportSnapshot(row);
      out.set("snapshot_text", snapshot.text);
      out.set("snapshot_json", snapshot.json);
      return out;
    },
  }),
  plan("user_badge", schema.userBadge),
  plan("user_block", schema.userBlock),
  plan("follow", schema.follow),
  plan("follow_request", schema.followRequest),
  plan("feed_rank_snapshot", schema.feedRankSnapshot),
];

/** Source tables deliberately not copied, with the design's reason. */
export const SKIPPED_SOURCES = {
  rate_limit: "Durable Objects own rate limiting; the Postgres schema has no such table",
  game_catalog_row:
    "catalog staging rows are replaced by a transaction; unfinished data is not copied",
  game_catalog_state: "the three game_catalog_* tables become the one lease row",
} as const;

/** Every D1 table a complete export must carry. */
export const SOURCE_TABLES = [
  ...new Set(PLANS.map((entry) => entry.source)),
  ...Object.keys(SKIPPED_SOURCES),
];

/** Every Postgres table the plan writes to, in load order (first appearance). */
export function targetGroups(): { target: string; plans: TablePlan[] }[] {
  const groups = new Map<string, TablePlan[]>();
  for (const entry of PLANS) {
    groups.set(entry.target, [...(groups.get(entry.target) ?? []), entry]);
  }
  return [...groups].map(([target, plans]) => ({ target, plans }));
}

/** Every Postgres table this tool expects a freshly migrated target to have. */
export const TARGET_TABLES = targetGroups().map((group) => group.target);

// --- Row checks a Postgres type or CHECK would refuse. ---

const INT32_MIN = -2_147_483_648;
const INT32_MAX = 2_147_483_647;

/** Type/range checks over the mapped row, before anything is written. */
export function checkRow(plan: TablePlan, row: TargetRow): void {
  for (const column of plan.columns) {
    const value = row.get(column.name);
    if (value === null || value === undefined) continue;
    switch (column.kind) {
      case "text":
        if (!isText(value)) throw new RowValueError(`${column.name}: expected text`);
        if (value.includes("\u0000")) {
          throw new RowValueError(`${column.name}: contains a NUL character`);
        }
        break;
      case "integer":
        if (
          !isNumber(value) ||
          !Number.isInteger(value) ||
          value < INT32_MIN ||
          value > INT32_MAX
        ) {
          throw new RowValueError(`${column.name}: outside the Postgres integer range`);
        }
        break;
      case "number":
        if (!isNumber(value) || !Number.isFinite(value)) {
          throw new RowValueError(`${column.name}: expected a finite number`);
        }
        break;
      case "timestamp":
        if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
          throw new RowValueError(`${column.name}: expected an instant`);
        }
        break;
      case "boolean":
        if (!isBoolean(value)) throw new RowValueError(`${column.name}: expected a boolean`);
        break;
      case "array":
        if (!Array.isArray(value)) throw new RowValueError(`${column.name}: expected an array`);
        for (const item of value) {
          if (item === null) continue;
          if (!isText(item)) throw new RowValueError(`${column.name}: expected text items`);
          if (item.includes("\u0000")) {
            throw new RowValueError(`${column.name}: contains a NUL character`);
          }
        }
        break;
      case "json":
        break;
    }
  }
  plan.validate?.(row);
}

// --- Links and keys Postgres will enforce, checked on the source first. ---

export interface ForeignKey {
  child: string;
  column: string;
  parent: string;
  parentColumn: string;
}

export const FOREIGN_KEYS: ForeignKey[] = [
  { child: "session", column: "user_id", parent: "user", parentColumn: "id" },
  { child: "account", column: "user_id", parent: "user", parentColumn: "id" },
  { child: "two_factor", column: "user_id", parent: "user", parentColumn: "id" },
  { child: "passkey", column: "user_id", parent: "user", parentColumn: "id" },
  {
    child: "appeal",
    column: "action_id",
    parent: "moderation_action",
    parentColumn: "id",
  },
  { child: "appeal", column: "appellant_id", parent: "user", parentColumn: "id" },
  { child: "appeal", column: "reviewed_by", parent: "user", parentColumn: "id" },
  { child: "conversation", column: "user_a_id", parent: "user", parentColumn: "id" },
  { child: "conversation", column: "user_b_id", parent: "user", parentColumn: "id" },
  {
    child: "conversation_participant",
    column: "conversation_id",
    parent: "conversation",
    parentColumn: "id",
  },
  { child: "conversation_participant", column: "user_id", parent: "user", parentColumn: "id" },
  {
    child: "feed_rank_snapshot",
    column: "viewer_id",
    parent: "user",
    parentColumn: "id",
  },
  { child: "follow", column: "follower_id", parent: "user", parentColumn: "id" },
  { child: "follow", column: "following_id", parent: "user", parentColumn: "id" },
  { child: "follow_request", column: "requester_id", parent: "user", parentColumn: "id" },
  { child: "follow_request", column: "target_id", parent: "user", parentColumn: "id" },
  { child: "game_favorite", column: "game_id", parent: "game", parentColumn: "igdb_id" },
  { child: "game_favorite", column: "user_id", parent: "user", parentColumn: "id" },
  {
    child: "game_summary_translation",
    column: "game_id",
    parent: "game",
    parentColumn: "igdb_id",
  },
  { child: "link_card", column: "purged_by", parent: "user", parentColumn: "id" },
  { child: "message", column: "conversation_id", parent: "conversation", parentColumn: "id" },
  { child: "message", column: "sender_id", parent: "user", parentColumn: "id" },
  { child: "message_attachment", column: "message_id", parent: "message", parentColumn: "id" },
  { child: "message_attachment", column: "video_id", parent: "video", parentColumn: "id" },
  { child: "moderation_action", column: "actor_id", parent: "user", parentColumn: "id" },
  { child: "moderation_email", column: "user_id", parent: "user", parentColumn: "id" },
  { child: "notification", column: "recipient_id", parent: "user", parentColumn: "id" },
  { child: "notification", column: "actor_id", parent: "user", parentColumn: "id" },
  { child: "notification", column: "post_id", parent: "post", parentColumn: "id" },
  {
    child: "notification",
    column: "action_id",
    parent: "moderation_action",
    parentColumn: "id",
  },
  {
    child: "notification_last_seen",
    column: "recipient_id",
    parent: "user",
    parentColumn: "id",
  },
  { child: "post", column: "author_id", parent: "user", parentColumn: "id" },
  { child: "post", column: "parent_id", parent: "post", parentColumn: "id" },
  { child: "post", column: "removed_by", parent: "user", parentColumn: "id" },
  { child: "post_attachment", column: "post_id", parent: "post", parentColumn: "id" },
  { child: "post_attachment", column: "video_id", parent: "video", parentColumn: "id" },
  { child: "post_bookmark", column: "post_id", parent: "post", parentColumn: "id" },
  { child: "post_bookmark", column: "user_id", parent: "user", parentColumn: "id" },
  { child: "post_edit", column: "post_id", parent: "post", parentColumn: "id" },
  { child: "post_like", column: "post_id", parent: "post", parentColumn: "id" },
  { child: "post_like", column: "user_id", parent: "user", parentColumn: "id" },
  { child: "post_repost", column: "post_id", parent: "post", parentColumn: "id" },
  { child: "post_repost", column: "user_id", parent: "user", parentColumn: "id" },
  {
    child: "push_delivery",
    column: "subscription_id",
    parent: "push_subscription",
    parentColumn: "id",
  },
  { child: "push_delivery", column: "notification_id", parent: "notification", parentColumn: "id" },
  { child: "push_subscription", column: "user_id", parent: "user", parentColumn: "id" },
  { child: "push_subscription", column: "session_id", parent: "session", parentColumn: "id" },
  { child: "report", column: "reporter_id", parent: "user", parentColumn: "id" },
  { child: "report", column: "resolved_by", parent: "user", parentColumn: "id" },
  { child: "user_badge", column: "user_id", parent: "user", parentColumn: "id" },
  { child: "user_block", column: "blocker_id", parent: "user", parentColumn: "id" },
  { child: "user_block", column: "blocked_id", parent: "user", parentColumn: "id" },
  { child: "video", column: "author_id", parent: "user", parentColumn: "id" },
  { child: "video", column: "post_id", parent: "post", parentColumn: "id" },
  { child: "video_submission", column: "video_id", parent: "video", parentColumn: "id" },
  { child: "video_submission", column: "author_id", parent: "user", parentColumn: "id" },
];

export interface UniqueCheck {
  table: string;
  label: string;
  sql: string;
}

/**
 * The unique keys the Postgres schema adds or tightens. The rest were already
 * enforced by D1's primary keys and unique indexes.
 */
export const UNIQUE_CHECKS: UniqueCheck[] = [
  {
    table: "user",
    label: "lowercased username",
    sql: `select min(rowid) as first, max(rowid) as last, count(*) as n
      from "user" where username is not null group by lower(username) having count(*) > 1`,
  },
  {
    table: "account",
    label: "provider and account id",
    sql: `select min(rowid) as first, max(rowid) as last, count(*) as n
      from "account" group by provider_id, account_id having count(*) > 1`,
  },
  {
    table: "appeal",
    label: "action (one appeal per action, always)",
    sql: `select min(rowid) as first, max(rowid) as last, count(*) as n
      from "appeal" group by action_id having count(*) > 1`,
  },
  {
    table: "post_attachment",
    label: "media path",
    sql: `select min(rowid) as first, max(rowid) as last, count(*) as n
      from "post_attachment" group by media_path having count(*) > 1`,
  },
  {
    table: "message_attachment",
    label: "position within a message",
    sql: `select min(rowid) as first, max(rowid) as last, count(*) as n
      from "message_attachment" group by message_id, position having count(*) > 1`,
  },
  {
    table: "message_attachment",
    label: "media path",
    sql: `select min(rowid) as first, max(rowid) as last, count(*) as n
      from "message_attachment" group by media_path having count(*) > 1`,
  },
  {
    table: "media_intent",
    label: "one upload intent per post (after merging post_media_upload)",
    sql: `select min(rowid) as first, max(rowid) as last, count(*) as n, scope from (
        select rowid, scope from media_intent where kind = 'upload' and scope like 'post:%'
        union all select rowid, 'post:' || post_id from post_media_upload
      ) group by scope having count(*) > 1`,
  },
];

export interface StaleCheck {
  table: string;
  label: string;
  sql: (now: number) => PlanQuery;
}

/**
 * Trigger-maintained values. The load recomputes them, so a drifted source
 * would fail the comparison after writing; refuse before writing instead.
 */
export const DERIVED_CHECKS = [
  {
    table: "game",
    label: "favorite_count does not match game_favorite",
    sql: `select g.rowid as id from game g
      where g.favorite_count <> (select count(*) from game_favorite f where f.game_id = g.igdb_id)`,
  },
  {
    table: "post",
    label: "parent cycle (immediate foreign keys cannot load it)",
    sql: `with recursive reachable(id) as (
        select id from post where parent_id is null
        union
        select p.id from post p join reachable r on p.parent_id = r.id
      )
      select p.rowid as id from post p
      where p.parent_id is not null and p.id not in (select id from reachable)`,
  },
];

/** Old cleanup and unfinished rows the owner should see before the switch. */
export const STALE_CHECKS: StaleCheck[] = [
  {
    table: "video_cleanup",
    label: "cleanup rows that have failed or waited a week",
    sql: (now) => ({
      text: `select count(*) as n from "video_cleanup"
        where attempts >= 10 or next_attempt_at < ?`,
      params: [now - 7 * 86_400_000],
    }),
  },
  {
    table: "media_intent",
    label: "cleanup intents older than a week",
    sql: (now) => ({
      text: `select count(*) as n from "media_intent" where kind = 'cleanup' and ready_at < ?`,
      params: [now - 7 * 86_400_000],
    }),
  },
  {
    table: "job_intent",
    label: "jobs that kept failing or have been dispatched for a day",
    sql: (now) => ({
      text: `select count(*) as n from "job_intent"
        where attempts >= 5 or (dispatched_at is not null and dispatched_at < ?)`,
      params: [now - 86_400_000],
    }),
  },
  {
    table: "video",
    label: "unfinished uploads/processing older than a day",
    sql: (now) => ({
      text: `select count(*) as n from "video"
        where state in ('uploading', 'uploaded', 'queued', 'processing') and created_at < ?`,
      params: [now - 86_400_000],
    }),
  },
  {
    table: "moderation_email",
    label: "expired notices",
    sql: (now) => ({
      text: `select count(*) as n from "moderation_email" where expires_at < ?`,
      params: [now],
    }),
  },
];
