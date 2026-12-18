import { createRoute, z } from "@hono/zod-openapi";
import { BADGE_IDS, type BadgeId } from "../../badges.js";
import {
  CURSOR_MAX_ENCODED_LENGTH,
  FOLLOW_PAGE_SIZE,
  FOLLOW_PAGE_SIZE_MAX,
  IMAGE_KINDS,
} from "../../constants.js";
import { errorResponse, isoDateTime, jsonResponse, pageOf, usernameParam } from "../schema.js";

/** The caller's own session user — the one route carrying account-private fields. */
export const meSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
  emailVerified: z.boolean(),
  image: z.string().nullable(),
  createdAt: isoDateTime,
  updatedAt: isoDateTime,
  username: z.string().nullable(),
  displayUsername: z.string().nullable(),
  role: z.string().nullable(),
  banned: z.boolean().nullable(),
  banReason: z.string().nullable(),
  banExpires: isoDateTime.nullable(),
  twoFactorEnabled: z.boolean().nullable(),
  lastLoginMethod: z.string().nullable(),
  dateOfBirth: isoDateTime.nullable(),
  bio: z.string().nullable(),
  bannerImage: z.string().nullable(),
  imageOriginal: z.string().nullable(),
  bannerImageOriginal: z.string().nullable(),
  themePreference: z.string().nullable(),
  localePreference: z.string().nullable(),
  legalAcceptedAt: isoDateTime.nullable(),
  legalVersion: z.string().nullable(),
  isPrivate: z.boolean().nullable(),
});

// SAFETY: BADGE_IDS is the closed catalog; spreading it only loses the tuple type.
const badgeIdSchema = z.enum([...BADGE_IDS] as [BadgeId, ...BadgeId[]]);

/** One user's profile: the public columns, the counts and the viewer's state. */
export const profileSchema = z.object({
  id: z.string(),
  name: z.string(),
  username: z.string().nullable(),
  displayUsername: z.string().nullable(),
  image: z.string().nullable(),
  bio: z.string().nullable(),
  bannerImage: z.string().nullable(),
  createdAt: isoDateTime,
  isPrivate: z.boolean().nullable(),
  followerCount: z.number().int(),
  followingCount: z.number().int(),
  viewerIsFollowing: z.boolean(),
  hasRequested: z.boolean(),
  suspended: z.boolean(),
  badges: z.array(badgeIdSchema),
});

/** One account on a followers/following page. */
export const followListUserSchema = z.object({
  id: z.string(),
  name: z.string(),
  username: z.string().nullable(),
  displayUsername: z.string().nullable(),
  image: z.string().nullable(),
  bio: z.string().nullable(),
  bannerImage: z.string().nullable(),
  createdAt: isoDateTime,
  isPrivate: z.boolean().nullable(),
  followedAt: isoDateTime,
  viewerIsFollowing: z.boolean(),
  hasRequested: z.boolean(),
});

/** One account in the inbound follow-request inbox. */
export const followRequestUserSchema = z.object({
  id: z.string(),
  name: z.string(),
  username: z.string().nullable(),
  displayUsername: z.string().nullable(),
  image: z.string().nullable(),
  bio: z.string().nullable(),
  bannerImage: z.string().nullable(),
  createdAt: isoDateTime,
  isPrivate: z.boolean().nullable(),
  requestedAt: isoDateTime,
  viewerIsFollowing: z.boolean(),
  hasRequested: z.boolean(),
});

export const followListPageSchema = pageOf(followListUserSchema);
export const followRequestPageSchema = pageOf(followRequestUserSchema);

export const followResultSchema = z.object({
  userId: z.string(),
  followerCount: z.number().int(),
  viewerIsFollowing: z.boolean(),
  requested: z.boolean(),
});

export const followAcceptResultSchema = z.object({
  userId: z.string(),
  followerCount: z.number().int(),
  viewerIsFollowing: z.boolean(),
});

export const followRejectResultSchema = z.object({ userId: z.string(), rejected: z.literal(true) });
export const followCancelResultSchema = z.object({
  userId: z.string(),
  cancelled: z.literal(true),
});

export const profileImageResultSchema = z.object({
  kind: z.enum(IMAGE_KINDS),
  url: z.string(),
  originalUrl: z.string(),
});

