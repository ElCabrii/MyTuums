import { describe, expect, it } from "vitest";
import {
  MEDIA_RECONCILE_MIN_REFUSED,
  reconcileMedia,
  type MediaReferenceRow,
} from "./reconcile-media.js";

/** A realistic key: `isSafeObjectKey` requires the slug and grouped-uuid shape. */
const LIVE_KEY = "avatars/alicemedia/11111111-1111-4111-8111-111111111111.webp";
const ORPHAN_KEY = "avatars/bobmedia/22222222-2222-4222-8222-222222222222.webp";
const FRESH_KEY = "avatars/carolmedia/33333333-3333-4333-8333-333333333333.webp";
const POST_LIVE_KEY =
  "posts/alice/44444444-4444-4444-8444-444444444444/55555555-5555-4555-8555-555555555555.webp";
const POST_ORPHAN_KEY =
  "posts/bob/66666666-6666-4666-8666-666666666666/77777777-7777-4777-8777-777777777777.png";
const CARD_LIVE_KEY = "link-cards/88888888-8888-4888-8888-888888888888.webp";
const CARD_ORPHAN_KEY = "link-cards/99999999-9999-4999-8999-999999999999.jpg";

/**
 * A bucket that exists only in memory, plus the destructive-storage surface
 * the reconcile script uses, with every deletion recorded.
 */
function fakeBucket(initial: string[]) {
  const bucket = new Set(initial);
  const deleted: string[] = [];
  return {
    bucket,
    deleted,
    storage: {
      listByPrefix: (prefix: string) =>
        Promise.resolve([...bucket].filter((key) => key.startsWith(prefix))),
      removeMany: (keys: string[]) => {
        deleted.push(...keys);
        for (const key of keys) bucket.delete(key);
        return Promise.resolve(keys.length);
      },
    },
  };
}

const liveRow: MediaReferenceRow = {
  mediaPath: `/media/${LIVE_KEY}`,
};

