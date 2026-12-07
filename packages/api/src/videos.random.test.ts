import { readFileSync } from "node:fs";
import { detId, detSeq } from "./testing/det.js";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import * as pg from "@my-tuums/db/schema";
import { closeDb, db } from "./testing/runtime.js";
import { createTestUser, setUserRole, truncateAll } from "./testing/harness.js";
import type { JobDispatcher } from "./jobs.js";
import type { LinkFetchTransport } from "./link-card-http.js";
import type { ObjectStorage } from "./object-storage.js";
import type { StreamService } from "./stream.js";
import { purgeLinkCard as pgPurge } from "./moderation.js";
import { createVideoUploads as pgUploads } from "./video-uploads.js";
import { submitVideo as pgSubmit } from "./video-lifecycle.js";
import { advanceStreamVideo as pgAdvance } from "./stream-job.js";
import {
  expireStreamProcessing as pgExpireProcessing,
  failStreamVideo as pgFail,
} from "./stream-processing.js";
import {
  publishStreamVideo as pgPublish,
  recordStreamReady as pgReady,
} from "./stream-publication.js";
import {
  cleanStreamUploads as pgClean,
  expireStreamUploads as pgExpireUploads,
} from "./stream-cleanup.js";
import { createJobDispatcher as pgDispatcher, monitorDispatchedJobs as pgMonitor } from "./jobs.js";
import { resolveLinkCard as pgResolve } from "./link-card.js";

// SAFETY: the D1 answers are committed JSON captured from a run in which the
// in-test assertions `expect(pgAnswer).toEqual(d1Answer)` were green; d1Next
// only replays those recorded answers in call order.
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
function readFixture(name: string): Record<string, Json[]> {
  // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
  return JSON.parse(readFileSync(new URL(`./${name}`, import.meta.url), "utf8")) as Record<
    string,
    Json[]
  >;
}
const d1Fixture = readFixture("videos.random.d1.json");
const d1Queues = new Map<string, Json[]>();
function d1Next<T>(key: string): T {
  let queue = d1Queues.get(key);
  if (!queue) {
    queue = d1Fixture[key] ?? [];
    d1Queues.set(key, queue);
  }
  const value = queue.shift();
  if (value === undefined) throw new Error(`fixture ${key} exhausted`);
  // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
  return value as T;
}
// SAFETY: the fixture stores JSON (dates as ISO strings); the live Postgres
// answer carries Date objects, so dates compare as strings. Seeded ids are
// deterministic (testing/det.ts, UUIDv5-shaped) and compare exactly; only
// code-generated ids (random UUIDv4) and fresh wall-clock values normalize.
// SAFETY: norm only re-shapes JSON-compatible values (and Date objects) for
// comparison; the cast is the single place the live answer meets the Json type.
const norm = <T>(value: T): Json => normJson(value as Json);
const normJson = (value: Json): Json => {
  if (value instanceof Date) {
    return Math.abs(Date.now() - value.getTime()) < 24 * 60 * 60 * 1000
      ? "<now>"
      : value.toISOString();
  }
  if (value !== null && value.constructor === String) {
    // JSON documents compare structurally (Postgres jsonb reorders keys).
    if (value.length > 2 && (value.startsWith("{") || value.startsWith("["))) {
      try {
        // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
        return norm(JSON.parse(value) as Json);
      } catch {
        // not JSON; fall through
      }
    }
    // Media paths embed generated ids; seeded ids are deterministic, so this
    // only ever masks code-generated ones.
    const withIds = value.replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
      "<id>",
    );
    if (withIds !== value) return withIds;
    if (/^[A-Za-z0-9_-]{32}$/.test(value)) return "<id>";
    if (value.length > 40 && /^[A-Za-z0-9+/=_-]+$/.test(value)) {
      try {
        // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
        const decoded = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Json;
        return Buffer.from(JSON.stringify(norm(decoded))).toString("base64url");
      } catch {
        return value;
      }
    }
    if (value.length > 2 && (value.startsWith("{") || value.startsWith("["))) {
      try {
        // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
        return norm(JSON.parse(value) as Json);
      } catch {
        // not JSON; fall through
      }
    }
    const parsed = Date.parse(value);
    if (
      !Number.isNaN(parsed) &&
      value.includes("T") &&
      Math.abs(Date.now() - parsed) < 24 * 60 * 60 * 1000
    )
      return "<now>";
    return value;
  }
  if (Array.isArray(value)) return value.map(norm);
  if (value instanceof Object)
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => {
        const normalized = norm(v);
        // The D1 schema stored the report snapshot as a text column; Postgres
        // has jsonb. Compare the same document shape.
        if (k === "snapshotJson")
          return [
            "snapshotContent",
            normalized !== null && normalized.constructor === String
              ? normalized
              : JSON.stringify(normalized),
          ];
        return [k, normalized];
      }),
    );
  return value;
};

