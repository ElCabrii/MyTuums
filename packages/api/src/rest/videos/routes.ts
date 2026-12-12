import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import { AppError } from "../../errors.js";
import { RATE_LIMITS } from "../../rate-limit.js";
import { requireVideoUploads, videoAction } from "../../videos.js";
import {
  noNulInput,
  rateLimit,
  refuseBanned,
  requireLegalConsent,
  requireOnboarding,
  requireSignedIn,
  type RestEnv,
} from "../middleware.js";
import {
  beginVideoUploadRoute,
  cancelVideoUploadRoute,
  finishVideoUploadRoute,
  getVideoUploadRoute,
  listPendingVideosRoute,
} from "./contract.js";
import { wirePendingVideo, wireVideoStatus, wireVideoUpload } from "./wire.js";

function member(c: Context<RestEnv>) {
  const user = c.get("user");
  if (!user) throw new AppError("UNAUTHORIZED");
  return user;
}

/** Every call is the caller's own: the lifecycle takes the viewer id with the video id. */
export function registerVideoRoutes(app: OpenAPIHono<RestEnv>) {
  const gates = [requireSignedIn(), refuseBanned(), requireLegalConsent(), requireOnboarding()];
  const read = [...gates, rateLimit(RATE_LIMITS.read), noNulInput()];
  const write = [...gates, rateLimit(RATE_LIMITS.write), noNulInput()];
  const uploads = (c: Context<RestEnv>) => requireVideoUploads(c.get("services"));

  app.openapi({ ...beginVideoUploadRoute, middleware: write }, async (c) => {
    const { byteSize } = c.req.valid("json");
    const upload = await videoAction(() => uploads(c).begin(member(c).id, byteSize));
    return c.json(wireVideoUpload(upload), 200);
  });
  app.openapi({ ...getVideoUploadRoute, middleware: read }, async (c) => {
    const { videoId } = c.req.valid("param");
    const status = await videoAction(() => uploads(c).status(videoId, member(c).id));
    return c.json(wireVideoStatus(status), 200);
  });
  app.openapi({ ...finishVideoUploadRoute, middleware: write }, async (c) => {
    const { videoId } = c.req.valid("param");
    const result = await videoAction(() => uploads(c).finish(videoId, member(c).id));
    return c.json({ id: result.id, state: result.state }, 200);
  });
  app.openapi({ ...cancelVideoUploadRoute, middleware: write }, async (c) => {
    const { videoId } = c.req.valid("param");
    await videoAction(() => uploads(c).cancel(videoId, member(c).id));
    return c.json({ videoId }, 200);
  });
  app.openapi({ ...listPendingVideosRoute, middleware: read }, async (c) => {
    const pending = await videoAction(() => uploads(c).pending(member(c).id));
    return c.json({ items: pending.map(wirePendingVideo), nextCursor: null }, 200);
  });
}
