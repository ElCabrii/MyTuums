import { describe, expect, it, vi } from "vitest";
import { restartAnimationFrames } from "./reset-between-files";

const nextFrame = (request: typeof requestAnimationFrame) =>
  new Promise<"frame" | "none">((resolve) => {
    request(() => resolve("frame"));
    setTimeout(() => resolve("none"), 200);
  });

// With one jsdom window for many files, this is what keeps one file's fake
// timers from stopping every later file's popups, focus moves and frames.
describe("animation frames after a test left fake timers behind", () => {
  it("stops for good on its own, and runs again once restarted", async () => {
    const jsdomFrame = window.requestAnimationFrame.bind(window);
    await nextFrame(jsdomFrame); // no frame pending: the next one arms a new timer

    vi.useFakeTimers();
    jsdomFrame(() => {});
    vi.useRealTimers();
    expect(await nextFrame(jsdomFrame)).toBe("none");

    await restartAnimationFrames();
    expect(await nextFrame(jsdomFrame)).toBe("frame");
  });
});
