import { crc32 } from "node:zlib";
import { describe, expect, it } from "vitest";
import { IMAGE_LIMITS, LARGE_BODY_MAX_BYTES, POST_ATTACHMENT_MAX_BYTES } from "./constants.js";
import {
  acceptImage,
  imageObjectKey,
  isSafeObjectKey,
  mediaPathFor,
  objectKeyFromMediaPath,
  sniffImageType,
} from "./image.js";
import { acceptPostImage } from "./post-image.js";

/**
 * A unit suite, not an integration one — none of this touches the database or
 * a bucket, which is the point of `image.ts` being pure: this file pulls only
 * from `./image.js`, `./post-image.js` and `./constants.js`.
 */

/**
 * Real leading bytes for each format, INCLUDING a parseable dimension header
 * (256x128 PNG, 400x300 JPEG, 512x256 WebP) — `acceptImage` reads dimensions
 * now, so a positive case needs them. Built byte-by-byte, not hand-padded,
 * so an offset shift fails loudly.
 */
const PNG = new Uint8Array([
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
const JPEG = new Uint8Array([
  0xff,
  0xd8,
  0xff,
  0xe0,
  0x00,
  0x10,
  0x4a,
  0x46,
  0x49,
  0x46,
  0x00,
  0x01,
  0x01,
  0x00,
  0x00,
  0x01,
  0x00,
  0x01,
  0x00,
  0x00,
  0xff,
  0xc0,
  0x00,
  0x11,
  0x08, // SOF0
  0x01,
  0x2c, // height: 300
  0x01,
  0x90, // width: 400
]);
// The "VP8 " payload opens with a 3-byte frame tag; the start code follows it.
// See the layout note in `./dimensions.ts`.
const WEBP = new Uint8Array([
  0x52,
  0x49,
  0x46,
  0x46,
  0x00,
  0x00,
  0x00,
  0x00,
  0x57,
  0x45,
  0x42,
  0x50,
  0x56,
  0x50,
  0x38,
  0x20,
  0x00,
  0x00,
  0x00,
  0x00, // "VP8 "
  0xb0,
  0x5f,
  0x00, // frame tag
  0x9d,
  0x01,
  0x2a, // start code
  0x00,
  0x02, // width: 512
  0x00,
  0x01, // height: 256
]);

// A GIF's 6-byte magic ("GIF89a") is what `sniffImageType` reads; the Logical
// Screen Descriptor after it (256x128, no Global Color Table) is what the
// dimension parser reads, so this one fixture serves both.
const GIF = new Uint8Array([
  0x47,
  0x49,
  0x46,
  0x38,
  0x39,
  0x61, // "GIF89a"
  0x00,
  0x01,
  0x80,
  0x00, // logical screen 256x128
  0x00,
  0x00,
  0x00, // packed (no GCT), bg, aspect
]);

/** Little-endian byte pair for a 16-bit value, the way GIF stores widths/heights/delays. */
function le16(value: number): [number, number] {
  return [value & 0xff, (value >>> 8) & 0xff];
}

/**
 * Builds a minimal well-formed GIF for the accept-layer tests: a 13-byte header
 * (no Global Color Table), then for each frame an optional Graphic Control
 * Extension (its delay), an Image Descriptor, and an empty image-data sub-block
 * sequence, then the 0x3B trailer. The server walks block structure only, so the
 * image-data sub-blocks carry no real compressed pixels.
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

/** A PNG header with caller-selected dimensions and a caller-selected payload size. */
function pngWithDimensions(width: number, height: number, size = 24): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set(PNG.slice(0, 8));
  bytes.set([(width >>> 24) & 0xff, (width >>> 16) & 0xff, (width >>> 8) & 0xff, width & 0xff], 16);
  bytes.set(
    [(height >>> 24) & 0xff, (height >>> 16) & 0xff, (height >>> 8) & 0xff, height & 0xff],
    20,
  );
  return bytes;
}

/** Genuine files for the post-attachment path, decoded from small fixtures. */
const POST_PNG = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEElEQVR4nGP4y8AARAwQCgAfrgP19hgqWQAAAABJRU5ErkJggg==",
    "base64",
  ),
);
const POST_JPEG = new Uint8Array(
  Buffer.from(
    "/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYwLjMxLjEwMgD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAABgEBAQAAAAAAAAAAAAAAAAAABgcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAACAAIDASIAAhEAAxEA/9oADAMBAAIRAxEAPwCLAFF/f//Z",
    "base64",
  ),
);
const POST_WEBP = new Uint8Array(
  Buffer.from(
    "UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoCAAIAAgA0JaACdLoB+AADsAD+8Oj3/yC5YXXI1/8gP+QH/ID/+PIAAAA=",
    "base64",
  ),
);
const POST_WEBP_LOSSLESS = new Uint8Array(
  Buffer.from("UklGRhwAAABXRUJQVlA4TA8AAAAvAUAAAAcQ9Y/+ByKi/wEA", "base64"),
);

