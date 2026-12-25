import { applyPalette, GIFEncoder, quantize } from "gifenc";
import { decompressFrames, parseGIF } from "gifuct-js";
import { describe, expect, it } from "vitest";
import { processAnimatedGif } from "@/lib/gif-pipeline";

const GIF_WIDTH = 2;
const GIF_HEIGHT = 2;

function solidFrame(red: number, green: number, blue: number): Uint8ClampedArray {
  return new Uint8ClampedArray([
    red,
    green,
    blue,
    255,
    red,
    green,
    blue,
    255,
    red,
    green,
    blue,
    255,
    red,
    green,
    blue,
    255,
  ]);
}

function copyBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function sourceGif(repeat = 3): ArrayBuffer {
  const encoder = GIFEncoder();
  for (const [frame, delay] of [
    [solidFrame(255, 0, 0), 40],
    [solidFrame(0, 255, 0), 60],
  ] as const) {
    const palette = quantize(frame, 256, { format: "rgb565" });
    const index = applyPalette(frame, palette, "rgb565");
    encoder.writeFrame(index, GIF_WIDTH, GIF_HEIGHT, {
      palette,
      delay,
      repeat,
    });
  }
  encoder.finish();
  return copyBuffer(encoder.bytes());
}

function sourceGifWithOpaqueBackgroundDisposal(): ArrayBuffer {
  const encoder = GIFEncoder();
  const palette = [
    [0, 0, 255],
    [255, 0, 0],
    [0, 255, 0],
  ] as const;

  for (const [pixels, width, dispose] of [
    [Uint8Array.of(1, 1), 2, 1],
    [Uint8Array.of(1, 1), 2, 2],
    [Uint8Array.of(2), 1, 1],
  ] as const) {
    encoder.writeFrame(pixels, width, 1, { palette, delay: 10, repeat: -1, dispose });
  }
  encoder.finish();

  const bytes = encoder.bytes();
  // gifenc sizes the logical screen from the first frame. Widen it by one
  // background-only pixel so the first composited frame also exercises the
  // logical-screen background before any disposal runs.
  bytes[6] = 3;
  bytes[7] = 0;

  return copyBuffer(bytes);
}

function rgbaAt(frame: Uint8ClampedArray, x: number): number[] {
  const offset = x * 4;
  return Array.from(frame.slice(offset, offset + 4));
}

