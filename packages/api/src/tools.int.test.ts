import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createPgTestDatabase, pgTestUrl, type PgTestDatabase } from "@my-tuums/db/testing";
import { resolvePgTarget, PgTargetError, readPgEnvironments } from "@my-tuums/db/target";
import { queueGamesSyncPg } from "./games-sync-queue.js";
import { runPruneNotificationsPg } from "./../scripts/prune-notifications.js";
import { runSeedGamesPg } from "./../scripts/seed-games.js";
import { runReconcileMediaPg } from "./../scripts/reconcile-media.js";
import type { ObjectStorageMaintenance } from "./object-storage.js";
import { runAddGamePg } from "./../scripts/add-game.js";

/**
 * A filesystem stand-in for the media bucket, so the maintenance commands can
 * run against real files. Keys are the same object keys the bucket holds,
 * rooted under one directory.
 */
export function createDirectoryStorage(root: string): ObjectStorageMaintenance {
  const absolute = resolve(root);
  const pathFor = (key: string) => {
    if (key.length === 0 || key.startsWith("/") || key.split("/").includes(".."))
      throw new Error("Unsafe media key.");
    const path = resolve(absolute, key);
    if (path !== absolute && !path.startsWith(`${absolute}${sep}`))
      throw new Error("Unsafe media key.");
    return path;
  };

  async function walk(directory: string, prefix: string): Promise<string[]> {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return [];
    }
    const keys: string[] = [];
    for (const entry of entries) {
      const path = join(directory, entry.name);
      const key = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) keys.push(...(await walk(path, key)));
      else if (entry.isFile()) keys.push(key);
    }
    return keys;
  }

  return {
    async put(key, body) {
      const path = pathFor(key);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, body);
    },
    async remove(key) {
      await rm(pathFor(key), { force: true });
    },
    async head(key) {
      try {
        return (await stat(pathFor(key))).isFile()
          ? { contentType: "application/octet-stream" }
          : null;
      } catch {
        return null;
      }
    },
    async get(key) {
      try {
        return {
          bytes: new Uint8Array(await readFile(pathFor(key))),
          contentType: "application/octet-stream",
        };
      } catch {
        return null;
      }
    },
    async listByPrefix(prefix) {
      return (await walk(absolute, "")).filter((key) => key.startsWith(prefix));
    },
    async removeMany(keys) {
      for (const key of keys) await rm(pathFor(key), { force: true });
      return keys.length;
    },
    async removeByPrefix(prefix) {
      const keys = (await walk(absolute, "")).filter((key) => key.startsWith(prefix));
      for (const key of keys) await rm(pathFor(key), { force: true });
      return keys.length;
    },
  };
}

/** The Postgres maintenance commands, each against a real local database. */

let pg: PgTestDatabase;
let target: ReturnType<typeof resolvePgTarget>;
let dir: string;

const confirmHost = (host: string) => () => Promise.resolve(host);
const refuse = () => Promise.resolve("no");

