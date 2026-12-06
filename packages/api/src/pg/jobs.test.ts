import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import {
  createJobDispatcher,
  jobIntentInsert,
  monitorDispatchedJobs,
  type JobWorkflow,
  type MonitoredWorkflow,
} from "./jobs.js";

/**
 * Job intents on Postgres: at most fifty due per pass, owned kinds only, a
 * stable id for every retry, and the D1 backoff and retirement rules. A lost
 * provider acknowledgement leaves the intent recoverable instead of repeating
 * work under a second id.
 */

let pg: PgTestDatabase;
let db: PgDatabase;

beforeAll(async () => {
  pg = await createPgTestDatabase();
  db = createPgDatabase(pg.pool);
});
afterAll(async () => {
  await pg.drop();
});
beforeEach(async () => {
  await pg.pool.query("truncate table job_intent");
});

function workflow() {
  const instances = new Set<string>();
  const binding: JobWorkflow = {
    create(options) {
      if (!options?.id) return Promise.reject(new Error("Missing ID"));
      instances.add(options.id);
      return Promise.reject(new Error("Lost acknowledgement"));
    },
    get(id) {
      return Promise.resolve({
        status() {
          return instances.has(id)
            ? Promise.resolve({ status: "running" as const })
            : Promise.reject(new Error("Missing instance"));
        },
      });
    },
  };
  return { instances, binding };
}

async function insertIntent(input: {
  id?: string;
  kind?: "video" | "game-sync" | "maintenance";
  dispatchedAt?: Date | null;
  nextAttemptAt?: Date;
  attempts?: number;
}) {
  const id = input.id ?? randomUUID();
  await pg.pool.query(
    `insert into job_intent (id, kind, entity_id, attempts, next_attempt_at, dispatched_at)
     values ($1, $2, $1, $3, $4, $5)`,
    [
      id,
      input.kind ?? "maintenance",
      input.attempts ?? 0,
      input.nextAttemptAt ?? new Date(0),
      input.dispatchedAt ?? null,
    ],
  );
  return id;
}

it("recovers a committed obligation after account deletion and a lost acknowledgement", async () => {
  await pg.pool.query(
    `insert into "user" (id, name, email, email_verified) values ('job-owner', 'J', 'j@example.test', true)`,
  );
  await pg.pool.query(
    `insert into video (id, author_id, state, byte_size, stream_creator_id, stream_uid, expires_at)
     values ('job-video', 'job-owner', 'queued', 10, 'creator', 'abc', now() + interval '1 hour')`,
  );
  await jobIntentInsert(db, { id: "video-job-video", kind: "video", entityId: "job-video" });
  await pg.pool.query('delete from "user" where id = $1', ["job-owner"]);
  const fake = workflow();
  const dispatcher = createJobDispatcher(db, {
    video: fake.binding,
    "game-sync": fake.binding,
    maintenance: fake.binding,
  });
  expect(await dispatcher.recover()).toEqual({ scanned: 1, dispatched: 1 });
  expect(fake.instances).toEqual(new Set(["video-job-video"]));
  expect(await dispatcher.recover()).toEqual({ scanned: 0, dispatched: 0 });
});

it("does not acknowledge an unconfirmed instance and backs off its next recovery", async () => {
  await jobIntentInsert(db, { id: "video-unconfirmed", kind: "video", entityId: randomUUID() });
  const unknown: JobWorkflow = {
    create: () => Promise.reject(new Error("No response")),
    get: () => Promise.resolve({ status: () => Promise.resolve({ status: "unknown" }) }),
  };
  const dispatcher = createJobDispatcher(db, {
    video: unknown,
    "game-sync": unknown,
    maintenance: unknown,
  });
  expect(await dispatcher.recover()).toEqual({ scanned: 1, dispatched: 0 });
  const job = await pg.pool.query<{
    attempts: number;
    dispatched_at: string | null;
    next_attempt_at: string;
  }>("select attempts, dispatched_at, next_attempt_at from job_intent");
  expect(job.rows[0]).toMatchObject({ attempts: 1, dispatched_at: null });
  expect(new Date(job.rows[0].next_attempt_at).getTime()).toBeGreaterThan(Date.now());
  expect(await dispatcher.recover()).toEqual({ scanned: 0, dispatched: 0 });
});

it("bounds recovery to fifty due jobs", async () => {
  const ids = Array.from({ length: 55 }, (_, index) => `maintenance-${index}`);
  for (const id of ids) await insertIntent({ id });
  const fake = workflow();
  const dispatcher = createJobDispatcher(db, {
    video: fake.binding,
    "game-sync": fake.binding,
    maintenance: fake.binding,
  });
  expect(await dispatcher.recover()).toEqual({ scanned: 50, dispatched: 50 });
  expect(await dispatcher.recover()).toEqual({ scanned: 5, dispatched: 5 });
  expect(fake.instances.size).toBe(55);
});

