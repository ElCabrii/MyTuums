import { AppError } from "./errors.js";
import { VIDEO_MAX_UNFINISHED_UPLOADS } from "./constants.js";
import type { Context } from "./context.js";
import { VideoLifecycleError } from "./video-lifecycle.js";

/**
 * The Postgres twin of `../videos.ts`: the same refusals and procedure shapes,
 * over the Postgres video lifecycle.
 */
export function requireVideoUploads(context: Pick<Context, "videoUploads">) {
  if (!context.videoUploads)
    throw new AppError("SERVICE_UNAVAILABLE", { message: "Video uploads are unavailable." });
  return context.videoUploads;
}

/** Expected state refusals are safe to show; storage/SQL details stay private. */
export async function videoAction<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof VideoLifecycleError && error.reason === "limit")
      throw new AppError("TOO_MANY_REQUESTS", {
        message: `You already have ${VIDEO_MAX_UNFINISHED_UPLOADS} unfinished video uploads. Finish or cancel one, then try again.`,
        data: { code: "VIDEO_UPLOAD_LIMIT" },
      });
    if (error instanceof VideoLifecycleError)
      throw new AppError(error.reason === "not_found" ? "NOT_FOUND" : "BAD_REQUEST", {
        message:
          error.reason === "not_ready"
            ? "The video upload is not complete."
            : "This video is no longer available.",
      });
    if (error instanceof AppError) throw error;
    throw new AppError("SERVICE_UNAVAILABLE", {
      message: "Video upload was interrupted. Please try again.",
    });
  }
}