beforeAll(async () => {
  pg = await createPgTestDatabase();
  target = {
    url: pgTestUrl(pg.name),
    host: "127.0.0.1",
    database: pg.name,
    direct: true,
  };
  dir = await mkdtemp(join(tmpdir(), "mytuums-tools-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
  await pg.drop();
});
beforeEach(async () => {
  await pg.pool.query(
    'truncate table "user", game, game_favorite, post, job_intent, user_badge, media_intent, notification, game_catalog_lease restart identity cascade',
  );
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
});
afterEach(() => {
  vi.unstubAllEnvs();
});

it("prune refuses a mismatched confirmation, reports a dry run, then deletes once", async () => {
  await pg.pool.query(
    `insert into "user" (id, name, email, email_verified) values ('u', 'U', 'u@example.test', true)`,
  );
  await pg.pool.query(`
    insert into notification (id, recipient_id, type, created_at)
    values ('n-old', 'u', 'follow', now() - interval '200 days'),
           ('n-new', 'u', 'follow', now())`);
  const dry = await runPruneNotificationsPg({ target, apply: false, log: () => {} });
  expect(dry).toEqual({ due: 1, deleted: 0 });
  await expect(
    runPruneNotificationsPg({ target, apply: true, confirm: refuse, log: () => {} }),
  ).rejects.toBeInstanceOf(PgTargetError);
  const applied = await runPruneNotificationsPg({
    target,
    apply: true,
    confirm: confirmHost(target.host),
    log: () => {},
  });
  expect(applied).toEqual({ due: 1, deleted: 1 });
  const again = await runPruneNotificationsPg({
    target,
    apply: true,
    confirm: confirmHost(target.host),
    log: () => {},
  });
  expect(again.deleted).toBe(0);
});

it("seed games succeeds, merges twice and refuses a missing target", async () => {
  const first = await runSeedGamesPg({
    target,
    storage: null,
    confirm: confirmHost(target.host),
    log: () => {},
  });
  expect(first.seeded).toBeGreaterThan(0);
  expect(first.coversUploaded).toBe(0);
  const count = await pg.pool.query<{ n: number }>("select count(*)::int as n from game");
  expect(count.rows[0].n).toBe(first.seeded);
  const second = await runSeedGamesPg({
    target,
    storage: null,
    confirm: confirmHost(target.host),
    log: () => {},
  });
  expect(second.seeded).toBe(first.seeded);
  expect(
    (await pg.pool.query<{ n: number }>("select count(*)::int as n from game")).rows[0].n,
  ).toBe(first.seeded);
  expect(() => resolvePgTarget({})).toThrow(PgTargetError);
});

it("a media command refuses a database and bucket from different environments", async () => {
  await expect(
    runReconcileMediaPg({
      target: { ...target, host: "db.example.test" },
      environment: "local",
      storage: createDirectoryStorage(dir),
      confirm: confirmHost("db.example.test"),
      log: () => {},
    }),
  ).rejects.toThrow(/not the same environment/);
  await expect(
    runSeedGamesPg({
      target: { ...target, host: "127.0.0.1" },
      environment: "preview",
      storage: createDirectoryStorage(dir),
      confirm: confirmHost("127.0.0.1"),
      log: () => {},
    }),
  ).rejects.toThrow(/not the same environment/);
});

// f7d641e6: the bucket was opened first, so a refusal left its folder behind and never exited.
it("a refused confirmation stops a media command before it opens the bucket", async () => {
  vi.stubEnv("TMPDIR", dir);
  const refused = { target, confirm: refuse, log: () => {} };
  await expect(runReconcileMediaPg(refused)).rejects.toThrow(/nothing was written/);
  await expect(runSeedGamesPg(refused)).rejects.toThrow(/nothing was written/);
  await expect(
    runAddGamePg({ ...refused, igdbId: 1, clientId: "x", clientSecret: "y" }),
  ).rejects.toThrow(/nothing was written/);
  expect(await readdir(dir)).toEqual([]);
});

it("reconcile deletes only the orphan and is safe to run twice", async () => {
  const avatar = "avatars/alice/11111111-1111-4111-8111-111111111111.webp";
  const orphan = "avatars/bob/22222222-2222-4222-8222-222222222222.webp";
  await pg.pool.query(
    `insert into "user" (id, name, email, email_verified, username, image)
     values ('alice', 'Alice', 'a@example.test', true, 'alice', $1)`,
    [`/media/${avatar}`],
  );
  await mkdir(join(dir, "avatars/alice"), { recursive: true });
  await mkdir(join(dir, "avatars/bob"), { recursive: true });
  await writeFile(join(dir, avatar), new Uint8Array([1]));
  await writeFile(join(dir, orphan), new Uint8Array([2]));
  const first = await runReconcileMediaPg({
    target,
    storage: createDirectoryStorage(dir),
    confirm: confirmHost(target.host),
    log: () => {},
  });
  expect(first.deleted).toBe(1);
  const second = await runReconcileMediaPg({
    target,
    storage: createDirectoryStorage(dir),
    confirm: confirmHost(target.host),
    log: () => {},
  });
  expect(second.deleted).toBe(0);
});

it("reconcile refuses to delete a bucket the database no longer matches, unless forced", async () => {
  await mkdir(join(dir, "avatars/restored"), { recursive: true });
  for (let index = 0; index < 25; index++)
    await writeFile(
      join(
        dir,
        `avatars/restored/${String(index).padStart(8, "0")}-1111-4111-8111-111111111111.webp`,
      ),
      new Uint8Array([1]),
    );
  const run = (force?: boolean) =>
    runReconcileMediaPg({
      target,
      force,
      storage: createDirectoryStorage(dir),
      confirm: confirmHost(target.host),
      log: () => {},
    });
  await expect(run()).rejects.toMatchObject({ name: "MediaReconcileRefusedError" });
  expect(await readdir(join(dir, "avatars/restored"))).toHaveLength(25);
  await run(true);
  expect(await readdir(join(dir, "avatars/restored"))).toHaveLength(0);
});

it("add game reports an existing catalog row without contacting IGDB", async () => {
  await pg.pool.query(
    `insert into game (igdb_id, slug, hashtag_key, name) values (77, 'existing', 'existing', 'Existing')`,
  );
  const result = await runAddGamePg({
    target,
    storage: createDirectoryStorage(dir),
    igdbId: 77,
    clientId: "x",
    clientSecret: "y",
    transport: {
      fetch: () => Promise.reject(new Error("IGDB must not be reached")),
    },
    confirm: confirmHost(target.host),
    log: () => {},
  });
  expect(result).toEqual({ status: "already-present", name: "Existing" });
});

it("games sync queues once per call and twice at once", async () => {
  const first = await queueGamesSyncPg({
    target,
    confirm: confirmHost(target.host),
    log: () => {},
  });
  expect(first).toMatch(/^games-\d{13}$/);
  await queueGamesSyncPg({ target, confirm: confirmHost(target.host), log: () => {} });
  await Promise.all([
    queueGamesSyncPg({ target, confirm: confirmHost(target.host), log: () => {} }),
    queueGamesSyncPg({ target, confirm: confirmHost(target.host), log: () => {} }),
  ]);
  const rows = await pg.pool.query<{ kind: string }>("select kind from job_intent");
  expect(rows.rows.every((row) => row.kind === "game-sync")).toBe(true);
  expect(rows.rows.length).toBeGreaterThanOrEqual(1);
});

it("a login for another branch refuses before prompting or opening the database", async () => {
  const environments = readPgEnvironments();
  const wrong = {
    url: `postgres://postgres.not-the-preview-branch:do-not-print@${environments.preview.host}/mytuums?sslmode=require`,
    host: environments.preview.host,
    database: "mytuums",
    direct: true,
  };
  const forbidden = () => {
    throw new Error("unexpected prompt");
  };
  const storage = createDirectoryStorage(dir);
  const runs = [
    () =>
      runPruneNotificationsPg({
        target: wrong,
        environment: "preview",
        apply: true,
        confirm: forbidden,
        log: () => {},
      }),
    () =>
      queueGamesSyncPg({
        target: wrong,
        environment: "preview",
        confirm: forbidden,
        log: () => {},
      }),
    () =>
      runSeedGamesPg({
        target: wrong,
        environment: "preview",
        remote: false,
        storage,
        confirm: forbidden,
        log: () => {},
      }),
    () =>
      runReconcileMediaPg({
        target: wrong,
        environment: "preview",
        remote: false,
        storage,
        confirm: forbidden,
        log: () => {},
      }),
    () =>
      runAddGamePg({
        target: wrong,
        environment: "preview",
        remote: false,
        storage,
        igdbId: 1,
        clientId: "x",
        clientSecret: "y",
        transport: { fetch: () => Promise.reject(new Error("IGDB must not be reached")) },
        confirm: forbidden,
        log: () => {},
      }),
  ];
  for (const run of runs) await expect(run()).rejects.toThrow(/branch/u);
});
