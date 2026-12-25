import { GIFEncoder } from "gifenc";
import { describe, expect, it } from "vitest";
import { POST_ATTACHMENT_MAX_BYTES } from "@my-tuums/api/constants";
import { acceptPostImage } from "@my-tuums/api/post-image";
import { gifWithoutMetadata } from "@/lib/gif-metadata";

const text = (value: string) => Buffer.from(value, "latin1");
/** One sub-block, led by its length. */
const block = (value: string) => Buffer.concat([Buffer.of(value.length), text(value)]);
const END = Buffer.of(0);

const COMMENT = Buffer.concat([
  Buffer.of(0x21, 0xfe),
  block("taken by Alex"),
  block("at home"),
  END,
]);
const PLAIN_TEXT = Buffer.concat([
  Buffer.of(0x21, 0x01),
  block("x".repeat(12)),
  block("hello"),
  END,
]);
// XMP is raw text, not sub-blocks. The 257 bytes after it bring any reader to its end.
const XMP = Buffer.concat([
  Buffer.of(0x21, 0xff),
  block("XMP DataXMP"),
  text("<x:xmpmeta><exif:GPSLatitude>48,51.5N</exif:GPSLatitude></x:xmpmeta>"),
  Buffer.of(1),
  Buffer.from(Array.from({ length: 256 }, (_, index) => 255 - index)),
  END,
]);

const loopExtension = (name: string, ...more: Buffer[]) =>
  Buffer.concat([Buffer.of(0x21, 0xff), block(name), block("\x01\x03\x00"), ...more, END]);

/** Three frames with their own colours, delays and disposal, that loop three times. */
function animation(): Buffer {
  const encoder = GIFEncoder();
  for (const [level, delay, dispose] of [
    [40, 40, 1],
    [120, 60, 2],
    [200, 250, 3],
  ] as const) {
    encoder.writeFrame(Uint8Array.of(0, 1, 1, 0), 2, 2, {
      palette: [
        [level, 0, 0],
        [0, level, 0],
      ],
      delay,
      dispose,
      repeat: 3,
    });
  }
  encoder.finish();
  return Buffer.from(encoder.bytes());
}

function copyOf(source: Buffer): Buffer {
  const bytes = Uint8Array.from(source);
  expect(acceptPostImage(bytes, "image/gif").ok).toBe(true);
  const heap = process.memoryUsage().heapUsed;
  const copy = gifWithoutMetadata(bytes);
  // One buffer, off the heap, however many blocks the file has.
  expect(process.memoryUsage().heapUsed - heap).toBeLessThan(64 * 1024 * 1024);
  return Buffer.from(copy);
}

describe("gifWithoutMetadata", () => {
  it("drops comments, text and XMP, and keeps every other byte: frames, delays and loop (#207)", () => {
    const clean = animation();
    const timing = Buffer.of(0x21, 0xf9, 4);
    const first = clean.indexOf(timing);
    const second = clean.indexOf(timing, first + 1);
    const tagged = Buffer.concat([
      clean.subarray(0, first),
      COMMENT,
      // Between a frame's timing and its picture, where the timing must still reach it.
      clean.subarray(first, first + 8),
      XMP,
      clean.subarray(first + 8, second),
      PLAIN_TEXT,
      clean.subarray(second, -1),
      COMMENT,
      clean.subarray(-1),
    ]);

    expect(tagged.includes("GPSLatitude")).toBe(true);
    expect(copyOf(tagged).equals(clean)).toBe(true);
    expect(copyOf(clean).equals(clean)).toBe(true);
  });

  it("keeps the loop count of either loop extension, and nothing hidden behind it", () => {
    const netscape = loopExtension("NETSCAPE2.0");
    const clean = animation();
    const withLoop = (extension: Buffer) => {
      const at = clean.indexOf(netscape);
      return Buffer.concat([
        clean.subarray(0, at),
        extension,
        clean.subarray(at + netscape.length),
      ]);
    };
    expect(clean.includes(netscape)).toBe(true);

    const animexts = withLoop(loopExtension("ANIMEXTS1.0"));
    expect(copyOf(animexts).equals(animexts)).toBe(true);
    expect(copyOf(withLoop(loopExtension("NETSCAPE2.0", block("by Alex")))).equals(clean)).toBe(
      true,
    );
    // No loop count: the animation plays once, and still does.
    expect(copyOf(withLoop(END.subarray(1))).equals(withLoop(END.subarray(1)))).toBe(true);
  });

  // Wave 11A: the copy was a list of parts, 1.3 million of them for the first file.
  it.each([
    ["timings", Buffer.of(0x21, 0xf9, 4, 0, 0, 0, 0, 0), true],
    ["application data", Buffer.of(0x21, 0xff, 0), false],
  ])("copies a 5 MB file of tiny blocks without filling the memory: %s", (_, tiny, kept) => {
    const clean = animation();
    const at = clean.indexOf(Buffer.of(0x21, 0xf9, 4));
    const count = Math.floor((POST_ATTACHMENT_MAX_BYTES - clean.length) / tiny.length);
    const source = Buffer.concat([
      clean.subarray(0, at),
      Buffer.alloc(count * tiny.length, tiny),
      clean.subarray(at),
    ]);

    expect(copyOf(source).equals(kept ? source : clean)).toBe(true);
  });
});