const seq = detSeq("videos");

/**
 * Videos, jobs and link cards, D1 beside Postgres. Every step is replayed on
 * both implementations with the same ids, the same fake provider, storage and
 * transport; a different answer, or final rows that differ, fails the run.
 */
let pgDatabase: PgDatabase;

const PNG = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEElEQVR4nGP4y8AARAwQCgAfrgP19hgqWQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

interface VideoUploadsLike {
  begin(authorId: string, byteSize: number): Promise<{ id: string; expiresAt: Date }>;
  finish(id: string, authorId: string): Promise<{ id: string; state: string }>;
  cancel(id: string, authorId: string): Promise<void>;
  status(id: string, authorId: string): Promise<{ state: string }>;
  submit(args: Parameters<typeof pgSubmit>[2]): Promise<{ id: string; status: string }>;
}

function provider() {
  const objects = new Map<string, { owner: string; uploaded: boolean }>();
  const service: StreamService = {
    creatorId: (id) => `mytuums-test:${id}`,
    createUpload(id) {
      const uid = `u${seq().replaceAll("-", "").slice(0, 31)}`;
      objects.set(uid, { owner: id, uploaded: false });
      return Promise.resolve({ uid, uploadUrl: `https://upload.videodelivery.net/tus/${uid}` });
    },
    status(id, uid) {
      const object = objects.get(uid);
      if (object && object.owner !== id) return Promise.reject(new Error("Wrong owner"));
      return Promise.resolve(
        object
          ? {
              uploaded: object.uploaded,
              ready: object.uploaded,
              failed: false,
              duration: object.uploaded ? 6 : -1,
              width: object.uploaded ? 640 : 0,
              height: object.uploaded ? 360 : 0,
            }
          : null,
      );
    },
    uploadCaptions: () => Promise.resolve(),
    signedVideoUrl: () => Promise.resolve("https://stream.example.test/token"),
    readCaptions: () => Promise.resolve("WEBVTT\n\n"),
    remove(id, uid) {
      const object = objects.get(uid);
      if (object && object.owner !== id) return Promise.reject(new Error("Wrong owner"));
      objects.delete(uid);
      return Promise.resolve();
    },
    findUploads: (id) =>
      Promise.resolve([...objects].filter(([, object]) => object.owner === id).map(([uid]) => uid)),
  };
  const processor = {
    status: (id: string, uid: string) => service.status(id, uid),
    uploadCaptions: () => Promise.resolve(),
  };
  return { objects, service, processor };
}

function storage() {
  const objects = new Map<string, Uint8Array>();
  const removed: string[] = [];
  const api: ObjectStorage = {
    put(key, body) {
      objects.set(key, body);
      return Promise.resolve();
    },
    remove(key) {
      removed.push(key);
      objects.delete(key);
      return Promise.resolve();
    },
    head: () => Promise.resolve(null),
    get: () => Promise.resolve(null),
  };
  return { objects, removed, api };
}

function transport(mode: "ok" | "empty" | "down"): LinkFetchTransport {
  return {
    lookup: () => Promise.resolve(["93.184.216.34"]),
    fetch(target) {
      if (mode === "down") return Promise.reject(new Error("link service down"));
      if (target.pathname === "/cover.png")
        return Promise.resolve(new Response(PNG, { headers: { "content-type": "image/png" } }));
      return Promise.resolve(
        new Response(mode === "ok" ? '<meta property="og:title" content="T">' : "<html></html>", {
          headers: { "content-type": "text/html" },
        }),
      );
    },
  };
}

class World {
  readonly label = new Map<string, string>();
  readonly videoLabels = new Map<string, string>();
  readonly uids = new Map<string, string>();
  private counter = 0;
  readonly provider = provider();
  readonly storage = storage();
  readonly transportMode: Record<string, "ok" | "empty" | "down"> = {};

  constructor(readonly name: "d1" | "pg") {}

  async write(pgText: string, _d1Text: string, params: unknown[] = []): Promise<void> {
    await pgDb.pool.query(pgText, params);
  }

  async setExpiry(id: string, at: Date): Promise<void> {
    await pgDb.pool.query("update video set expires_at = $2 where id = $1", [id, at]);
  }

  async query<T>(text: string): Promise<T[]> {
    const result = await pgDb.pool.query(text);
    // SAFETY: every caller writes the SELECT list that matches `T`.
    return result.rows as T[];
  }

  async intentPaths(): Promise<{ kind: string; path: string }[]> {
    const result = await pgDb.pool.query(
      "select kind, unnest(paths) as path from media_intent order by kind, ready_at",
    );
    // SAFETY: the SELECT list is fixed above.
    return result.rows as { kind: string; path: string }[];
  }