it("leaves another Worker's jobs pending without starving owned recovery", async () => {
  for (let index = 0; index < 55; index += 1)
    await insertIntent({ id: `game-${index}`, kind: "game-sync" });
  await insertIntent({ id: "video-owned", kind: "video" });
  const fake = workflow();
  const dispatcher = createJobDispatcher(db, { video: fake.binding });
  expect(await dispatcher.dispatch("game-0")).toBe(false);
  expect(await dispatcher.recover()).toEqual({ scanned: 1, dispatched: 1 });
  expect(fake.instances).toEqual(new Set(["video-owned"]));
  expect(await createJobDispatcher(db, {}).recover()).toEqual({ scanned: 0, dispatched: 0 });
});

it("retires completion, restarts errors, and preserves unknown or stopped instances", async () => {
  const states = ["complete", "errored", "paused", "terminated", "unknown", "running"] as const;
  for (const status of states)
    await insertIntent({ id: status, dispatchedAt: new Date(), nextAttemptAt: new Date(0) });
  const restarts: string[] = [];
  const binding: MonitoredWorkflow = {
    get(id) {
      const status = states.find((state) => state === id);
      if (!status) return Promise.reject(new Error("Missing test instance"));
      return Promise.resolve({
        status: () => Promise.resolve({ status }),
        restart: () => {
          restarts.push(id);
          return Promise.resolve();
        },
      });
    },
  };
  expect(await monitorDispatchedJobs(db, { maintenance: binding })).toEqual({
    scanned: 6,
    completed: 1,
    restarted: 1,
  });
  expect(restarts).toEqual(["errored"]);
  const remaining = await pg.pool.query<{
    id: string;
    next_attempt_at: string;
    dispatched_at: string | null;
  }>("select id, next_attempt_at, dispatched_at from job_intent");
  expect(remaining.rows.map((job) => job.id).sort()).toEqual([
    "errored",
    "paused",
    "running",
    "terminated",
    "unknown",
  ]);
  expect(remaining.rows.every((job) => new Date(job.next_attempt_at) > new Date())).toBe(true);
  expect(remaining.rows.find((job) => job.id === "unknown")?.dispatched_at).toBeNull();
  expect(await monitorDispatchedJobs(db, { maintenance: binding })).toEqual({
    scanned: 0,
    completed: 0,
    restarted: 0,
  });
});

it("retires an errored recovery after three restarts but keeps restarting other kinds", async () => {
  for (const id of ["recover-1", "recover-2", "prune-1"])
    await insertIntent({
      id,
      kind: "maintenance",
      dispatchedAt: new Date(),
      nextAttemptAt: new Date(0),
      attempts: id === "recover-2" ? 2 : 3,
    });
  await insertIntent({
    id: "games-1",
    kind: "game-sync",
    dispatchedAt: new Date(),
    nextAttemptAt: new Date(0),
    attempts: 3,
  });
  const restarts: string[] = [];
  const errored: MonitoredWorkflow = {
    get: (id) =>
      Promise.resolve({
        status: () => Promise.resolve({ status: "errored" }),
        restart: () => {
          restarts.push(id);
          return Promise.resolve();
        },
      }),
  };
  await monitorDispatchedJobs(db, { maintenance: errored, "game-sync": errored });
  expect(restarts.sort()).toEqual(["games-1", "prune-1", "recover-2"]);
  const remaining = await pg.pool.query<{ id: string }>("select id from job_intent");
  expect(remaining.rows.map((job) => job.id).sort()).toEqual(["games-1", "prune-1", "recover-2"]);
});

it("keeps an intent when the restart acknowledgement is lost", async () => {
  await insertIntent({
    id: "restart-lost",
    kind: "video",
    dispatchedAt: new Date(),
    nextAttemptAt: new Date(0),
  });
  const binding: MonitoredWorkflow = {
    get: () =>
      Promise.resolve({
        status: () => Promise.resolve({ status: "errored" }),
        restart: () => Promise.reject(new Error("Lost restart acknowledgement")),
      }),
  };
  expect(await monitorDispatchedJobs(db, { video: binding })).toEqual({
    scanned: 1,
    completed: 0,
    restarted: 0,
  });
  expect(await pg.pool.query("select * from job_intent")).toMatchObject({ rows: [{}] });
});

it("recovers missing provider history through creation with the original stable id", async () => {
  await insertIntent({
    id: "expired-history",
    dispatchedAt: new Date(0),
    nextAttemptAt: new Date(0),
  });
  await monitorDispatchedJobs(db, {
    maintenance: {
      get: () => Promise.reject(new Error("Provider no longer retains this instance")),
    },
  });
  const pending = await pg.pool.query<{ dispatched_at: string | null; next_attempt_at: string }>(
    "select dispatched_at, next_attempt_at from job_intent where id = 'expired-history'",
  );
  expect(pending.rows[0].dispatched_at).toBeNull();
  await pg.pool.query("update job_intent set next_attempt_at = now() - interval '1 second'");
  const fake = workflow();
  expect(await createJobDispatcher(db, { maintenance: fake.binding }).recover()).toEqual({
    scanned: 1,
    dispatched: 1,
  });
  expect(fake.instances).toEqual(new Set(["expired-history"]));
});
