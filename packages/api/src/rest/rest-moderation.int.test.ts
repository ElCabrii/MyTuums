import { call } from "@orpc/server";
import { NULL_CHARACTER_MESSAGE } from "@my-tuums/auth/rules";
import { appeal, linkCard, moderationAction, post } from "@my-tuums/db/schema";
import { desc, eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { z } from "zod";
import type { ApiServices, Context } from "../context.js";
import { removePostEffect } from "../moderation-actions.js";
import { RATE_LIMITS, type RateLimitPolicy, type RateLimiter } from "../rate-limit.js";
import { moderationRouter } from "../routers/moderation.js";
import {
  anonContext,
  contextFor,
  createTestUser,
  freshSessionFor,
  seedPosts,
  sessionHeaders,
  setUserBan,
  setUserRole,
  testEmailSender,
  truncateAll,
  type TestUser,
} from "../testing/harness.js";
import { appealToken, auth, closeDb, webOrigin } from "../testing/runtime.js";
import { restErrorSchema } from "./contract.js";
import {
  appealPreviewSchema,
  auditLogSchema,
  banUserResultSchema,
  blockedUsersSchema,
  blockResultSchema,
  moderationCaseSchema,
  moderationQueueSchema,
  moderationRoutes,
  openAppealResultSchema,
  purgeLinkCardResultSchema,
  removePostResultSchema,
  reportResultSchema,
  resolveCaseResultSchema,
  restorePostResultSchema,
  reviewAppealResultSchema,
  searchUsersResultSchema,
  setRoleResultSchema,
  suspendUserResultSchema,
  teamSchema,
  unbanUserResultSchema,
} from "./moderation/contract.js";
import { createRestApp } from "./server.js";

/**
 * The REST moderation and appeals surface end to end at the api boundary:
 * every response is parsed against its route schema and compared with the
 * oRPC procedure it mirrors, the role gates and the one signed-out write are
 * pinned, and the appeal budget is shown to be the one oRPC spends.
 */

const app = createRestApp();
const appeals = "/api/v1/appeals";
const moderation = "/api/v1/moderation";

function send(
  path: string,
  init: RequestInit = {},
  account?: TestUser,
  overrides?: Partial<ApiServices>,
) {
  const headers = account ? sessionHeaders(account) : new Headers();
  new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  return app.fetch(new Request(webOrigin + path, { ...init, headers }), {
    services: { ...anonContext, ...overrides },
    getSession: (requestHeaders) => auth.api.getSession({ headers: requestHeaders }),
    requestId: "rest-moderation-test",
    observe: () => undefined,
  });
}

function json(method: string, body: Record<string, string | number>): RequestInit {
  if (method === "GET") return { method };
  return { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

async function success<Schema extends z.ZodType>(
  pending: Response | Promise<Response>,
  schema: Schema,
): Promise<z.output<Schema>> {
  const response = await pending;
  const body: unknown = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  const parsed = schema.parse(body);
  expect(parsed).toEqual(body);
  return parsed;
}

async function failure(
  pending: Response | Promise<Response>,
  status: number,
  code: string,
  message?: string,
) {
  const response = await pending;
  expect(response.status).toBe(status);
  const { error } = restErrorSchema.parse(await response.json());
  expect(error).toMatchObject({ code });
  if (message) expect(error.message).toBe(message);
}

/** What an oRPC result looks like once it has crossed the wire. */
function wire<T>(value: T): T {
  // SAFETY: the oRPC results compared here hold only JSON-safe fields besides Date.
  return JSON.parse(JSON.stringify(value)) as T;
}

async function withRole(role: "user" | "moderator" | "staff" | "admin"): Promise<TestUser> {
  const account = await createTestUser();
  if (role !== "user") await setUserRole(account.id, role);
  return freshSessionFor(account);
}

/** A removed post and the `post_removed` row an appeal against it contests. */
async function removedPost(author: TestUser) {
  const moderator = await withRole("moderator");
  const [{ id: postId }] = await seedPosts(author.id, 1);
  await removePostEffect(anonContext, {
    postId,
    actorId: moderator.id,
    actorRole: "moderator",
    reason: "spam",
  });
  const [action] = await anonContext.db
    .select({ id: moderationAction.id })
    .from(moderationAction)
    .orderBy(desc(moderationAction.createdAt), desc(moderationAction.id))
    .limit(1);
  return { postId, actionId: action.id };
}

function appealLink(actionId: string, userId: string, nonce = randomUUID()) {
  return appealToken.sign({
    purpose: "appeal",
    actionId,
    userId,
    nonce,
    iat: Math.floor(Date.now() / 1000),
  });
}

const reason = "I believe this was a mistake";

beforeEach(truncateAll);
afterAll(async () => {
  await truncateAll();
  await closeDb();
});

it("keeps the signed-out inventory to opening an appeal", async () => {
  const author = await createTestUser();
  const { actionId } = await removedPost(author);

  for (const route of moderationRoutes) {
    if (route.operationId === "openAppeal") continue;
    const path = route.path
      .replace("{userId}", author.id)
      .replace("{postId}", randomUUID())
      .replace("{appealId}", randomUUID())
      .replace("{targetType}", "post")
      .replace("{targetId}", randomUUID());
    await failure(send(path, { method: route.method.toUpperCase() }), 401, "UNAUTHORIZED");
  }

  const token = await appealLink(actionId, author.id);
  const opened = await success(
    send(appeals, json("POST", { token, reason })),
    openAppealResultSchema,
  );
  expect(opened.status).toBe("open");
});

describe("opening an appeal", () => {
  it("spends the budget oRPC spends, keyed on the presented capability and never on a session or address", async () => {
    const author = await createTestUser();
    const { actionId } = await removedPost(author);
    const nonce = randomUUID();
    const token = await appealLink(actionId, author.id, nonce);
    const keys: string[] = [];
    const recording: RateLimiter = {
      consume: (key, policy) => {
        keys.push(key);
        return anonContext.rateLimiter.consume(key, policy);
      },
    };

    const first = await send(appeals, json("POST", { token, reason }), undefined, {
      rateLimiter: recording,
    });
    expect(first.status).toBe(200);
    expect(keys).toEqual([`report:appeal:${nonce}`]);

    // The link is spent, so every further call is refused — but still charged.
    for (let used = 1; used < RATE_LIMITS.report.limit; used += 1) {
      await failure(
        send(appeals, json("POST", { token, reason }), undefined, { rateLimiter: recording }),
        400,
        "BAD_REQUEST",
        "This appeal link has already been used.",
      );
    }
    await failure(
      send(appeals, json("POST", { token, reason }), undefined, { rateLimiter: recording }),
      429,
      "TOO_MANY_REQUESTS",
    );
    // The same capability is now refused on /rpc: one budget, two surfaces.
    await expect(
      call(moderationRouter.appealOpen, { token, reason }, { context: anonContext }),
    ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    expect(new Set(keys)).toEqual(new Set([`report:appeal:${nonce}`]));
  });

  it("refuses a bad capability and a missing proof without a session", async () => {
    await failure(
      send(appeals, json("POST", { token: "not-a-link", reason })),
      400,
      "BAD_REQUEST",
      "This appeal link is invalid or has expired.",
    );
    await failure(
      send(appeals, json("POST", { reason })),
      400,
      "BAD_REQUEST",
      "Provide either an appeal link or the removed post.",
    );
    // The removed-post branch is the signed-in one.
    await failure(
      send(appeals, json("POST", { postId: randomUUID(), reason })),
      401,
      "UNAUTHORIZED",
    );
    await failure(
      send(appeals, json("POST", { token: "x", reason: `${reason}\u0000` })),
      400,
      "BAD_REQUEST",
      NULL_CHARACTER_MESSAGE,
    );
  });

  it("lets a signed-in author appeal a removed post, and previews it to that author alone", async () => {
    const author = await withRole("user");
    const other = await withRole("user");
    const { postId } = await removedPost(author);

    const preview = await success(
      send(`${appeals}/previews?postId=${postId}`, {}, author),
      appealPreviewSchema,
    );
    expect(preview).toEqual(
      wire(await call(moderationRouter.appealPreview, { postId }, { context: contextFor(author) })),
    );
    expect(preview.post?.id).toBe(postId);
    await failure(
      send(`${appeals}/previews?postId=${postId}`, {}, other),
      400,
      "BAD_REQUEST",
      "This appeal link is no longer valid.",
    );

    await failure(
      send(appeals, json("POST", { postId, reason }), other),
      403,
      "FORBIDDEN",
      "You can only appeal your own posts.",
    );
    await success(send(appeals, json("POST", { postId, reason }), author), openAppealResultSchema);
  });

  it("is reachable by an account that has been banned since the link was sent", async () => {
    const author = await createTestUser();
    const { actionId } = await removedPost(author);
    await setUserBan(author.id, { reason: "spam", expiresAt: null });
    const token = await appealLink(actionId, author.id);
    await success(send(appeals, json("POST", { token, reason })), openAppealResultSchema);
  });

  it("lets a moderator review it, as oRPC does, and refuses everyone below", async () => {
    const author = await createTestUser();
    const { actionId, postId } = await removedPost(author);
    const token = await appealLink(actionId, author.id);
    const { appealId } = await success(
      send(appeals, json("POST", { token, reason })),
      openAppealResultSchema,
    );
    const outsider = await withRole("user");
    await failure(
      send(`${appeals}/${appealId}/reviews`, json("POST", { outcome: "upheld" }), outsider),
      403,
      "FORBIDDEN",
    );
    const moderator = await withRole("moderator");
    const reviewed = await success(
      send(`${appeals}/${appealId}/reviews`, json("POST", { outcome: "overturned" }), moderator),
      reviewAppealResultSchema,
    );
    expect(reviewed).toEqual({ appealId, status: "overturned" });
    const [restored] = await anonContext.db
      .select({ removedAt: post.removedAt })
      .from(post)
      .where(eq(post.id, postId));
    expect(restored.removedAt).toBeNull();
    const [row] = await anonContext.db.select({ status: appeal.status }).from(appeal);
    expect(row.status).toBe("overturned");
  });
});

describe("the per-account budgets", () => {
  it("spend the same policy and key as the oRPC leaf, on every route", async () => {
    const [member, moderator, staff] = await Promise.all([
      withRole("user"),
      withRole("moderator"),
      withRole("staff"),
    ]);
    const id = randomUUID();
    const other = member.id;
    const cases = `${moderation}/cases/post/${id}`;
    interface BudgetRoute {
      as: TestUser;
      policy: RateLimitPolicy;
      rest: [string, string, Record<string, string | number>?];
      orpc: (context: Context) => Promise<object>;
    }
    const table = {
      report: {
        as: member,
        policy: RATE_LIMITS.report,
        rest: ["POST", "/api/v1/reports", { targetType: "post", targetId: id, reason: "spam" }],
        orpc: (context) =>
          call(
            moderationRouter.report,
            { targetType: "post", targetId: id, reason: "spam" },
            { context },
          ),
      },
      listBlocked: {
        as: member,
        policy: RATE_LIMITS.block,
        rest: ["GET", "/api/v1/me/blocks"],
        orpc: (context) => call(moderationRouter.listBlocked, undefined, { context }),
      },
      blockUser: {
        as: member,
        policy: RATE_LIMITS.block,
        rest: ["PUT", `/api/v1/me/blocks/${staff.id}`],
        orpc: (context) => call(moderationRouter.block, { userId: staff.id }, { context }),
      },
      unblockUser: {
        as: member,
        policy: RATE_LIMITS.block,
        rest: ["DELETE", `/api/v1/me/blocks/${staff.id}`],
        orpc: (context) => call(moderationRouter.unblock, { userId: staff.id }, { context }),
      },
      previewAppeal: {
        as: member,
        policy: RATE_LIMITS.read,
        rest: ["GET", `${appeals}/previews?postId=${id}`],
        orpc: (context) => call(moderationRouter.appealPreview, { postId: id }, { context }),
      },
      reviewAppeal: {
        as: moderator,
        policy: RATE_LIMITS.moderate,
        rest: ["POST", `${appeals}/${id}/reviews`, { outcome: "upheld" }],
        orpc: (context) =>
          call(moderationRouter.appealReview, { appealId: id, outcome: "upheld" }, { context }),
      },
      listModerationCases: {
        as: moderator,
        policy: RATE_LIMITS.moderate,
        rest: ["GET", `${moderation}/cases`],
        orpc: (context) => call(moderationRouter.queue, {}, { context }),
      },
      getModerationCase: {
        as: moderator,
        policy: RATE_LIMITS.moderate,
        rest: ["GET", cases],
        orpc: (context) =>
          call(moderationRouter.case, { targetType: "post", targetId: id }, { context }),
      },
      resolveModerationCase: {
        as: moderator,
        policy: RATE_LIMITS.moderate,
        rest: ["POST", `${cases}/resolutions`, { outcome: "dismissed" }],
        orpc: (context) =>
          call(
            moderationRouter.resolve,
            { targetType: "post", targetId: id, outcome: "dismissed" },
            { context },
          ),
      },
      removePost: {
        as: moderator,
        policy: RATE_LIMITS.moderate,
        rest: ["POST", `${moderation}/posts/${id}/removals`, { reason: "spam" }],
        orpc: (context) =>
          call(moderationRouter.removePost, { postId: id, reason: "spam" }, { context }),
      },
      restorePost: {
        as: moderator,
        policy: RATE_LIMITS.moderate,
        rest: ["POST", `${moderation}/posts/${id}/restorations`, {}],
        orpc: (context) => call(moderationRouter.restorePost, { postId: id }, { context }),
      },
      purgeLinkCard: {
        as: moderator,
        policy: RATE_LIMITS.moderate,
        rest: ["POST", `${moderation}/link-card-purges`, { url: "https://x.test/", reason: "r" }],
        orpc: (context) =>
          call(
            moderationRouter.purgeLinkCard,
            { url: "https://x.test/", reason: "r" },
            { context },
          ),
      },
      suspendUser: {
        as: moderator,
        policy: RATE_LIMITS.moderate,
        rest: [
          "POST",
          `${moderation}/users/${other}/suspensions`,
          { reason: "r", durationSeconds: 3600 },
        ],
        orpc: (context) =>
          call(
            moderationRouter.suspendUser,
            { userId: other, reason: "r", durationSeconds: 3600 },
            { context },
          ),
      },
      banUser: {
        as: staff,
        policy: RATE_LIMITS.moderate,
        rest: ["POST", `${moderation}/users/${id}/bans`, { reason: "r" }],
        orpc: (context) => call(moderationRouter.banUser, { userId: id, reason: "r" }, { context }),
      },
      unbanUser: {
        as: staff,
        policy: RATE_LIMITS.moderate,
        rest: ["POST", `${moderation}/users/${id}/unbans`, {}],
        orpc: (context) => call(moderationRouter.unbanUser, { userId: id }, { context }),
      },
      setUserRole: {
        as: staff,
        policy: RATE_LIMITS.moderate,
        rest: ["POST", `${moderation}/users/${id}/role-changes`, { role: "moderator" }],
        orpc: (context) =>
          call(moderationRouter.setRole, { userId: id, role: "moderator" }, { context }),
      },
      listModerationTeam: {
        as: staff,
        policy: RATE_LIMITS.moderate,
        rest: ["GET", `${moderation}/team-members`],
        orpc: (context) => call(moderationRouter.team, undefined, { context }),
      },
      searchModerationUsers: {
        as: staff,
        policy: RATE_LIMITS.search,
        rest: ["GET", `${moderation}/users?q=a`],
        orpc: (context) => call(moderationRouter.searchUsers, { q: "a" }, { context }),
      },
      listModerationActions: {
        as: staff,
        policy: RATE_LIMITS.moderate,
        rest: ["GET", `${moderation}/actions`],
        orpc: (context) => call(moderationRouter.auditLog, {}, { context }),
      },
    } satisfies Record<string, BudgetRoute>;
    expect(Object.keys(table).sort()).toEqual(
      moderationRoutes
        .map((route) => route.operationId)
        .filter((name) => name !== "openAppeal")
        .sort(),
    );

    for (const [name, entry] of Object.entries(table)) {
      const consumed: { key: string; policy: RateLimitPolicy }[] = [];
      const recording: RateLimiter = {
        consume: (key, policy) => {
          consumed.push({ key, policy });
          return anonContext.rateLimiter.consume(key, policy);
        },
      };
      const [method, path, body] = entry.rest;
      await send(path, body ? json(method, body) : { method }, entry.as, {
        rateLimiter: recording,
      });
      const expected = [{ key: `${entry.policy.name}:user:${entry.as.id}`, policy: entry.policy }];
      expect(consumed, `${name} on REST`).toEqual(expected);

      consumed.length = 0;
      await entry.orpc({ ...contextFor(entry.as), rateLimiter: recording }).catch(() => undefined);
      expect(consumed, `${name} on oRPC`).toEqual(expected);
    }
  });
});

describe("the role gates", () => {
  it("keeps moderator routes from members, and staff routes from moderators, with oRPC's 403", async () => {
    const [member, moderator, staff] = await Promise.all([
      withRole("user"),
      withRole("moderator"),
      withRole("staff"),
    ]);
    const target = randomUUID();
    const moderatorRoutes: [string, string][] = [
      ["GET", `${moderation}/cases`],
      ["GET", `${moderation}/cases/post/${target}`],
      ["POST", `${moderation}/cases/post/${target}/resolutions`],
      ["POST", `${moderation}/posts/${target}/removals`],
      ["POST", `${moderation}/posts/${target}/restorations`],
      ["POST", `${moderation}/link-card-purges`],
      ["POST", `${moderation}/users/${staff.id}/suspensions`],
      ["POST", `${appeals}/${target}/reviews`],
    ];
    const staffRoutes: [string, string][] = [
      ["POST", `${moderation}/users/${member.id}/bans`],
      ["POST", `${moderation}/users/${member.id}/unbans`],
      ["POST", `${moderation}/users/${member.id}/role-changes`],
      ["GET", `${moderation}/team-members`],
      ["GET", `${moderation}/users?q=a`],
      ["GET", `${moderation}/actions`],
    ];
    for (const [method, path] of moderatorRoutes) {
      await failure(send(path, json(method, {}), member), 403, "FORBIDDEN");
    }
    for (const [method, path] of staffRoutes) {
      await failure(send(path, json(method, {}), member), 403, "FORBIDDEN");
      await failure(send(path, json(method, {}), moderator), 403, "FORBIDDEN");
    }
    expect((await send(`${moderation}/team-members`, {}, staff)).status).toBe(200);
  });

  it("keeps granting staff or admin to admins, before any work", async () => {
    const staff = await withRole("staff");
    const admin = await withRole("admin");
    const target = await withRole("user");
    const path = `${moderation}/users/${target.id}/role-changes`;
    await failure(send(path, json("POST", { role: "staff" }), staff), 403, "FORBIDDEN");
    await failure(send(path, json("POST", { role: "owner" }), admin), 400, "BAD_REQUEST");
    expect(
      await success(send(path, json("POST", { role: "moderator" }), staff), setRoleResultSchema),
    ).toEqual({ userId: target.id, role: "moderator" });
    await success(send(path, json("POST", { role: "staff" }), admin), setRoleResultSchema);
  });
});

describe("reports, blocks and the case file", () => {
  it("reports, blocks and unblocks idempotently, with oRPC's answers", async () => {
    const [reporter, other] = await Promise.all([withRole("user"), withRole("user")]);
    const [{ id: postId }] = await seedPosts(other.id, 1);

    for (let repeat = 0; repeat < 2; repeat += 1) {
      expect(
        await success(
          send(
            "/api/v1/reports",
            json("POST", { targetType: "post", targetId: postId, reason: "spam" }),
            reporter,
          ),
          reportResultSchema,
        ),
      ).toEqual({ reported: true });
    }
    await failure(
      send(
        "/api/v1/reports",
        json("POST", { targetType: "user", targetId: reporter.id, reason: "spam" }),
        reporter,
      ),
      400,
      "BAD_REQUEST",
      "You can't report yourself.",
    );
    // A post-only reason is refused for a user target.
    await failure(
      send(
        "/api/v1/reports",
        json("POST", { targetType: "user", targetId: other.id, reason: "nsfw" }),
        reporter,
      ),
      400,
      "BAD_REQUEST",
    );

    const block = `/api/v1/me/blocks/${other.id}`;
    for (let repeat = 0; repeat < 2; repeat += 1) {
      expect(await success(send(block, { method: "PUT" }, reporter), blockResultSchema)).toEqual({
        userId: other.id,
        blocked: true,
      });
    }
    const blocked = await success(send("/api/v1/me/blocks", {}, reporter), blockedUsersSchema);
    expect(blocked).toEqual(
      wire(await call(moderationRouter.listBlocked, undefined, { context: contextFor(reporter) })),
    );
    expect(blocked.items.map((item) => item.id)).toEqual([other.id]);
    for (let repeat = 0; repeat < 2; repeat += 1) {
      expect(await success(send(block, { method: "DELETE" }, reporter), blockResultSchema)).toEqual(
        {
          userId: other.id,
          blocked: false,
        },
      );
    }
    await failure(
      send(`/api/v1/me/blocks/${reporter.id}`, { method: "PUT" }, reporter),
      400,
      "BAD_REQUEST",
      "You can't block yourself.",
    );
    await failure(send("/api/v1/me/blocks/nobody", { method: "PUT" }, reporter), 404, "NOT_FOUND");
  });

  it("serves the queue, a case, the audit log and the roster exactly as oRPC does", async () => {
    const [reporter, author, subject] = await Promise.all([
      withRole("user"),
      withRole("user"),
      withRole("user"),
    ]);
    const moderator = await withRole("moderator");
    const staff = await withRole("staff");
    const [{ id: postId }, { id: otherPostId }] = await seedPosts(author.id, 2);
    const reports = [
      { targetType: "post", targetId: postId, reason: "spam" },
      { targetType: "post", targetId: otherPostId, reason: "spam" },
      { targetType: "user", targetId: subject.id, reason: "harassment" },
    ];
    for (const report of reports) {
      await success(send("/api/v1/reports", json("POST", report), reporter), reportResultSchema);
    }
    await success(
      send(`${moderation}/posts/${postId}/removals`, json("POST", { reason: "spam" }), moderator),
      removePostResultSchema,
    );
    const context = contextFor(moderator);
    const staffContext = contextFor(staff);

    const queue = await success(
      send(`${moderation}/cases?limit=1`, {}, moderator),
      moderationQueueSchema,
    );
    expect(queue).toEqual(wire(await call(moderationRouter.queue, { limit: 1 }, { context })));
    expect(queue.nextCursor).not.toBeNull();
    const next = await success(
      send(
        `${moderation}/cases?${new URLSearchParams({ cursor: queue.nextCursor ?? "" }).toString()}`,
        {},
        moderator,
      ),
      moderationQueueSchema,
    );
    expect(next).toEqual(
      wire(await call(moderationRouter.queue, { cursor: queue.nextCursor ?? "" }, { context })),
    );

    for (const target of [
      { targetType: "post", targetId: postId },
      { targetType: "user", targetId: subject.id },
    ] as const) {
      const found = await success(
        send(`${moderation}/cases/${target.targetType}/${target.targetId}`, {}, moderator),
        moderationCaseSchema,
      );
      expect(found).toEqual(wire(await call(moderationRouter.case, target, { context })));
    }
    // A user case wants its id; a post case wants a uuid.
    await failure(send(`${moderation}/cases/post/${author.id}`, {}, moderator), 400, "BAD_REQUEST");
    await failure(
      send(`${moderation}/cases/post/${randomUUID()}`, {}, moderator),
      404,
      "NOT_FOUND",
    );

    const log = await success(send(`${moderation}/actions`, {}, staff), auditLogSchema);
    expect(log).toEqual(wire(await call(moderationRouter.auditLog, {}, { context: staffContext })));
    expect(log.items[0]).toMatchObject({ action: "post_removed", targetPostId: postId });

    const team = await success(send(`${moderation}/team-members`, {}, staff), teamSchema);
    expect(team).toEqual(
      wire(await call(moderationRouter.team, undefined, { context: staffContext })),
    );
    const found = await success(
      send(
        `${moderation}/users?q=${encodeURIComponent(moderator.session.user.username ?? "")}`,
        {},
        staff,
      ),
      searchUsersResultSchema,
    );
    expect(found).toEqual(
      wire(
        await call(
          moderationRouter.searchUsers,
          { q: moderator.session.user.username ?? "" },
          { context: staffContext },
        ),
      ),
    );
    // A NUL in the query is no match, never a refusal.
    expect(
      await success(send(`${moderation}/users?q=%00`, {}, staff), searchUsersResultSchema),
    ).toEqual({
      items: [],
    });

    // Resolving stamps the user case's reports.
    expect(
      await success(
        send(
          `${moderation}/cases/user/${subject.id}/resolutions`,
          json("POST", { outcome: "dismissed" }),
          moderator,
        ),
        resolveCaseResultSchema,
      ),
    ).toEqual({ targetType: "user", targetId: subject.id, resolved: 1 });
  });
});

describe("staff actions", () => {
  it("removes and restores a post, mailing the author only after the commit", async () => {
    const [moderator, author] = await Promise.all([withRole("moderator"), withRole("user")]);
    const [{ id: postId }] = await seedPosts(author.id, 1);
    const removal = `${moderation}/posts/${postId}/removals`;

    expect(
      await success(
        send(removal, json("POST", { reason: "spam" }), moderator),
        removePostResultSchema,
      ),
    ).toEqual({ postId, removed: true });
    expect(testEmailSender.send).toHaveBeenCalledTimes(1);
    const [{ removedAt }] = await anonContext.db
      .select({ removedAt: post.removedAt })
      .from(post)
      .where(eq(post.id, postId));
    expect(removedAt).not.toBeNull();
    await failure(send(removal, json("POST", { reason: "spam" }), moderator), 400, "BAD_REQUEST");
    // Length counts UTF-16 units, as on oRPC: 501 emoji is 1002 units, over the 1000 cap.
    await failure(
      send(removal, json("POST", { reason: "😀".repeat(501) }), moderator),
      400,
      "BAD_REQUEST",
    );
    await expect(
      call(
        moderationRouter.removePost,
        { postId, reason: "😀".repeat(501) },
        { context: contextFor(moderator) },
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await failure(
      send(removal, json("POST", { reason: "bad\u0000" }), moderator),
      400,
      "BAD_REQUEST",
      NULL_CHARACTER_MESSAGE,
    );
    await failure(
      send(
        `${moderation}/posts/${randomUUID()}/removals`,
        json("POST", { reason: "spam" }),
        moderator,
      ),
      404,
      "NOT_FOUND",
    );

    const restoration = `${moderation}/posts/${postId}/restorations`;
    for (let repeat = 0; repeat < 2; repeat += 1) {
      expect(
        await success(send(restoration, json("POST", {}), moderator), restorePostResultSchema),
      ).toEqual({
        postId,
        restored: true,
      });
    }
    expect(testEmailSender.send).toHaveBeenCalledTimes(2);
  });

  it("suspends, bans and unbans under the rank guard", async () => {
    const [moderator, staff, target] = await Promise.all([
      withRole("moderator"),
      withRole("staff"),
      withRole("user"),
    ]);
    const suspension = `${moderation}/users/${target.id}/suspensions`;
    const suspended = await success(
      send(suspension, json("POST", { reason: "cool off", durationSeconds: 3600 }), moderator),
      suspendUserResultSchema,
    );
    expect(new Date(suspended.banExpires).getTime()).toBeGreaterThan(Date.now());
    await failure(
      send(suspension, json("POST", { reason: "cool off", durationSeconds: 3599 }), moderator),
      400,
      "BAD_REQUEST",
    );
    await failure(
      send(
        `${moderation}/users/${staff.id}/suspensions`,
        json("POST", { reason: "no", durationSeconds: 3600 }),
        moderator,
      ),
      403,
      "FORBIDDEN",
    );

    expect(
      await success(
        send(`${moderation}/users/${target.id}/unbans`, json("POST", {}), staff),
        unbanUserResultSchema,
      ),
    ).toEqual({ userId: target.id, unbanned: true });
    expect(
      await success(
        send(`${moderation}/users/${target.id}/bans`, json("POST", { reason: "abuse" }), staff),
        banUserResultSchema,
      ),
    ).toEqual({ userId: target.id, banned: true });
    expect(testEmailSender.send).toHaveBeenCalledTimes(3);
  });

  it("purges a link card, refusing a URL that never had one", async () => {
    const moderator = await withRole("moderator");
    const url = "https://example.test/page";
    await anonContext.db.insert(linkCard).values({ url, domain: "example.test", title: "A page" });
    expect(
      await success(
        send(`${moderation}/link-card-purges`, json("POST", { url, reason: "hostile" }), moderator),
        purgeLinkCardResultSchema,
      ),
    ).toEqual({ url, purged: true });
    // A purged card has no title left, so a second purge finds nothing, as on oRPC.
    await failure(
      send(`${moderation}/link-card-purges`, json("POST", { url, reason: "hostile" }), moderator),
      404,
      "NOT_FOUND",
      "This URL has no preview card.",
    );
    await failure(
      send(
        `${moderation}/link-card-purges`,
        json("POST", { url: "https://example.test/nothing", reason: "hostile" }),
        moderator,
      ),
      404,
      "NOT_FOUND",
      "This URL has no preview card.",
    );
    await failure(
      send(
        `${moderation}/link-card-purges`,
        json("POST", { url: "ftp://x.test", reason: "r" }),
        moderator,
      ),
      400,
      "BAD_REQUEST",
    );
  });
});
