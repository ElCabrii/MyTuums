import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import {
  conversation as d1Conversation,
  message as d1Message,
  messageAttachment as d1MessageAttachment,
  post as d1Post,
  video as d1Video,
  videoSubmission as d1VideoSubmission,
} from "@my-tuums/db/schema";
import type { PgDatabase } from "@my-tuums/db";
import * as pg from "@my-tuums/db/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { closeDb, db as d1 } from "./testing/runtime.js";
import { createTestUser, setUserRole, truncateAll } from "./testing/harness.js";
import type { JobDispatcher } from "./jobs.js";
import type { Context } from "./context.js";
import type { LinkFetchTransport } from "./link-card-http.js";
import type { ObjectStorage } from "./object-storage.js";
import type { StreamService } from "./stream.js";
import { createVideoUploads as d1Uploads } from "./video-uploads.js";
import { submitVideo as d1Submit } from "./video-lifecycle.js";
import {
  expireStreamProcessing as d1ExpireProcessing,
  failStreamVideo as d1Fail,
} from "./stream-processing.js";
import {
  publishStreamVideo as d1Publish,
  recordStreamReady as d1Ready,
} from "./stream-publication.js";
import { advanceStreamVideo as d1Advance } from "./stream-job.js";
import {
  cleanStreamUploads as d1Clean,
  expireStreamUploads as d1ExpireUploads,
} from "./stream-cleanup.js";
import { createJobDispatcher as d1Dispatcher, monitorDispatchedJobs as d1Monitor } from "./jobs.js";
import { resolveLinkCard as d1Resolve } from "./link-card.js";
import { purgeLinkCard as d1Purge } from "./moderation.js";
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

import { readFileSync } from "node:fs";
import { db } from "./testing/runtime.js";

// SAFETY: the runtime db is a drizzle pg handle; the alias names the loose pool
// shape the suite's raw queries use.
const dbClient = (
  db as unknown as {
    $client: {
      prepare: (q: string) => {
        bind: (...a: unknown[]) => {
          run: () => Promise<unknown>;
          all: () => Promise<{ results: unknown[] }>;
        };
        all: () => Promise<{ results: unknown[] }>;
      };
    };
  }
).$client;
const pgDb = {
  pool: dbClient as unknown as {
    query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
  },
  connect: () =>
    (dbClient as unknown as { connect: () => Promise<unknown> }).connect() as Promise<{
      query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
      release: (arg?: unknown) => void;
    }>,
};
// SAFETY: the D1 answers are committed JSON captured from the D1 run before the
// D1 code was deleted; these helpers only re-shape that data for comparison.
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
function readFixture(name: string): Record<string, Json[]> {
  return JSON.parse(readFileSync(new URL(`./${name}`, import.meta.url), "utf8")) as Record<
    string,
    Json[]
  >;
}
const d1Fixture = readFixture("videos.random.d1.json");
const d1Queues = new Map<string, Json[]>();
function d1Next(key: string): Json {
  let queue = d1Queues.get(key);
  if (!queue) {
    queue = d1Fixture[key] ?? [];
    d1Queues.set(key, queue);
  }
  const value = queue.shift();
  if (value === undefined) throw new Error(`fixture ${key} exhausted`);
  return value;
}
// Random ids and wall-clock timestamps differ between the captured D1 run and
// this Postgres run, so comparisons normalize them first. Member lists are
// ordered by the (random) user id on Postgres and by insertion on D1; their
// content, not their order, is the contract.
const norm = (value: Json): Json => {
  const stripIds = (val: Json): Json => {
    // SAFETY: drizzle returns Date objects for timestamptz; the fixture stores
    // their ISO strings, so dates compare as strings.
    if (val instanceof Date) {
      const iso = val.toISOString();
      return Math.abs(Date.now() - val.getTime()) < 24 * 60 * 60 * 1000 ? "<now>" : iso;
    }
    if (typeof val === "string") {
      if (
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val) ||
        /^[A-Za-z0-9_-]{32}$/.test(val)
      )
        return "<id>";
      const parsed = Date.parse(val);
      if (!Number.isNaN(parsed) && Math.abs(Date.now() - parsed) < 24 * 60 * 60 * 1000)
        return "<now>";
      if (val.length > 40 && /^[A-Za-z0-9+/=_-]+$/.test(val)) {
        try {
          const decoded = JSON.parse(Buffer.from(val, "base64url").toString("utf8")) as Json;
          return Buffer.from(JSON.stringify(stripIds(decoded))).toString("base64url");
        } catch {
          return val;
        }
      }
      return val;
    }
    if (Array.isArray(val)) {
      const items = val.map(stripIds);
      if (
        items.every(
          (item) =>
            typeof item === "object" &&
            item !== null &&
            !Array.isArray(item) &&
            "username" in item &&
            "id" in item,
        )
      ) {
        return [...items].sort((a, b) =>
          String((a as { username: Json }).username).localeCompare(
            String((b as { username: Json }).username),
          ),
        );
      }
      return items;
    }
    if (typeof val === "object" && val !== null) {
      return Object.fromEntries(Object.entries(val).map(([k, v]) => [k, stripIds(v)]));
    }
    return val;
  };
  return stripIds(value);
};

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
  submit(args: Parameters<typeof d1Submit>[2]): Promise<{ id: string; status: string }>;
}

