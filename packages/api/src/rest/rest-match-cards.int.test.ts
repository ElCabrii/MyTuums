import { eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  notification,
  post,
  postMatchCard,
  report,
  user,
  userGamingAccount,
} from "@my-tuums/db/schema";
import { z } from "zod";
import { base64Url } from "../native-auth.js";
import { api } from "../testing/api.js";
import { fakeGaming, matchCardFixture } from "../testing/gaming.js";
import { contextFor, createTestUser, truncateAll, type TestUser } from "../testing/harness.js";
import { formRequest, jsonRequest, restRequest } from "../testing/rest.js";
import { appealToken, closeDb, db, local, matchCardToken } from "../testing/runtime.js";
import { matchCardTokenSchema } from "./gaming/contract.js";
import { createPostResultSchema } from "./posts/contract.js";

/**
 * A Riot match in a post: who may put one there, that creating the post never
 * asks Gaming anything, and every place that shows or hides it. The row's own
 * life (unlink, tombstone, 13 months) is in packages/db and content-retention.
 */

beforeEach(truncateAll);
afterAll(async () => {
  await truncateAll();
  await closeDb();
});

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const errorSchema = z.object({
  error: z.object({ details: z.looseObject({ reason: z.string() }).optional() }),
});

type Settings = Partial<typeof userGamingAccount.$inferInsert>;
async function seedLink(owner: TestUser, settings: Settings = {}) {
  const linkId = base64Url(crypto.getRandomValues(new Uint8Array(12)));
  await db.insert(userGamingAccount).values({
    linkId,
    userId: owner.id,
    provider: "riot",
    displayName: "Faker#KR1",
    consentedAt: new Date(),
    consentVersion: "test",
    ...settings,
  });
  return linkId;
}

const mint = (account: TestUser, linkId: string, answers: Parameters<typeof fakeGaming>[0] = {}) =>
  restRequest(
    `/api/v1/me/gaming-accounts/${linkId}/match-cards`,
    jsonRequest("POST", { matchId: "EUW1_42" }),
    account,
    { gaming: fakeGaming(answers).service },
  );
async function tokenFor(account: TestUser, linkId: string) {
  const response = await mint(account, linkId);
  expect(response.status).toBe(201);
  return matchCardTokenSchema.parse(await response.json());
}

/** Creates a post with a Gaming that must not be asked anything. */
async function create(account: TestUser, fields: Record<string, string | File>) {
  const { service, calls } = fakeGaming();
  const response = await restRequest("/api/v1/posts", formRequest(fields), account, {
    gaming: service,
  });
  expect(calls).toEqual([]);
  return response;
}
async function created(account: TestUser, fields: Record<string, string | File>) {
  const response = await create(account, fields);
  expect(response.status).toBe(200);
  return createPostResultSchema.parse(await response.json());
}
async function reason(response: Response) {
  const { error } = errorSchema.parse(await response.json());
  return { status: response.status, reason: error.details?.reason };
}
const INVALID = { status: 400, reason: "MATCH_CARD_INVALID" };

describe("a match card's token", () => {
  it("is given for a match of the caller's own, active Riot link only", async () => {
    const [owner, stranger] = await Promise.all([createTestUser(), createTestUser()]);
    const linkId = await seedLink(owner);
    const before = Date.now();
    const { token, expiresAt, matchCard } = await tokenFor(owner, linkId);
    expect(matchCard).toMatchObject({
      version: 1,
      game: "tft",
      matchId: "EUW1_42",
      card: { matchId: "EUW1_42", placement: 2 },
    });
    expect(new Date(expiresAt).getTime() - before).toBeLessThanOrEqual(11 * 60_000);
    expect(token).not.toContain(linkId);
    expect(await db.select().from(postMatchCard)).toEqual([]);

    const steam = await seedLink(owner, { provider: "steam" });
    expect((await mint(owner, steam)).status).toBe(404);
    expect((await mint(stranger, linkId)).status).toBe(404);
  });

  it("is refused when Gaming has no such match, no answer, or not the contract's shape", async () => {
    const owner = await createTestUser();
    const linkId = await seedLink(owner);
    const missing = await mint(owner, linkId, {
      getMatchCard: () => Promise.resolve({ ok: false, error: { code: "NOT_FOUND" } }),
    });
    expect(missing.status).toBe(404);
    const card = matchCardFixture();
    for (const getMatchCard of [
      () => Promise.reject(new Error("down")),
      () =>
        Promise.resolve({
          ok: true as const,
          data: { ...card, placement: 9, matchStartedAt: card.startedAt },
        }),
    ]) {
      expect(await reason(await mint(owner, linkId, { getMatchCard }))).toEqual({
        status: 503,
        reason: "GAMING_UNAVAILABLE",
      });
    }
  });
});