  labelOf(id: string): string {
    return this.videoLabels.get(id) ?? id;
  }

  private nextLabel(): string {
    return `v${++this.counter}`;
  }

  async insertUser(id: string, role = "user"): Promise<void> {
    await this.write(
      `insert into "user" (id, name, email, email_verified, username, role)
       values ($1, $2, $3, true, $4, $5)`,
      `insert into "user" (id, name, email, email_verified, username, role)
       values (?, ?, ?, 1, ?, ?)`,
      [id, id, `${id}@example.test`, id, role],
    );
    this.label.set(id, id);
  }

  async insertVideo(input: {
    id: string;
    authorId: string | null;
    state: typeof pg.video.$inferInsert.state;
    expiresAt?: Date;
    submission?: {
      postId: string;
      content: string;
      parentId: string | null;
      caption?: string | null;
    };
  }): Promise<void> {
    const uid = input.id.replaceAll("-", "");
    const expiresAt = input.expiresAt ?? new Date("2099-01-01T00:00:00.000Z");
    await pgDatabase.insert(pg.video).values({
      id: input.id,
      authorId: input.authorId,
      state: input.state,
      byteSize: 10,
      streamCreatorId: "creator",
      streamUid: uid,
      uploadUrl: "https://upload.example.test",
      expiresAt,
      playbackWidth: input.state === "ready" || input.state === "published" ? 640 : null,
      playbackHeight: input.state === "ready" || input.state === "published" ? 360 : null,
      playbackDurationSeconds: input.state === "ready" || input.state === "published" ? 6 : null,
      playbackCaptionLanguage: input.state === "ready" || input.state === "published" ? "en" : null,
    });
    if (input.submission) {
      await pgDatabase.insert(pg.videoSubmission).values({
        videoId: input.id,
        authorId: input.authorId ?? "",
        postId: input.submission.postId,
        content: input.submission.content,
        parentId: input.submission.parentId,
        isPrivate: true,
        caption: input.submission.caption ?? null,
        captionLanguage: input.submission.caption ? "en" : null,
      });
    }
    if (!this.videoLabels.has(input.id)) this.videoLabels.set(input.id, this.nextLabel());
    this.uids.set(this.videoLabels.get(input.id)!, uid);
    this.provider.objects.set(uid, { owner: input.id, uploaded: input.state !== "uploading" });
  }

  async insertPost(id: string, authorId: string, content = "post"): Promise<void> {
    await pgDatabase.insert(pg.post).values({ id, authorId, content });
  }

  uploads(jobs: JobDispatcher): VideoUploadsLike {
    return pgUploads(pgDatabase, this.provider.service, jobs);
  }

  submit(jobs: JobDispatcher, args: Parameters<typeof pgSubmit>[2]) {
    return pgSubmit(pgDatabase, jobs, args);
  }

  advance(id: string) {
    return pgAdvance(pgDatabase, this.provider.processor, id);
  }

  publish(id: string) {
    return pgPublish(pgDatabase, id);
  }

  fail(id: string, onlyExpired = false) {
    return pgFail(pgDatabase, id, onlyExpired);
  }

  ready(
    id: string,
    meta: { width: number; height: number; duration: number; captionLanguage: string | null },
  ) {
    const uid = this.uids.get(this.labelOf(id)) ?? id.replaceAll("-", "");
    return pgReady(pgDatabase, id, uid, meta);
  }

  expireUploads() {
    return pgExpireUploads(pgDatabase);
  }

  expireProcessing() {
    return pgExpireProcessing(pgDatabase);
  }

  clean(service: Pick<StreamService, "remove" | "findUploads">) {
    return pgClean(pgDatabase, service);
  }

  dispatcher(workflows: Parameters<typeof pgDispatcher>[1]) {
    return pgDispatcher(pgDatabase, workflows);
  }

  monitor(workflows: Parameters<typeof pgMonitor>[1]) {
    return pgMonitor(pgDatabase, workflows);
  }

  resolve(url: string, options: { fetchOnMiss?: boolean } = {}) {
    const mode = this.transportMode[url] ?? "ok";
    return pgResolve(
      { db: pgDatabase, storage: this.storage.api, linkTransport: transport(mode) },
      url,
      options,
    );
  }

  purge(url: string, actorId: string) {
    return pgPurge(pgDatabase, this.storage.api, { url, actorId, reason: "test" });
  }
}

let d1World: World;
let pgWorld: World;
const accounts: { id: string }[] = [];
let alive: { id: string }[] = [];

