import { afterAll, beforeAll, expect, it } from "vitest";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { reconcileMedia } from "../reconcile-media.js";
import { cleanupMediaIntents, readMediaReferences } from "./media-intents.js";
import { cleanupGameCatalogLease } from "./game-catalog.js";
import { cleanupModerationEmails, deliverModerationEmails } from "./moderation-email.js";
import { pruneExpiredNotifications } from "./notification-retention.js";
import { deliverPushNotifications } from "./push-delivery.js";
import { expireStreamProcessing } from "./stream-processing.js";
import { cleanStreamUploads, expireStreamUploads } from "./stream-cleanup.js";

/**
 * Every scheduled duty `apps/jobs/src/index.ts` runs, called once on Postgres.
 * The fixtures are empty except for one due link-card image, so each function
 * must answer an empty-but-valid result rather than a raw database error.
 */

let pg: PgTestDatabase;
let db: PgDatabase;

const removedKeys: string[] = [];
const storage = {
  objects: new Map<string, Uint8Array>(),
  removed: removedKeys,
  listByPrefix: () => Promise.resolve([...storage.objects.keys()]),
  removeMany: (keys: string[]) => {
    for (const key of keys) storage.objects.delete(key);
    storage.removed.push(...keys);
    return Promise.resolve(keys.length);
  },
  put: (key: string, bytes: Uint8Array) => {
    storage.objects.set(key, bytes);
    return Promise.resolve();
  },
  remove: (key: string) => {
    storage.objects.delete(key);
    storage.removed.push(key);
    return Promise.resolve();
  },
  head: () => Promise.resolve(null),
  get: () => Promise.resolve(null),
};

beforeAll(async () => {
  pg = await createPgTestDatabase();
  db = createPgDatabase(pg.pool);
});
afterAll(async () => {
  await pg.drop();
});

it("every scheduled duty answers on Postgres", async () => {
  expect(await cleanupModerationEmails(db)).toMatchObject({ removed: 0, failed: 0 });
  expect(
    await deliverModerationEmails({
      db,
      emailSender: { send: () => Promise.resolve() },
      webOrigin: "http://localhost:3001",
      appealToken: { sign: () => Promise.resolve("token"), verify: () => Promise.resolve(null) },
      requestId: "scheduled-test",
    }),
  ).toEqual({ sent: 0, retry: 0, failed: 0 });
  expect(await pruneExpiredNotifications(db)).toMatchObject({ deletedCount: 0, hasMore: false });
  expect(
    await deliverPushNotifications(db, {
      publicKey: "key",
      send: () => Promise.reject(new Error("no subscriptions")),
    }),
  ).toMatchObject({ processed: 0, sent: 0 });
  await cleanupGameCatalogLease(db);
  expect(await expireStreamUploads(db)).toBe(0);
  expect(await expireStreamProcessing(db)).toEqual({ scanned: 0, failed: 0 });
  expect(
    await cleanStreamUploads(db, {
      remove: () => Promise.resolve(),
      findUploads: () => Promise.resolve([]),
    }),
  ).toEqual({ scanned: 0, cleaned: 0, deferred: 0 });

  // The link-card image is a `link:` media intent, cleaned by the same duty.
  const key = `link-cards/11111111-1111-4111-8111-111111111111.png`;
  storage.objects.set(key, new Uint8Array());
  await pg.pool.query(
    `insert into media_intent (id, scope, kind, paths, ready_at)
     values ('link-intent', 'link:https://example.test/x', 'upload', $1, now() - interval '1 second')`,
    [["/media/" + key]],
  );
  expect(await cleanupMediaIntents(db, storage)).toEqual({ completed: 1, failed: 0 });
  expect(storage.removed).toContain(key);

  const inventory = await reconcileMedia({
    storage,
    readReferences: () => readMediaReferences(db),
  });
  expect(inventory.deleted).toBe(0);
});
