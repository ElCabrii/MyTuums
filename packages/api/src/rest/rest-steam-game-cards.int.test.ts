import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  game,
  notification,
  post,
  postSteamGameCard,
  report,
  user,
  userGamingAccount,
} from "@my-tuums/db/schema";
import { insertPostSteamGameCard } from "../steam-game-card.js";
import { api } from "../testing/api.js";
import { fakeGaming } from "../testing/gaming.js";
import { contextFor, createTestUser, truncateAll, type TestUser } from "../testing/harness.js";
import { waitForBlocked } from "../testing/locks.js";
import { cardScene, create, created, reason, seedLink } from "../testing/post-cards.js";
import { jsonRequest, restRequest } from "../testing/rest.js";
import {
  appealToken,
  closeDb,
  db,
  local,
  matchCardToken,
  steamGameCardToken,
} from "../testing/runtime.js";
import { steamGameCardTokenSchema } from "./gaming/contract.js";
import { threadSchema } from "./posts/contract.js";

/**
 * A Steam game in a post: who may put one there, that its counts never outlive the
 * achievements consent, that creating the post never asks Gaming anything, and every
 * place that shows or hides it. The row's own life is in packages/db.
 */

beforeEach(async () => {
  await truncateAll();
  await db.insert(game).values({
    igdbId: 231,
    slug: "half-life",
    hashtagKey: "halflife",
    name: "Half-Life",
    coverMediaPath: "/media/games/231.webp",
  });
});
afterAll(async () => {
  await truncateAll();
  await closeDb();
});

const [HALF_LIFE, NOT_IN_CATALOG, UNMATCHED] = [70, 71, 72];
const steam = { provider: "steam" } as const;
/** With achievements on. */
const counted = {
  ...steam,
  achievementsConsentedAt: new Date(),
  achievementsConsentVersion: "test",
} as const;

const mint = (
  account: TestUser,
  linkId: string,
  appId = HALF_LIFE,
  answers: Parameters<typeof fakeGaming>[0] = {},
) =>
  restRequest(
    `/api/v1/me/gaming-accounts/${linkId}/steam-game-cards`,
    jsonRequest("POST", { appId }),
    account,
    { gaming: fakeGaming(answers).service },
  );
async function tokenFor(account: TestUser, linkId: string, appId?: number) {
  const response = await mint(account, linkId, appId);
  expect(response.status).toBe(201);
  return steamGameCardTokenSchema.parse(await response.json());
}
const setAchievements = (account: TestUser, linkId: string, syncAchievements: boolean) =>
  restRequest(
    `/api/v1/me/gaming-accounts/${linkId}`,
    jsonRequest("PATCH", { syncAchievements }),
    account,
  );

const INVALID = { status: 400, reason: "STEAM_GAME_CARD_INVALID" };
const COPY = {
  appId: HALF_LIFE,
  name: "Half-Life",
  playtimeMinutes: 60,
  achievements: { unlocked: 12, total: 50 },
  capturedAt: "2026-12-24T10:00:00.000Z",
};
/** What the token holds. */
const SIGNED = { ...COPY, igdbId: 231 };
/** What a post shows. */
const CARD = {
  ...COPY,
  game: { slug: "half-life", coverMediaPath: "/media/games/231.webp" },
};

