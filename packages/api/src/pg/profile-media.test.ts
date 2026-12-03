import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import * as pg from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import type { ObjectStorage } from "../object-storage.js";
import { replaceProfileMedia, removeProfileMedia } from "./profile-media.js";

/**
 * The Postgres port of every case in `../profile-media.int.test.ts`: one
 * upload is two objects behind two immutable paths, the publication
 * transaction claims its intent first, and cleanup runs after the commit.
 */

const PNG_BYTES = new Uint8Array([1, 2, 3, 4]);

let pgDb: PgTestDatabase;
let db: PgDatabase;
let objects: Map<string, { contentType: string; bytes: Uint8Array }>;
let removed: string[];
let putFailure: ((key: string) => Error | null) | null;
let removeFailure: Error | null;

const storage: ObjectStorage = {
  put(key, bytes, contentType) {
    const failure = putFailure?.(key) ?? null;
    if (failure) return Promise.reject(failure);
    objects.set(key, { contentType, bytes });
    return Promise.resolve();
  },
  remove(key) {
    if (removeFailure) return Promise.reject(removeFailure);
    removed.push(key);
    objects.delete(key);
    return Promise.resolve();
  },
  head(key) {
    return Promise.resolve(objects.get(key) ?? null);
  },
  get(key) {
    return Promise.resolve(objects.get(key) ?? null);
  },
};

function replaceInput(kind: "avatar" | "banner") {
  return {
    kind,
    displayBytes: PNG_BYTES,
    displayType: "image/png" as const,
    originalBytes: PNG_BYTES,
    originalType: "image/png" as const,
  };
}

async function seedUser(): Promise<string> {
  const id = randomUUID();
  await db.insert(pg.user).values({
    id,
    name: "Profile Fixture",
    email: `profile+${id}@example.test`,
    emailVerified: true,
    username: `p${id.replaceAll("-", "").slice(0, 10)}`,
    role: "user",
  });
  return id;
}

async function storedImage(userId: string) {
  const [row] = await db
    .select({
      image: pg.user.image,
      bannerImage: pg.user.bannerImage,
      imageOriginal: pg.user.imageOriginal,
      bannerImageOriginal: pg.user.bannerImageOriginal,
    })
    .from(pg.user)
    .where(eq(pg.user.id, userId))
    .limit(1);
  return row;
}

/** Seats the row with a stored pair whose keys the cleanup recognises. */
async function seedStoredPair(
  userId: string,
  kind: "avatar" | "banner",
): Promise<{ display: string; original: string }> {
  const display = `/media/${kind}s/${userId}/11111111-1111-4111-8111-111111111111.webp`;
  const original = `/media/${kind}s/${userId}/11111111-1111-4111-8111-111111111111.orig.jpg`;
  await db
    .update(pg.user)
    .set(
      kind === "avatar"
        ? { image: display, imageOriginal: original }
        : { bannerImage: display, bannerImageOriginal: original },
    )
    .where(eq(pg.user.id, userId));
  objects.set(display.replace("/media/", ""), { contentType: "image/webp", bytes: PNG_BYTES });
  objects.set(original.replace("/media/", ""), { contentType: "image/jpeg", bytes: PNG_BYTES });
  return { display, original };
}

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  db = createPgDatabase(pgDb.pool);
});
afterAll(async () => {
  await pgDb.drop();
});
beforeEach(async () => {
  objects = new Map();
  removed = [];
  putFailure = null;
  removeFailure = null;
  await pgDb.pool.query('delete from "user"');
  await pgDb.pool.query("delete from media_intent");
});