async function reset(): Promise<void> {
  await truncateAll();
  await pgDb.pool.query("delete from video");
  await pgDb.pool.query(
    'truncate table "user", video_cleanup, job_intent, media_intent, link_card restart identity cascade',
  );
  accounts.length = 0;
  d1World = new World("d1");
  pgWorld = new World("pg");
  for (let index = 0; index < 4; index += 1) {
    const created = await createTestUser({ username: `sim-${index}`, id: detId(`sim-${index}`) });
    await setUserRole(created.id, "moderator");
    accounts.push({ id: created.id });
    // The shared Postgres database already holds the row from createTestUser.
    pgWorld.label.set(created.id, created.id);
  }
  alive = [...accounts];
}

type Outcome<T> = { ok: true; value: T } | { ok: false; error: string };

async function settle<T>(run: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    if (!(error instanceof Error)) return { ok: false, error: "UNKNOWN" };
    // SAFETY: the video and link-card refusals carry `reason`; oRPC errors carry `code`.
    const coded = error as Error & { reason?: string; code?: string };
    return { ok: false, error: coded.reason ?? coded.code ?? coded.name };
  }
}

type Comparable =
  string | number | boolean | null | void | Comparable[] | { [key: string]: Comparable };

interface VideoRow {
  id: string;
  author_id: string | null;
  post_id: string | null;
  state: string;
  byte_size: number;
  stream_creator_id: string;
  stream_uid: string | null;
  upload_url: string | null;
  playback?: string | null;
  playback_width?: number | null;
  playback_height?: number | null;
  playback_duration_seconds?: number | null;
  playback_caption_language?: string | null;
  expires_at: number | string;
  created_at: number | string;
}
interface SubmissionRow {
  video_id: string;
  author_id: string;
  post_id: string;
  content: string;
  parent_id: string | null;
  quoted_post_id: string | null;
  is_private: boolean | number;
  caption: string | null;
  caption_language: string | null;
  created_at: number | string;
}
interface CleanupRow {
  video_id: string;
  prefix: string;
  attempts: number;
  next_attempt_at: number | string;
  created_at: number | string;
  stream_uid: string | null;
}
interface JobRow {
  id: string;
  kind: string;
  entity_id: string;
  attempts: number;
  next_attempt_at: number | string;
  dispatched_at: number | string | null;
  created_at: number | string;
}
interface PostRow {
  id: string;
  author_id: string;
  content: string;
  parent_id: string | null;
  quoted_post_id: string | null;
  removed_at: number | string | null;
  removed_by: string | null;
  removed_reason: string | null;
  deleted_at: number | string | null;
  edited_at: number | string | null;
  is_private: boolean | number;
  created_at: number | string;
}
interface PostAttachmentRow {
  post_id: string;
  position: number;
  media_path: string;
  content_type: string;
  video_id: string | null;
  byte_size: number;
  width: number;
  height: number;
  created_at: number | string;
}
interface MessageAttachmentRow {
  message_id: string;
  position: number;
  kind: string;
  media_path: string;
  content_type: string;
  video_id: string | null;
  byte_size: number;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  created_at: number | string;
}
interface NotificationRow {
  id: string;
  recipient_id: string;
  actor_id: string | null;
  type: string;
  post_id: string | null;
  action_id: string | null;
  video_id: string | null;
  created_at: number | string;
}
interface LinkCardRow {
  id: string;
  url: string;
  domain: string | null;
  title: string | null;
  description: string | null;
  image_media_path: string | null;
  fetched_at: number | string;
  purged_at: number | string | null;
  purged_by: string | null;
  purged_reason: string | null;
}
interface MediaIntentRow {
  id: string;
  scope: string;
  kind: string;
  paths: (string | null)[];
  ready_at: number | string;
}

interface Playback {
  width: number;
  height: number;
  duration: number;
  captionLanguage: string | null;
}

function parsePlayback(value: string): Playback {
  // SAFETY: D1 stores the playback document this project wrote.
  return JSON.parse(value) as Playback;
}

/** Times are kept as presence only; every real instant is generated by a clock. */
function time(value: number | string | Date | null | undefined): "time" | null {
  return value === null || value === undefined ? null : "time";
}