export const profileImageRemoveResultSchema = z.object({
  kind: z.enum(IMAGE_KINDS),
  url: z.null().openapi({ type: "null" }),
});

/** The follow-list window: the same cursor and page bounds oRPC serves. */
export const followPageQuerySchema = z.object({
  cursor: z.string().max(CURSOR_MAX_ENCODED_LENGTH).optional(),
  limit: z.coerce.number().int().min(1).max(FOLLOW_PAGE_SIZE_MAX).default(FOLLOW_PAGE_SIZE),
});

const userIdParam = z.object({ userId: z.string().min(1) });
const requesterIdParam = z.object({ requesterId: z.string().min(1) });
const targetIdParam = z.object({ targetId: z.string().min(1) });
const imageKindParam = z.object({ kind: z.enum(IMAGE_KINDS) });

/** The two files `user.uploadImage` took: the untouched original and the display copy. */
export const profileImageFormSchema = z.object({
  original: z.instanceof(File).openapi({ type: "string", format: "binary" }),
  display: z.instanceof(File).openapi({ type: "string", format: "binary" }),
});

/** `GET /api/v1/me` — the caller's own session user, private fields included. */
export const meRoute = createRoute({
  method: "get",
  path: "/api/v1/me",
  summary: "The signed-in user's own account",
  tags: ["me"],
  responses: {
    200: jsonResponse(meSchema, "The caller's session user"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Legal consent, onboarding or a ban is outstanding"),
    429: errorResponse("Rate limited"),
  },
});

/** `GET /api/v1/users/{username}` — one profile through the privacy boundary. */
export const userProfileRoute = createRoute({
  method: "get",
  path: "/api/v1/users/{username}",
  summary: "One user's public profile by handle",
  tags: ["users"],
  request: { params: usernameParam },
  responses: {
    200: jsonResponse(profileSchema, "The profile projection"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Legal consent, onboarding or a ban is outstanding"),
    404: errorResponse("No such user, or hidden"),
    429: errorResponse("Rate limited"),
  },
});

/** `PUT /api/v1/me/images/{kind}` — multipart avatar or banner replacement. */
export const uploadProfileImageRoute = createRoute({
  method: "put",
  path: "/api/v1/me/images/{kind}",
  summary: "Replace the signed-in user's avatar or banner",
  tags: ["users"],
  request: {
    params: imageKindParam,
    body: {
      content: { "multipart/form-data": { schema: profileImageFormSchema } },
      required: true,
    },
  },
  responses: {
    200: jsonResponse(profileImageResultSchema, "The stored image and original URLs"),
    400: errorResponse("Malformed input, a NUL character or a rejected image"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Cross-origin write refused, or consent/onboarding/ban outstanding"),
    413: errorResponse("Payload too large"),
    429: errorResponse("Rate limited"),
    501: errorResponse("Image uploads are not configured on this server"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

/** `DELETE /api/v1/me/images/{kind}` — clear one image slot. */
export const removeProfileImageRoute = createRoute({
  method: "delete",
  path: "/api/v1/me/images/{kind}",
  summary: "Clear the signed-in user's avatar or banner",
  tags: ["users"],
  request: { params: imageKindParam },
  responses: {
    200: jsonResponse(profileImageRemoveResultSchema, "The cleared slot"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Cross-origin write refused, or consent/onboarding/ban outstanding"),
    429: errorResponse("Rate limited"),
    501: errorResponse("Image uploads are not configured on this server"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

/** `PUT /api/v1/users/{userId}/follow` — follow or request, idempotent. */
export const followUserRoute = createRoute({
  method: "put",
  path: "/api/v1/users/{userId}/follow",
  summary: "Follow a user, or request to follow a private one",
  tags: ["users"],
  request: { params: userIdParam },
  responses: {
    200: jsonResponse(followResultSchema, "The target's new follower state"),
    400: errorResponse("Malformed input, a self-follow or a blocked pair"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Cross-origin write refused, or consent/onboarding/ban outstanding"),
    404: errorResponse("No such user"),
    429: errorResponse("Rate limited"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

/** `DELETE /api/v1/users/{userId}/follow` — unfollow or withdraw a request, idempotent. */
export const unfollowUserRoute = createRoute({
  method: "delete",
  path: "/api/v1/users/{userId}/follow",
  summary: "Unfollow a user, or withdraw a pending request",
  tags: ["users"],
  request: { params: userIdParam },
  responses: {
    200: jsonResponse(followResultSchema, "The target's new follower state"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Cross-origin write refused, or consent/onboarding/ban outstanding"),
    404: errorResponse("No such user"),
    429: errorResponse("Rate limited"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

/** `GET /api/v1/users/{username}/followers` — a profile's followers, newest first. */
export const userFollowersRoute = createRoute({
  method: "get",
  path: "/api/v1/users/{username}/followers",
  summary: "List a profile's followers, newest first",
  tags: ["users"],
  request: { params: usernameParam, query: followPageQuerySchema },
  responses: {
    200: jsonResponse(followListPageSchema, "One page of followers"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Legal consent, onboarding or a ban is outstanding"),
    404: errorResponse("No such user, or hidden"),
    429: errorResponse("Rate limited"),
  },
});

/** `GET /api/v1/users/{username}/following` — the users a profile follows. */
export const userFollowingRoute = createRoute({
  method: "get",
  path: "/api/v1/users/{username}/following",
  summary: "List the users a profile follows, newest first",
  tags: ["users"],
  request: { params: usernameParam, query: followPageQuerySchema },
  responses: {
    200: jsonResponse(followListPageSchema, "One page of followed accounts"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Legal consent, onboarding or a ban is outstanding"),
    404: errorResponse("No such user, or hidden"),
    429: errorResponse("Rate limited"),
  },
});

/** `GET /api/v1/me/follow-requests` — the caller's inbound request inbox. */
export const followRequestsRoute = createRoute({
  method: "get",
  path: "/api/v1/me/follow-requests",
  summary: "List the signed-in user's inbound follow requests",
  tags: ["users"],
  request: { query: followPageQuerySchema },
  responses: {
    200: jsonResponse(followRequestPageSchema, "One page of pending requests"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Legal consent, onboarding or a ban is outstanding"),
    429: errorResponse("Rate limited"),
  },
});

/** `PUT /api/v1/me/follow-requests/{requesterId}/accept` — approve a request. */
export const acceptFollowRequestRoute = createRoute({
  method: "put",
  path: "/api/v1/me/follow-requests/{requesterId}/accept",
  summary: "Accept a pending follow request",
  tags: ["users"],
  request: { params: requesterIdParam },
  responses: {
    200: jsonResponse(followAcceptResultSchema, "The requester and the new follower count"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Cross-origin write refused, or consent/onboarding/ban outstanding"),
    404: errorResponse("No such follow request"),
    429: errorResponse("Rate limited"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

/** `DELETE /api/v1/me/follow-requests/{requesterId}` — reject a request. */
export const rejectFollowRequestRoute = createRoute({
  method: "delete",
  path: "/api/v1/me/follow-requests/{requesterId}",
  summary: "Reject a pending follow request",
  tags: ["users"],
  request: { params: requesterIdParam },
  responses: {
    200: jsonResponse(followRejectResultSchema, "The rejected requester"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Cross-origin write refused, or consent/onboarding/ban outstanding"),
    429: errorResponse("Rate limited"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

/** `DELETE /api/v1/users/{targetId}/follow-request` — withdraw an outgoing request. */
export const cancelFollowRequestRoute = createRoute({
  method: "delete",
  path: "/api/v1/users/{targetId}/follow-request",
  summary: "Withdraw the signed-in user's outgoing follow request",
  tags: ["users"],
  request: { params: targetIdParam },
  responses: {
    200: jsonResponse(followCancelResultSchema, "The target whose request was withdrawn"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Cross-origin write refused, or consent/onboarding/ban outstanding"),
    429: errorResponse("Rate limited"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

export const userRoutes = [
  meRoute,
  userProfileRoute,
  uploadProfileImageRoute,
  removeProfileImageRoute,
  followUserRoute,
  unfollowUserRoute,
  userFollowersRoute,
  userFollowingRoute,
  followRequestsRoute,
  acceptFollowRequestRoute,
  rejectFollowRequestRoute,
  cancelFollowRequestRoute,
] as const;