describe("a Steam game card's token", () => {
  it("is given for a game of the caller's own, active Steam link only, hidden or not", async () => {
    const [owner, stranger] = await Promise.all([createTestUser(), createTestUser()]);
    // The defaults: `only_me`, and the library not shown.
    const linkId = await seedLink(owner, counted);
    const response = await mint(owner, linkId);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const text = await response.text();
    for (const secret of [linkId, "Gordon", "igdbId"]) expect(text).not.toContain(secret);
    const { token, expiresAt, steamGameCard } = steamGameCardTokenSchema.parse(JSON.parse(text));
    expect(steamGameCard).toEqual(CARD);
    expect(new Date(expiresAt).getTime() - Date.now()).toBeLessThanOrEqual(10 * 60_000);
    expect(Buffer.from(token.split(".")[0] ?? "", "base64url").toString()).not.toContain("Gordon");
    expect(await db.select().from(postSteamGameCard)).toEqual([]);

    const riot = await seedLink(owner, { provider: "riot" });
    expect((await mint(owner, riot)).status).toBe(404);
    expect((await mint(stranger, linkId)).status).toBe(404);
    // Gaming still answers the counts of an account that has them off.
    const uncounted = await tokenFor(owner, await seedLink(owner, steam));
    expect(uncounted.steamGameCard).toEqual({ ...CARD, achievements: null });
  });

  it("is refused without exactly this game and a date, or an answer", async () => {
    const owner = await createTestUser();
    const linkId = await seedLink(owner, counted);
    expect((await mint(owner, linkId, 0)).status).toBe(400);
    expect((await mint(owner, linkId, 7)).status).toBe(404);

    const item = {
      appId: 71,
      name: "The first game",
      igdbId: null,
      playtimeMinutes: 1,
      playtime2wMinutes: 0,
      lastPlayedAt: null,
    };
    const library = (appId: number, lastSyncedAt: string | null) => () =>
      Promise.resolve({
        ok: true as const,
        data: {
          items: [{ ...item, appId }],
          nextCursor: null,
          sync: { status: "ok" as const, lastSyncedAt, nextRefreshAt: null },
        },
      });
    for (const getSteamLibrary of [
      // A Gaming older than contract 1.5.0 does not know `appId`.
      library(71, CARD.capturedAt),
      library(HALF_LIFE, null),
      () => Promise.resolve({ ok: false as const, error: { code: "NOT_FOUND" as const } }),
    ]) {
      expect((await mint(owner, linkId, HALF_LIFE, { getSteamLibrary })).status).toBe(404);
    }
    const down = () => Promise.reject(new Error("down"));
    expect(await reason(await mint(owner, linkId, HALF_LIFE, { getSteamLibrary: down }))).toEqual({
      status: 503,
      reason: "GAMING_UNAVAILABLE",
    });
  });
});

describe("creating a post with a Steam game", () => {
  it("stores the signed card with its consent, without asking Gaming, and answers with it", async () => {
    const author = await createTestUser();
    const linkId = await seedLink(author, counted);
    const { token } = await tokenFor(author, linkId);
    const made = await created(author, { content: "again", steamGameCardToken: token });
    expect(made).toMatchObject({ steamGameCard: CARD, matchCard: null });
    const [stored] = await db.select().from(postSteamGameCard);
    expect(stored).toMatchObject({
      postId: made.id,
      linkId,
      appId: HALF_LIFE,
      name: "Half-Life",
      igdbId: 231,
      playtimeMinutes: 60,
      achievementsUnlocked: 12,
      achievementsTotal: 50,
      capturedAt: new Date(CARD.capturedAt),
      consentVersion: "2026-12-28.1",
    });
  });

  it("refuses a token that is expired, changed, somebody else's, or of another purpose", async () => {
    const [author, stranger] = await Promise.all([createTestUser(), createTestUser()]);
    const linkId = await seedLink(author, counted);
    const { token } = await tokenFor(author, linkId);
    const grant = { userId: author.id, linkId, steamGameCard: SIGNED };
    const old = await steamGameCardToken.sign(grant, Date.now() - 10 * 60_000);
    const [body = "", signature = ""] = token.split(".");
    const forged = Buffer.from(
      Buffer.from(body, "base64url").toString().replace('"unlocked":12', '"unlocked":50'),
    ).toString("base64url");
    expect(forged).not.toBe(body);
    const startedAt = new Date().toISOString();
    const match = await matchCardToken.sign({
      userId: author.id,
      linkId,
      matchCard: {
        version: 1,
        game: "lol",
        matchId: "EUW1_42",
        matchStartedAt: startedAt,
        card: {
          v: 1,
          matchId: "EUW1_42",
          game: "lol",
          queue: "Ranked",
          patch: "16.24",
          startedAt,
          durationSeconds: 1,
          result: null,
          placement: null,
          unit: null,
          stats: null,
          traits: [],
        },
      },
    });
    expect(await appealToken.verify(token)).toBeNull();
    expect(await reason(await create(author, { content: "hi", matchCardToken: token }))).toEqual({
      status: 400,
      reason: "MATCH_CARD_INVALID",
    });
    for (const [account, steamGameCardToken] of [
      [author, old.token],
      [author, `${forged}.${signature}`],
      [author, match.token],
      [author, "not-a-token"],
      [stranger, token],
    ] as const) {
      expect(await reason(await create(account, { content: "hi", steamGameCardToken }))).toEqual(
        INVALID,
      );
    }
    expect(await db.select().from(post)).toEqual([]);
  });

  it("refuses the game alone, beside a video, or beside a match", async () => {
    const author = await createTestUser();
    const { token: steamGameCardToken } = await tokenFor(author, await seedLink(author, counted));
    for (const [content, others] of [
      ["", {}],
      ["hi", { videoId: crypto.randomUUID() }],
      ["hi", { matchCardToken: "any" }],
    ] as const) {
      const refused = await create(author, { content, ...others, steamGameCardToken });
      expect(refused.status).toBe(400);
      expect(await refused.text()).not.toContain("CARD_INVALID");
    }
    expect(await db.select().from(post)).toEqual([]);
  });

  it("refuses the game, and the post with it, once the link is gone or paused", async () => {
    const author = await createTestUser();
    const linkId = await seedLink(author, counted);
    const { token } = await tokenFor(author, linkId);
    // A request that had passed the session check when the deletion was committed.
    const closing = (deletionRequestedAt: Date | null) =>
      db.update(user).set({ deletionRequestedAt }).where(eq(user.id, author.id));
    await closing(new Date());
    const paused = await api.post
      .create(contextFor(author), { content: "hi", steamGameCardToken: token })
      .then(() => "created", String);
    expect(paused).toContain("This game can no longer be posted");
    await closing(null);

    await db.delete(userGamingAccount);
    await seedLink(author, counted);
    const refused = await create(author, { content: "hi", steamGameCardToken: token });
    expect(await reason(refused)).toEqual(INVALID);
    expect(await db.select().from(post)).toEqual([]);
  });
});

