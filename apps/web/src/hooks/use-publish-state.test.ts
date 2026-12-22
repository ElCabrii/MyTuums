import { expect, it } from "vitest";
import type { CreatePostBody } from "@/api/generated/model";
import { draftIsBody } from "@/hooks/use-publish-state";

// Decides whether a composer someone returns to still holds the post that
// failed, and so whether its error is shown there.
const image = { id: "image", file: new File(["image"], "image.png") };
const video = { videoId: "video-1" };

it.each<[string, Parameters<typeof draftIsBody>[0], CreatePostBody, boolean]>([
  [
    "the same text, image and video",
    { content: " Hi ", attachments: [image], video },
    { content: "Hi", attachments: [image.file], videoId: "video-1" },
    true,
  ],
  [
    "the image removed since",
    { content: "Hi", attachments: [], video: null },
    { content: "Hi", attachments: [image.file] },
    false,
  ],
  [
    "the video removed since",
    { content: "Hi", attachments: [], video: null },
    { content: "Hi", videoId: "video-1" },
    false,
  ],
  [
    "another video chosen since",
    { content: "Hi", attachments: [], video },
    { content: "Hi", videoId: "video-0" },
    false,
  ],
  ["an emptied composer", { content: "", attachments: [], video: null }, { content: "" }, false],
])("%s", (_name, draft, body, expected) => {
  expect(draftIsBody(draft, body)).toBe(expected);
});
