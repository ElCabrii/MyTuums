import { createRoute, z } from "@hono/zod-openapi";
import { VIDEO_INPUT_TYPES, VIDEO_MAX_BYTES } from "../../constants.js";
import { errorResponse, isoDateTime, jsonResponse, pageOf } from "../schema.js";

/**
 * Plan 005 area 5: the five `video.*` oRPC calls as REST. Outputs name the
 * same fields the oRPC procedures returned (dates as ISO text); the tus upload
 * itself goes straight to Stream and is not part of this contract.
 */

const videoIdParam = z.object({ videoId: z.uuid() });

export const beginVideoUploadBodySchema = z.object({
  byteSize: z.number().int().min(1).max(VIDEO_MAX_BYTES),
  contentType: z.enum(VIDEO_INPUT_TYPES),
});

export const videoUploadSchema = z.object({
  id: z.string(),
  byteSize: z.number().int(),
  expiresAt: isoDateTime,
});

export const videoStateSchema = z.enum([
  "uploading",
  "uploaded",
  "queued",
  "processing",
  "ready",
  "published",
  "failed",
  "cancelled",
  "deleted",
]);

export const videoStatusSchema = z.object({
  id: z.string(),
  state: videoStateSchema,
  byteSize: z.number().int(),
  expiresAt: isoDateTime,
  postId: z.string().nullable(),
  /** The resumable tus capability; only while the state is `uploading`. */
  uploadUrl: z.string().nullable(),
});

export const finishVideoUploadResultSchema = z.object({ id: z.string(), state: videoStateSchema });

export const cancelVideoUploadResultSchema = z.object({ videoId: z.string() });

export const pendingVideoSchema = z.object({
  id: z.string(),
  videoId: z.string(),
  content: z.string(),
  parentId: z.string().nullable(),
  quotedPostId: z.string().nullable(),
  isPrivate: z.boolean(),
  createdAt: isoDateTime,
});

/** Unpaged today (`nextCursor` is always null), but shaped as a page so a cursor can be added without breaking clients. */
export const pendingVideosSchema = pageOf(pendingVideoSchema);

const tags = ["videos"];
const readErrors = {
  400: errorResponse("Invalid input"),
  401: errorResponse("Not signed in"),
  403: errorResponse("Legal consent, onboarding or a ban is outstanding"),
  429: errorResponse("Rate limited"),
  503: errorResponse("Video uploads are unavailable"),
};
const writeErrors = {
  ...readErrors,
  403: errorResponse("Cross-origin write refused, or consent/onboarding/ban outstanding"),
  503: errorResponse("Writes paused, or video uploads are unavailable"),
};
const notFound = { 404: errorResponse("No such video, or one the caller does not own") };

export const beginVideoUploadRoute = createRoute({
  method: "post",
  path: "/api/v1/videos",
  operationId: "beginVideoUpload",
  summary: "Reserve a resumable video upload",
  tags,
  request: {
    body: { ...jsonResponse(beginVideoUploadBodySchema, "Size and container"), required: true },
  },
  responses: {
    200: jsonResponse(videoUploadSchema, "The reserved upload"),
    ...writeErrors,
    429: errorResponse(
      "Rate limited, or three videos are uploaded but not yet posted (`error.details.code` is VIDEO_UPLOAD_LIMIT)",
    ),
  },
});

export const getVideoUploadRoute = createRoute({
  method: "get",
  path: "/api/v1/videos/{videoId}",
  operationId: "getVideoUpload",
  summary: "One of the caller's uploads and its resumable capability",
  tags,
  request: { params: videoIdParam },
  responses: {
    200: jsonResponse(videoStatusSchema, "The upload state"),
    ...readErrors,
    ...notFound,
  },
});

export const finishVideoUploadRoute = createRoute({
  method: "post",
  path: "/api/v1/videos/{videoId}/finish",
  operationId: "finishVideoUpload",
  summary: "Confirm the bytes reached Stream",
  tags,
  request: { params: videoIdParam },
  responses: {
    200: jsonResponse(finishVideoUploadResultSchema, "The upload's state after confirmation"),
    ...writeErrors,
    ...notFound,
  },
});

export const cancelVideoUploadRoute = createRoute({
  method: "delete",
  path: "/api/v1/videos/{videoId}",
  operationId: "cancelVideoUpload",
  summary: "Cancel an unpublished upload or pending video",
  tags,
  request: { params: videoIdParam },
  responses: {
    200: jsonResponse(cancelVideoUploadResultSchema, "The cancelled video"),
    ...writeErrors,
    ...notFound,
  },
});

export const listPendingVideosRoute = createRoute({
  method: "get",
  path: "/api/v1/me/pending-videos",
  operationId: "listPendingVideos",
  summary: "The caller's submitted videos still processing",
  tags,
  responses: { 200: jsonResponse(pendingVideosSchema, "Newest first"), ...readErrors },
});

export const videoRoutes = [
  beginVideoUploadRoute,
  getVideoUploadRoute,
  finishVideoUploadRoute,
  cancelVideoUploadRoute,
  listPendingVideosRoute,
] as const;
