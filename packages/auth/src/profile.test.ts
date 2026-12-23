import { describe, expect, it } from "vitest";
import { NULL_CHARACTER_MESSAGE } from "./rules.js";
import { MANAGED_IMAGE_MESSAGE, validateProfileFieldsHook } from "./profile.js";

describe("validateProfileFieldsHook images", () => {
  it("refuses any non-blank image or banner", () => {
    for (const write of [
      { image: "https://cdn.example.test/a.png" },
      { bannerImage: "https://cdn.example.test/b.png" },
      { image: "/media/other-user/key" },
    ]) {
      expect(() => validateProfileFieldsHook(write)).toThrowError(
        expect.objectContaining({ message: MANAGED_IMAGE_MESSAGE }),
      );
    }
  });

  it("accepts null, an empty string and absence", async () => {
    for (const write of [{}, { image: null, bannerImage: null }, { image: "", bannerImage: "" }]) {
      await expect(validateProfileFieldsHook(write)).resolves.toBeUndefined();
    }
  });
});

describe("validateProfileFieldsHook null character", () => {
  it("refuses U+0000 in the display name, bio and handle with the shared sentence", () => {
    for (const field of ["name", "bio", "username"] as const) {
      expect(() => validateProfileFieldsHook({ [field]: "hello\u0000world" })).toThrowError(
        expect.objectContaining({ message: NULL_CHARACTER_MESSAGE }),
      );
    }
  });
});
