import { closeDb } from "./testing/runtime.js";

import { user } from "@my-tuums/db/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MAX_IMAGE_MEGAPIXELS } from "./constants.js";
import {
  createTestUser,
  testStorage,
  testStorageObjects,
  truncateAll,
  type TestUser,
} from "./testing/harness.js";
import { restRequest } from "./testing/rest.js";
import type { ApiServices } from "./context.js";
import {
  profileImageRemoveResultSchema,
  profileImageResultSchema,
  restErrorSchema,
} from "./rest/contract.js";

beforeAll(async () => {
  await truncateAll();
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

/**
 * A real PNG header — signature AND a 256x128 IHDR — followed by padding.
 * `acceptImage` reads dimensions now, so a positive fixture needs a parseable
 * header, not just a magic number.
 */
const PNG_BODY = new Uint8Array([
  0x89,
  0x50,
  0x4e,
  0x47,
  0x0d,
  0x0a,
  0x1a,
  0x0a,
  0x00,
  0x00,
  0x00,
  0x0d,
  0x49,
  0x48,
  0x44,
  0x52,
  0x00,
  0x00,
  0x01,
  0x00, // width: 256
  0x00,
  0x00,
  0x00,
  0x80, // height: 128
]);

/** A PNG header declaring arbitrary dimensions, for the bound tests. */
function pngWithDimensions(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(PNG_BODY);
  bytes[16] = (width >>> 24) & 0xff;
  bytes[17] = (width >>> 16) & 0xff;
  bytes[18] = (width >>> 8) & 0xff;
  bytes[19] = width & 0xff;
  bytes[20] = (height >>> 24) & 0xff;
  bytes[21] = (height >>> 16) & 0xff;
  bytes[22] = (height >>> 8) & 0xff;
  bytes[23] = height & 0xff;
  return bytes;
}

/** A file whose bytes really are a PNG, which is what the server sniffs for. */
function pngFile(name = "avatar.png"): File {
  const bytes = new Uint8Array(PNG_BODY.length + 64);
  bytes.set(PNG_BODY);
  return new File([bytes], name, { type: "image/png" });
}

/** Little-endian byte pair for a 16-bit value, the way GIF stores widths/heights/delays. */
function le16(value: number): [number, number] {
  return [value & 0xff, (value >>> 8) & 0xff];
}

/**
 * Builds a minimal well-formed GIF: a 13-byte header (no Global Color Table),
 * then for each frame an optional Graphic Control Extension (its delay), an
 * Image Descriptor, and an empty image-data sub-block sequence, then the 0x3B
 * trailer. The server walks block structure only, so the image-data sub-blocks
 * carry no real compressed pixels.
 */
function buildGif(
  logicalScreen: { width: number; height: number },
  frames: ReadonlyArray<{ width: number; height: number; delayCs?: number }>,
): Uint8Array {
  const bytes: number[] = [
    0x47,
    0x49,
    0x46,
    0x38,
    0x39,
    0x61,
    ...le16(logicalScreen.width),
    ...le16(logicalScreen.height),
    0x00,
    0x00,
    0x00,
  ];
  for (const frame of frames) {
    if (frame.delayCs !== undefined) {
      bytes.push(0x21, 0xf9, 0x04, 0x00, ...le16(frame.delayCs), 0x00, 0x00);
    }
    bytes.push(0x2c, ...le16(0), ...le16(0), ...le16(frame.width), ...le16(frame.height), 0x00);
    bytes.push(0x02, 0x00);
  }
  bytes.push(0x3b);
  return new Uint8Array(bytes);
}

/** A file whose bytes really are a GIF, which is what the server sniffs for. */
function gifFile(
  logicalScreen: { width: number; height: number },
  frames: ReadonlyArray<{ width: number; height: number; delayCs?: number }>,
  name = "avatar.gif",
): File {
  return new File([buildGif(logicalScreen, frames)], name, { type: "image/gif" });
}

/** The multipart body `PUT /api/v1/me/images/{kind}` takes. */
function imageForm(overrides: Partial<{ original: File; display: File }> = {}): FormData {
  const form = new FormData();
  form.set("original", overrides.original ?? pngFile("original.png"));
  form.set("display", overrides.display ?? pngFile());
  return form;
}

function upload(
  kind: "avatar" | "banner",
  person: TestUser,
  overrides: Partial<{ original: File; display: File }> = {},
  services: Partial<ApiServices> = {},
): Promise<Response> {
  return restRequest(
    `/api/v1/me/images/${kind}`,
    { method: "PUT", body: imageForm(overrides) },
    person,
    services,
  );
}

async function uploaded(response: Response) {
  expect(response.status).toBe(200);
  return profileImageResultSchema.parse(await response.json());
}

async function refusal(response: Response) {
  const body = restErrorSchema.parse(await response.json());
  return { status: response.status, ...body.error };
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

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve: (() => void) | undefined;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return {
    promise,
    resolve: () => {
      if (!resolve) throw new Error("Deferred promise was not initialized");
      resolve();
    },
  };
}

describe("PUT /api/v1/me/images/{kind}", () => {
  it("stores both objects and points both columns at their /media paths", async () => {
    const alice = await createTestUser();

    const result = await uploaded(await upload("avatar", alice));

    expect(result.url).toMatch(/^\/media\/avatars\/[^/]+\/[a-f0-9-]{36}\.png$/);
    // The original shares the display object's uuid, differing only in the
    // `.orig` infix — the pairing a future editor and reaper rely on.
    expect(result.originalUrl).toBe(result.url.replace(/\.png$/, ".orig.png"));

    const stored = await storedImage(alice);
    expect(stored.image).toBe(result.url);
    expect(stored.imageOriginal).toBe(result.originalUrl);

    // The bytes actually reached storage, under the keys the row now names.
    expect(testStorageObjects.get(result.url.replace("/media/", ""))?.contentType).toBe(
      "image/png",
    );
    expect(testStorageObjects.get(result.originalUrl.replace("/media/", ""))?.contentType).toBe(
      "image/png",
    );
  });

  it("writes the banner to its own columns, leaving the avatar alone", async () => {
    const alice = await createTestUser();
    await upload("avatar", alice);
    const banner = await uploaded(await upload("banner", alice));

    const stored = await storedImage(alice);
    expect(stored.bannerImage).toBe(banner.url);
    expect(stored.bannerImageOriginal).toBe(banner.originalUrl);
    expect(stored.image).toMatch(/^\/media\/avatars\//);
    expect(banner.url).toMatch(/^\/media\/banners\//);
  });

  it("deletes the objects it replaced, so uploads do not accumulate forever", async () => {
    const alice = await createTestUser();
    const first = await uploaded(await upload("avatar", alice));
    const second = await uploaded(await upload("avatar", alice));

    for (const key of [first.url, first.originalUrl ?? ""].map((p) => p.replace("/media/", ""))) {
      expect(testStorageObjects.has(key)).toBe(false);
    }
    expect(testStorageObjects.has(second.url.replace("/media/", ""))).toBe(true);
    expect(testStorageObjects.has(second.originalUrl.replace("/media/", ""))).toBe(true);
  });

  it("keys the objects by the SESSION's user, not by anything the caller supplies", async () => {
    // The keys embed an owner id, but the session is what decides whose row is
    // written — a filename or a path in the upload can't redirect it.
    const alice = await createTestUser();
    const result = await uploaded(
      await upload("avatar", alice, { display: pngFile("../../bob/evil.png") }),
    );

    expect(result.url).toBe(`/media/avatars/${alice.id}/${result.url.split("/").pop()}`);
  });

  it("rejects a payload whose bytes are not the type it claims", async () => {
    const alice = await createTestUser();
    const svg = new File([new TextEncoder().encode("<svg onload=alert(1)>")], "x.png", {
      type: "image/png",
    });

    const rejection = await refusal(await upload("avatar", alice, { display: svg }));
    expect(rejection.status).toBe(400);
    expect(rejection.code).toBe("BAD_REQUEST");
    expect(rejection.message).toMatch(/doesn't look like an image/);

    expect(testStorageObjects.size).toBe(0);
    const stored = await storedImage(alice);
    expect(stored.image).toBeNull();
    expect(stored.imageOriginal).toBeNull();
  });

  it("rejects a type outside the allowlist, SVG included", async () => {
    const alice = await createTestUser();
    const svg = new File([new TextEncoder().encode("<svg/>")], "x.svg", {
      type: "image/svg+xml",
    });

    const rejection = await refusal(await upload("avatar", alice, { display: svg }));
    expect(rejection.status).toBe(400);
    expect(rejection.message).toMatch(/format isn't supported/);
  });

  // The three size-class rules — the per-slot byte cap, the display pixel
  // bounds and the megapixel ceiling — all live in `acceptImage` and are
  // covered there, including the discriminating cases this layer cannot see
  // (avatar's cap rejecting what banner's accepts; the same bytes passing as an
  // original but not as a display). What the route adds is only that a
  // `size` verdict becomes `/too large/` and writes nothing, and it has exactly
  // two call sites — so one display case and one original case is the whole of
  // it. A third would re-assert the same `IMAGE_REJECTIONS.size` lookup at the
  // cost of another Postgres round trip.
  it("rejects a display object beyond the slot's pixel bounds", async () => {
    // The display object is what lands in every feed; a hostile client naming
    // a 1200px-wide image "the avatar's display object" must be refused.
    const alice = await createTestUser();
    const wide = new File([pngWithDimensions(1200, 300)], "wide.png", {
      type: "image/png",
    });

    const rejection = await refusal(await upload("avatar", alice, { display: wide }));
    expect(rejection.status).toBe(400);
    expect(rejection.message).toMatch(/too large/);
  });

  it("rejects an original beyond the megapixel ceiling, even with tiny bytes", async () => {
    // ~400 MP in 24 bytes: the byte cap never sees it; the megapixel rule does.
    const alice = await createTestUser();
    const bomb = new File([pngWithDimensions(20_000, 20_000)], "bomb.png", {
      type: "image/png",
    });
    expect(MAX_IMAGE_MEGAPIXELS * 1_000_000).toBeLessThan(20_000 * 20_000);

    const rejection = await refusal(await upload("avatar", alice, { original: bomb }));
    expect(rejection.status).toBe(400);
    expect(rejection.message).toMatch(/too large/);
    expect(testStorageObjects.size).toBe(0);
  });

  it("stores a GIF under the gif extension with image/gif content type", async () => {
    const alice = await createTestUser();
    const gif = gifFile({ width: 256, height: 128 }, [{ width: 256, height: 128, delayCs: 20 }]);

    const result = await uploaded(await upload("avatar", alice, { original: gif, display: gif }));

    expect(result.url).toMatch(/^\/media\/avatars\/[^/]+\/[a-f0-9-]{36}\.gif$/);
    // The original shares the display object's uuid, differing only in the
    // `.orig` infix — the same pairing as the canvas-encoded types.
    expect(result.originalUrl).toBe(result.url.replace(/\.gif$/, ".orig.gif"));
    expect(testStorageObjects.get(result.url.replace("/media/", ""))?.contentType).toBe(
      "image/gif",
    );
    expect(testStorageObjects.get(result.originalUrl.replace("/media/", ""))?.contentType).toBe(
      "image/gif",
    );
  });

  it("rejects a GIF with too many frames as too large", async () => {
    const alice = await createTestUser();
    // 501 two-pixel frames: the byte cap and the logical screen never see it —
    // the frame-count limit is what the accept layer enforces, as `size`.
    const gif = gifFile(
      { width: 2, height: 2 },
      Array.from({ length: 501 }, () => ({ width: 2, height: 2 })),
    );

    const rejection = await refusal(await upload("avatar", alice, { display: gif }));
    expect(rejection.status).toBe(400);
    expect(rejection.message).toMatch(/too large/);
    expect(testStorageObjects.size).toBe(0);
  });

  it("refuses an anonymous caller", async () => {
    const response = await restRequest("/api/v1/me/images/avatar", {
      method: "PUT",
      body: imageForm(),
    });
    const rejection = await refusal(response);
    expect(rejection.status).toBe(401);
    expect(rejection.code).toBe("UNAUTHORIZED");
  });

  it("reports NOT_IMPLEMENTED, not a 500, when no bucket is configured", async () => {
    const alice = await createTestUser();
    // The supported "no S3_* group" configuration — see context.ts.
    const rejection = await refusal(await upload("avatar", alice, {}, { storage: null }));
    expect(rejection.status).toBe(501);
    expect(rejection.code).toBe("NOT_IMPLEMENTED");
    expect(rejection.message).toMatch(/aren't configured/);
  });
});

describe("DELETE /api/v1/me/images/{kind}", () => {
  it("clears both columns and deletes both objects", async () => {
    const alice = await createTestUser();
    const uploadedImage = await uploaded(await upload("avatar", alice));

    const response = await restRequest("/api/v1/me/images/avatar", { method: "DELETE" }, alice);
    expect(response.status).toBe(200);
    const result = profileImageRemoveResultSchema.parse(await response.json());

    expect(result.url).toBeNull();
    const stored = await storedImage(alice);
    expect(stored.image).toBeNull();
    expect(stored.imageOriginal).toBeNull();
    expect(testStorageObjects.has(uploadedImage.url.replace("/media/", ""))).toBe(false);
    expect(testStorageObjects.has(uploadedImage.originalUrl.replace("/media/", ""))).toBe(false);
  });

  it("is a no-op on a slot that was never set", async () => {
    const alice = await createTestUser();
    const response = await restRequest("/api/v1/me/images/banner", { method: "DELETE" }, alice);
    expect(response.status).toBe(200);
    expect(profileImageRemoveResultSchema.parse(await response.json())).toEqual({
      kind: "banner",
      url: null,
    });
  });

  it("leaves an OAuth provider's avatar URL alone in storage, since it is not ours", async () => {
    const alice = await createTestUser();
    await alice.context.db
      .update(user)
      .set({ image: "https://lh3.googleusercontent.com/a/abc" })
      .where(eq(user.id, alice.id));

    // Clearing the column is right; trying to DELETE that key from our bucket
    // would not be. `objectKeyFromMediaPath` returning null is what prevents it.
    await restRequest("/api/v1/me/images/avatar", { method: "DELETE" }, alice);

    const stored = await storedImage(alice);
    expect(stored.image).toBeNull();
    expect(stored.imageOriginal).toBeNull();
    expect(testStorageObjects.size).toBe(0);
  });
});

describe("the injected storage fake", () => {
  it("is what these tests write to — no real bucket is ever reached", () => {
    // Guards the property the whole file depends on: `Context.storage` is
    // injectable precisely so integration tests stay offline and free.
    expect(testStorage).toBeDefined();
    expect(testStorageObjects.size).toBe(0);
  });
});

describe("atomic profile publication", () => {
  it("discards the pair superseded at commit when another upload finishes first", async () => {
    const alice = await createTestUser();
    const stale = await uploaded(await upload("avatar", alice));
    const paused = deferred();
    const release = deferred();
    const put = testStorage.put.bind(testStorage);
    let held = false;
    const intercept = vi.spyOn(testStorage, "put").mockImplementation(async (key, bytes, type) => {
      await put(key, bytes, type);
      if (!held && key.includes(".orig.")) {
        held = true;
        paused.resolve();
        await release.promise;
      }
    });
    const pending = upload("avatar", alice);
    await paused.promise;
    let intermediate: Awaited<ReturnType<typeof uploaded>>;
    try {
      intermediate = await uploaded(await upload("avatar", alice));
    } finally {
      release.resolve();
      intercept.mockRestore();
    }
    const final = await uploaded(await pending);
    const stored = await storedImage(alice);
    expect(stored.image).toBe(final.url);
    expect(stored.imageOriginal).toBe(final.originalUrl);
    for (const path of [stale.url, stale.originalUrl, intermediate.url, intermediate.originalUrl]) {
      expect(testStorageObjects.has(path.replace("/media/", ""))).toBe(false);
    }
    expect(testStorageObjects.has(final.url.replace("/media/", ""))).toBe(true);
    expect(testStorageObjects.has(final.originalUrl.replace("/media/", ""))).toBe(true);
  });

  it("serializes two racing replacements: the loser's cleanup deletes only the superseded pair", async () => {
    const alice = await createTestUser();

    // Each batch records cleanup from the row it actually supersedes.
    const [first, second] = await Promise.all(
      [upload("avatar", alice), upload("avatar", alice)].map(async (response) =>
        uploaded(await response),
      ),
    );

    const stored = await storedImage(alice);
    const winner = stored.image === first.url ? first : second;
    const loser = winner === first ? second : first;

    // The row points at exactly one of the two pairs, and that pair is the
    // only one left in the bucket.
    expect(stored.image).toBe(winner.url);
    expect(stored.imageOriginal).toBe(winner.originalUrl);
    expect(testStorageObjects.has(winner.url.replace("/media/", ""))).toBe(true);
    expect(testStorageObjects.has(winner.originalUrl.replace("/media/", ""))).toBe(true);
    expect(testStorageObjects.has(loser.url.replace("/media/", ""))).toBe(false);
    expect(testStorageObjects.has(loser.originalUrl.replace("/media/", ""))).toBe(false);
  });
});