describe("replaceProfileMedia", () => {
  it("stores both objects and points the slot's columns at them, then returns the pair", async () => {
    const userId = await seedUser();

    const result = await replaceProfileMedia(db, storage, userId, replaceInput("avatar"));

    expect(result.url).toMatch(/^\/media\/avatars\/[^/]+\/[a-f0-9-]{36}\.png$/);
    expect(result.originalUrl).toBe(result.url.replace(/\.png$/, ".orig.png"));

    const stored = await storedImage(userId);
    expect(stored.image).toBe(result.url);
    expect(stored.imageOriginal).toBe(result.originalUrl);
    expect(stored.bannerImage).toBeNull();
    expect(objects.has(result.url.replace("/media/", ""))).toBe(true);
    expect(objects.has(result.originalUrl.replace("/media/", ""))).toBe(true);
  });

  it("writes to the banner slot and leaves the avatar alone", async () => {
    const userId = await seedUser();
    await replaceProfileMedia(db, storage, userId, replaceInput("avatar"));

    const banner = await replaceProfileMedia(db, storage, userId, replaceInput("banner"));

    expect(banner.url).toMatch(/^\/media\/banners\//);
    const stored = await storedImage(userId);
    expect(stored.bannerImage).toBe(banner.url);
    expect(stored.image).toMatch(/^\/media\/avatars\//);
  });

  it("deletes the superseded pair after the swap, and never the new one", async () => {
    const userId = await seedUser();
    const old = await seedStoredPair(userId, "avatar");

    const result = await replaceProfileMedia(db, storage, userId, replaceInput("avatar"));

    expect(removed).toContain(old.display.replace("/media/", ""));
    expect(removed).toContain(old.original.replace("/media/", ""));
    expect(removed).not.toContain(result.url.replace("/media/", ""));
    expect(objects.has(result.url.replace("/media/", ""))).toBe(true);
    expect(objects.has(result.originalUrl.replace("/media/", ""))).toBe(true);
  });

  it("leaves the profile untouched when the first object write fails", async () => {
    const userId = await seedUser();
    const old = await seedStoredPair(userId, "avatar");
    putFailure = () => new Error("bucket down");

    await expect(replaceProfileMedia(db, storage, userId, replaceInput("avatar"))).rejects.toThrow(
      "bucket down",
    );

    putFailure = null;
    const stored = await storedImage(userId);
    expect(stored.image).toBe(old.display);
    expect(stored.imageOriginal).toBe(old.original);
    expect(objects.has(old.display.replace("/media/", ""))).toBe(true);
    expect([...objects.keys()].filter((key) => key.startsWith(`avatars/${userId}/`))).toHaveLength(
      2,
    );
  });

  it("retains the partial upload for recovery when the original write fails — the row never moved", async () => {
    const userId = await seedUser();
    const old = await seedStoredPair(userId, "avatar");
    putFailure = (key) => (key.includes(".orig.") ? new Error("original write failed") : null);

    await expect(replaceProfileMedia(db, storage, userId, replaceInput("avatar"))).rejects.toThrow(
      "original write failed",
    );

    const stored = await storedImage(userId);
    expect(stored.image).toBe(old.display);
    expect(stored.imageOriginal).toBe(old.original);
    const newKeys = [...objects.keys()].filter(
      (key) =>
        key !== old.display.replace("/media/", "") && key !== old.original.replace("/media/", ""),
    );
    expect(newKeys).toHaveLength(1);
    expect(newKeys[0]).toMatch(/^avatars\/[^/]+\/[a-f0-9-]{36}\.png$/);

    // The half-written pair is owned by a live intent, so a later cleaner reaps
    // it instead of leaking the object.
    const intents = await db.select().from(pg.mediaIntent);
    expect(intents).toHaveLength(1);
    expect(intents[0]?.paths).toHaveLength(2);
  });

  it("does not delete a provider's absolute avatar URL — it is not ours", async () => {
    const userId = await seedUser();
    await db
      .update(pg.user)
      .set({ image: "https://lh3.googleusercontent.com/a/abc", imageOriginal: null })
      .where(eq(pg.user.id, userId));

    const result = await replaceProfileMedia(db, storage, userId, replaceInput("avatar"));

    expect(objects.has(result.url.replace("/media/", ""))).toBe(true);
    expect(removed).toEqual([]);
    expect([...objects.keys()].filter((key) => key.startsWith(`avatars/${userId}/`))).toHaveLength(
      2,
    );
  });

  it("refuses to publish through an expired upload claim, leaving the row untouched", async () => {
    const userId = await seedUser();
    const old = await seedStoredPair(userId, "avatar");
    // Expire every profile intent as it is recorded: the publication
    // transaction must find nothing live to claim.
    await pgDb.pool.query(`create or replace function expire_profile_intent() returns trigger
      language plpgsql as $$ begin new.ready_at := clock_timestamp() - interval '1 minute'; return new; end $$`);
    await pgDb.pool.query(`create trigger expire_profile_intent before insert on media_intent
      for each row execute function expire_profile_intent()`);
    try {
      await expect(
        replaceProfileMedia(db, storage, userId, replaceInput("avatar")),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    } finally {
      await pgDb.pool.query("drop trigger expire_profile_intent on media_intent");
      await pgDb.pool.query("drop function expire_profile_intent()");
    }

    const stored = await storedImage(userId);
    expect(stored.image).toBe(old.display);
    expect(stored.imageOriginal).toBe(old.original);
  });

  it("keeps the upload record when the account disappears before the row write", async () => {
    const userId = await seedUser();
    // The account is deleted after the bytes are stored and before the
    // publication transaction: the claim must roll back with the failed
    // update, or two files stay in storage with no record left to reap them.
    let puts = 0;
    const deletingStorage: ObjectStorage = {
      put(key, bytes, contentType) {
        return storage.put(key, bytes, contentType).then(async () => {
          puts += 1;
          if (puts === 2) await db.delete(pg.user).where(eq(pg.user.id, userId));
        });
      },
      remove: (key) => storage.remove(key),
      head: (key) => storage.head(key),
      get: (key) => storage.get(key),
    };

    await expect(
      replaceProfileMedia(db, deletingStorage, userId, replaceInput("avatar")),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const intents = await db.select().from(pg.mediaIntent);
    expect(intents).toHaveLength(1);
    expect(intents[0].paths).toHaveLength(2);
  });
});

describe("removeProfileMedia", () => {
  it("clears the slot and deletes both objects behind it", async () => {
    const userId = await seedUser();
    const old = await seedStoredPair(userId, "avatar");

    const result = await removeProfileMedia(db, storage, userId, "avatar");

    expect(result).toEqual({ kind: "avatar", url: null });
    const stored = await storedImage(userId);
    expect(stored.image).toBeNull();
    expect(stored.imageOriginal).toBeNull();
    expect(removed).toContain(old.display.replace("/media/", ""));
    expect(removed).toContain(old.original.replace("/media/", ""));
  });

  it("is a no-op on a slot that was never set", async () => {
    const userId = await seedUser();

    const result = await removeProfileMedia(db, storage, userId, "banner");

    expect(result).toEqual({ kind: "banner", url: null });
    expect(objects.size).toBe(0);
    expect(removed).toEqual([]);
  });

  it("clears a provider URL's columns but never tries to delete the remote object", async () => {
    const userId = await seedUser();
    await db
      .update(pg.user)
      .set({ image: "https://lh3.googleusercontent.com/a/abc", imageOriginal: null })
      .where(eq(pg.user.id, userId));

    await removeProfileMedia(db, storage, userId, "avatar");

    const stored = await storedImage(userId);
    expect(stored.image).toBeNull();
    expect(objects.size).toBe(0);
    expect(removed).toEqual([]);
  });
});

describe("cleanup failures and guarantees", () => {
  it("reports success when deleting the superseded pair fails — the profile is already correct", async () => {
    const userId = await seedUser();
    const old = await seedStoredPair(userId, "avatar");
    removeFailure = new Error("remove failed");

    const result = await replaceProfileMedia(db, storage, userId, replaceInput("avatar"));

    removeFailure = null;
    expect(result.url).toMatch(/^\/media\/avatars\//);
    expect((await storedImage(userId)).image).toBe(result.url);
    expect(objects.has(old.display.replace("/media/", ""))).toBe(true);
    expect(objects.has(result.url.replace("/media/", ""))).toBe(true);
  });

  it("never deletes the newly committed pair, even when cleanup is retried by a second request", async () => {
    const userId = await seedUser();

    const first = await replaceProfileMedia(db, storage, userId, replaceInput("avatar"));
    const second = await replaceProfileMedia(db, storage, userId, replaceInput("avatar"));

    expect(objects.has(first.url.replace("/media/", ""))).toBe(false);
    expect(objects.has(first.originalUrl.replace("/media/", ""))).toBe(false);
    expect(objects.has(second.url.replace("/media/", ""))).toBe(true);
    expect(objects.has(second.originalUrl.replace("/media/", ""))).toBe(true);
    const stored = await storedImage(userId);
    expect(stored.image).toBe(second.url);
    expect(stored.imageOriginal).toBe(second.originalUrl);
  });
});