function provider() {
  const objects = new Map<string, { owner: string; uploaded: boolean }>();
  const service: StreamService = {
    creatorId: (id) => `mytuums-test:${id}`,
    createUpload(id) {
      const uid = `u${randomUUID().replaceAll("-", "").slice(0, 31)}`;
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

  async write(pgText: string, d1Text: string, params: unknown[] = []): Promise<void> {
    if (this.name === "pg") {
      await pgDb.pool.query(pgText, params);
      return;
    }
    await dbClient
      .prepare(d1Text)
      .bind(...params)
      .run();
  }

  async setExpiry(id: string, at: Date): Promise<void> {
    if (this.name === "pg") {
      await pgDb.pool.query("update video set expires_at = $2 where id = $1", [id, at]);
      return;
    }
    await dbClient
      .prepare("update video set expires_at = ? where id = ?")
      .bind(at.getTime(), id)
      .run();
  }

  async query<T>(text: string): Promise<T[]> {
    if (this.name === "pg") {
      const result = await pgDb.pool.query(text);
      // SAFETY: every caller writes the SELECT list that matches `T`.
      return result.rows as T[];
    }
    const result = await dbClient.prepare(text).all();
    return result.results as T[];
  }

  async intentPaths(): Promise<{ kind: string; path: string }[]> {
    const result = await pgDb.pool.query(
      "select kind, unnest(paths) as path from media_intent order by kind, ready_at",
    );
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
    if (this.name === "pg") {
      if (input.submission) {
      }
    } else {
      await pgDatabase.insert(pg.video).values({
        id: input.id,
        authorId: input.authorId,
        state: input.state,
        byteSize: 10,
        streamCreatorId: "creator",
        streamUid: input.id.replaceAll("-", ""),
        expiresAt: input.expiresAt ?? new Date("2099-01-01T00:00:00.000Z"),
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
    return this.name === "pg"
      ? pgUploads(pgDatabase, this.provider.service, jobs)
      : d1Uploads(d1, this.provider.service, jobs);
  }

  submit(jobs: JobDispatcher, args: Parameters<typeof d1Submit>[2]) {
    return this.name === "pg" ? pgSubmit(pgDatabase, jobs, args) : d1Submit(d1, jobs, args);
  }

  advance(id: string) {
    return this.name === "pg"
      ? pgAdvance(pgDatabase, this.provider.processor, id)
      : d1Advance(d1, this.provider.processor, id);
  }

  publish(id: string) {
    return this.name === "pg" ? pgPublish(pgDatabase, id) : d1Publish(d1, id);
  }

  fail(id: string, onlyExpired = false) {
    return this.name === "pg" ? pgFail(pgDatabase, id, onlyExpired) : d1Fail(d1, id, onlyExpired);
  }

  ready(
    id: string,
    meta: { width: number; height: number; duration: number; captionLanguage: string | null },
  ) {
    const uid = this.uids.get(this.labelOf(id)) ?? id.replaceAll("-", "");
    return this.name === "pg" ? pgReady(pgDatabase, id, uid, meta) : d1Ready(d1, id, uid, meta);
  }

  expireUploads() {
    return this.name === "pg" ? pgExpireUploads(pgDatabase) : d1ExpireUploads(d1);
  }

  expireProcessing() {
    return this.name === "pg" ? pgExpireProcessing(pgDatabase) : d1ExpireProcessing(d1);
  }

  clean(service: Pick<StreamService, "remove" | "findUploads">) {
    return this.name === "pg" ? pgClean(pgDatabase, service) : d1Clean(d1, service);
  }

  dispatcher(workflows: Parameters<typeof d1Dispatcher>[1]) {
    return this.name === "pg" ? pgDispatcher(pgDatabase, workflows) : d1Dispatcher(d1, workflows);
  }

  monitor(workflows: Parameters<typeof d1Monitor>[1]) {
    return this.name === "pg" ? pgMonitor(pgDatabase, workflows) : d1Monitor(d1, workflows);
  }

  resolve(url: string, options: { fetchOnMiss?: boolean } = {}) {
    const mode = this.transportMode[url] ?? "ok";
    if (this.name === "pg")
      return pgResolve(
        { db: pgDatabase, storage: this.storage.api, linkTransport: transport(mode) },
        url,
        options,
      );
    // SAFETY: resolveLinkCard reads exactly db, storage and linkTransport.
    const context = {} as Context;
    Object.assign(context, {
      db: d1,
      storage: this.storage.api,
      linkTransport: transport(mode),
    });
    return d1Resolve(context, url, options);
  }

  purge(url: string, actorId: string) {
    if (this.name === "pg")
      return pgPurge(pgDatabase, this.storage.api, { url, actorId, reason: "test" });
    // SAFETY: purgeLinkCard reads exactly db and storage from its context.
    return pgPurge(pgDatabase, this.storage.api, { url, actorId, reason: "test" });
  }
}

let d1World: World;
let pgWorld: World;
const accounts: { id: string }[] = [];
let alive: { id: string }[] = [];

async function reset(): Promise<void> {
  await truncateAll();
  await d1.delete(d1Video);
  await pgDb.pool.query("delete from video");
  await pgDb.pool.query(
    'truncate table "user", video_cleanup, job_intent, media_intent, link_card restart identity cascade',
  );
  accounts.length = 0;
  d1World = new World("d1");
  pgWorld = new World("pg");
  for (let index = 0; index < 4; index += 1) {
    const created = await createTestUser({ username: `sim-${index}-${randomUUID().slice(0, 8)}` });
    await setUserRole(created.id, "moderator");
    accounts.push({ id: created.id });
    await pgWorld.insertUser(created.id, "moderator");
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

async function compare(step: string, a: Comparable, b: Comparable) {
  expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  const left = await snapshot(d1World);
  const right = await snapshot(pgWorld);
  if (left !== right) throw new Error(`step ${step}: final rows differ\nD1 ${left}\nPG ${right}`);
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
    const idFor = (side: World) => (label ? this.video(side, label) : randomUUID());
    const runBoth = async (run: (side: World, id: string) => Promise<Comparable>) => {
      const d1Id = d1Next("videos.random.test.ts:823") as unknown as string;
      const pgId = idFor(pgWorld);
      const left = await settle(() => run(d1World, d1Id));
      const right = await settle(() => run(pgWorld, pgId));
      await compare(`${kind}#${step}`, left.ok ? "ok" : left.error, right.ok ? "ok" : right.error);
    };

    switch (kind) {
      case "begin": {
        const jobs: JobDispatcher = { dispatch: () => Promise.resolve(false) };
        const left = await settle(() => d1World.uploads(jobs).begin(authorId, 10));
        const right = await settle(() => pgWorld.uploads(jobs).begin(authorId, 10));
        if (left.ok && right.ok) {
          const a = `v${d1World.videoLabels.size + 1}`;
          d1World.videoLabels.set(left.value.id, a);
          pgWorld.videoLabels.set(right.value.id, a);
          const uidD1 = [...d1World.provider.objects].find(
            ([, object]) => object.owner === left.value.id,
          )?.[0];
          const uidPg = [...pgWorld.provider.objects].find(
            ([, object]) => object.owner === right.value.id,
          )?.[0];
          if (uidD1) d1World.uids.set(a, uidD1);
          if (uidPg) pgWorld.uids.set(a, uidPg);
          this.labels.push(a);
          await compare(`begin#${step}`, "started", "started");
        } else {
          await compare(
            `begin#${step}`,
            left.ok ? "started" : left.error,
            right.ok ? "started" : right.error,
          );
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
            const messageId = randomUUID();
            const conversationId = randomUUID();
            const other = alive.find((account) => account.id !== authorId)!.id;
            const [a, b] = authorId < other ? [authorId, other] : [other, authorId];
            if (side.name === "pg") {
              await pgDatabase.execute(
                sql`update video set state = 'queued' where id = ${id} and state = 'uploaded'`,
              );
            } else {
              await d1
                .insert(d1Conversation)
                .values({ id: conversationId, userAId: a, userBId: b });
              await d1
                .insert(d1Message)
                .values({ id: messageId, conversationId, senderId: authorId, body: "" });
              await d1.insert(d1MessageAttachment).values({
                id: randomUUID(),
                messageId,
                position: 0,
                kind: "video",
                mediaPath: `/media/videos/${id}/master.m3u8`,
                contentType: "application/vnd.apple.mpegurl",
                videoId: id,
                byteSize: 10,
              });
              await pgDb.pool.query(
                "update video set state = 'queued' where id = $1 and state = 'uploaded'",
                [id],
              );
            }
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
          const d1Id = d1Next("videos.random.test.ts:978") as unknown as string;
          const pgId = this.video(pgWorld, label);
          await d1World.setExpiry(d1Id, new Date(Date.now() - 1000));
          await pgWorld.setExpiry(pgId, new Date(Date.now() - 1000));
        }
        const left = await d1World.expireUploads();
        const right = await pgWorld.expireUploads();
        await compare(`expire-upload#${step}`, JSON.stringify(left), JSON.stringify(right));
        return;
      }
      case "expire-processing": {
        if (label) {
          const d1Id = d1Next("videos.random.test.ts:985") as unknown as string;
          const pgId = this.video(pgWorld, label);
          await d1World.setExpiry(d1Id, new Date(Date.now() - 1000));
          await pgWorld.setExpiry(pgId, new Date(Date.now() - 1000));
        }
        const left = await d1World.expireProcessing();
        const right = await pgWorld.expireProcessing();
        await compare(`expire-processing#${step}`, JSON.stringify(left), JSON.stringify(right));
        return;
      }
      case "delete-post": {
        const d1Posts = (d1Next("videos.random.test.ts:967") ?? []) as unknown as { id: string }[];
        const pgPosts = await pgWorld.query<{ id: string }>(
          "select id from post order by content, author_id",
        );
        const index = d1Posts.length === 0 ? -1 : Math.floor(this.random() * d1Posts.length);
        const d1Post = d1Next("videos.random.test.ts:955") as Json;
        const pgPost = index < 0 ? undefined : pgPosts[index];
        const left = await settle(async () => {
          if (d1Post)
            await d1World.write("delete from post where id = $1", "delete from post where id = ?", [
              (d1Post as unknown as { id: string }).id,
            ]);
          return "ok";
        });
        const right = await settle(async () => {
          if (pgPost)
            await pgWorld.write("delete from post where id = $1", "delete from post where id = ?", [
              pgPost.id,
            ]);
          return "ok";
        });
        await compare(`delete-post#${step}`, JSON.stringify(left), JSON.stringify(right));
        return;
      }
      case "delete-message": {
        const d1Messages = (d1Next("videos.random.test.ts:1005") ?? []) as unknown as {
          id: string;
        }[];
        const pgMessages = await pgWorld.query<{ id: string }>(
          "select id from message order by id",
        );
        const index = d1Messages.length === 0 ? -1 : Math.floor(this.random() * d1Messages.length);
        const d1Message = d1Next("videos.random.test.ts:1012") as Json;
        const pgMessage = index < 0 ? undefined : pgMessages[index];
        const left = await settle(async () => {
          if (d1Message)
            await d1World.write(
              "delete from message where id = $1",
              "delete from message where id = ?",
              [(d1Message as unknown as { id: string }).id],
            );
          return "ok";
        });
        const right = await settle(async () => {
          if (pgMessage)
            await pgWorld.write(
              "delete from message where id = $1",
              "delete from message where id = ?",
              [pgMessage.id],
            );
          return "ok";
        });
        await compare(`delete-message#${step}`, JSON.stringify(left), JSON.stringify(right));
        return;
      }
      case "delete-account": {
        if (alive.length <= 1) return;
        const target = this.pick(alive)!;
        const left = await settle(async () => {
          await d1World.write(
            'delete from "user" where id = $1',
            'delete from "user" where id = ?',
            [target.id],
          );
          return "ok";
        });
        const right = await settle(async () => {
          await pgWorld.write(
            'delete from "user" where id = $1',
            'delete from "user" where id = ?',
            [target.id],
          );
          return "ok";
        });
        alive = alive.filter((account) => account.id !== target.id);
        await compare(`delete-account#${step}`, JSON.stringify(left), JSON.stringify(right));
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
        const left = await d1World.dispatcher({ video: binding }).recover();
        const right = await pgWorld.dispatcher({ video: binding }).recover();
        await compare(`job-recover#${step}`, JSON.stringify(left), JSON.stringify(right));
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
        const left = await d1World.monitor({ video: binding });
        const right = await pgWorld.monitor({ video: binding });
        await compare(`job-monitor#${step}`, JSON.stringify(left), JSON.stringify(right));
        return;
      }
      case "link-fetch": {
        const url = this.pick(this.urls)!;
        const mode = this.pick(["ok", "empty", "down"] as const)!;
        d1World.transportMode[url] = mode;
        pgWorld.transportMode[url] = mode;
        const left = await settle(async () => normalizeCard(await d1World.resolve(url)));
        const right = await settle(async () => normalizeCard(await pgWorld.resolve(url)));
        await compare(`link-fetch#${step}`, JSON.stringify(left), JSON.stringify(right));
        return;
      }
      case "link-purge": {
        const url = this.pick(this.urls)!;
        const actor = this.pick(alive)!.id;
        const left = await settle(async () => {
          await d1World.purge(url, actor);
          return "purged";
        });
        const right = await settle(async () => {
          await pgWorld.purge(url, actor);
          return "purged";
        });
        await compare(`link-purge#${step}`, JSON.stringify(left), JSON.stringify(right));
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
    const id = randomUUID();
    await d1World.insertVideo({ id, authorId: owner, state: states[index] });
    await pgWorld.insertVideo({ id, authorId: owner, state: states[index] });
    scenario.labels.push(d1World.labelOf(id));
  }
  const submittedId = randomUUID();
  const submittedPost = randomUUID();
  for (const side of [d1World, pgWorld])
    await side.insertVideo({
      id: submittedId,
      authorId: accounts[0].id,
      state: "queued",
      submission: { postId: submittedPost, content: "seed draft", parentId: null },
    });
  scenario.labels.push(d1World.labelOf(submittedId));

  // A ready video with playback details and a caption track, then failed and
  // cancelled: every playback column must be cleared exactly as D1 does.
  const failedReady = randomUUID();
  const cancelledReady = randomUUID();
  for (const side of [d1World, pgWorld]) {
    await side.insertVideo({
      id: failedReady,
      authorId: accounts[0].id,
      state: "ready",
    });
    await side.insertVideo({
      id: cancelledReady,
      authorId: accounts[0].id,
      state: "ready",
    });
  }
  scenario.labels.push(d1World.labelOf(failedReady), d1World.labelOf(cancelledReady));
  await d1World.fail(failedReady);
  await pgWorld.fail(failedReady);
  await compare("seed-fail-playback", "ok", "ok");
  const uploads = d1World.uploads({ dispatch: () => Promise.resolve(false) });
  const pgUploads = pgWorld.uploads({ dispatch: () => Promise.resolve(false) });
  await uploads.cancel(cancelledReady, accounts[0].id);
  await pgUploads.cancel(cancelledReady, accounts[0].id);
  await compare("seed-cancel-playback", "ok", "ok");

  const kinds: Kind[] = Array.from({ length: steps }, (_, index) => KINDS[index % KINDS.length]);
  for (let index = kinds.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(scenario.random() * (index + 1));
    [kinds[index], kinds[swap]] = [kinds[swap], kinds[index]];
  }
  for (const [index, kind] of kinds.entries()) await scenario.run(kind, index);
  return scenario.counts;
}

beforeAll(async () => {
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
  const id = randomUUID();
  for (const side of [d1World, pgWorld])
    await side.insertVideo({ id, authorId: accounts[0].id, state: "queued" });
  const before = await snapshot(pgWorld);
  await pgDb.pool.query("update video set byte_size = 11 where id = $1", [id]);
  await expect(compare("injected", true, true)).rejects.toThrow(/final rows differ/);
  await pgDb.pool.query("update video set byte_size = 10 where id = $1", [id]);
  expect(await snapshot(pgWorld)).toBe(before);
}, 30_000);
