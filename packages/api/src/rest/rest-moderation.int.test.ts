import { NULL_CHARACTER_MESSAGE } from "@my-tuums/auth/rules";
import {
  appeal,
  linkCard,
  message,
  moderationAction,
  post,
  postAttachment,
  postEdit,
  report as reportRow,
  user,
  userBlock,
} from "@my-tuums/db/schema";
import { desc, eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { z } from "zod";
import { MODERATION_CASE_REPORTS_PAGE_SIZE } from "../constants.js";
import type { ApiServices } from "../context.js";
import { removePostEffect } from "../moderation-actions.js";
import { followUser } from "../follow-lifecycle.js";
import { RATE_LIMITS, type RateLimitPolicy, type RateLimiter } from "../rate-limit.js";
import { api } from "../testing/api.js";
import {
  anonContext,
  contextFor,
  createTestUser,
  freshSessionFor,
  insertModerationAction,
  nextMillisecond,
  seedPosts,
  sessionHeaders,
  setUserBan,
  setUserRole,
  testEmailSender,
  truncateAll,
  type TestUser,
} from "../testing/harness.js";
import { fillProfile } from "../testing/rest.js";
import { appealToken, auth, closeDb, webOrigin } from "../testing/runtime.js";
import { restErrorSchema } from "./contract.js";
import {
  appealPreviewSchema,
  auditLogSchema,
  banUserResultSchema,
  blockedUsersSchema,
  blockResultSchema,
  checkAppealResultSchema,
  moderationCaseReportsSchema,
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
 * every response is parsed against its route schema and compared with what the
 * test did, the role gates and the one signed-out write are
 * pinned, and the appeal budget is shown to be the one the service spends.
 */

const app = createRestApp();
const appeals = "/api/v1/appeals";
const appealChecks = `${appeals}/checks`;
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

it("keeps the signed-out inventory to checking and opening an appeal", async () => {
  const author = await createTestUser();
  const { actionId } = await removedPost(author);

  for (const route of moderationRoutes) {
    if (route.operationId === "openAppeal" || route.operationId === "checkAppeal") continue;
    const path = route.path
      .replace("{userId}", author.id)
      .replace("{postId}", randomUUID())
      .replace("{appealId}", randomUUID())
      .replace("{targetType}", "post")
      .replace("{targetId}", randomUUID());
    await failure(send(path, { method: route.method.toUpperCase() }), 401, "UNAUTHORIZED");
  }

  const token = await appealLink(actionId, author.id);
  await success(send(appealChecks, json("POST", { token })), checkAppealResultSchema);
  const opened = await success(
    send(appeals, json("POST", { token, reason })),
    openAppealResultSchema,
  );
  expect(opened.status).toBe("open");
});

describe("opening an appeal", () => {
  it("spends the report budget, keyed on the presented capability and never on a session or address", async () => {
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
    const [removed] = await anonContext.db.select().from(post).where(eq(post.id, postId));
    expect(preview).toEqual({
      post: {
        id: postId,
        content: removed.content,
        createdAt: removed.createdAt.toISOString(),
        removedReason: "spam",
        attachments: [],
      },
    });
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

  it("lets a moderator review it, and refuses everyone below", async () => {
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

describe("checking an appeal", () => {
  it("refuses exactly what submitting refuses, in the same words, and writes nothing", async () => {
    const { db } = anonContext;
    const author = await withRole("user");
    const stranger = await withRole("user");
    const [{ id: neverRemoved }] = await seedPosts(author.id, 1);

    const open = await removedPost(author);
    const spentLink = await appealLink(open.actionId, author.id);
    await success(
      send(appeals, json("POST", { token: spentLink, reason })),
      openAppealResultSchema,
    );
    const reviewed = await removedPost(author);
    const { appealId } = await success(
      send(appeals, json("POST", { postId: reviewed.postId, reason }), author),
      openAppealResultSchema,
    );
    await db.update(appeal).set({ status: "upheld" }).where(eq(appeal.id, appealId));
    const undone = await removedPost(author);
    await db.update(post).set({ removedAt: null }).where(eq(post.id, undone.postId));
    const deleted = await removedPost(author);
    await db.delete(post).where(eq(post.id, deleted.postId));
    // Last, because `removedPost` returns the newest action there is.
    const superseded = await removedPost(author);
    await insertModerationAction(db, {
      action: "post_removed",
      targetType: "post",
      targetId: superseded.postId,
      createdAt: new Date(Date.now() + 1000),
    });
    const restoration = await insertModerationAction(db, {
      action: "post_restored",
      targetType: "post",
      targetId: neverRemoved,
    });
    const purged = await createTestUser();
    const ban = await insertModerationAction(db, {
      action: "user_banned",
      targetType: "user",
      targetId: purged.id,
    });
    await db.delete(user).where(eq(user.id, purged.id));

    const link = async (actionId: string, account: TestUser) => ({
      token: await appealLink(actionId, account.id),
    });
    const refusals: [Record<string, string>, TestUser | undefined, string][] = [
      [{}, undefined, "Provide either an appeal link or the removed post."],
      [
        { token: spentLink, postId: open.postId },
        author,
        "Provide either an appeal link or the removed post.",
      ],
      [{ token: "not-a-link" }, undefined, "This appeal link is invalid or has expired."],
      [{ postId: open.postId }, undefined, "Unauthorized"],
      [{ postId: open.postId }, stranger, "You can only appeal your own posts."],
      [{ postId: neverRemoved }, author, "This post has no removal to appeal."],
      [await link(open.actionId, stranger), undefined, "This appeal link is no longer valid."],
      [await link(deleted.actionId, author), undefined, "This appeal link is no longer valid."],
      [await link(ban, purged), undefined, "This appeal link is no longer valid."],
      [await link(restoration, author), undefined, "This action can't be appealed."],
      [
        await link(undone.actionId, author),
        undefined,
        "There's nothing to appeal anymore — this action was already undone.",
      ],
      [
        await link(superseded.actionId, author),
        undefined,
        "A newer moderation action has superseded this one.",
      ],
      [{ token: spentLink }, undefined, "This appeal link has already been used."],
      [{ postId: open.postId }, author, "There's already an open appeal for this action."],
      [
        await link(reviewed.actionId, author),
        undefined,
        "This action has already been appealed, and the review is final.",
      ],
    ];
    for (const [body, account, message] of refusals) {
      const check = await send(appealChecks, json("POST", body), account);
      const submit = await send(appeals, json("POST", { ...body, reason }), account);
      const refusal: unknown = await check.json();
      expect(refusal).toMatchObject({ error: { message } });
      expect({ status: check.status, refusal }, message).toEqual({
        status: submit.status,
        refusal: await submit.json(),
      });
    }

    // Only the two appeals opened above.
    expect(await db.select({ id: appeal.id }).from(appeal)).toHaveLength(2);
  });

  it("spends the link's read budget, so reloading the page never uses up the tries at submitting", async () => {
    const author = await createTestUser();
    const { actionId } = await removedPost(author);
    const nonce = randomUUID();
    const token = await appealLink(actionId, author.id, nonce);
    const consumed: [string, RateLimitPolicy][] = [];
    const rateLimiter: RateLimiter = {
      consume: (key, policy) => {
        consumed.push([key, policy]);
        return anonContext.rateLimiter.consume(key, policy);
      },
    };

    for (let load = 0; load <= RATE_LIMITS.report.limit; load += 1) {
      await success(
        send(appealChecks, json("POST", { token }), undefined, { rateLimiter }),
        checkAppealResultSchema,
      );
    }
    expect(new Set(consumed.map(([key]) => key))).toEqual(new Set([`read:appeal:${nonce}`]));
    expect(consumed[0][1]).toEqual(RATE_LIMITS.read);

    // Neither the budget nor the link itself is spent.
    expect(await anonContext.db.select({ id: appeal.id }).from(appeal)).toEqual([]);
    await success(send(appeals, json("POST", { token, reason })), openAppealResultSchema);
  });
});

describe("the per-account budgets", () => {
  it("spend the route's policy on the account key, on every route", async () => {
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
    }
    const table = {
      report: {
        as: member,
        policy: RATE_LIMITS.report,
        rest: ["POST", "/api/v1/reports", { targetType: "post", targetId: id, reason: "spam" }],
      },
      listBlocked: {
        as: member,
        policy: RATE_LIMITS.block,
        rest: ["GET", "/api/v1/me/blocks"],
      },
      blockUser: {
        as: member,
        policy: RATE_LIMITS.block,
        rest: ["PUT", `/api/v1/me/blocks/${staff.id}`],
      },
      unblockUser: {
        as: member,
        policy: RATE_LIMITS.block,
        rest: ["DELETE", `/api/v1/me/blocks/${staff.id}`],
      },
      previewAppeal: {
        as: member,
        policy: RATE_LIMITS.read,
        rest: ["GET", `${appeals}/previews?postId=${id}`],
      },
      reviewAppeal: {
        as: moderator,
        policy: RATE_LIMITS.moderate,
        rest: ["POST", `${appeals}/${id}/reviews`, { outcome: "upheld" }],
      },
      listModerationCases: {
        as: moderator,
        policy: RATE_LIMITS.moderate,
        rest: ["GET", `${moderation}/cases`],
      },
      getModerationCase: {
        as: moderator,
        policy: RATE_LIMITS.moderate,
        rest: ["GET", cases],
      },
      listModerationCaseReports: {
        as: moderator,
        policy: RATE_LIMITS.moderate,
        rest: ["GET", `${cases}/reports`],
      },
      resolveModerationCase: {
        as: moderator,
        policy: RATE_LIMITS.moderate,
        rest: ["POST", `${cases}/resolutions`, { outcome: "dismissed" }],
      },
      removePost: {
        as: moderator,
        policy: RATE_LIMITS.moderate,
        rest: ["POST", `${moderation}/posts/${id}/removals`, { reason: "spam" }],
      },
      restorePost: {
        as: moderator,
        policy: RATE_LIMITS.moderate,
        rest: ["POST", `${moderation}/posts/${id}/restorations`, {}],
      },
      purgeLinkCard: {
        as: moderator,
        policy: RATE_LIMITS.moderate,
        rest: ["POST", `${moderation}/link-card-purges`, { url: "https://x.test/", reason: "r" }],
      },
      suspendUser: {
        as: moderator,
        policy: RATE_LIMITS.moderate,
        rest: [
          "POST",
          `${moderation}/users/${other}/suspensions`,
          { reason: "r", durationSeconds: 3600 },
        ],
      },
      banUser: {
        as: staff,
        policy: RATE_LIMITS.moderate,
        rest: ["POST", `${moderation}/users/${id}/bans`, { reason: "r" }],
      },
      unbanUser: {
        as: staff,
        policy: RATE_LIMITS.moderate,
        rest: ["POST", `${moderation}/users/${id}/unbans`, {}],
      },
      setUserRole: {
        as: staff,
        policy: RATE_LIMITS.moderate,
        rest: ["POST", `${moderation}/users/${id}/role-changes`, { role: "moderator" }],
      },
      listModerationTeam: {
        as: staff,
        policy: RATE_LIMITS.moderate,
        rest: ["GET", `${moderation}/team-members`],
      },
      searchModerationUsers: {
        as: staff,
        policy: RATE_LIMITS.search,
        rest: ["GET", `${moderation}/users?q=a`],
      },
      listModerationActions: {
        as: staff,
        policy: RATE_LIMITS.moderate,
        rest: ["GET", `${moderation}/actions`],
      },
    } satisfies Record<string, BudgetRoute>;
    expect(Object.keys(table).sort()).toEqual(
      moderationRoutes
        .map((route) => route.operationId)
        .filter((name) => name !== "openAppeal" && name !== "checkAppeal")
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
      expect(consumed, name).toEqual(expected);
    }
  });
});

describe("the role gates", () => {
  it("keeps moderator routes from members, and staff routes from moderators", async () => {
    const [member, moderator, staff] = await Promise.all([
      withRole("user"),
      withRole("moderator"),
      withRole("staff"),
    ]);
    const target = randomUUID();
    const moderatorRoutes: [string, string][] = [
      ["GET", `${moderation}/cases`],
      ["GET", `${moderation}/cases/post/${target}`],
      ["GET", `${moderation}/cases/post/${target}/reports`],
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

/** Reports from as many new accounts; four share each millisecond. Returns who, newest first. */
async function seedReports(
  target: Pick<typeof reportRow.$inferInsert, "targetType" | "targetId">,
  count: number,
  fields: (index: number) => Partial<typeof reportRow.$inferInsert> = () => ({}),
) {
  const { db } = anonContext;
  const rows = Array.from({ length: count }, (_, index) => ({
    ...target,
    reporterId: randomUUID(),
    reason: "spam",
    createdAt: new Date(Date.UTC(2026, 0, 1) + Math.floor(index / 4)),
    ...fields(index),
  }));
  await db
    .insert(user)
    .values(
      rows.map(({ reporterId: id }) => ({ id, name: "Reporter", email: `${id}@example.com` })),
    );
  await db.insert(reportRow).values(rows);
  return rows
    .sort((a, b) => +b.createdAt - +a.createdAt || (a.reporterId < b.reporterId ? 1 : -1))
    .map((row) => row.reporterId);
}

/** Every report of a case behind `cursor`, three at a time. */
async function restOfReports(path: string, cursor: string | null, moderator: TestUser) {
  const items: z.output<typeof moderationCaseReportsSchema>["items"] = [];
  while (cursor !== null) {
    const query = new URLSearchParams({ limit: "3", cursor });
    const page = await success(
      send(`${path}/reports?${query.toString()}`, {}, moderator),
      moderationCaseReportsSchema,
    );
    items.push(...page.items);
    cursor = page.nextCursor;
  }
  return items;
}

describe("a case with more reports than one page (issue #574)", () => {
  const size = MODERATION_CASE_REPORTS_PAGE_SIZE;

  it("opens with the newest ones, counts them all, and pages through the rest once each", async () => {
    const [author, moderator] = [await withRole("moderator"), await withRole("moderator")];
    const [{ id: targetId }] = await seedPosts(author.id, 1);
    const path = `${moderation}/cases/post/${targetId}`;
    // The oldest two are the only open ones, so no report on the first page is.
    const expected = await seedReports({ targetType: "post", targetId }, size + 8, (index) =>
      index < 2 ? {} : { resolvedAt: new Date(), resolvedOutcome: "dismissed" },
    );

    const opened = await success(send(path, {}, moderator), moderationCaseSchema);
    expect(opened).toMatchObject({ reportCount: size + 8, openReportCount: 2 });
    expect(opened.reports).toHaveLength(size);
    expect(opened.reports.filter((row) => row.resolvedAt === null)).toEqual([]);

    const rest = await restOfReports(path, opened.reportsNextCursor, moderator);
    expect([...opened.reports, ...rest].map((row) => row.reporterId)).toEqual(expected);

    // Without a cursor the list starts where the case does.
    const first = await success(
      send(`${path}/reports`, {}, moderator),
      moderationCaseReportsSchema,
    );
    expect(first).toEqual({ items: opened.reports, nextCursor: opened.reportsNextCursor });

    // The post's author is a moderator too, and may not read who reported them.
    await failure(send(`${path}/reports`, {}, author), 403, "FORBIDDEN");
  });

  it("copies the evidence of a message's first page only, and still names the media of the rest", async () => {
    const [sender, moderator] = [await withRole("user"), await withRole("moderator")];
    const targetId = randomUUID();
    const path = `${moderation}/cases/message/${targetId}`;
    const voice = {
      id: "voice",
      kind: "voice",
      url: "/media/messages/voice.webm",
      contentType: "audio/webm",
      byteSize: 1,
      position: 0,
      width: null,
      height: null,
      durationMs: 1000,
      video: null,
    };
    const snapshotJson = {
      version: 2,
      reportedMessageId: targetId,
      messages: [
        {
          id: targetId,
          senderId: sender.id,
          senderHandle: null,
          body: "",
          createdAt: new Date().toISOString(),
          attachments: [voice],
        },
      ],
    };
    await seedReports({ targetType: "message", targetId }, size + 1, () => ({ snapshotJson }));

    const opened = await success(send(path, {}, moderator), moderationCaseSchema);
    if (opened.target.kind !== "message") throw new Error("not a message case");
    expect(opened.reports).toHaveLength(size);
    expect(opened.target.evidence.map((item) => item.reporterId)).toEqual(
      opened.reports.map((row) => row.reporterId),
    );

    const rest = await restOfReports(path, opened.reportsNextCursor, moderator);
    expect(rest).toMatchObject([{ snapshotContent: "", snapshotMediaKind: "voice" }]);
  });
});

describe("reports, blocks and the case file", () => {
  it("reports, blocks and unblocks idempotently", async () => {
    const [reporter, other] = await Promise.all([withRole("user"), withRole("user")]);
    const { profile } = await fillProfile(other);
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
    const [{ createdAt: blockedAt }] = await anonContext.db.select().from(userBlock);
    expect(blocked).toEqual({ items: [{ ...profile, blockedAt: blockedAt.toISOString() }] });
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

  it("a queue item, a case, an audit entry and a roster entry carry every field of the contract", async () => {
    const { db } = anonContext;
    const [reporter, author] = [await withRole("user"), await withRole("user")];
    const [moderator, staff] = [await withRole("moderator"), await withRole("staff")];
    const { card, profile } = await fillProfile(author);
    const { card: moderatorCard } = await fillProfile(moderator);
    const { card: staffCard } = await fillProfile(staff);
    const at = (day: number) => new Date(Date.UTC(2026, 0, day));
    const iso = (day: number) => at(day).toISOString();

    // A reply that was edited and removed, quoting a post that was too.
    const [parent, quoted] = await seedPosts(author.id, 2);
    const [target] = await seedPosts(author.id, 1, { parentId: parent.id, createdAt: at(1) });
    const removal = { removedBy: moderator.id, removedAt: at(3) };
    await db
      .update(post)
      .set({ ...removal, content: "target", removedReason: "spam", quotedPostId: quoted.id })
      .where(eq(post.id, target.id));
    await db
      .update(post)
      .set({ editedAt: at(2) })
      .where(eq(post.id, target.id));
    await db
      .update(post)
      .set({ ...removal, content: "quoted", removedReason: "nsfw" })
      .where(eq(post.id, quoted.id));
    await db.insert(postEdit).values([
      { postId: target.id, content: "target before", createdAt: at(2) },
      { postId: quoted.id, content: "quoted before", createdAt: at(1) },
    ]);
    const image = { position: 1, contentType: "image/png", byteSize: 12, width: 3, height: 4 };
    const [targetImage, quotedImage] = [target, quoted].map(({ id }) => ({
      ...image,
      id: `image-${id}`,
      url: `/media/posts/${id}.png`,
    }));
    await db.insert(postAttachment).values([
      { ...image, id: targetImage.id, postId: target.id, mediaPath: targetImage.url },
      { ...image, id: quotedImage.id, postId: quoted.id, mediaPath: quotedImage.url },
    ]);

    // A message, reported with its copy, then deleted.
    await followUser(db, reporter.id, author.id);
    const sent = await api.message.send(contextFor(author), {
      recipientId: reporter.id,
      body: "rude",
    });
    await success(
      send(
        "/api/v1/reports",
        json("POST", { targetType: "message", targetId: sent.id, reason: "harassment" }),
        reporter,
      ),
      reportResultSchema,
    );
    await db
      .update(message)
      .set({ deletedAt: at(6) })
      .where(eq(message.id, sent.id));
    await db.update(reportRow).set({ createdAt: at(5) });

    // The post's case also has a settled report and an open appeal; the newest of them dates it.
    await db.insert(reportRow).values([
      {
        reporterId: reporter.id,
        targetType: "post",
        targetId: target.id,
        reason: "nsfw",
        snapshotText: "target copy",
        createdAt: at(7),
      },
      {
        reporterId: staff.id,
        targetType: "post",
        targetId: target.id,
        reason: "spam",
        createdAt: at(4),
        resolvedAt: at(5),
        resolvedBy: moderator.id,
        resolvedOutcome: "actioned",
        resolutionNote: "seen",
      },
      {
        reporterId: reporter.id,
        targetType: "user",
        targetId: author.id,
        reason: "underage",
        createdAt: at(6),
      },
    ]);
    const [removedAction, roleAction] = await db
      .insert(moderationAction)
      .values([
        {
          action: "post_removed",
          actorId: moderator.id,
          targetType: "post",
          targetId: target.id,
          reason: "spam",
          createdAt: at(3),
        },
        {
          action: "role_changed",
          actorId: staff.id,
          targetType: "user",
          targetId: author.id,
          note: "trusted",
          details: {
            oldRole: "user",
            newRole: "moderator",
            durationSeconds: 60,
            outcome: "done",
            reporterCount: 2,
          },
          createdAt: at(2),
        },
      ])
      .returning();
    const [contest] = await db
      .insert(appeal)
      .values({
        actionId: removedAction.id,
        appellantId: author.id,
        tokenNonce: randomUUID(),
        reason,
        createdAt: at(8),
      })
      .returning();
    const banExpires = new Date(Date.now() + 3_600_000);
    const ban = { banned: true, banReason: "cool off", banExpires };
    await db.update(user).set(ban).where(eq(user.id, author.id));

    const contested = { id: contest.id, reason, createdAt: iso(8) };
    expect(
      await success(send(`${moderation}/cases`, {}, moderator), moderationQueueSchema),
    ).toEqual({
      items: [
        {
          targetType: "post",
          targetId: target.id,
          newestAt: iso(8),
          reportCount: 1,
          reasons: ["nsfw"],
          appeals: [contested],
          preview: {
            kind: "post",
            excerpt: "target",
            truncated: false,
            isReply: true,
            removed: true,
            author: card,
            attachments: [targetImage],
          },
        },
        {
          targetType: "user",
          targetId: author.id,
          newestAt: iso(6),
          reportCount: 1,
          reasons: ["underage"],
          appeals: [],
          preview: {
            kind: "user",
            user: card,
            banned: true,
            banExpires: banExpires.toISOString(),
          },
        },
        {
          targetType: "message",
          targetId: sent.id,
          newestAt: iso(5),
          reportCount: 1,
          reasons: ["harassment"],
          appeals: [],
          preview: {
            kind: "message",
            excerpt: "rude",
            truncated: false,
            deleted: true,
            sender: card,
          },
        },
      ],
      nextCursor: null,
    });

    const caseOf = (targetType: string, targetId: string) =>
      success(
        send(`${moderation}/cases/${targetType}/${targetId}`, {}, moderator),
        moderationCaseSchema,
      );
    const counted = { reportCount: 1, openReportCount: 1, reportsNextCursor: null };
    const open = {
      reporterId: reporter.id,
      snapshotMediaKind: null,
      resolvedAt: null,
      resolvedBy: null,
      resolvedOutcome: null,
      resolutionNote: null,
    };
    expect(await caseOf("post", target.id)).toEqual({
      targetType: "post",
      targetId: target.id,
      reports: [
        { ...open, reason: "nsfw", snapshotContent: "target copy", createdAt: iso(7) },
        {
          reporterId: staff.id,
          reason: "spam",
          snapshotContent: null,
          snapshotMediaKind: null,
          createdAt: iso(4),
          resolvedAt: iso(5),
          resolvedBy: moderator.id,
          resolvedOutcome: "actioned",
          resolutionNote: "seen",
        },
      ],
      ...counted,
      reportCount: 2,
      appeals: [{ ...contested, status: "open" }],
      target: {
        kind: "post",
        id: target.id,
        content: "target",
        createdAt: iso(1),
        parentId: parent.id,
        quotedPostId: quoted.id,
        quoted: {
          id: quoted.id,
          content: "quoted",
          removed: true,
          deleted: false,
          removedReason: "nsfw",
          attachments: [quotedImage],
          author: card,
          editHistory: [{ content: "quoted before", createdAt: iso(1) }],
          editHistoryTruncated: false,
        },
        removedAt: iso(3),
        removedBy: moderator.id,
        removedReason: "spam",
        editedAt: iso(2),
        attachments: [targetImage],
        author: card,
        editHistory: [{ content: "target before", createdAt: iso(2) }],
        editHistoryTruncated: false,
      },
    });
    expect(await caseOf("user", author.id)).toEqual({
      targetType: "user",
      targetId: author.id,
      reports: [{ ...open, reason: "underage", snapshotContent: null, createdAt: iso(6) }],
      ...counted,
      appeals: [],
      target: {
        kind: "user",
        ...profile,
        role: "user",
        ...ban,
        banExpires: banExpires.toISOString(),
      },
    });
    const sender = {
      sender: card,
      senderBanned: true,
      senderBanExpires: banExpires.toISOString(),
    };
    expect(await caseOf("message", sent.id)).toEqual({
      targetType: "message",
      targetId: sent.id,
      reports: [{ ...open, reason: "harassment", snapshotContent: "rude", createdAt: iso(5) }],
      ...counted,
      appeals: [],
      target: {
        kind: "message",
        ...sender,
        message: {
          ...sender,
          id: sent.id,
          conversationId: sent.conversationId,
          body: "rude",
          createdAt: sent.createdAt.toISOString(),
          deletedAt: iso(6),
        },
        evidence: [
          {
            reporterId: reporter.id,
            snapshot: {
              version: 2,
              reportedMessageId: sent.id,
              messages: [
                {
                  id: sent.id,
                  senderId: author.id,
                  senderHandle: card.username,
                  body: "rude",
                  createdAt: sent.createdAt.toISOString(),
                  attachments: [],
                },
              ],
            },
          },
        ],
      },
    });

    expect(await success(send(`${moderation}/actions`, {}, staff), auditLogSchema)).toEqual({
      items: [
        {
          id: removedAction.id,
          action: "post_removed",
          actorId: moderator.id,
          targetType: "post",
          targetPostId: target.id,
          targetUserId: null,
          reason: "spam",
          note: null,
          details: {},
          createdAt: iso(3),
          actor: moderatorCard,
          targetUser: null,
        },
        {
          id: roleAction.id,
          action: "role_changed",
          actorId: staff.id,
          targetType: "user",
          targetPostId: null,
          targetUserId: author.id,
          reason: null,
          note: "trusted",
          details: {
            oldRole: "user",
            newRole: "moderator",
            durationSeconds: 60,
            outcome: "done",
            reporterCount: 2,
          },
          createdAt: iso(2),
          actor: staffCard,
          targetUser: card,
        },
      ],
      nextCursor: null,
    });
    expect(await success(send(`${moderation}/team-members`, {}, staff), teamSchema)).toEqual({
      items: [
        { ...staffCard, role: "staff" },
        { ...moderatorCard, role: "moderator" },
      ],
    });
  });

  it("serves the queue, a case, the audit log and the roster", async () => {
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
      await nextMillisecond();
    }
    await success(
      send(`${moderation}/posts/${postId}/removals`, json("POST", { reason: "spam" }), moderator),
      removePostResultSchema,
    );
    // Newest first; the removal settled the case of `postId`.
    const queue = await success(
      send(`${moderation}/cases?limit=1`, {}, moderator),
      moderationQueueSchema,
    );
    expect(queue.items).toMatchObject([
      { targetType: "user", targetId: subject.id, reportCount: 1, reasons: ["harassment"] },
    ]);
    expect(queue.nextCursor).not.toBeNull();
    const next = await success(
      send(
        `${moderation}/cases?${new URLSearchParams({ cursor: queue.nextCursor ?? "" }).toString()}`,
        {},
        moderator,
      ),
      moderationQueueSchema,
    );
    expect(next).toMatchObject({
      items: [{ targetType: "post", targetId: otherPostId, reportCount: 1, reasons: ["spam"] }],
      nextCursor: null,
    });

    const settled = { resolvedBy: moderator.id, resolvedOutcome: "actioned" };
    const open = { resolvedBy: null, resolvedOutcome: null };
    for (const [targetType, targetId, report] of [
      ["post", postId, { reason: "spam", ...settled }],
      ["user", subject.id, { reason: "harassment", ...open }],
    ] as const) {
      const found = await success(
        send(`${moderation}/cases/${targetType}/${targetId}`, {}, moderator),
        moderationCaseSchema,
      );
      expect(found).toMatchObject({
        targetType,
        targetId,
        reports: [{ reporterId: reporter.id, ...report }],
        appeals: [],
        target: { kind: targetType, id: targetId },
      });
    }
    // A user case wants its id; a post case wants a uuid.
    await failure(send(`${moderation}/cases/post/${author.id}`, {}, moderator), 400, "BAD_REQUEST");
    await failure(
      send(`${moderation}/cases/post/${randomUUID()}`, {}, moderator),
      404,
      "NOT_FOUND",
    );
    // A report outlives its target (a purged account, a tombstone): that case
    // opens as "unavailable" so it can still be read and closed.
    const goneId = randomUUID();
    await anonContext.db
      .insert(reportRow)
      .values({ reporterId: reporter.id, targetType: "post", targetId: goneId, reason: "spam" });
    const gone = await success(
      send(`${moderation}/cases/post/${goneId}`, {}, moderator),
      moderationCaseSchema,
    );
    expect(gone.target).toEqual({ kind: "unavailable" });
    expect(gone.reports).toHaveLength(1);

    const log = await success(send(`${moderation}/actions`, {}, staff), auditLogSchema);
    expect(log).toMatchObject({
      items: [
        {
          action: "post_removed",
          targetPostId: postId,
          reason: "spam",
          actor: { id: moderator.id },
        },
      ],
      nextCursor: null,
    });

    const team = await success(send(`${moderation}/team-members`, {}, staff), teamSchema);
    expect(team.items.map(({ id, role }) => ({ id, role }))).toEqual([
      { id: staff.id, role: "staff" },
      { id: moderator.id, role: "moderator" },
    ]);
    const found = await success(
      send(
        `${moderation}/users?q=${encodeURIComponent(moderator.session.user.username ?? "")}`,
        {},
        staff,
      ),
      searchUsersResultSchema,
    );
    expect(found.items.map(({ id, role }) => ({ id, role }))).toEqual([
      { id: moderator.id, role: "moderator" },
    ]);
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
    // Length counts UTF-16 units: 501 emoji is 1002 units, over the 1000 cap.
    await failure(
      send(removal, json("POST", { reason: "😀".repeat(501) }), moderator),
      400,
      "BAD_REQUEST",
    );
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
    // A purged card has no title left, so a second purge finds nothing.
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
