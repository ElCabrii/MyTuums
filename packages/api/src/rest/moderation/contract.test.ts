import { describe, expect, it } from "vitest";
import {
  auditActionSchema,
  moderationRoutes,
  openAppealRoute,
  previewAppealRoute,
  reviewAppealRoute,
  setRoleResultSchema,
} from "./contract.js";

describe("the moderation REST contract", () => {
  it("covers every moderation call at plural-noun paths", () => {
    expect(moderationRoutes.map((route) => `${route.method} ${route.path}`)).toEqual([
      "post /api/v1/reports",
      "get /api/v1/me/blocks",
      "put /api/v1/me/blocks/{userId}",
      "delete /api/v1/me/blocks/{userId}",
      "post /api/v1/appeals",
      "post /api/v1/appeals/checks",
      "get /api/v1/appeals/previews",
      "post /api/v1/appeals/{appealId}/reviews",
      "get /api/v1/moderation/cases",
      "get /api/v1/moderation/cases/{targetType}/{targetId}",
      "get /api/v1/moderation/cases/{targetType}/{targetId}/reports",
      "post /api/v1/moderation/cases/{targetType}/{targetId}/resolutions",
      "post /api/v1/moderation/posts/{postId}/removals",
      "post /api/v1/moderation/posts/{postId}/restorations",
      "post /api/v1/moderation/link-card-purges",
      "post /api/v1/moderation/users/{userId}/suspensions",
      "post /api/v1/moderation/users/{userId}/bans",
      "post /api/v1/moderation/users/{userId}/unbans",
      "post /api/v1/moderation/users/{userId}/role-changes",
      "get /api/v1/moderation/team-members",
      "get /api/v1/moderation/users",
      "get /api/v1/moderation/actions",
    ]);
  });

  it("keeps the input limits, and the appeal route's 411 and 413 answers", () => {
    const body = openAppealRoute.request.body.content["application/json"].schema;
    expect(body.safeParse({ reason: "too short" }).success).toBe(false);
    expect(
      body.safeParse({ reason: "long enough to appeal", token: "t".repeat(4097) }).success,
    ).toBe(false);
    expect(body.safeParse({ reason: "long enough to appeal", token: "t" }).success).toBe(true);
    expect(Object.keys(openAppealRoute.responses)).toEqual(
      expect.arrayContaining(["200", "401", "411", "413", "429"]),
    );
    expect(previewAppealRoute.request.query.safeParse({ postId: "not-a-uuid" }).success).toBe(
      false,
    );
    expect(reviewAppealRoute.request.params.safeParse({ appealId: "x" }).success).toBe(false);
  });

  it("names every field of the audit log row and the role answer", () => {
    expect([...auditActionSchema.keyof().options].sort()).toEqual(
      [
        "action",
        "actor",
        "actorId",
        "createdAt",
        "details",
        "id",
        "note",
        "reason",
        "targetPostId",
        "targetType",
        "targetUser",
        "targetUserId",
      ].sort(),
    );
    expect([...setRoleResultSchema.keyof().options].sort()).toEqual(["role", "userId"]);
  });
});