describe("creating a post with a match", () => {
  it("stores the signed card without asking Gaming, and answers with it", async () => {
    const author = await createTestUser();
    const linkId = await seedLink(author);
    const { token, matchCard } = await tokenFor(author, linkId);
    const made = await created(author, { content: "second place", matchCardToken: token });
    expect(made.matchCard).toEqual(matchCard);
    const [stored] = await db.select().from(postMatchCard);
    expect(stored).toMatchObject({
      postId: made.id,
      linkId,
      version: 1,
      game: "tft",
      matchId: "EUW1_42",
      matchStartedAt: new Date(matchCard.matchStartedAt),
      card: { v: 1, ...matchCard.card },
    });
  });

  it("refuses a token that is expired, changed, or somebody else's", async () => {
    const [author, stranger] = await Promise.all([createTestUser(), createTestUser()]);
    const linkId = await seedLink(author);
    await seedLink(stranger);
    const { token, matchCard } = await tokenFor(author, linkId);
    const { card, ...rest } = matchCard;
    if (rest.version !== 1) throw new Error("unexpected version");
    const old = await matchCardToken.sign(
      {
        userId: author.id,
        linkId,
        matchCard: { ...rest, version: 1, card: { v: 1, ...card } },
      },
      Date.now() - 10 * 60_000,
    );
    const [body = "", signature = ""] = token.split(".");
    const forged = Buffer.from(
      Buffer.from(body, "base64url").toString().replace('"placement":2', '"placement":1'),
    ).toString("base64url");
    expect(forged).not.toBe(body);
    // The same secret signs appeal links: neither token may pass for the other.
    const appeal = await appealToken.sign({
      purpose: "appeal",
      actionId: crypto.randomUUID(),
      userId: author.id,
      nonce: "nonce",
      iat: Math.floor(Date.now() / 1000),
    });
    expect(await appealToken.verify(token)).toBeNull();

    for (const [account, matchCardToken] of [
      [author, old.token],
      [author, `${forged}.${signature}`],
      [author, appeal],
      [author, "not-a-token"],
      [stranger, token],
    ] as const) {
      expect(await reason(await create(account, { content: "hi", matchCardToken }))).toEqual(
        INVALID,
      );
    }
    expect(await db.select().from(post)).toEqual([]);
  });

  it("refuses the match, and the post with it, once the link is gone or paused", async () => {
    const author = await createTestUser();
    const linkId = await seedLink(author);
    const { token } = await tokenFor(author, linkId);
    const attempt = async () =>
      reason(await create(author, { content: "hi", matchCardToken: token }));

    // A request that had passed the session check when the deletion was committed.
    const closing = (deletionRequestedAt: Date | null) =>
      db.update(user).set({ deletionRequestedAt }).where(eq(user.id, author.id));
    await closing(new Date());
    const paused = await api.post
      .create(contextFor(author), { content: "hi", matchCardToken: token })
      .then(() => "created", String);
    expect(paused).toContain("This match can no longer be posted");
    await closing(null);

    await db.delete(userGamingAccount);
    expect(await attempt()).toEqual(INVALID);
    // The same account linked again is a new link, with a new consent.
    await seedLink(author);
    expect(await attempt()).toEqual(INVALID);
    expect(await db.select().from(post)).toEqual([]);
  });

  it("lets an unlink in progress win over the post", async () => {
    const author = await createTestUser();
    const linkId = await seedLink(author);
    const { token } = await tokenFor(author, linkId);
    const unlinking = await local.connect();
    try {
      await unlinking.query("begin");
      await unlinking.query("delete from user_gaming_account where link_id = $1", [linkId]);
      const posting = create(author, { content: "hi", matchCardToken: token });
      await expect
        .poll(
          async () =>
            (
              await db.execute(sql`select 1 from pg_stat_activity
                where datname = current_database() and wait_event_type = 'Lock'`)
            ).rows.length,
          { interval: 10, timeout: 5_000 },
        )
        .toBe(1);
      await unlinking.query("commit");
      expect(await reason(await posting)).toEqual(INVALID);
    } finally {
      await unlinking.query("rollback");
      unlinking.release();
    }
    expect(await db.select().from(post)).toEqual([]);
  });

  it("refuses a match older than the thirteen months a card may last", async () => {
    const author = await createTestUser();
    const linkId = await seedLink(author);
    const startedAt = new Date(Date.now() - 400 * 86_400_000).toISOString();
    const card = matchCardFixture({ startedAt });
    const { token } = await matchCardToken.sign({
      userId: author.id,
      linkId,
      matchCard: {
        version: 1,
        game: card.game,
        matchId: card.matchId,
        matchStartedAt: startedAt,
        card,
      },
    });
    const response = await create(author, { content: "hi", matchCardToken: token });
    expect(await reason(response)).toEqual(INVALID);
  });

  it("needs a text or an image beside the match, also after an edit", async () => {
    const author = await createTestUser();
    const linkId = await seedLink(author);
    const { token } = await tokenFor(author, linkId);
    expect((await create(author, { content: "", matchCardToken: token })).status).toBe(400);
    const videoId = crypto.randomUUID();
    const withVideo = { content: "hi", matchCardToken: token, videoId };
    expect((await create(author, withVideo)).status).toBe(400);
    expect(await db.select().from(post)).toEqual([]);

    const picture = new File([PNG], "a.png", { type: "image/png" });
    const pictured = await created(author, {
      content: "",
      attachments: picture,
      matchCardToken: token,
    });
    expect(pictured.matchCard).not.toBeNull();

    const made = await created(author, { content: "text", matchCardToken: token });
    const emptied = await restRequest(
      `/api/v1/posts/${made.id}`,
      jsonRequest("PATCH", { content: "" }),
      author,
    );
    expect(emptied.status).toBe(400);
  });
});

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

