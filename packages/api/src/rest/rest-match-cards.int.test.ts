import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  notification,
  post,
  postMatchCard,
  report,
  user,
  userGamingAccount,
} from "@my-tuums/db/schema";
import { api } from "../testing/api.js";
import { insertPostMatchCard } from "../match-card.js";
import {
  cs2MatchCardFixture,
  dota2MatchCardFixture,
  fakeGaming,
  matchCardFixture,
} from "../testing/gaming.js";
import { contextFor, createTestUser, truncateAll, type TestUser } from "../testing/harness.js";
import { waitForBlocked } from "../testing/locks.js";
import { cardScene, create, created, reason, seedLink, type Json } from "../testing/post-cards.js";
import { jsonRequest, restRequest } from "../testing/rest.js";
import { appealToken, closeDb, db, local, matchCardToken } from "../testing/runtime.js";
import {
  cs2MatchCardTokenSchema,
  dota2MatchCardTokenSchema,
  matchCardTokenSchema,
} from "./gaming/contract.js";

/**
 * A Riot, CS2 or Dota 2 match in a post: who may put one there, that creating the post never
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
const riot = { provider: "riot", displayName: "Faker#KR1" } as const;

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

const INVALID = { status: 400, reason: "MATCH_CARD_INVALID" };

describe("a match card's token", () => {
  it("is given for a match of the caller's own, active Riot link only", async () => {
    const [owner, stranger] = await Promise.all([createTestUser(), createTestUser()]);
    const linkId = await seedLink(owner, riot);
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
    const linkId = await seedLink(owner, riot);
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
    const linkId = await seedLink(author, riot);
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
    const linkId = await seedLink(author, riot);
    await seedLink(stranger, riot);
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
    const linkId = await seedLink(author, riot);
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
    await seedLink(author, riot);
    expect(await attempt()).toEqual(INVALID);
    expect(await db.select().from(post)).toEqual([]);
  });

  it("lets an unlink in progress win over the post", async () => {
    const author = await createTestUser();
    const linkId = await seedLink(author, riot);
    const { token } = await tokenFor(author, linkId);
    const unlinking = await local.connect();
    try {
      await unlinking.query("begin");
      await unlinking.query("delete from user_gaming_account where link_id = $1", [linkId]);
      const posting = create(author, { content: "hi", matchCardToken: token });
      await waitForBlocked(local.pool);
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
    const linkId = await seedLink(author, riot);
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
    const linkId = await seedLink(author, riot);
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

describe("where a post's match is shown", () => {
  async function scene() {
    let linkId = "";
    let matchCard: Json = null;
    const made = await cardScene("matchCard", async (author) => {
      linkId = await seedLink(author, riot);
      const granted = await tokenFor(author, linkId);
      matchCard = granted.matchCard;
      return granted.token;
    });
    return { ...made, linkId, matchCard };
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
    const linkId = await seedLink(author, riot);
    const made = await created(author, { content: "from the future" });
    const card = cs2MatchCardFixture();
    await db.insert(postMatchCard).values({
      postId: made.id,
      linkId,
      version: 4,
      game: "cs2",
      matchId: card.matchId,
      matchStartedAt: new Date(),
      card,
    });
    const page = await restRequest(`/api/v1/posts/${made.id}`, {}, author);
    expect(await page.json()).toMatchObject({
      post: {
        content: "from the future",
        matchCard: null,
        cs2MatchCard: null,
        dota2MatchCard: null,
      },
    });
  });
});

describe("a CS2 match", () => {
  const MATCH = "1-0a1b2c3d-0000-4000-8000-0a1b2c3d4e5f";
  const faceit = { provider: "faceit", displayName: "gordon_cs" } as const;
  const mintCs2 = (
    account: TestUser,
    linkId: string,
    matchId = MATCH,
    answers: Parameters<typeof fakeGaming>[0] = {},
  ) =>
    restRequest(
      `/api/v1/me/gaming-accounts/${linkId}/cs2-match-cards`,
      jsonRequest("POST", { matchId }),
      account,
      { gaming: fakeGaming(answers).service },
    );
  async function cs2TokenFor(account: TestUser, linkId: string) {
    const response = await mintCs2(account, linkId);
    expect(response.status).toBe(201);
    return cs2MatchCardTokenSchema.parse(await response.json());
  }

  it("is given for a match of the caller's own FACEIT link only", async () => {
    const [owner, stranger] = await Promise.all([createTestUser(), createTestUser()]);
    const linkId = await seedLink(owner, faceit);
    const riotLink = await seedLink(owner, riot);
    const { token, cs2MatchCard } = await cs2TokenFor(owner, linkId);
    expect(cs2MatchCard).toMatchObject({
      matchId: MATCH,
      matchStartedAt: cs2MatchCard.card.finishedAt,
      card: { matchId: MATCH, map: "de_mirage", result: "win" },
    });
    expect(token).not.toContain(linkId);

    // Neither route takes the other provider's account.
    expect((await mintCs2(owner, riotLink)).status).toBe(404);
    expect((await mint(owner, linkId)).status).toBe(404);
    expect((await mintCs2(stranger, linkId)).status).toBe(404);
    expect((await mintCs2(owner, linkId, "no spaces")).status).toBe(400);
    const missing = await mintCs2(owner, linkId, MATCH, {
      getCs2MatchCard: () => Promise.resolve({ ok: false, error: { code: "NOT_FOUND" } }),
    });
    expect(missing.status).toBe(404);
    const older = await restRequest(
      `/api/v1/me/gaming-accounts/${linkId}/cs2-match-cards`,
      jsonRequest("POST", { matchId: MATCH }),
      owner,
      { gaming: { ...fakeGaming().service, getCs2MatchCard: undefined } },
    );
    expect(await reason(older)).toEqual({ status: 503, reason: "GAMING_UNAVAILABLE" });
  });

  it("is stored whole as version 2, with the end of the map as its time", async () => {
    const author = await createTestUser();
    const linkId = await seedLink(author, faceit);
    const { token, cs2MatchCard } = await cs2TokenFor(author, linkId);
    const made = await created(author, { content: "ace", matchCardToken: token });
    expect(made).toMatchObject({ cs2MatchCard, matchCard: null, steamGameCard: null });
    expect(await db.select().from(postMatchCard)).toMatchObject([
      {
        postId: made.id,
        linkId,
        version: 2,
        game: "cs2",
        matchId: MATCH,
        matchStartedAt: new Date(cs2MatchCard.card.finishedAt),
        card: { v: 1, ...cs2MatchCard.card },
      },
    ]);
  });

  it("is refused on a Riot link, and a Riot match on a FACEIT one, whoever signed it", async () => {
    const author = await createTestUser();
    const [faceitLink, riotLink] = [await seedLink(author, faceit), await seedLink(author, riot)];
    const cs2 = cs2MatchCardFixture();
    const lol = matchCardFixture();
    for (const grant of [
      {
        linkId: riotLink,
        matchCard: {
          version: 2 as const,
          game: "cs2" as const,
          matchId: cs2.matchId,
          matchStartedAt: cs2.finishedAt,
          card: cs2,
        },
      },
      {
        linkId: faceitLink,
        matchCard: {
          version: 1 as const,
          game: lol.game,
          matchId: lol.matchId,
          matchStartedAt: lol.startedAt,
          card: lol,
        },
      },
    ]) {
      const { token } = await matchCardToken.sign({ userId: author.id, ...grant });
      const response = await create(author, { content: "hi", matchCardToken: token });
      expect(await reason(response)).toEqual(INVALID);
    }
    expect(await db.select().from(post)).toEqual([]);
  });

  it("takes no video and no Steam game beside it", async () => {
    const author = await createTestUser();
    const { token } = await cs2TokenFor(author, await seedLink(author, faceit));
    for (const [field, value] of [
      ["videoId", crypto.randomUUID()],
      ["steamGameCardToken", "any"],
    ]) {
      const response = await create(author, {
        content: "hi",
        matchCardToken: token,
        [field]: value,
      });
      expect(response.status).toBe(400);
    }
    expect(await db.select().from(post)).toEqual([]);
  });

  it("shows on posts and quoted posts under its own name, and goes with the link", async () => {
    let linkId = "";
    let cs2MatchCard: Json = null;
    const { author, quote, reader, shown, top } = await cardScene(
      "cs2MatchCard",
      async (account) => {
        linkId = await seedLink(account, faceit);
        const granted = await cs2TokenFor(account, linkId);
        cs2MatchCard = granted.cs2MatchCard;
        return granted.token;
      },
    );
    const found = await shown();
    expect(found.filter(({ cards }) => cards.length > 0).length).toBeGreaterThan(10);
    for (const { path, cards } of found) expect(cards, path).toEqual(cards.map(() => cs2MatchCard));
    // An older client reads `matchCard` alone, and must find no Riot match there.
    const quoting = await restRequest(`/api/v1/posts/${quote.id}`, {}, reader);
    const body = await quoting.text();
    expect(JSON.parse(body)).toMatchObject({
      post: { quoted: { id: top.id, matchCard: null, cs2MatchCard } },
    });
    expect(body).not.toContain(linkId);

    const removed = await restRequest(
      `/api/v1/me/gaming-accounts/${linkId}`,
      { method: "DELETE" },
      author,
      { gaming: fakeGaming().service },
    );
    expect(await removed.json()).toEqual({ removed: true });
    for (const { path, cards } of await shown()) expect(cards, path).toEqual(cards.map(() => null));
    expect(await db.select().from(postMatchCard)).toEqual([]);
  });
});

describe("a Dota 2 match", () => {
  const MATCH = "8612345678";
  const consented = {
    provider: "steam",
    dota2ConsentedAt: new Date(),
    dota2ConsentVersion: "test",
  } as const;
  const WITHDRAW =
    "update user_gaming_account set dota2_consented_at = null, dota2_consent_version = null where link_id = $1";
  const mintDota2 = (
    account: TestUser,
    linkId: string,
    matchId = MATCH,
    answers: Parameters<typeof fakeGaming>[0] = {},
  ) =>
    restRequest(
      `/api/v1/me/gaming-accounts/${linkId}/dota2-match-cards`,
      jsonRequest("POST", { matchId }),
      account,
      { gaming: fakeGaming(answers).service },
    );
  async function dota2TokenFor(account: TestUser, linkId: string) {
    const response = await mintDota2(account, linkId);
    expect(response.status).toBe(201);
    return dota2MatchCardTokenSchema.parse(await response.json());
  }
  const turnOff = (account: TestUser, linkId: string) =>
    restRequest(
      `/api/v1/me/gaming-accounts/${linkId}`,
      jsonRequest("PATCH", { syncDota2: false }),
      account,
      { gaming: fakeGaming().service },
    );

  it("is given for a match of the caller's own Steam link only, while Dota 2 is on", async () => {
    const [owner, stranger] = await Promise.all([createTestUser(), createTestUser()]);
    const linkId = await seedLink(owner, consented);
    const { token, dota2MatchCard } = await dota2TokenFor(owner, linkId);
    expect(dota2MatchCard.card).toMatchObject({ matchId: MATCH, hero: { name: "Anti-Mage" } });
    expect(token).not.toContain(linkId);

    const without = await seedLink(owner, { provider: "steam" });
    const riotLink = await seedLink(owner, riot);
    const asked = fakeGaming();
    for (const [account, link] of [
      [owner, without],
      [owner, riotLink],
      [stranger, linkId],
    ] as const)
      expect((await mintDota2(account, link, MATCH, asked.service)).status).toBe(404);
    expect(asked.calls).toEqual([]);
    expect((await mintDota2(owner, linkId, "0123")).status).toBe(400);
    const missing = await mintDota2(owner, linkId, MATCH, {
      getDota2MatchCard: () => Promise.resolve({ ok: false, error: { code: "NOT_FOUND" } }),
    });
    expect(missing.status).toBe(404);
  });

  it("is stored whole as version 3, and refused on a link of another provider", async () => {
    const author = await createTestUser();
    const linkId = await seedLink(author, consented);
    const { token, dota2MatchCard } = await dota2TokenFor(author, linkId);
    const made = await created(author, { content: "gg", matchCardToken: token });
    expect(made).toMatchObject({
      dota2MatchCard,
      cs2MatchCard: null,
      matchCard: null,
      steamGameCard: null,
    });
    const { card } = dota2MatchCard;
    const stored = {
      version: 3 as const,
      game: "dota2" as const,
      matchId: MATCH,
      card: { v: 1 as const, ...card },
    };
    expect(await db.select().from(postMatchCard)).toMatchObject([
      { ...stored, postId: made.id, linkId, matchStartedAt: new Date(card.startedAt) },
    ]);

    const signed = await matchCardToken.sign({
      userId: author.id,
      linkId: await seedLink(author, riot),
      matchCard: { ...stored, matchStartedAt: card.startedAt },
    });
    const refused = await create(author, { content: "hi", matchCardToken: signed.token });
    expect(await reason(refused)).toEqual(INVALID);
  });

  it("shows on posts and quoted posts under its own name, and goes at once when Dota 2 is turned off", async () => {
    let linkId = "";
    let dota2MatchCard: Json = null;
    const { author, quote, reader, shown, top } = await cardScene(
      "dota2MatchCard",
      async (account) => {
        linkId = await seedLink(account, consented);
        const granted = await dota2TokenFor(account, linkId);
        dota2MatchCard = granted.dota2MatchCard;
        return granted.token;
      },
    );
    const { token } = await dota2TokenFor(author, linkId);
    const found = await shown();
    expect(found.filter(({ cards }) => cards.length > 0).length).toBeGreaterThan(10);
    for (const { path, cards } of found)
      expect(cards, path).toEqual(cards.map(() => dota2MatchCard));
    const body = await (await restRequest(`/api/v1/posts/${quote.id}`, {}, reader)).text();
    expect(JSON.parse(body)).toMatchObject({
      post: { quoted: { id: top.id, matchCard: null, cs2MatchCard: null, dota2MatchCard } },
    });
    expect(body).not.toContain(linkId);

    expect((await turnOff(author, linkId)).status).toBe(200);
    for (const { path, cards } of await shown()) expect(cards, path).toEqual(cards.map(() => null));
    expect(await db.select().from(postMatchCard)).toEqual([]);
    // A match chosen before cannot bring it back.
    expect(await reason(await create(author, { content: "hi", matchCardToken: token }))).toEqual(
      INVALID,
    );
  });

  // Publication started first: the withdrawal waits for the card, then deletes it. Under
  // FOR KEY SHARE, as for the other matches, it would not wait, and the card would survive it.
  it("does not survive a withdrawal made while its post is being published", async () => {
    const author = await createTestUser();
    const linkId = await seedLink(author, consented);
    const postId = crypto.randomUUID();
    const card = dota2MatchCardFixture();
    let [inserted, release] = [() => {}, () => {}];
    const isInserted = new Promise<void>((resolve) => (inserted = resolve));
    const isReleased = new Promise<void>((resolve) => (release = resolve));
    const publishing = db.transaction(async (tx) => {
      await tx.insert(post).values({ id: postId, authorId: author.id, content: "hi" });
      await insertPostMatchCard(tx, postId, {
        userId: author.id,
        linkId,
        matchCard: {
          version: 3,
          game: "dota2",
          matchId: card.matchId,
          matchStartedAt: card.startedAt,
          card,
        },
      });
      inserted();
      await isReleased;
    });
    let withdrawing: Promise<Response> | undefined;
    try {
      await Promise.race([isInserted, publishing]);
      withdrawing = turnOff(author, linkId);
      await waitForBlocked(local.pool);
    } finally {
      release();
      await publishing;
    }
    expect((await withdrawing).status).toBe(200);
    expect(await db.select({ id: post.id }).from(post)).toEqual([{ id: postId }]);
    expect(await db.select().from(postMatchCard)).toEqual([]);
  });

  // The other order, and an unlink: publication waits, then finds the consent or the link gone.
  it.each([
    ["Dota 2 off", WITHDRAW],
    ["an unlink", "delete from user_gaming_account where link_id = $1"],
  ])("lets %s in progress win over the post", async (_case, statement) => {
    const author = await createTestUser();
    const linkId = await seedLink(author, consented);
    const { token } = await dota2TokenFor(author, linkId);
    const changing = await local.connect();
    try {
      await changing.query("begin");
      await changing.query(statement, [linkId]);
      const posting = create(author, { content: "hi", matchCardToken: token });
      await waitForBlocked(local.pool);
      await changing.query("commit");
      expect(await reason(await posting)).toEqual(INVALID);
    } finally {
      await changing.query("rollback");
      changing.release();
    }
    expect(await db.select().from(post)).toEqual([]);
  });
});