function webpWithChunks(
  ...chunks: readonly (readonly [type: string, payload: readonly number[]])[]
): Uint8Array {
  const body = Buffer.concat(
    chunks.map(([type, payload]) => {
      const chunk = Buffer.alloc(8 + payload.length + (payload.length & 1));
      chunk.write(type, 0, "latin1");
      chunk.writeUInt32LE(payload.length, 4);
      chunk.set(payload, 8);
      return chunk;
    }),
  );
  const header = Buffer.from("RIFF....WEBP", "latin1");
  header.writeUInt32LE(4 + body.length, 4);
  return new Uint8Array(Buffer.concat([header, body]));
}

/** Adds a chunk with a valid CRC to the PNG fixture, straight after its IHDR. */
function postPngWithChunk(type: string, payload: readonly number[]): Uint8Array {
  const chunk = Buffer.alloc(12 + payload.length);
  chunk.writeUInt32BE(payload.length, 0);
  chunk.write(type, 4, "latin1");
  chunk.set(payload, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), 8 + payload.length);
  return new Uint8Array(Buffer.concat([POST_PNG.subarray(0, 33), chunk, POST_PNG.subarray(33)]));
}

/**
 * A real JPEG that declares `side` × `side` pixels, behind `prefix` and a comment. Whoever takes a
 * length after the first code of `prefix`, which has none, lands on the 16 × 16 frame header that
 * the comment holds.
 */
function jpegBehind(prefix: readonly number[], side: number): Uint8Array {
  const comment = Buffer.alloc(2 + 0xffff);
  comment.set([0xff, 0xfe, 0xff, 0xff]);
  const jpeg = Buffer.concat([
    POST_JPEG.subarray(0, 2),
    Buffer.from(prefix),
    comment,
    POST_JPEG.subarray(2),
  ]);
  const frame = jpeg.lastIndexOf(Buffer.of(0xff, 0xc0));
  jpeg.writeUInt16BE(side, frame + 5);
  jpeg.writeUInt16BE(side, frame + 7);
  jpeg.set([0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x10], 4 + jpeg.readUInt16BE(4));
  return new Uint8Array(jpeg);
}

