import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import { RATE_LIMITS } from "../../rate-limit.js";
import { requireVideoUploads, videoAction } from "../../videos.js";
import { member, memberGates, type RestEnv } from "../middleware.js";
import {
  beginVideoUploadRoute,
  cancelVideoUploadRoute,
  finishVideoUploadRoute,
  getVideoUploadRoute,
  listPendingVideosRoute,
} from "./contract.js";
import { wirePendingVideo, wireVideoStatus, wireVideoUpload } from "./wire.js";

/** Every call is the caller's own: the lifecycle takes the viewer id with the video id. */
export function registerVideoRoutes(app: OpenAPIHono<RestEnv>) {
  const read = memberGates(RATE_LIMITS.read);
  const write = memberGates(RATE_LIMITS.write);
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
