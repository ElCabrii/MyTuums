import { closeDb, db } from "./testing/runtime.js";

import { mediaIntent, user } from "@my-tuums/db/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanupMediaIntents } from "./media-intents.js";
import { replaceProfileMedia, removeProfileMedia } from "./profile-media.js";
import {
  createTestUser,
  testStorage,
  testStorageObjects,
  truncateAll,
  type TestUser,
} from "./testing/harness.js";

beforeAll(async () => {
  await truncateAll();
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

/**
 * The lifecycle is tested through the same seam production callers cross —
 * a real database and the harness's in-memory bucket. Assertions
 * are about observable state: the `user` row and what the bucket holds.
 * No private helper is called, and no drizzle internals are parsed.
 *
 * Durable upload intents protect partial writes; cleanup/rollback and
 * expiry contracts live in media-intents.int.test.ts.
 */

const PNG_BYTES = new Uint8Array([1, 2, 3, 4]);

function replaceInput(kind: "avatar" | "banner") {
  return {
    kind,
    displayBytes: PNG_BYTES,
    displayType: "image/png" as const,
    originalBytes: PNG_BYTES,
    originalType: "image/png" as const,
  };
}

async function storedImage(person: TestUser): Promise<{
  image: string | null;
  bannerImage: string | null;
  imageOriginal: string | null;
  bannerImageOriginal: string | null;
}> {
  const [row] = await person.context.db
    .select({
      image: user.image,
      bannerImage: user.bannerImage,
      imageOriginal: user.imageOriginal,
      bannerImageOriginal: user.bannerImageOriginal,
    })
    .from(user)
    .where(eq(user.id, person.id))
    .limit(1);
  return row ?? { image: null, bannerImage: null, imageOriginal: null, bannerImageOriginal: null };
}

/** Seats the row with a stored pair whose keys `isSafeObjectKey` accepts. */
async function seedStoredPair(
  person: TestUser,
  kind: "avatar" | "banner",
): Promise<{ display: string; original: string }> {
  const display = `/media/${kind}s/${person.id}/11111111-1111-4111-8111-111111111111.webp`;
  const original = `/media/${kind}s/${person.id}/11111111-1111-4111-8111-111111111111.orig.jpg`;
  await person.context.db
    .update(user)
    .set(
      kind === "avatar"
        ? { image: display, imageOriginal: original }
        : { bannerImage: display, bannerImageOriginal: original },
    )
    .where(eq(user.id, person.id));
  await testStorage.put(display.replace("/media/", ""), PNG_BYTES, "image/webp");
  await testStorage.put(original.replace("/media/", ""), PNG_BYTES, "image/jpeg");
  return { display, original };
}

describe("replaceProfileMedia", () => {
  it("stores both objects and points the slot's columns at them, then returns the pair", async () => {
    const alice = await createTestUser();

    const result = await replaceProfileMedia(alice.context.db, testStorage, alice.id, {
      ...replaceInput("avatar"),
      displayBytes: PNG_BYTES,
    });

    expect(result.url).toMatch(/^\/media\/avatars\/[^/]+\/[a-f0-9-]{36}\.png$/);
    expect(result.originalUrl).toBe(result.url.replace(/\.png$/, ".orig.png"));

    const stored = await storedImage(alice);
    expect(stored.image).toBe(result.url);
    expect(stored.imageOriginal).toBe(result.originalUrl);
    expect(stored.bannerImage).toBeNull();
    expect(testStorageObjects.has(result.url.replace("/media/", ""))).toBe(true);
    expect(testStorageObjects.has(result.originalUrl.replace("/media/", ""))).toBe(true);
  });

  it("writes to the banner slot and leaves the avatar alone", async () => {
    const alice = await createTestUser();
    await replaceProfileMedia(alice.context.db, testStorage, alice.id, replaceInput("avatar"));

    const banner = await replaceProfileMedia(alice.context.db, testStorage, alice.id, {
      ...replaceInput("banner"),
    });

    expect(banner.url).toMatch(/^\/media\/banners\//);
    const stored = await storedImage(alice);
    expect(stored.bannerImage).toBe(banner.url);
    expect(stored.image).toMatch(/^\/media\/avatars\//);
  });

  it("deletes the superseded pair after the swap, and never the new one", async () => {
    const alice = await createTestUser();
    const old = await seedStoredPair(alice, "avatar");

    const result = await replaceProfileMedia(alice.context.db, testStorage, alice.id, {
      ...replaceInput("avatar"),
    });

    expect(testStorageObjects.has(old.display.replace("/media/", ""))).toBe(false);
    expect(testStorageObjects.has(old.original.replace("/media/", ""))).toBe(false);
    expect(testStorageObjects.has(result.url.replace("/media/", ""))).toBe(true);
    expect(testStorageObjects.has(result.originalUrl.replace("/media/", ""))).toBe(true);
  });

  it("cleans up a write that lands after the other one failed, and leaves the profile untouched", async () => {
    const alice = await createTestUser();
    const old = await seedStoredPair(alice, "avatar");
    const realPut = testStorage.put.bind(testStorage);
    let land = () => Promise.resolve();
    const put = vi.spyOn(testStorage, "put").mockImplementation((key, bytes, type) => {
      if (!key.includes(".orig.")) return Promise.reject(new Error("bucket down"));
      land = () => realPut(key, bytes, type);
      return new Promise(() => {});
    });

    await expect(
      replaceProfileMedia(alice.context.db, testStorage, alice.id, {
        ...replaceInput("avatar"),
      }),
    ).rejects.toThrow("bucket down");

    put.mockRestore();
    const stored = await storedImage(alice);
    expect(stored.image).toBe(old.display);
    expect(stored.imageOriginal).toBe(old.original);
    expect(testStorageObjects.has(old.display.replace("/media/", ""))).toBe(true);
    const storedCount = () =>
      [...testStorageObjects.keys()].filter((key) => key.startsWith(`avatars/${alice.id}/`)).length;
    await land();
    expect(storedCount()).toBe(3);
    // The intent recorded both paths before either write, so cleanup reaches the late one.
    const scope = `profile:${alice.id}`;
    await db
      .update(mediaIntent)
      .set({ readyAt: new Date(0) })
      .where(eq(mediaIntent.scope, scope));
    expect(await cleanupMediaIntents(db, testStorage, scope)).toEqual({ completed: 1, failed: 0 });
    expect(storedCount()).toBe(2);
  });

  it("retains the partial upload for recovery when the original write fails — the row never moved", async () => {
    const alice = await createTestUser();
    const old = await seedStoredPair(alice, "avatar");
    const realPut = testStorage.put.bind(testStorage);
    const put = vi.spyOn(testStorage, "put").mockImplementation((key, bytes, type) => {
      if (key.includes(".orig.")) return Promise.reject(new Error("original write failed"));
      return realPut(key, bytes, type);
    });

    await expect(
      replaceProfileMedia(alice.context.db, testStorage, alice.id, {
        ...replaceInput("avatar"),
      }),
    ).rejects.toThrow("original write failed");

    put.mockRestore();
    const stored = await storedImage(alice);
    expect(stored.image).toBe(old.display);
    expect(stored.imageOriginal).toBe(old.original);
    // Only the display object of the new pair was written before the failure
    // — protected by its upload intent, never a column value.
    const newKeys = [...testStorageObjects.keys()].filter(
      (key) =>
        key !== old.display.replace("/media/", "") && key !== old.original.replace("/media/", ""),
    );
    expect(newKeys.length).toBe(1);
    expect(newKeys[0]).toMatch(/^avatars\/[^/]+\/[a-f0-9-]{36}\.png$/);

    // The half-written pair is owned by a live intent, so a later cleaner reaps
    // it instead of leaking the object.
    const intents = await db
      .select()
      .from(mediaIntent)
      .where(eq(mediaIntent.scope, `profile:${alice.id}`));
    expect(intents).toHaveLength(1);
    expect(intents[0]?.paths).toHaveLength(2);
  });

  it("does not delete a provider's absolute avatar URL — it is not ours", async () => {
    const alice = await createTestUser();
    await alice.context.db
      .update(user)
      .set({ image: "https://lh3.googleusercontent.com/a/abc", imageOriginal: null })
      .where(eq(user.id, alice.id));
    const remove = vi.spyOn(testStorage, "remove");
    let result: Awaited<ReturnType<typeof replaceProfileMedia>>;
    try {
      result = await replaceProfileMedia(alice.context.db, testStorage, alice.id, {
        ...replaceInput("avatar"),
      });
      // No object was ever deleted for the provider URL.
      expect(remove).not.toHaveBeenCalled();
    } finally {
      remove.mockRestore();
    }
    expect(testStorageObjects.has(result.url.replace("/media/", ""))).toBe(true);
    const fresh = [...testStorageObjects.keys()].filter((key) =>
      key.startsWith(`avatars/${alice.id}/`),
    );
    expect(fresh.length).toBe(2);
  });
});

describe("removeProfileMedia", () => {
  it("clears the slot and deletes both objects behind it", async () => {
    const alice = await createTestUser();
    const old = await seedStoredPair(alice, "avatar");

    const result = await removeProfileMedia(alice.context.db, testStorage, alice.id, "avatar");

    expect(result).toEqual({ kind: "avatar", url: null });
    const stored = await storedImage(alice);
    expect(stored.image).toBeNull();
    expect(stored.imageOriginal).toBeNull();
    expect(testStorageObjects.has(old.display.replace("/media/", ""))).toBe(false);
    expect(testStorageObjects.has(old.original.replace("/media/", ""))).toBe(false);
  });

  it("is a no-op on a slot that was never set", async () => {
    const alice = await createTestUser();
    const remove = vi.spyOn(testStorage, "remove");

    try {
      const result = await removeProfileMedia(alice.context.db, testStorage, alice.id, "banner");

      expect(result).toEqual({ kind: "banner", url: null });
      expect(testStorageObjects.size).toBe(0);
      expect(remove).not.toHaveBeenCalled();
    } finally {
      remove.mockRestore();
    }
  });

  it("clears a provider URL's columns but never tries to delete the remote object", async () => {
    const alice = await createTestUser();
    await alice.context.db
      .update(user)
      .set({ image: "https://lh3.googleusercontent.com/a/abc", imageOriginal: null })
      .where(eq(user.id, alice.id));
    const remove = vi.spyOn(testStorage, "remove");

    try {
      await removeProfileMedia(alice.context.db, testStorage, alice.id, "avatar");

      const stored = await storedImage(alice);
      expect(stored.image).toBeNull();
      expect(testStorageObjects.size).toBe(0);
      expect(remove).not.toHaveBeenCalled();
    } finally {
      remove.mockRestore();
    }
  });
});

describe("cleanup failures and guarantees", () => {
  it("reports success when deleting the superseded pair fails — the profile is already correct", async () => {
    const alice = await createTestUser();
    const old = await seedStoredPair(alice, "avatar");
    const remove = vi.spyOn(testStorage, "remove").mockRejectedValue(new Error("remove failed"));

    const result = await replaceProfileMedia(alice.context.db, testStorage, alice.id, {
      ...replaceInput("avatar"),
    });

    remove.mockRestore();
    // The replace still succeeds, the row is on the new pair, and the stale
    // objects remain for the reconciliation module to reap.
    expect(result.url).toMatch(/^\/media\/avatars\//);
    expect((await storedImage(alice)).image).toBe(result.url);
    expect(testStorageObjects.has(old.display.replace("/media/", ""))).toBe(true);
    expect(testStorageObjects.has(result.url.replace("/media/", ""))).toBe(true);
  });

  it("never deletes the newly committed pair, even when cleanup is retried by a second request", async () => {
    const alice = await createTestUser();

    const first = await replaceProfileMedia(alice.context.db, testStorage, alice.id, {
      ...replaceInput("avatar"),
    });
    const second = await replaceProfileMedia(alice.context.db, testStorage, alice.id, {
      ...replaceInput("avatar"),
    });

    // The first request's pair was superseded and removed by the second; the
    // second request's pair is current and must not have been touched.
    expect(testStorageObjects.has(first.url.replace("/media/", ""))).toBe(false);
    expect(testStorageObjects.has(first.originalUrl.replace("/media/", ""))).toBe(false);
    expect(testStorageObjects.has(second.url.replace("/media/", ""))).toBe(true);
    expect(testStorageObjects.has(second.originalUrl.replace("/media/", ""))).toBe(true);
    const stored = await storedImage(alice);
    expect(stored.image).toBe(second.url);
    expect(stored.imageOriginal).toBe(second.originalUrl);
  });
});

describe("publication transaction guards", () => {
  it("refuses to publish through an expired upload claim, leaving the row untouched", async () => {
    const alice = await createTestUser();
    const old = await seedStoredPair(alice, "avatar");
    // Expire every profile intent as it is recorded: the publication
    // transaction must find nothing live to claim.
    await db.execute(sql`create or replace function expire_profile_intent() returns trigger
      language plpgsql as $$ begin new.ready_at := clock_timestamp() - interval '1 minute'; return new; end $$`);
    await db.execute(sql`create trigger expire_profile_intent before insert on media_intent
      for each row execute function expire_profile_intent()`);
    try {
      await expect(
        replaceProfileMedia(alice.context.db, testStorage, alice.id, replaceInput("avatar")),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    } finally {
      await db.execute(sql`drop trigger expire_profile_intent on media_intent`);
      await db.execute(sql`drop function expire_profile_intent()`);
    }

    const stored = await storedImage(alice);
    expect(stored.image).toBe(old.display);
    expect(stored.imageOriginal).toBe(old.original);
  });

  it("keeps the upload record when the account disappears before the row write", async () => {
    const alice = await createTestUser();
    // The account is deleted after the bytes are stored and before the
    // publication transaction: the claim must roll back with the failed
    // update, or two files stay in storage with no record left to reap them.
    let puts = 0;
    const deletingStorage: typeof testStorage = {
      ...testStorage,
      put(key, bytes, contentType) {
        return testStorage.put(key, bytes, contentType).then(async () => {
          puts += 1;
          if (puts === 2) await db.delete(user).where(eq(user.id, alice.id));
        });
      },
    };

    await expect(
      replaceProfileMedia(alice.context.db, deletingStorage, alice.id, replaceInput("avatar")),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const intents = await db
      .select()
      .from(mediaIntent)
      .where(eq(mediaIntent.scope, `profile:${alice.id}`));
    expect(intents).toHaveLength(1);
    expect(intents[0].paths).toHaveLength(2);
  });
});