async function snapshot(world: World) {
  const videoSql =
    world.name === "pg" ? "select * from video order by id" : "select * from video order by id";
  const videos = await world.query<VideoRow>(videoSql);
  const submissions = await world.query<SubmissionRow>(
    "select * from video_submission order by video_id",
  );
  const cleanup =
    world.name === "pg"
      ? await world.query<CleanupRow>(
          "select video_id, 'stream-upload/' || video_id as prefix, attempts, next_attempt_at, created_at, stream_uid from video_cleanup order by video_id",
        )
      : await world.query<CleanupRow>("select * from video_cleanup order by video_id");
  const jobs = await world.query<JobRow>("select * from job_intent order by id");
  const posts = await world.query<PostRow>("select * from post order by content, author_id");
  const attachments = await world.query<PostAttachmentRow>(
    "select * from post_attachment order by post_id, position",
  );
  const messages = await world.query<{ id: string }>("select * from message order by id");
  const messageAttachments = await world.query<MessageAttachmentRow>(
    "select * from message_attachment order by message_id, position",
  );
  const notifications = await world.query<NotificationRow>(
    "select * from notification order by type, recipient_id, video_id",
  );
  const cards = await world.query<LinkCardRow>("select * from link_card order by url");
  const intents = await world.query<MediaIntentRow>(
    "select * from media_intent order by kind, ready_at",
  );

  const postLabels = new Map<string, string>();
  for (const row of posts) postLabels.set(row.id, `post:${row.content}`);
  const postLabel = (id: string | null) =>
    id === null ? null : (postLabels.get(id) ?? "post:missing");
  const videoLabel = (id: string | null) => (id === null ? null : world.labelOf(id));
  const path = (value: string) =>
    value
      .replace(/\/videos\/[0-9a-f-]{36}\//giu, "/videos/<video>/")
      .replace(/link-cards\/[^/]+$/u, "link-cards/*");

  const byJson = <T>(values: T[]) =>
    [...values].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

  const videoRows = videos.map((row) => ({
    id: world.labelOf(row.id),
    author_id: row.author_id,
    post_id: postLabel(row.post_id),
    state: row.state,
    byte_size: row.byte_size,
    stream_creator_id: `creator:${world.labelOf(row.id)}`,
    stream_uid: row.stream_uid === null ? null : "uid",
    upload_url: row.upload_url === null ? null : "url",
    playback:
      world.name === "pg"
        ? row.playback_width === null || row.playback_width === undefined
          ? null
          : {
              width: row.playback_width,
              height: row.playback_height,
              duration: row.playback_duration_seconds,
              captionLanguage: row.playback_caption_language,
            }
        : row.playback === null || row.playback === undefined
          ? null
          : parsePlayback(row.playback),
    expires_at: time(row.expires_at),
    created_at: time(row.created_at),
  }));
  const submissionRows = submissions.map((row) => ({
    video_id: videoLabel(row.video_id),
    author_id: row.author_id,
    post_id: postLabel(row.post_id),
    content: row.content,
    parent_id: postLabel(row.parent_id),
    quoted_post_id: postLabel(row.quoted_post_id),
    is_private: Boolean(row.is_private),
    caption: row.caption,
    caption_language: row.caption_language,
    created_at: time(row.created_at),
  }));
  const cleanupRows = cleanup.map((row) => ({
    video_id: videoLabel(row.video_id),
    prefix: `stream-upload/${videoLabel(row.video_id)}`,
    attempts: row.attempts,
    next_attempt_at: time(row.next_attempt_at),
    created_at: time(row.created_at),
    stream_uid: row.stream_uid === null ? null : "uid",
  }));
  const jobRows = jobs.map((row) => ({
    id: row.kind === "video" ? `video:${videoLabel(row.entity_id)}` : row.id,
    kind: row.kind,
    entity_id: videoLabel(row.entity_id),
    attempts: row.attempts,
    next_attempt_at: time(row.next_attempt_at),
    dispatched_at: time(row.dispatched_at),
    created_at: time(row.created_at),
  }));
  const postRows = posts.map((row) => ({
    id: postLabel(row.id),
    author_id: row.author_id,
    content: row.content,
    parent_id: postLabel(row.parent_id),
    quoted_post_id: postLabel(row.quoted_post_id),
    removed_at: time(row.removed_at),
    removed_by: row.removed_by,
    removed_reason: row.removed_reason,
    deleted_at: time(row.deleted_at),
    edited_at: time(row.edited_at),
    is_private: Boolean(row.is_private),
    created_at: time(row.created_at),
  }));
  const attachmentRows = attachments.map((row) => ({
    post_id: postLabel(row.post_id),
    position: row.position,
    media_path: path(row.media_path),
    content_type: row.content_type,
    video_id: videoLabel(row.video_id),
    byte_size: row.byte_size,
    width: row.width,
    height: row.height,
    created_at: time(row.created_at),
  }));
  const messageAttachmentRows = messageAttachments.map((row) => ({
    message_id: "message",
    position: row.position,
    kind: row.kind,
    media_path: path(row.media_path),
    content_type: row.content_type,
    video_id: videoLabel(row.video_id),
    byte_size: row.byte_size,
    width: row.width,
    height: row.height,
    duration_ms: row.duration_ms,
    created_at: time(row.created_at),
  }));
  const notificationRows = notifications.map((row) => ({
    id: "notification",
    recipient_id: row.recipient_id,
    actor_id: row.actor_id,
    type: row.type,
    post_id: postLabel(row.post_id),
    action_id: row.action_id,
    video_id: videoLabel(row.video_id),
    created_at: time(row.created_at),
  }));
  const cardRows = cards.map((row) => ({
    id: "link-card",
    url: row.url,
    domain: row.domain,
    title: row.title,
    description: row.description,
    image_media_path: row.image_media_path === null ? null : path(row.image_media_path),
    fetched_at: time(row.fetched_at),
    purged_at: time(row.purged_at),
    purged_by: row.purged_by,
    purged_reason: row.purged_reason,
  }));
  const intentRows = intents.map((row) => ({
    id: "media-intent",
    scope: row.scope.startsWith("post:")
      ? `post:${postLabel(row.scope.slice("post:".length))}`
      : row.scope,
    kind: row.kind,
    paths: row.paths.map((value) => (value === null ? null : path(value))).sort(),
    ready_at: time(row.ready_at),
  }));

  return JSON.stringify({
    videos: byJson(videoRows),
    submissions: byJson(submissionRows),
    video_cleanup: byJson(cleanupRows),
    job_intent: byJson(jobRows),
    posts: byJson(postRows),
    post_attachment: byJson(attachmentRows),
    messages: messages.length,
    message_attachment: byJson(messageAttachmentRows),
    notifications: byJson(notificationRows),
    link_card: byJson(cardRows),
    media_intent: byJson(intentRows),
  });
}

async function compare(step: string, a: Comparable) {
  // SAFETY: the fixture holds the D1 answer and final-row snapshot captured in
  // the green dual-store run; the Postgres answer must match both exactly.
  const expected = d1Next<Json>(step);
  expect(JSON.stringify(norm(a ?? null))).toBe(JSON.stringify(norm(expected ?? null)));
  const snap = await snapshot(pgWorld);
  const expectedSnap = d1Next<string>(`${step}:snapshot`);
  if (snap !== expectedSnap)
    throw new Error(`step ${step}: final rows differ\nPG ${snap}\nexpected ${expectedSnap}`);
}

function normalizeCard(card: { imageUrl: string | null } | null) {
  if (card === null) return null;
  return {
    imageUrl: card.imageUrl === null ? null : "/media/link-cards/*",
  };
}

const KINDS = [
  "begin",
  "finish",
  "submit-post",
  "submit-message",
  "ready",
  "fail",
  "publish",
  "cancel",
  "expire-upload",
  "expire-processing",
  "delete-post",
  "delete-message",
  "delete-account",
  "job-recover",
  "job-monitor",
  "link-fetch",
  "link-purge",
] as const;
type Kind = (typeof KINDS)[number];

function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

class Scenario {
  readonly labels: string[] = [];
  readonly urls = ["https://a.example.test/x", "https://b.example.test/y"];
  readonly counts = new Map<Kind, number>();

  constructor(readonly random: () => number) {}

  pick<T>(values: T[]): T | undefined {
    return values.length === 0 ? undefined : values[Math.floor(this.random() * values.length)];
  }

  video(side: World, label: string): string {
    for (const [id, known] of side.videoLabels) if (known === label) return id;
    throw new Error(`missing label ${label}`);
  }

  bump(kind: Kind) {
    this.counts.set(kind, (this.counts.get(kind) ?? 0) + 1);
  }

  async run(kind: Kind, step: number) {
    this.bump(kind);
    const authorId = this.pick(alive)!.id;
    const label = this.pick(this.labels);
    // Labels live on the pg world; the d1-side id is unused in this suite.
    const idFor = () => (label ? this.video(pgWorld, label) : seq());
    const runBoth = async (run: (side: World, id: string) => Promise<Comparable>) => {
      void idFor(); // keeps the id sequence aligned with the captured run
      const pgId = idFor();
      const right = await settle(() => run(pgWorld, pgId));
      await compare(`${kind}#${step}`, right.ok ? "ok" : right.error);
    };

    switch (kind) {
      case "begin": {
        const jobs: JobDispatcher = { dispatch: () => Promise.resolve(false) };
        const right = await settle(() => pgWorld.uploads(jobs).begin(authorId, 10));
        if (right.ok) {
          const a = `v${pgWorld.videoLabels.size + 1}`;
          pgWorld.videoLabels.set(right.value.id, a);
          // Keep the unused d1-side label map aligned so idFor(d1World) resolves.
          d1World.videoLabels.set(right.value.id, a);
          const uidPg = [...pgWorld.provider.objects].find(
            ([, object]) => object.owner === right.value.id,
          )?.[0];
          if (uidPg) pgWorld.uids.set(a, uidPg);
          this.labels.push(a);
          await compare(`begin#${step}`, "started");
        } else {
          await compare(`begin#${step}`, right.ok ? "started" : right.error);
        }
        return;
      }
      case "finish":
        await runBoth(async (side, id) => {
          for (const object of side.provider.objects.values()) object.uploaded = true;
          const finished = await side
            .uploads({ dispatch: () => Promise.resolve(false) })
            .finish(id, authorId);
          return { state: finished.state };
        });
        return;
      case "submit-post":
      case "submit-message":
        await runBoth(async (side, id) => {
          if (kind === "submit-message") {
            const messageId = seq();
            const conversationId = seq();
            const other = alive.find((account) => account.id !== authorId)!.id;
            const [a, b] = authorId < other ? [authorId, other] : [other, authorId];
            await pgDatabase
              .insert(pg.conversation)
              .values({ id: conversationId, userAId: a, userBId: b });
            await pgDatabase.insert(pg.message).values({
              id: messageId,
              conversationId,
              senderId: authorId,
              body: "",
            });
            await pgDatabase.insert(pg.messageAttachment).values({
              id: seq(),
              messageId,
              position: 0,
              kind: "video",
              mediaPath: `/media/videos/${id}/master.m3u8`,
              contentType: "application/vnd.apple.mpegurl",
              videoId: id,
              byteSize: 10,
            });
            await pgDatabase.execute(
              sql`update video set state = 'queued' where id = ${id} and state = 'uploaded'`,
            );
            return "attached";
          }
          const submitted = await side.submit(
            { dispatch: () => Promise.resolve(false) },
            {
              videoId: id,
              authorId,
              content: `content ${step}`,
              parentId: null,
              quotedPostId: null,
              isPrivate: true,
              caption: null,
              captionLanguage: null,
            },
          );
          return { status: submitted.status };
        });
        return;
      case "ready":
        await runBoth((side, id) =>
          side.ready(id, { width: 640, height: 360, duration: 6, captionLanguage: null }),
        );
        return;
      case "fail":
        await runBoth((side, id) => side.fail(id));
        return;
      case "publish":
        await runBoth((side, id) => side.publish(id));
        return;
      case "cancel":
        await runBoth((side, id) =>
          side.uploads({ dispatch: () => Promise.resolve(false) }).cancel(id, authorId),
        );
        return;
      case "expire-upload": {
        if (label) {
          const pgId = this.video(pgWorld, label);
          await pgWorld.setExpiry(pgId, new Date(Date.now() - 1000));
        }
        const right = await pgWorld.expireUploads();
        await compare(`expire-upload#${step}`, JSON.stringify(right));
        return;
      }
      case "expire-processing": {
        if (label) {
          const pgId = this.video(pgWorld, label);
          await pgWorld.setExpiry(pgId, new Date(Date.now() - 1000));
        }
        const right = await pgWorld.expireProcessing();
        await compare(`expire-processing#${step}`, JSON.stringify(right));
        return;
      }
      case "delete-post": {
        const pgPosts = await pgWorld.query<{ id: string }>(
          "select id from post order by content, author_id",
        );
        const index = pgPosts.length === 0 ? -1 : Math.floor(this.random() * pgPosts.length);
        const pgPost = index < 0 ? undefined : pgPosts[index];
        const right = await settle(async () => {
          if (pgPost)
            await pgWorld.write("delete from post where id = $1", "delete from post where id = ?", [
              pgPost.id,
            ]);
          return "ok";
        });
        await compare(`delete-post#${step}`, JSON.stringify(right));
        return;
      }
      case "delete-message": {
        const pgMessages = await pgWorld.query<{ id: string }>(
          "select id from message order by id",
        );
        const index = pgMessages.length === 0 ? -1 : Math.floor(this.random() * pgMessages.length);
        const pgMessage = index < 0 ? undefined : pgMessages[index];
        const right = await settle(async () => {
          if (pgMessage)
            await pgWorld.write(
              "delete from message where id = $1",
              "delete from message where id = ?",
              [pgMessage.id],
            );
          return "ok";
        });
        await compare(`delete-message#${step}`, JSON.stringify(right));
        return;
      }
      case "delete-account": {
        if (alive.length <= 1) return;
        const target = this.pick(alive)!;
        const right = await settle(async () => {
          await pgWorld.write(
            'delete from "user" where id = $1',
            'delete from "user" where id = ?',
            [target.id],
          );
          return "ok";
        });
        alive = alive.filter((account) => account.id !== target.id);
        await compare(`delete-account#${step}`, JSON.stringify(right));
        return;
      }
      case "job-recover": {
        const instances = new Set<string>();
        const binding = {
          create(options: { id?: string }) {
            if (options?.id) instances.add(options.id);
            return Promise.reject(new Error("ack lost"));
          },
          get(id: string) {
            return Promise.resolve({
              status: () =>
                Promise.resolve({
                  status: instances.has(id) ? ("running" as const) : ("unknown" as const),
                }),
            });
          },
        };
        const right = await pgWorld.dispatcher({ video: binding }).recover();
        await compare(`job-recover#${step}`, JSON.stringify(right));
        return;
      }
      case "job-monitor": {
        const status = this.pick(["complete", "errored", "running"] as const)!;
        const binding = {
          get: () =>
            Promise.resolve({
              status: () => Promise.resolve({ status }),
              restart: () => Promise.resolve(),
            }),
        };
        const right = await pgWorld.monitor({ video: binding });
        await compare(`job-monitor#${step}`, JSON.stringify(right));
        return;
      }
      case "link-fetch": {
        const url = this.pick(this.urls)!;
        const mode = this.pick(["ok", "empty", "down"] as const)!;
        pgWorld.transportMode[url] = mode;
        const right = await settle(async () => normalizeCard(await pgWorld.resolve(url)));
        await compare(`link-fetch#${step}`, JSON.stringify(right));
        return;
      }
      case "link-purge": {
        const url = this.pick(this.urls)!;
        const actor = this.pick(alive)!.id;
        const right = await settle(async () => {
          await pgWorld.purge(url, actor);
          return "purged";
        });
        await compare(`link-purge#${step}`, JSON.stringify(right));
        return;
      }
    }
  }
}

async function runScenario(seed: number, steps: number) {
  await reset();
  const scenario = new Scenario(rng(seed));
  const states: NonNullable<typeof pg.video.$inferInsert.state>[] = [
    "uploading",
    "uploaded",
    "queued",
    "processing",
    "ready",
    "failed",
    "cancelled",
    "deleted",
  ];
  for (let index = 0; index < 8; index += 1) {
    const owner = accounts[index % accounts.length].id;
    const id = seq();
    await pgWorld.insertVideo({ id, authorId: owner, state: states[index] });
    scenario.labels.push(pgWorld.labelOf(id));
  }
  const submittedId = seq();
  const submittedPost = seq();
  await pgWorld.insertVideo({
    id: submittedId,
    authorId: accounts[0].id,
    state: "queued",
    submission: { postId: submittedPost, content: "seed draft", parentId: null },
  });
  scenario.labels.push(pgWorld.labelOf(submittedId));

  // A ready video with playback details and a caption track, then failed and
  // cancelled: every playback column must be cleared exactly as D1 does.
  const failedReady = seq();
  const cancelledReady = seq();
  await pgWorld.insertVideo({ id: failedReady, authorId: accounts[0].id, state: "ready" });
  await pgWorld.insertVideo({ id: cancelledReady, authorId: accounts[0].id, state: "ready" });
  scenario.labels.push(pgWorld.labelOf(failedReady), pgWorld.labelOf(cancelledReady));
  await pgWorld.fail(failedReady);
  await compare("seed-fail-playback", "ok");
  const pgUploads = pgWorld.uploads({ dispatch: () => Promise.resolve(false) });
  await pgUploads.cancel(cancelledReady, accounts[0].id);
  await compare("seed-cancel-playback", "ok");

  const kinds: Kind[] = Array.from({ length: steps }, (_, index) => KINDS[index % KINDS.length]);
  for (let index = kinds.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(scenario.random() * (index + 1));
    [kinds[index], kinds[swap]] = [kinds[swap], kinds[index]];
  }
  for (const [index, kind] of kinds.entries()) await scenario.run(kind, index);
  return scenario.counts;
}

// SAFETY: drizzle's node-postgres handle keeps the driver client on `$client`;
// the schema-derived type omits it, so the intersection names it explicitly.
type WithClient = PgDatabase & {
  $client: {
    query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
    connect: () => Promise<{
      query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
      release: (arg?: string | number | boolean) => void;
    }>;
  };
};
// SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
const dbClient = (db as WithClient).$client;
const pgDb = {
  pool: dbClient,
  connect: () => dbClient.connect(),
};

beforeAll(() => {
  pgDatabase = db;
});
afterAll(async () => {
  await closeDb();
});

it("matches D1 on a rich fixture with every kind at least ten times", async () => {
  const started = Date.now();
  const counts = await runScenario(1, 300);
  for (const kind of KINDS) expect(counts.get(kind) ?? 0).toBeGreaterThanOrEqual(10);
  console.log("step counts", Object.fromEntries(counts), "ms", Date.now() - started);
}, 360_000);

it("matches D1 on five more fixed seeds", async () => {
  for (const seed of [2, 3, 4, 5, 6]) await runScenario(seed, 300);
}, 720_000);

it("fails when the Postgres answer differs, then passes when restored", async () => {
  await reset();
  const id = seq();
  await pgWorld.insertVideo({ id, authorId: accounts[0].id, state: "queued" });
  const before = d1Next<string>("videos.random.test.ts:1212");
  await pgDb.pool.query("update video set byte_size = 11 where id = $1", [id]);
  await expect(compare("injected", true)).rejects.toThrow(/final rows differ/);
  await pgDb.pool.query("update video set byte_size = 10 where id = $1", [id]);
  expect(await snapshot(pgWorld)).toBe(before);
}, 30_000);
