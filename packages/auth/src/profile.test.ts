import { describe, expect, it } from "vitest";
import { NULL_CHARACTER_MESSAGE } from "./rules.js";
import {
  MANAGED_IMAGE_MESSAGE,
  PROVIDER_IMAGE_MAX_URL_LENGTH,
  validateProfileFieldsHook,
} from "./profile.js";

const URL_PREFIX = "https://cdn.example.test/";
const urlOfLength = (length: number) => URL_PREFIX + "a".repeat(length - URL_PREFIX.length);

const refusal = (run: () => Promise<void>) => {
  expect(run).toThrowError(expect.objectContaining({ message: MANAGED_IMAGE_MESSAGE }));
};

describe("validateProfileFieldsHook image policy", () => {
  it("provider policy accepts an avatar URL exactly at the bound", async () => {
    await expect(
      validateProfileFieldsHook({ image: urlOfLength(PROVIDER_IMAGE_MAX_URL_LENGTH) }, "provider"),
    ).resolves.toBeUndefined();
  });

  it("provider policy refuses an avatar URL over the bound", () => {
    refusal(() =>
      validateProfileFieldsHook(
        { image: urlOfLength(PROVIDER_IMAGE_MAX_URL_LENGTH + 1) },
        "provider",
      ),
    );
  });

  it("provider policy still refuses any banner", () => {
    refusal(() =>
      validateProfileFieldsHook({ bannerImage: "https://cdn.example.test/b.png" }, "provider"),
    );
  });

  it("none policy refuses any non-blank image or banner", () => {
    refusal(() => validateProfileFieldsHook({ image: "https://cdn.example.test/a.png" }, "none"));
    refusal(() =>
      validateProfileFieldsHook({ bannerImage: "https://cdn.example.test/b.png" }, "none"),
    );
    refusal(() => validateProfileFieldsHook({ image: "/media/other-user/key" }, "none"));
  });

  it("none policy accepts null, an empty string and absence", async () => {
    await expect(validateProfileFieldsHook({}, "none")).resolves.toBeUndefined();
    await expect(
      validateProfileFieldsHook({ image: null, bannerImage: null }, "none"),
    ).resolves.toBeUndefined();
    await expect(
      validateProfileFieldsHook({ image: "", bannerImage: "" }, "none"),
    ).resolves.toBeUndefined();
  });
});

describe("validateProfileFieldsHook null character", () => {
  it("refuses U+0000 in the display name, bio and handle with the shared sentence", () => {
    for (const field of ["name", "bio", "username"] as const) {
      expect(() => validateProfileFieldsHook({ [field]: "hello\u0000world" }, "none")).toThrowError(
        expect.objectContaining({ message: NULL_CHARACTER_MESSAGE }),
      );
    }
  });
});