describe("achievements turned off", () => {
  it("refuses counts signed before, and takes a new token, which has none", async () => {
    const author = await createTestUser();
    const linkId = await seedLink(author, counted);
    const { token } = await tokenFor(author, linkId);
    expect((await setAchievements(author, linkId, false)).status).toBe(200);
    const stale = await create(author, { content: "hi", steamGameCardToken: token });
    expect(await reason(stale)).toEqual(INVALID);
    const renewed = await tokenFor(author, linkId);
    const made = await created(author, { content: "hi", steamGameCardToken: renewed.token });
    expect(made.steamGameCard).toEqual({ ...CARD, achievements: null });
  });

  // Publication started first: the withdrawal waits for the card, then erases its counts.
  // Under FOR KEY SHARE, as for a match card, it would not wait, and miss them.
  it("while a post is being published, erases the counts of that post", async () => {
    const author = await createTestUser();
    const linkId = await seedLink(author, counted);
    const postId = crypto.randomUUID();
    let [inserted, release] = [() => {}, () => {}];
    const isInserted = new Promise<void>((resolve) => (inserted = resolve));
    const isReleased = new Promise<void>((resolve) => (release = resolve));
    const publishing = db.transaction(async (tx) => {
      await tx.insert(post).values({ id: postId, authorId: author.id, content: "hi" });
      await insertPostSteamGameCard(tx, postId, {
        userId: author.id,
        linkId,
        steamGameCard: SIGNED,
      });
      inserted();
      await isReleased;
    });
    let withdrawing: Promise<Response> | undefined;
    try {
      await Promise.race([isInserted, publishing]);
      withdrawing = setAchievements(author, linkId, false);
      await waitForBlocked(local.pool);
    } finally {
      release();
      await publishing;
    }
    expect((await withdrawing).status).toBe(200);
    expect(await db.select().from(postSteamGameCard)).toMatchObject([
      { postId, name: "Half-Life", achievementsUnlocked: null, achievementsTotal: null },
    ]);
  });

  // The other order, and an unlink: publication waits, then finds the consent or the link gone.
  it.each([
    [
      "achievements off",
      "update user_gaming_account set achievements_consented_at = null, achievements_consent_version = null where link_id = $1",
    ],
    ["an unlink", "delete from user_gaming_account where link_id = $1"],
  ])("lets %s in progress win over the post", async (_case, statement) => {
    const author = await createTestUser();
    const linkId = await seedLink(author, counted);
    const { token } = await tokenFor(author, linkId);
    const changing = await local.connect();
    try {
      await changing.query("begin");
      await changing.query(statement, [linkId]);
      const posting = create(author, { content: "hi", steamGameCardToken: token });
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

describe("where a post's Steam game is shown", () => {
  async function scene() {
    let linkId = "";
    const made = await cardScene("steamGameCard", async (author) => {
      linkId = await seedLink(author, counted);
      return (await tokenFor(author, linkId)).token;
    });
    return { ...made, linkId };
  }

  it("shows it on every surface, signed out too, and nothing of the link", async () => {
    const { reader, linkId, top, shown } = await scene();
    const found = await shown();
    for (const { path, cards } of found.filter(({ cards }) => cards.length > 0)) {
      expect(cards, path).toEqual(cards.map(() => CARD));
    }
    // Only the reader has bookmarks.
    expect(found.filter(({ cards }) => cards.length === 0).map(({ path }) => path)).toEqual([
      "/api/v1/me/bookmarks",
    ]);
    for (const account of [reader, undefined]) {
      const page = await (await restRequest(`/api/v1/posts/${top.id}`, {}, account)).text();
      expect(JSON.parse(page)).toMatchObject({ post: { steamGameCard: CARD } });
      for (const secret of [linkId, "Gordon", "igdbId", "consentVersion", "2026-12-28.1"]) {
        expect(page).not.toContain(secret);
      }
    }
  });

  it("hides it everywhere while a moderator has the post removed, and never stores it elsewhere", async () => {
    const { reader, top, reply, shown } = await scene();
    const remove = async (removedAt: Date | null) => {
      for (const { id } of [top, reply]) {
        await db.update(post).set({ removedAt }).where(eq(post.id, id));
      }
    };
    await api.moderation.report(contextFor(reader), {
      targetType: "post",
      targetId: top.id,
      reason: "spam",
    });
    const kept = JSON.stringify([
      await db.select().from(report),
      await db.select().from(notification),
    ]);
    expect(kept).toContain("zenith alone");
    expect(kept).not.toContain("Half-Life");

    for (const [removedAt, card] of [
      [new Date(), null],
      [null, CARD],
    ] as const) {
      await remove(removedAt);
      const found = await shown();
      expect(found.some(({ cards }) => cards.length > 0)).toBe(true);
      for (const { path, cards } of found) expect(cards, path).toEqual(cards.map(() => card));
    }
  });

  it("reads the game's page live, and shows a game the catalog does not have", async () => {
    const author = await createTestUser();
    const linkId = await seedLink(author, steam);
    const publish = async (appId: number) => {
      const { token } = await tokenFor(author, linkId, appId);
      return created(author, { content: "hi", steamGameCardToken: token });
    };
    const [matched, later, unmatched] = [
      await publish(HALF_LIFE),
      await publish(NOT_IN_CATALOG),
      await publish(UNMATCHED),
    ];
    const pages = () =>
      Promise.all(
        [matched, later, unmatched].map(async ({ id }) => {
          const response = await restRequest(`/api/v1/posts/${id}`, {}, author);
          return threadSchema.parse(await response.json()).post.steamGameCard?.game;
        }),
      );
    expect([later.steamGameCard?.game, unmatched.steamGameCard?.game]).toEqual([null, null]);
    expect(await pages()).toEqual([CARD.game, null, null]);
    await db.update(game).set({ coverMediaPath: null });
    await db
      .insert(game)
      .values({ igdbId: 999, slug: "added", hashtagKey: "added", name: "Added later" });
    expect(await pages()).toEqual([
      { slug: "half-life", coverMediaPath: null },
      { slug: "added", coverMediaPath: null },
      null,
    ]);
  });
});