describe("processAnimatedGif", () => {
  it("decodes, preserves, and re-encodes the animation frames", () => {
    const result = processAnimatedGif(sourceGif(), {
      maxWidth: GIF_WIDTH,
      maxHeight: GIF_HEIGHT,
      maxBytes: 64 * 1024,
    });
    const parsed = parseGIF(copyBuffer(result.bytes));
    const frames = decompressFrames(parsed, true);
    const loopExtension = parsed.frames.find((frame) => "application" in frame);

    expect(result.frameCount).toBe(2);
    expect(frames).toHaveLength(2);
    expect(frames.map((frame) => [frame.dims.width, frame.dims.height, frame.delay])).toEqual([
      [GIF_WIDTH, GIF_HEIGHT, 40],
      [GIF_WIDTH, GIF_HEIGHT, 60],
    ]);
    expect(
      loopExtension && "application" in loopExtension
        ? {
            id: loopExtension.application.id,
            blocks: Array.from(loopExtension.application.blocks),
          }
        : null,
    ).toEqual({ id: "NETSCAPE2.0", blocks: [1, 3, 0] });
  });

  it("restores disposal-2 rectangles to the opaque logical-screen background", () => {
    const result = processAnimatedGif(sourceGifWithOpaqueBackgroundDisposal(), {
      maxWidth: 3,
      maxHeight: 1,
      maxBytes: 64 * 1024,
    });
    const frames = decompressFrames(parseGIF(copyBuffer(result.bytes)), true);

    expect(frames).toHaveLength(3);
    const background = rgbaAt(frames[0].patch, 2);
    expect(background[3]).toBe(255);
    expect(background[2]).toBeGreaterThan(200);
    expect(rgbaAt(frames[2].patch, 1)).toEqual(background);
    expect(rgbaAt(frames[2].patch, 2)).toEqual(background);
  });

  it("refuses a corrupt file as unreadable instead of failing unexpectedly", () => {
    const truncated = sourceGif().slice(0, 40);
    expect(() => processAnimatedGif(truncated, { maxWidth: 4, maxHeight: 4, maxBytes: 1 })).toThrow(
      expect.objectContaining({ name: "ImageError", problem: "decode" }),
    );
  });

  it.each([0, 1, 9, 30])(
    "refuses a tiny GIF with LZW code size %i as unreadable instead of crashing the worker",
    (codeSize) => {
      const bytes = Uint8Array.from([
        0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 2, 0, 2, 0, 0x80, 0, 0, 0, 0, 0, 255, 255, 255, 0x2c, 0,
        0, 0, 0, 2, 0, 2, 0, 0, 2, 2, 0x4c, 0x01, 0, 0x3b,
      ]);
      // The byte after the picture's 10-byte header.
      bytes[bytes.indexOf(0x2c) + 10] = codeSize;

      expect(() =>
        processAnimatedGif(bytes.buffer, { kind: "avatar", maxBytes: 64 * 1024 }),
      ).toThrow(expect.objectContaining({ name: "ImageError", problem: "decode" }));
    },
  );

  it("halves the picture until the animation fits, and keeps its frames, delays and loop", () => {
    const side = 64;
    const encoder = GIFEncoder();
    const palette = Array.from({ length: 256 }, (_, level) => [level, 255 - level, level ^ 0x55]);
    let seed = 1;
    for (const delay of [40, 60, 80]) {
      // Noise does not compress, so the weight follows the number of pixels.
      const noise = Uint8Array.from(
        { length: side * side },
        () => (seed = (seed * 16_807) % 2_147_483_647) & 0xff,
      );
      encoder.writeFrame(noise, side, side, { palette, delay, repeat: 3 });
    }
    encoder.finish();
    const source = copyBuffer(encoder.bytes());
    const sizeAt = (maxBytes: number) => {
      const { bytes } = processAnimatedGif(source, { kind: "avatar", maxBytes });
      const parsed = parseGIF(copyBuffer(bytes));
      expect(bytes.byteLength).toBeLessThanOrEqual(maxBytes);
      expect(decompressFrames(parsed, true).map(({ delay }) => delay)).toEqual([40, 60, 80]);
      expect(Buffer.from(bytes).includes("NETSCAPE2.0\x03\x01\x03\x00")).toBe(true);
      return parsed.lsd.width;
    };

    expect(sizeAt(1024 * 1024)).toBe(side);
    expect(sizeAt(8 * 1024)).toBe(side / 2);
  });

  it("decodes a frame only when its turn comes, so a heavy GIF is never all in memory", () => {
    // Its second frame has no colours at all, neither its own nor shared: decoding it fails.
    const encoder = GIFEncoder({ auto: false });
    encoder.writeFrame(Uint8Array.of(0, 1, 1, 0), GIF_WIDTH, GIF_HEIGHT, {
      palette: [
        [255, 0, 0],
        [0, 255, 0],
      ],
    });
    encoder.writeFrame(Uint8Array.of(0, 1, 1, 0), GIF_WIDTH, GIF_HEIGHT);
    encoder.finish();
    const screen = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61, GIF_WIDTH, 0, GIF_HEIGHT, 0, 0, 0, 0];
    const source = Uint8Array.of(...screen, ...encoder.bytes()).buffer;

    const process = (maxBytes: number) => () =>
      processAnimatedGif(source, { kind: "avatar", maxBytes });
    expect(process(64 * 1024)).toThrow(expect.objectContaining({ problem: "decode" }));
    // Too heavy after one frame: it stops there, and never meets the second.
    expect(process(1)).toThrow(expect.objectContaining({ problem: "size" }));
  });

  it("rejects a re-encoded result that exceeds the target byte cap", () => {
    expect(() =>
      processAnimatedGif(sourceGif(), {
        maxWidth: GIF_WIDTH,
        maxHeight: GIF_HEIGHT,
        maxBytes: 1,
      }),
    ).toThrowError("size");
  });

  it("crops a banner to its default window, frame for frame — never letterboxes", () => {
    // A square source in the banner slot: the largest 3:1 rectangle inside it
    // is the 2x1 band, and even a crop asking to zoom out past that (scale
    // 0.1, the shape that used to encode black bars — issue #273) clamps to
    // it. Each composited frame is drawn once, edge to edge.
    const result = processAnimatedGif(sourceGif(), {
      kind: "banner",
      crop: { x: 0.5, y: 0.5, scale: 0.1 },
      maxBytes: 64 * 1024,
    });
    const frames = decompressFrames(parseGIF(copyBuffer(result.bytes)), true);

    expect(result.frameCount).toBe(2);
    const frameColors = [
      [255, 0, 0],
      [0, 255, 0],
    ] as const;
    for (const [index, frame] of frames.entries()) {
      expect([frame.dims.width, frame.dims.height]).toEqual([2, 1]);
      const [r, g, b] = frameColors[index] ?? [0, 0, 0];
      expect(rgbaAt(frame.patch, 0)).toEqual([r, g, b, 255]);
      expect(rgbaAt(frame.patch, 1)).toEqual([r, g, b, 255]);
    }
  });
});
