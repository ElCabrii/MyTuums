import { crc32 } from "node:zlib";
import { beforeEach, describe, expect, it } from "vitest";
import { installTestPostAttachment, stageImages } from "@/lib/media";

/**
 * The staging loop shared by the post and message composers. The component
 * suites pin the messages and the total-bytes budget; what only shows up here
 * is how the two refusals combine across one batch.
 */

const VALID_PNG_BYTES = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  ),
  (character) => character.charCodeAt(0),
);

const limits = { maxBytes: 1_000, maxCount: 2, maxTotalBytes: 10_000 };

const validPng = (name: string) => new File([VALID_PNG_BYTES], name, { type: "image/png" });
const notAnImage = new File([new Uint8Array(32)], "fake.png", { type: "image/png" });

/** The same PNG with another size in its header, which is all the check reads of it. */
function pngOfSize(width: number, height: number): File {
  const bytes = VALID_PNG_BYTES.slice();
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  view.setUint32(29, crc32(bytes.subarray(12, 29)));
  return new File([bytes], `${width}x${height}`, { type: "image/png" });
}

beforeEach(() => {
  installTestPostAttachment((file: File) => Promise.resolve(file));
});

describe("stageImages", () => {
  it("stages the valid files around an invalid one and reports it", async () => {
    const { next, error } = await stageImages([validPng("a"), notAnImage, validPng("b")], [], {
      ...limits,
      maxCount: 4,
    });

    expect(next.map(({ file }) => file.name)).toEqual(["a", "b"]);
    expect(error).toBe("invalid");
  });

  it("stops at the count limit, keeps what is staged, and the limit overrides an earlier invalid", async () => {
    const staged = [{ id: "kept", file: validPng("kept") }];

    const { next, error } = await stageImages(
      [notAnImage, validPng("a"), validPng("b")],
      staged,
      limits,
    );

    expect(next.map(({ file }) => file.name)).toEqual(["kept", "a"]);
    expect(error).toBe("limit");
  });

  it("takes a picture with a side over 4096 px, to shrink it, but never one over 50 megapixels", async () => {
    const wide = await stageImages([pngOfSize(5120, 1440)], [], limits);
    expect(wide.next.map(({ file }) => file.name)).toEqual(["5120x1440"]);
    expect(wide.error).toBeNull();

    const huge = await stageImages([pngOfSize(9000, 6000)], [], limits);
    expect(huge).toEqual({ next: [], error: "invalid" });
  });
});