const jsonSchema: z.ZodType<Json> = z.json();

/** The `matchCard` of every copy of this post in an answer, however deep. */
function cardsOf(postId: string, value: Json): Json[] {
  if (Array.isArray(value)) return value.flatMap((item) => cardsOf(postId, item));
  const { data: fields } = z.record(z.string(), jsonSchema).safeParse(value);
  if (!fields) return [];
  const own = fields.id === postId && "attachments" in fields ? [fields.matchCard] : [];
  return [...own, ...Object.values(fields).flatMap((item) => cardsOf(postId, item))];
}

describe("where a post's match is shown", () => {
  /** A post with a match that replies to one, is quoted by another, and is bookmarked. */
  async function scene() {
    const [author, reader] = await Promise.all([createTestUser(), createTestUser()]);
    const linkId = await seedLink(author);
    const { token, matchCard } = await tokenFor(author, linkId);
    const parent = await created(reader, { content: "how did it go?" });
    const top = await created(author, { content: "zenith alone", matchCardToken: token });
    const reply = await created(author, {
      content: "zenith reply",
      parentId: parent.id,
      matchCardToken: token,
    });
    const quote = await created(reader, { content: "look", quotedPostId: top.id });
    for (const { id } of [top, reply]) {
      await api.post.bookmark(contextFor(reader), { postId: id });
    }
    await api.post.repost(contextFor(reader), { postId: top.id });
    const surfaces: [string, string, RequestInit?][] = [
      [top.id, `/api/v1/posts/${top.id}`],
      [reply.id, `/api/v1/posts/${reply.id}`],
      [reply.id, `/api/v1/posts/${parent.id}/replies`],
      [top.id, `/api/v1/posts/${quote.id}`],
      [top.id, "/api/v1/feeds/global"],
      [top.id, "/api/v1/feeds/global/snapshots", jsonRequest("POST", {})],
      [top.id, `/api/v1/users/${author.id}/posts`],
      [reply.id, `/api/v1/users/${author.id}/posts?kind=replies`],
      [top.id, `/api/v1/users/${reader.id}/posts?kind=shares`],
      [top.id, "/api/v1/me/bookmarks"],
      [top.id, "/api/v1/search/posts?q=zenith"],
    ];
    /** What each surface shows a reader and the author, by path. */
    const shown = async () => {
      const found: { path: string; cards: Json[] }[] = [];
      for (const account of [reader, author]) {
        for (const [postId, path, init] of surfaces) {
          const response = await restRequest(path, init, account);
          expect([200, 404], path).toContain(response.status);
          found.push({ path, cards: cardsOf(postId, jsonSchema.parse(await response.json())) });
        }
      }
      return found;
    };
    return { author, reader, linkId, top, reply, matchCard, shown };
  }

  it("shows it on every surface, and nothing of the link", async () => {
    const { reader, linkId, top, matchCard, shown } = await scene();
    const found = await shown();
    // Only the reader has bookmarks.
    for (const { path, cards } of found.filter(({ cards }) => cards.length > 0)) {
      expect(cards, path).toEqual(cards.map(() => matchCard));
    }
    expect(found.filter(({ cards }) => cards.length === 0).map(({ path }) => path)).toEqual([
      "/api/v1/me/bookmarks",
    ]);
    const page = await restRequest(`/api/v1/posts/${top.id}`, {}, reader);
    expect(await page.text()).not.toContain(linkId);
  });

  it.each([
    [
      "a moderator removes the post",
      (ids: string[]) => db.update(post).set({ removedAt: new Date() }).where(eq(post.id, ids[0])),
    ],
    [
      "its author deletes the post",
      (ids: string[]) => db.update(post).set({ deletedAt: new Date() }).where(eq(post.id, ids[0])),
    ],
  ])("hides it everywhere when %s", async (_case, change) => {
    const { top, reply, shown } = await scene();
    for (const id of [top.id, reply.id]) await change([id]);
    const found = await shown();
    expect(found.some(({ cards }) => cards.length > 0)).toBe(true);
    for (const { path, cards } of found) expect(cards, path).toEqual(cards.map(() => null));
  });

  it("keeps the post and loses the match when the account is unlinked", async () => {
    const { author, linkId, top, reader, shown } = await scene();
    const removed = await restRequest(
      `/api/v1/me/gaming-accounts/${linkId}`,
      { method: "DELETE" },
      author,
      { gaming: fakeGaming().service },
    );
    expect(await removed.json()).toEqual({ removed: true });
    for (const { path, cards } of await shown()) {
      expect(cards, path).toEqual(cards.map(() => null));
    }
    const page = await restRequest(`/api/v1/posts/${top.id}`, {}, reader);
    expect(await page.json()).toMatchObject({ post: { content: "zenith alone", matchCard: null } });
  });

  it("copies nothing of it into a report or a notification", async () => {
    const { reader, top } = await scene();
    await api.moderation.report(contextFor(reader), {
      targetType: "post",
      targetId: top.id,
      reason: "spam",
    });
    const reports = await db.select().from(report);
    expect(reports).toHaveLength(1);
    const kept = JSON.stringify([reports, await db.select().from(notification)]);
    expect(kept).toContain("zenith alone");
    expect(kept).not.toContain("EUW1_42");
  });

  it("still shows the post when this release cannot read the card's version", async () => {
    const author = await createTestUser();
    const linkId = await seedLink(author);
    const made = await created(author, { content: "from the future" });
    await db.insert(postMatchCard).values({
      postId: made.id,
      linkId,
      version: 2,
      game: "tft",
      matchId: "EUW1_42",
      matchStartedAt: new Date(),
      card: { v: 2 },
    });
    const page = await restRequest(`/api/v1/posts/${made.id}`, {}, author);
    expect(await page.json()).toMatchObject({
      post: { content: "from the future", matchCard: null },
    });
  });
});