describe("reconcileMedia", () => {
  it("deletes only the keys no user row references", async () => {
    const { bucket, deleted, storage } = fakeBucket([LIVE_KEY, ORPHAN_KEY]);

    const result = await reconcileMedia({
      storage,
      readReferences: () => Promise.resolve([liveRow]),
    });

    expect(deleted).toEqual([ORPHAN_KEY]);
    expect(bucket.has(LIVE_KEY)).toBe(true);
    expect(bucket.has(ORPHAN_KEY)).toBe(false);
    // 1 base avatar + its 2 derivable variant keys — the pairing rule keeps
    // a variant exactly as long as its base.
    expect(result).toEqual({ rows: 1, referenced: 3, listed: 2, deleted: 1 });
  });

  it("keeps an object uploaded between the listing and the row read (issue #52)", async () => {
    const { bucket, deleted, storage } = fakeBucket([LIVE_KEY, ORPHAN_KEY]);

    // The concurrent upload commits exactly when the script lists the
    // bucket: the fresh avatar lands in the bucket AND the row that points
    // at it lands in the user table. With the fixed order (list, then read)
    // the row read sees the committed row, so the fresh object is
    // referenced and survives. With the buggy order (read, then list) the
    // read's snapshot predates the upload, so the fresh object is in the
    // listing, missing from `referenced` — a perfect orphan, deleted while
    // the row still points at it.
    const rows = [liveRow];
    const freshRow: MediaReferenceRow = { ...liveRow, mediaPath: `/media/${FRESH_KEY}` };
    let uploaded = false;
    const storageWithConcurrentUpload = {
      ...storage,
      listByPrefix: (prefix: string) => {
        if (!uploaded) {
          uploaded = true;
          bucket.add(FRESH_KEY);
          rows.push(freshRow);
        }
        return Promise.resolve([...bucket].filter((key) => key.startsWith(prefix)));
      },
    };

    await reconcileMedia({
      storage: storageWithConcurrentUpload,
      readReferences: () => Promise.resolve([...rows]),
    });

    expect(deleted).toEqual([ORPHAN_KEY]);
    expect(bucket.has(FRESH_KEY)).toBe(true);
    expect(bucket.has(LIVE_KEY)).toBe(true);
  });

  it("keeps referenced post attachments and reaps failed/account-deleted objects", async () => {
    const { bucket, deleted, storage } = fakeBucket([POST_LIVE_KEY, POST_ORPHAN_KEY]);
    const attachments: MediaReferenceRow[] = [{ mediaPath: `/media/${POST_LIVE_KEY}` }];

    const result = await reconcileMedia({
      storage,
      readReferences: () => Promise.resolve(attachments),
    });

    expect(deleted).toEqual([POST_ORPHAN_KEY]);
    expect(bucket.has(POST_LIVE_KEY)).toBe(true);
    expect(bucket.has(POST_ORPHAN_KEY)).toBe(false);
    // 1 base attachment + its 2 derivable variant keys.
    expect(result).toEqual({ rows: 1, referenced: 3, listed: 2, deleted: 1 });
  });

  it("reaps a variant whose base is gone but keeps one whose base survives", async () => {
    // 0.4.0 on-demand variants: nothing in a row points at a variant key, so
    // the pairing rule in `addReferenced` is the only thing standing between
    // a live variant and the orphan sweep.
    const orphanedVariant = `${POST_LIVE_KEY}.w640.webp`;
    const liveBaseWithVariant =
      "posts/alice/aaaaaaaa-0a0a-4a0a-8a0a-aaaaaaaaaaaa/bbbbbbbb-0b0b-4b0b-8b0b-bbbbbbbbbbbb.webp";
    const liveVariant = `${liveBaseWithVariant}.w1280.webp`;
    const { bucket, deleted, storage } = fakeBucket([
      orphanedVariant,
      liveBaseWithVariant,
      liveVariant,
    ]);

    await reconcileMedia({
      storage,
      readReferences: () =>
        Promise.resolve<MediaReferenceRow[]>([{ mediaPath: `/media/${liveBaseWithVariant}` }]),
    });

    expect(deleted).toEqual([orphanedVariant]);
    expect(bucket.has(liveVariant)).toBe(true);
  });

  it("reaps post objects after a hard account cascade removes their rows", async () => {
    const { bucket, deleted, storage } = fakeBucket([POST_ORPHAN_KEY]);

    await reconcileMedia({
      storage,
      readReferences: () => Promise.resolve([]),
    });

    expect(deleted).toEqual([POST_ORPHAN_KEY]);
    expect(bucket.has(POST_ORPHAN_KEY)).toBe(false);
  });

  it("reaps a link preview image no link_card row references, and keeps a live one (issue #260)", async () => {
    const { bucket, deleted, storage } = fakeBucket([CARD_LIVE_KEY, CARD_ORPHAN_KEY]);
    // A negative cache entry carries no image at all; a positive one's path
    // is the only reference to its object.
    const cards: MediaReferenceRow[] = [
      { mediaPath: `/media/${CARD_LIVE_KEY}` },
      { mediaPath: null },
    ];

    await reconcileMedia({
      storage,
      readReferences: () => Promise.resolve(cards),
    });

    expect(deleted).toEqual([CARD_ORPHAN_KEY]);
    expect(bucket.has(CARD_LIVE_KEY)).toBe(true);
    expect(bucket.has(CARD_ORPHAN_KEY)).toBe(false);
  });

  describe("a reference list that looks empty or far behind", () => {
    // Valid avatar keys, as many as a restored-from-old-backup bucket would hold.
    const keys = (count: number) =>
      Array.from(
        { length: count },
        (_, index) =>
          `avatars/user${index}/${String(index).padStart(8, "0")}-1111-4111-8111-111111111111.webp`,
      );

    it("deletes nothing and refuses when most listed objects would go", async () => {
      const { deleted, storage } = fakeBucket(keys(MEDIA_RECONCILE_MIN_REFUSED + 10));

      await expect(
        reconcileMedia({ storage, readReferences: () => Promise.resolve([]) }),
      ).rejects.toMatchObject({
        name: "MediaReconcileRefusedError",
        listed: MEDIA_RECONCILE_MIN_REFUSED + 10,
        orphaned: MEDIA_RECONCILE_MIN_REFUSED + 10,
      });
      expect(deleted).toEqual([]);
    });

    it("still deletes a few orphans from a large, mostly referenced bucket", async () => {
      const all = keys(MEDIA_RECONCILE_MIN_REFUSED * 3);
      const { deleted, storage } = fakeBucket(all);

      const result = await reconcileMedia({
        storage,
        readReferences: () =>
          Promise.resolve(all.slice(3).map((key) => ({ mediaPath: `/media/${key}` }))),
      });

      expect(deleted).toEqual(all.slice(0, 3));
      expect(result.deleted).toBe(3);
    });

    it("deletes anyway when an operator who has checked forces it", async () => {
      const { deleted, storage } = fakeBucket(keys(MEDIA_RECONCILE_MIN_REFUSED + 10));

      const result = await reconcileMedia({
        storage,
        readReferences: () => Promise.resolve([]),
        force: true,
      });

      expect(result.deleted).toBe(MEDIA_RECONCILE_MIN_REFUSED + 10);
      expect(deleted).toHaveLength(MEDIA_RECONCILE_MIN_REFUSED + 10);
    });

    it("does not refuse a small bucket, such as local development's", async () => {
      const { deleted, storage } = fakeBucket(keys(MEDIA_RECONCILE_MIN_REFUSED - 1));

      await reconcileMedia({ storage, readReferences: () => Promise.resolve([]) });

      expect(deleted).toHaveLength(MEDIA_RECONCILE_MIN_REFUSED - 1);
    });
  });
});
