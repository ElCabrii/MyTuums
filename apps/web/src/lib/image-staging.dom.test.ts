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
});