/** Rewrites the dimensions of a real PNG fixture and keeps its IHDR CRC valid. */
function postPngWithDimensions(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(POST_PNG);
  bytes[16] = (width >>> 24) & 0xff;
  bytes[17] = (width >>> 16) & 0xff;
  bytes[18] = (width >>> 8) & 0xff;
  bytes[19] = width & 0xff;
  bytes[20] = (height >>> 24) & 0xff;
  bytes[21] = (height >>> 16) & 0xff;
  bytes[22] = (height >>> 8) & 0xff;
  bytes[23] = height & 0xff;

  let crc = 0xffffffff;
  for (let offset = 12; offset < 29; offset += 1) {
    crc ^= bytes[offset];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  crc = (crc ^ 0xffffffff) >>> 0;
  bytes[29] = (crc >>> 24) & 0xff;
  bytes[30] = (crc >>> 16) & 0xff;
  bytes[31] = (crc >>> 8) & 0xff;
  bytes[32] = crc & 0xff;
  return bytes;
}

describe("sniffImageType", () => {
  it("identifies the allowed formats and nothing else", () => {
    const utf8 = (s: string) => new TextEncoder().encode(s);
    const cases = [
      ["png", PNG, "image/png"],
      ["jpeg", JPEG, "image/jpeg"],
      ["webp", WEBP, "image/webp"],
      ["gif", GIF, "image/gif"],
      // A document that can carry script is not an image, however it is labelled.
      ["svg", utf8('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>'), null],
      ["html", utf8("<!doctype html><script>"), null],
      // A four-byte RIFF prefix is the start of a WebP but carries none of the
      // bytes that identify one; the length guard is what stops this reading
      // undefined and comparing it.
      ["truncated riff", new Uint8Array([0x52, 0x49, 0x46, 0x46]), null],
      ["empty", new Uint8Array([]), null],
    ] as const;

    expect(cases.map(([label, bytes]) => [label, sniffImageType(bytes)])).toEqual(
      cases.map(([label, , expected]) => [label, expected]),
    );
  });
});

describe("acceptImage", () => {
  it("accepts a well-formed image and reports the sniffed type", () => {
    expect(acceptImage(PNG, "image/png", "avatar", "display")).toEqual({
      ok: true,
      type: "image/png",
    });
  });

  it("rejects bytes whose content disagrees with the declared type", () => {
    // The whole point of sniffing: `image/png` is what the caller says, PNG is
    // not what the bytes are. Rejected rather than silently stored as JPEG.
    expect(acceptImage(JPEG, "image/png", "avatar", "display")).toMatchObject({
      ok: false,
      reason: "content",
    });
  });

  it("rejects an SVG payload even when it declares an allowed type", () => {
    const svg = new TextEncoder().encode("<svg onload=alert(1)>");
    expect(acceptImage(svg, "image/png", "avatar", "display")).toMatchObject({
      ok: false,
      reason: "content",
    });
  });

  it("rejects an empty body", () => {
    expect(acceptImage(new Uint8Array([]), "image/png", "avatar", "display")).toMatchObject({
      ok: false,
      reason: "size",
    });
  });

  it("rejects a signature-only header, whose dimensions cannot be read", () => {
    // The PNG magic with no IHDR after it: sniffs as PNG, but no parseable
    // dimensions — and an unsized image is one we will not serve.
    const truncated = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(acceptImage(truncated, "image/png", "avatar", "display")).toMatchObject({
      ok: false,
      reason: "content",
    });
  });

  it("enforces the per-slot display byte cap, which differs between avatar and banner", () => {
    const overAvatar = new Uint8Array(IMAGE_LIMITS.avatar.maxDisplayBytes + 1);
    // Keep the payload a parseable PNG so the banner assertion tests only its
    // larger byte cap, not whether a zero-dimension header is accepted.
    overAvatar.set(PNG);

    expect(acceptImage(overAvatar, "image/png", "avatar", "display")).toMatchObject({
      ok: false,
      reason: "size",
    });
    // The same payload is under the banner's larger cap, so it passes there —
    // the caps are per slot, not one global number.
    expect(acceptImage(overAvatar, "image/png", "banner", "display")).toMatchObject({ ok: true });
  });

  it("accepts the avatar's enlarged display bounds and byte budget", () => {
    // The full-size viewer renders the display object at near-viewport scale
    // (issue #229), so a 1.5 MB photographic PNG must fit under the raised
    // 2 MiB cap — this catches the client/server display-byte limit falling
    // behind the new resolution.
    const fullResolution = pngWithDimensions(1024, 1024, Math.floor(1.5 * 1024 * 1024));
    expect(acceptImage(fullResolution, "image/png", "avatar", "display")).toMatchObject({
      ok: true,
    });
    // The old 512px ceiling would have rejected this; the new one accepts it.
    expect(
      acceptImage(pngWithDimensions(1024, 1024), "image/png", "avatar", "display"),
    ).toMatchObject({ ok: true });

    expect(IMAGE_LIMITS.avatar).toMatchObject({
      maxDisplayBytes: 2 * 1024 * 1024,
      maxWidth: 1024,
      maxHeight: 1024,
    });
    expect(
      acceptImage(pngWithDimensions(1025, 1024), "image/png", "avatar", "display"),
    ).toMatchObject({
      ok: false,
      reason: "size",
    });
    expect(
      acceptImage(pngWithDimensions(1024, 1025), "image/png", "avatar", "display"),
    ).toMatchObject({
      ok: false,
      reason: "size",
    });
  });

  it("accepts the banner's enlarged display bounds and byte budget", () => {
    // A 3 MB 3840x1280 PNG is larger than the old 2 MB cap, so this catches
    // the client/server display-byte limit falling behind the new resolution.
    const fullResolution = pngWithDimensions(3840, 1280, 3 * 1024 * 1024);
    expect(acceptImage(fullResolution, "image/png", "banner", "display")).toMatchObject({
      ok: true,
    });

    expect(IMAGE_LIMITS.banner).toMatchObject({
      maxDisplayBytes: 8 * 1024 * 1024,
      maxWidth: 3840,
      maxHeight: 1280,
    });
    expect(
      acceptImage(pngWithDimensions(3841, 1280), "image/png", "banner", "display"),
    ).toMatchObject({
      ok: false,
      reason: "size",
    });
    expect(
      acceptImage(pngWithDimensions(3840, 1281), "image/png", "banner", "display"),
    ).toMatchObject({
      ok: false,
      reason: "size",
    });
  });

  it("rejects an original beyond the megapixel ceiling, even when its bytes are tiny", () => {
    // The byte cap does not bound pixels: a 20000x20000 flat-colour PNG is
    // ~200 KB and 400 MP. Build a PNG header declaring exactly that.
    const bomb = new Uint8Array([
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
      0x4e,
      0x20,
      0x00,
      0x00, // width: 20000
      0x4e,
      0x20,
      0x00,
      0x00, // height: 20000
    ]);
    expect(bomb.byteLength).toBeLessThan(IMAGE_LIMITS.avatar.maxOriginalBytes);

    expect(acceptImage(bomb, "image/png", "avatar", "original")).toMatchObject({
      ok: false,
      reason: "size",
    });
  });

  it("accepts a well-formed GIF within the animation limits", () => {
    const gif = buildGif({ width: 256, height: 128 }, [{ width: 256, height: 128 }]);
    expect(acceptImage(gif, "image/gif", "avatar", "display")).toEqual({
      ok: true,
      type: "image/gif",
    });
  });
});

// Wave 11A: such a file passed as 16 × 16, and Chromium decoded its real size. The two-byte codes
// are there twice, so that what is misread as their length ends inside the comment.
describe("a JPEG with a small fake size in a comment", () => {
  it.each([
    ["a fill byte", [0xff], "size"],
    ["TEM", [0xff, 0x01, 0xff, 0x01], "size"],
    ["a restart marker", [0xff, 0xd0, 0xff, 0xd0], "size"],
    ["stuffed scan data", [0xff, 0x00, 0xff, 0x00], "content"],
    ["a reserved marker", [0xff, 0x02, 0xff, 0x02], "content"],
    ["a second start of image", [0xff, 0xd8, 0xff, 0xd8], "content"],
  ] as const)("is refused by every upload check behind %s", (_name, prefix, reason) => {
    const bomb = jpegBehind(prefix, 20_000);

    for (const kind of ["avatar", "banner"] as const) {
      for (const variant of ["original", "display"] as const) {
        expect(acceptImage(bomb, "image/jpeg", kind, variant)).toEqual({ ok: false, reason });
      }
    }
    // Posts, messages and link previews, where a check of the structure comes first.
    expect(acceptPostImage(bomb, "image/jpeg").ok).toBe(false);
  });
});

describe("LARGE_BODY_MAX_BYTES", () => {
  it("clears the largest slot TOTAL — an upload carries both objects in one request", () => {
    // The bug this pins: the ceiling used to clear only the bigger *cap*, so a
    // max-size banner upload (8 MB original + 8 MB display) was refused by its
    // own limit. The request carries both objects, so the ceiling must clear
    // the slot's sum.
    for (const slot of Object.values(IMAGE_LIMITS)) {
      expect(LARGE_BODY_MAX_BYTES).toBeGreaterThan(slot.maxOriginalBytes + slot.maxDisplayBytes);
    }
  });
});

describe("object keys", () => {
  it("puts the owner id in the path and a fresh uuid in the filename", () => {
    const a = imageObjectKey("avatar", "user-1", "image/webp", "display");
    const b = imageObjectKey("avatar", "user-1", "image/webp", "display");

    expect(a).toMatch(
      /^avatars\/user-1\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.webp$/,
    );
    // Never derived from the upload's filename, so one upload cannot overwrite
    // another — including someone else's.
    expect(a).not.toBe(b);
  });

  it("maps each kind to its own prefix and each type to its extension", () => {
    expect(imageObjectKey("banner", "u", "image/jpeg", "display")).toMatch(/^banners\/u\/.*\.jpg$/);
    expect(imageObjectKey("avatar", "u", "image/png", "display")).toMatch(/^avatars\/u\/.*\.png$/);
  });

  it("pairs display and original on the caller-supplied id, differing only in the infix", () => {
    // The CALLER mints one uuid and passes it to both calls; the infix is
    // what tells the two apart. That pairing is what lets a future reaper
    // match them and a human read the bucket.
    const id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const display = imageObjectKey("avatar", "user-1", "image/webp", "display", id);
    const original = imageObjectKey("avatar", "user-1", "image/jpeg", "original", id);

    expect(display).toBe(`avatars/user-1/${id}.webp`);
    expect(original).toBe(`avatars/user-1/${id}.orig.jpg`);
  });

  it("round-trips a key through the stored /media path", () => {
    const key = imageObjectKey("avatar", "user-1", "image/webp", "display");
    expect(objectKeyFromMediaPath(mediaPathFor(key))).toBe(key);
  });

  it("reports null for a provider URL, which is not ours to delete", () => {
    expect(objectKeyFromMediaPath("https://lh3.googleusercontent.com/a/abc")).toBeNull();
    expect(objectKeyFromMediaPath(null)).toBeNull();
    expect(objectKeyFromMediaPath("")).toBeNull();
  });
});

describe("post attachment acceptance", () => {
  it("accepts structurally valid PNG, JPEG, and lossy or lossless WebP files", () => {
    const fixtures = [
      [POST_PNG, "image/png", 2, 2],
      [POST_JPEG, "image/jpeg", 2, 2],
      [POST_WEBP, "image/webp", 2, 2],
      [POST_WEBP_LOSSLESS, "image/webp", 2, 2],
    ] as const;

    for (const [bytes, type, width, height] of fixtures) {
      expect(acceptPostImage(bytes, type)).toEqual({ ok: true, type, width, height });
    }
  });

  it("rejects header-only and truncated files for every allowed raster type", () => {
    const cases = [
      [new Uint8Array(POST_PNG.slice(0, 8)), "image/png"],
      [POST_PNG.slice(0, -1), "image/png"],
      [new Uint8Array([0xff, 0xd8, 0xff]), "image/jpeg"],
      [POST_JPEG.slice(0, -2), "image/jpeg"],
      [POST_WEBP.slice(0, 12), "image/webp"],
      [POST_WEBP.slice(0, -1), "image/webp"],
    ] as const;

    for (const [bytes, type] of cases) {
      expect(acceptPostImage(bytes, type)).toEqual({ ok: false, reason: "content" });
    }
  });

  it("rejects WebP frame chunks that contain dimensions but no encoded pixels", () => {
    const losslessHeaderOnly = webpWithChunks(["VP8L", [0x2f, 0x00, 0x00, 0x00, 0x00]]);
    const lossyHeaderOnly = webpWithChunks([
      "VP8 ",
      [
        0xe0,
        0x00,
        0x00, // key frame whose first partition claims only the 7-byte frame header
        0x9d,
        0x01,
        0x2a,
        0x01,
        0x00,
        0x01,
        0x00,
      ],
    ]);

    expect(acceptPostImage(losslessHeaderOnly, "image/webp")).toEqual({
      ok: false,
      reason: "content",
    });
    expect(acceptPostImage(lossyHeaderOnly, "image/webp")).toEqual({
      ok: false,
      reason: "content",
    });
  });

  it("rejects a PNG with a corrupt chunk CRC", () => {
    const corrupt = new Uint8Array(POST_PNG);
    corrupt[32] ^= 0xff;
    expect(acceptPostImage(corrupt, "image/png")).toEqual({ ok: false, reason: "content" });
  });

  it("requires the declared type to match the bytes", () => {
    expect(acceptPostImage(PNG, "image/jpeg")).toEqual({ ok: false, reason: "content" });
    expect(acceptPostImage(new Uint8Array([1, 2, 3]), "image/png")).toEqual({
      ok: false,
      reason: "content",
    });
  });

  it("rejects dimensions over the post attachment bounds", () => {
    const oversized = postPngWithDimensions(0x1001, 2);

    expect(acceptPostImage(oversized, "image/png")).toEqual({ ok: false, reason: "size" });
  });

  it("takes a heavy photo with a second picture after it from the picker, never for storage", () => {
    const hdr = new Uint8Array([...POST_JPEG, ...POST_JPEG]);
    expect(acceptPostImage(hdr, "image/jpeg")).toEqual({ ok: false, reason: "content" });
    expect(acceptPostImage(hdr, "image/jpeg", { picked: true }).ok).toBe(true);
    const cut = POST_JPEG.slice(0, -2);
    expect(acceptPostImage(cut, "image/jpeg", { picked: true }).ok).toBe(false);

    const heavy = new Uint8Array(POST_ATTACHMENT_MAX_BYTES + 1);
    heavy.set(POST_JPEG);
    expect(acceptPostImage(heavy, "image/jpeg")).toEqual({ ok: false, reason: "size" });
    expect(acceptPostImage(heavy, "image/jpeg", { picked: true }).ok).toBe(true);
    // Nothing shrinks a GIF, so the picker holds it to the stored limit.
    expect(acceptPostImage(heavy, "image/gif", { picked: true })).toEqual({
      ok: false,
      reason: "size",
    });
  });

  it("accepts a well-formed GIF and reports the sniffed type and logical-screen size", () => {
    const gif = buildGif({ width: 2, height: 2 }, [{ width: 2, height: 2 }]);
    expect(acceptPostImage(gif, "image/gif")).toEqual({
      ok: true,
      type: "image/gif",
      width: 2,
      height: 2,
    });
  });

  it("rejects a GIF with too many frames as size", () => {
    const gif = buildGif(
      { width: 2, height: 2 },
      Array.from({ length: 501 }, () => ({ width: 2, height: 2 })),
    );
    expect(acceptPostImage(gif, "image/gif")).toEqual({ ok: false, reason: "size" });
  });
});

/**
 * A PNG or WebP header sizes one frame and says nothing of how many follow, so
 * a small animated file once passed every pixel limit and decoded to gigabytes.
 */
describe("animated PNG and WebP", () => {
  /** A 2x2 extended header; the flags byte is the only part that varies. */
  const vp8x = (flags: number) => ["VP8X", [flags, 0, 0, 0, 1, 0, 0, 1, 0, 0]] as const;
  const frame = ["VP8L", [...POST_WEBP_LOSSLESS.subarray(20, 35)]] as const;

  it.each([
    ["a PNG's acTL chunk", "image/png", postPngWithChunk("acTL", [0, 0, 0, 2, 0, 0, 0, 0])],
    ["a WebP's animation flag", "image/webp", webpWithChunks(vp8x(0x02), frame)],
    [
      "a WebP's ANIM chunk",
      "image/webp",
      webpWithChunks(vp8x(0), ["ANIM", [0, 0, 0, 0, 0, 0]], frame),
    ],
  ] as const)("is refused by %s, except as the owner's original", (_marker, type, bytes) => {
    const refused = { ok: false, reason: "content" };
    expect(acceptPostImage(bytes, type)).toEqual(refused);
    expect(acceptImage(bytes, type, "avatar", "display")).toEqual(refused);
    expect(acceptImage(bytes, type, "banner", "display")).toEqual(refused);
    expect(acceptImage(bytes, type, "avatar", "original")).toEqual({ ok: true, type });
  });

  it("leaves still files with extra chunks alone", () => {
    const cases = [
      ["image/png", postPngWithChunk("tEXt", [0x61, 0x00, 0x62])],
      // What Chrome's canvas writes: an extended header for the colour profile.
      ["image/webp", webpWithChunks(vp8x(0x20), ["ICCP", [0, 0, 0]], frame)],
    ] as const;

    for (const [type, bytes] of cases) {
      expect(acceptPostImage(bytes, type)).toEqual({ ok: true, type, width: 2, height: 2 });
      expect(acceptImage(bytes, type, "avatar", "display")).toEqual({ ok: true, type });
    }
  });
});

/**
 * This is the guard on the /media route, where the segment after the prefix
 * reaches the S3 client directly — so the table is the allowlist, read as one.
 */
describe("isSafeObjectKey", () => {
  const UUID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

  function expectKeys(cases: readonly (readonly [string, boolean])[]): void {
    expect(cases.map(([key]) => [key, isSafeObjectKey(key)])).toEqual(
      cases.map(([key, expected]) => [key, expected]),
    );
  }

  it("accepts the display and original shapes this app writes, under either prefix", () => {
    expectKeys([
      [`avatars/user-1/${UUID}.webp`, true],
      [`banners/user-1/${UUID}.jpg`, true],
      // The `.orig` infix is the original's key shape.
      [`avatars/user-1/${UUID}.orig.jpg`, true],
      [`banners/user-1/${UUID}.orig.webp`, true],
      [`posts/user-1/${UUID}/${UUID}.png`, true],
      [`avatars/user-1/${UUID}.gif`, true],
      [`posts/user-1/${UUID}/${UUID}.gif`, true],
      // A re-hosted game cover (issue #314): `games/<igdbId>-<imageId>.<ext>`,
      // both components IGDB's own, so the key is content-addressed.
      [`games/123-co1r7e.jpg`, true],
      [`games/1-co1q2r.webp`, true],
    ]);
  });

  it("accepts a game cover's derived variant (width digits are structural here)", () => {
    expectKeys([
      [`games/123-co1r7e.jpg.w320.webp`, true],
      [`games/123-co1r7e.jpg.w640.webp`, true],
      // Any `.w<N>.webp` parses structurally — which widths this app actually
      // mints is `parseMediaVariantKey`'s to say (pinned in media.int.test.ts).
      [`games/123-co1r7e.jpg.w1280.webp`, true],
    ]);
  });

  it("rejects traversal, foreign prefixes, bad extensions and malformed uuids", () => {
    expectKeys([
      ["avatars/../../etc/passwd", false],
      ["../secrets/key.webp", false],
      // Served without a session (`isPublicMediaKey`), so only this refuses a way out.
      [`games/../posts/u/${UUID}/${UUID}.webp`, false],
      [`link-cards/../posts/u/${UUID}/${UUID}.webp`, false],
      [`/avatars/u/${UUID}.webp`, false],
      [`backups/u/${UUID}.webp`, false],
      [`avatars/u/${UUID}.svg`, false],
      [`avatars/u/${UUID}.html`, false],
      [`posts/u/${UUID}.svg`, false],
      [`posts/u/${UUID}/not-a-uuid.webp`, false],
      // The old `[a-f0-9-]{36}` also matched 36 hyphens; the shape must be the
      // grouped uuid `randomUUID()` actually produces.
      ["avatars/u/------------------------------------.webp", false],
      ["avatars/u/aaaaaaaaaaaabbbbccccdddd.orig.png", false],
    ]);
  });
});
