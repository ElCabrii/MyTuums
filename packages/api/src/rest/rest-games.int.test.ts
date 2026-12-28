import { gameFavorite, user } from "@my-tuums/db/schema";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { NULL_CHARACTER_MESSAGE } from "@my-tuums/auth/rules";
import {
  auth,
  closeDb,
  db,
  webOrigin,
  appealToken,
  matchCardToken,
  steamGameCardToken,
} from "../testing/runtime.js";
import {
  createTestUser,
  freshSessionFor,
  setUserBan,
  testEmailSender,
  testMessageNotifier,
  testStorage,
  truncateAll,
  type TestUser,
} from "../testing/harness.js";
import { createLinkFetchTransport } from "../link-card-node.js";
import type { StagedGameRow } from "../games-sync.js";
import { upsertGames } from "../testing/games.js";
import { RATE_LIMITS, type RateLimiter } from "../rate-limit.js";
import { createRateLimiter } from "../testing/rate-limiter.js";
import type { ApiServices, Context } from "../context.js";
import type { ApiFailureEvent } from "../errors.js";
import { MAINTENANCE_MESSAGE } from "../maintenance.js";
import { createRestApp, restOnError } from "./server.js";
import type { RestEnv } from "./middleware.js";
import type { ClientMinimums } from "./client-version.js";
import {
  favoriteGamesPageSchema,
  favoriteResultSchema,
  gamePageSchema,
  gamesPageSchema,
  restErrorSchema,
} from "./contract.js";

/**
 * The REST games surface end to end at the api boundary (plan 004 steps
 * 2/4/5/7): contract + shared middleware + handlers over the real `_test`
 * database and the real Better Auth instance. Every response is parsed
 * against its route schema, signed in and signed out, and every gate is
 * driven to its refusal.
 */

function seedRow(overrides: Partial<StagedGameRow> & { igdbId: number }): StagedGameRow {
  return {
    slug: `game-${overrides.igdbId}`,
    hashtagKey: `game${overrides.igdbId}`,
    name: `Game ${overrides.igdbId}`,
    summary: null,
    coverMediaPath: null,
    coverImageId: null,
    firstReleaseYear: 2010,
    firstReleaseDate: null,
    hypeCount: 0,
    genres: [],
    platforms: [],
    popularityRank: null,
    ...overrides,
  };
}

const SEED: StagedGameRow[] = [
  seedRow({ igdbId: 1, name: "Zelda", popularityRank: 3, firstReleaseYear: 2020 }),
  seedRow({ igdbId: 2, name: "Alpha", popularityRank: 1, firstReleaseYear: 1999 }),
  seedRow({ igdbId: 3, name: "Midway", popularityRank: 2, firstReleaseYear: null }),
  seedRow({ igdbId: 4, name: "Beta", popularityRank: null, firstReleaseYear: 2015 }),
  seedRow({ igdbId: 5, name: "Gamma", popularityRank: 5, firstReleaseYear: 2024 }),
  seedRow({ igdbId: 6, name: "Delta", popularityRank: 4, firstReleaseYear: 2024 }),
  seedRow({ igdbId: 7, name: "Omega", popularityRank: 3, firstReleaseYear: 2001 }),
];

const app = createRestApp();
const linkTransport = createLinkFetchTransport();

let rateLimiter: RateLimiter = createRateLimiter();
let writesBlocked = false;
let failures: ApiFailureEvent[] = [];
let clientMinimums: ClientMinimums = {};

function services(): ApiServices {
  return {
    db,
    webOrigin,
    appealToken,
    matchCardToken,
    steamGameCardToken,
    rateLimiter,
    storage: testStorage,
    videoUploads: null,
    videoJobs: null,
    linkTransport,
    emailSender: testEmailSender,
    messageNotifier: testMessageNotifier,
    writesBlocked,
  };
}

const getSession = (headers: Headers): Promise<Context["session"]> =>
  auth.api.getSession({ headers });

async function rest(path: string, init: RequestInit = {}, testUser?: TestUser): Promise<Response> {
  const headers = new Headers(init.headers);
  if (testUser) headers.set("cookie", `better-auth.session_token=${testUser.sessionCookie}`);
  const request = new Request(`https://mytuums.test${path}`, { ...init, headers });
  return app.fetch(request, {
    services: services(),
    getSession,
    createNativeSession: () => Promise.reject(new Error("These routes mint no native session.")),
    observe: (event) => failures.push(event),
    requestId: "rest-test-request-id",
    clientMinimums,
  });
}

/** One request through the REST app, parsed as its JSON body. */
async function restJson(path: string, init: RequestInit = {}, testUser?: TestUser) {
  const response = await rest(path, init, testUser);
  // The response body is JSON by construction; the schemas below parse it.
  const body = await response.json();
  return { response, body };
}

beforeAll(async () => {
  await truncateAll();
  await upsertGames(db, SEED);
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

describe("GET /api/v1/games", () => {
  it("gates old native versions before resolving the session, while current and web clients pass", async () => {
    clientMinimums = { ios: "1.4.2" };
    try {
      const old = await rest("/api/v1/games", { headers: { "x-mytuums-client": "ios/1.4.1" } });
      expect(old.status).toBe(426);
      expect(await old.json()).toEqual({
        error: {
          code: "CLIENT_TOO_OLD",
          message: "Please update your app.",
          details: { platform: "ios", minimum: "1.4.2" },
        },
      });
      expect(
        (await rest("/api/v1/games", { headers: { "x-mytuums-client": "ios/1.4.2" } })).status,
      ).toBe(200);
      expect(
        (await rest("/api/v1/games", { headers: { "x-mytuums-client": "ios/1.4.2+123" } })).status,
      ).toBe(200);
      expect(
        (await rest("/api/v1/games", { headers: { "x-mytuums-client": "ios/1.4.2-rc.1" } })).status,
      ).toBe(426);
      expect(
        (await rest("/api/v1/games", { headers: { "x-mytuums-client": "ios/1.4.3-rc.1" } })).status,
      ).toBe(200);
      expect((await rest("/api/v1/games")).status).toBe(200);
      const malformed = await rest("/api/v1/games", {
        headers: { "x-mytuums-client": "web/1.0.0" },
      });
      expect(malformed.status).toBe(400);
      expect(await malformed.json()).toMatchObject({ error: { code: "BAD_REQUEST" } });
      expect(
        (await rest("/api/v1/games", { headers: { "x-mytuums-client": "ios/1.4.2-rc..1" } }))
          .status,
      ).toBe(400);
    } finally {
      clientMinimums = {};
    }
  });
  it("serves a signed-out visitor a schema-valid page — the public directory's whole point", async () => {
    const { response, body } = await restJson("/api/v1/games");
    expect(response.status).toBe(200);
    expect(gamesPageSchema.safeParse(body).success).toBe(true);
    const page = gamesPageSchema.parse(body);
    expect(page.items).toHaveLength(7);
    expect(page.nextCursor).toBeNull();
    expect(page.items.map((item) => item.slug)).toEqual([
      "game-2",
      "game-3",
      "game-1",
      "game-7",
      "game-6",
      "game-5",
      "game-4",
    ]);
  });

  it("serves a signed-in visitor the same schema-valid page", async () => {
    const member = await createTestUser();
    const { response, body } = await restJson("/api/v1/games", {}, member);
    expect(response.status).toBe(200);
    expect(gamesPageSchema.safeParse(body).success).toBe(true);
  });

  it("paginates by keyset cursor and narrows by q, with the input limits", async () => {
    const first = await restJson("/api/v1/games?limit=2&sort=name");
    expect(first.response.status).toBe(200);
    const firstPage = gamesPageSchema.parse(first.body);
    expect(firstPage.items.map((item) => item.slug)).toEqual(["game-2", "game-4"]);
    expect(firstPage.nextCursor).toBeTruthy();

    const second = await restJson(
      `/api/v1/games?limit=2&sort=name&cursor=${encodeURIComponent(firstPage.nextCursor!)}`,
    );
    const secondPage = gamesPageSchema.parse(second.body);
    expect(secondPage.items.map((item) => item.slug)).toEqual(["game-6", "game-5"]);

    const searched = await restJson("/api/v1/games?q=alpha");
    expect(gamesPageSchema.parse(searched.body).items.map((item) => item.slug)).toEqual(["game-2"]);

    const tooBig = await rest("/api/v1/games?limit=51");
    expect(tooBig.status).toBe(400);
    expect(restErrorSchema.safeParse(await tooBig.json()).success).toBe(true);
  });

  it("answers a NUL in q with an empty list", async () => {
    const { response, body } = await restJson("/api/v1/games?q=alpha%00");
    expect(response.status).toBe(200);
    expect(gamesPageSchema.parse(body)).toEqual({ items: [], nextCursor: null });
  });
});

it("refuses an outdated client's write before the session, handler, data or rate budget change", async () => {
  const member = await createTestUser();
  const limiter = createRateLimiter();
  const key = `${RATE_LIMITS.favoriteGame.name}:user:${member.id}`;
  await limiter.consume(key, RATE_LIMITS.favoriteGame);
  const before = await db.select().from(gameFavorite).where(eq(gameFavorite.userId, member.id));
  let sessionLookups = 0;
  let rateLimitCalls = 0;
  const handlerWrite = vi.spyOn(db, "execute");
  try {
    const response = await app.fetch(
      new Request("https://mytuums.test/api/v1/me/favorite-games/game-5", {
        method: "PUT",
        headers: {
          cookie: `better-auth.session_token=${member.sessionCookie}`,
          "x-mytuums-client": "ios/1.4.1",
        },
      }),
      {
        services: {
          ...services(),
          rateLimiter: {
            consume(key, policy) {
              rateLimitCalls += 1;
              return limiter.consume(key, policy);
            },
          },
        },
        getSession(headers) {
          sessionLookups += 1;
          return getSession(headers);
        },
        observe: () => {},
        requestId: "old-client-write",
        clientMinimums: { ios: "1.4.2" },
      },
    );
    expect(response.status).toBe(426);
    expect(await response.json()).toMatchObject({ error: { code: "CLIENT_TOO_OLD" } });
    expect(sessionLookups).toBe(0);
    expect(handlerWrite).not.toHaveBeenCalled();
    expect(rateLimitCalls).toBe(0);
    expect(await db.select().from(gameFavorite).where(eq(gameFavorite.userId, member.id))).toEqual(
      before,
    );
    expect((await limiter.consume(key, RATE_LIMITS.favoriteGame)).remaining).toBe(
      RATE_LIMITS.favoriteGame.limit - 2,
    );
  } finally {
    handlerWrite.mockRestore();
  }
});

describe("GET /api/v1/games/{slug}", () => {
  it("returns the game page projection, schema-valid, signed out and in", async () => {
    const member = await createTestUser();
    for (const testUser of [undefined, member] as const) {
      const { response, body } = await restJson("/api/v1/games/game-2", {}, testUser);
      expect(response.status).toBe(200);
      expect(gamePageSchema.safeParse(body).success).toBe(true);
      const page = gamePageSchema.parse(body);
      expect(page).toMatchObject({
        slug: "game-2",
        name: "Alpha",
        firstReleaseYear: 1999,
        viewerHasFavoritedGame: false,
        favoriteCount: 0,
      });
    }
  });

  it("answers 404 in the one error format for an unknown slug — indistinguishable from a hidden one", async () => {
    const { response, body } = await restJson("/api/v1/games/no-such-game");
    expect(response.status).toBe(404);
    const parsed = restErrorSchema.parse(body);
    expect(parsed.error.code).toBe("NOT_FOUND");
  });

  it("refuses a NUL in the slug with 400", async () => {
    const { response, body } = await restJson("/api/v1/games/game-2%00");
    expect(response.status).toBe(400);
    const parsed = restErrorSchema.parse(body);
    expect(parsed.error.code).toBe("BAD_REQUEST");
    expect(parsed.error.message).toBe(NULL_CHARACTER_MESSAGE);
  });

  it("refuses a NUL in any duplicate query value with 400, not just the first", async () => {
    const { response, body } = await restJson("/api/v1/games/game-2?locale=en&locale=en%00");
    expect(response.status).toBe(400);
    expect(restErrorSchema.parse(body).error.code).toBe("BAD_REQUEST");
  });

  it("honours the locale query", async () => {
    const { response, body } = await restJson("/api/v1/games/game-2?locale=fr");
    expect(response.status).toBe(200);
    expect(gamePageSchema.parse(body).slug).toBe("game-2");
    const bad = await rest("/api/v1/games/game-2?locale=de");
    expect(bad.status).toBe(400);
  });
});

describe("PUT/DELETE /api/v1/me/favorite-games/{slug}", () => {
  it("favorites and unfavorites idempotently, schema-valid, per viewer", async () => {
    const member = await createTestUser();

    const put = await restJson("/api/v1/me/favorite-games/game-2", { method: "PUT" }, member);
    expect(put.response.status).toBe(200);
    expect(favoriteResultSchema.parse(put.body)).toEqual({
      slug: "game-2",
      favoriteCount: 1,
      viewerHasFavoritedGame: true,
    });
    // Idempotent: a repeated PUT changes nothing.
    const again = await restJson("/api/v1/me/favorite-games/game-2", { method: "PUT" }, member);
    expect(favoriteResultSchema.parse(again.body).favoriteCount).toBe(1);

    const page = await restJson("/api/v1/games/game-2", {}, member);
    expect(gamePageSchema.parse(page.body).viewerHasFavoritedGame).toBe(true);
    const asOther = await restJson("/api/v1/games/game-2");
    expect(gamePageSchema.parse(asOther.body).viewerHasFavoritedGame).toBe(false);
    expect(gamePageSchema.parse(asOther.body).favoriteCount).toBe(1);

    const del = await restJson("/api/v1/me/favorite-games/game-2", { method: "DELETE" }, member);
    expect(del.response.status).toBe(200);
    expect(favoriteResultSchema.parse(del.body)).toEqual({
      slug: "game-2",
      favoriteCount: 0,
      viewerHasFavoritedGame: false,
    });
    const redel = await restJson("/api/v1/me/favorite-games/game-2", { method: "DELETE" }, member);
    expect(favoriteResultSchema.parse(redel.body).favoriteCount).toBe(0);
  });

  it("answers 401 in the error format when signed out", async () => {
    for (const method of ["PUT", "DELETE"] as const) {
      const { response, body } = await restJson("/api/v1/me/favorite-games/game-2", { method });
      expect(response.status).toBe(401);
      expect(restErrorSchema.parse(body).error.code).toBe("UNAUTHORIZED");
    }
  });

  it("answers 404 for an unknown slug, and 400 for a NUL slug", async () => {
    const member = await createTestUser();
    const missing = await restJson(
      "/api/v1/me/favorite-games/no-such-game",
      { method: "PUT" },
      member,
    );
    expect(missing.response.status).toBe(404);
    expect(restErrorSchema.parse(missing.body).error.code).toBe("NOT_FOUND");

    const nul = await restJson("/api/v1/me/favorite-games/game-2%00", { method: "PUT" }, member);
    expect(nul.response.status).toBe(400);
    expect(restErrorSchema.parse(nul.body).error.message).toBe(NULL_CHARACTER_MESSAGE);
  });
});

describe("GET /api/v1/me/favorite-games", () => {
  it("lists the signed-in user's favorites rail, schema-valid", async () => {
    const member = await createTestUser();
    await rest("/api/v1/me/favorite-games/game-3", { method: "PUT" }, member);
    await rest("/api/v1/me/favorite-games/game-1", { method: "PUT" }, member);

    const { response, body } = await restJson("/api/v1/me/favorite-games", {}, member);
    expect(response.status).toBe(200);
    const page = favoriteGamesPageSchema.parse(body);
    expect(page.items.map((item) => item.slug)).toEqual(["game-1", "game-3"]);
    expect(page.items[0]).toMatchObject({ name: "Zelda", coverMediaPath: null });
  });

  it("answers 401 when signed out", async () => {
    const { response, body } = await restJson("/api/v1/me/favorite-games");
    expect(response.status).toBe(401);
    expect(restErrorSchema.parse(body).error.code).toBe("UNAUTHORIZED");
  });
});

describe("GET /api/v1/users/{username}/favorite-games", () => {
  it("serves another user's public favorites rail", async () => {
    const owner = await createTestUser();
    const viewer = await createTestUser();
    await rest("/api/v1/me/favorite-games/game-3", { method: "PUT" }, owner);
    await rest("/api/v1/me/favorite-games/game-1", { method: "PUT" }, owner);

    const username = owner.session.user.username ?? "";
    const { response, body } = await restJson(
      `/api/v1/users/${encodeURIComponent(username)}/favorite-games`,
      {},
      viewer,
    );
    expect(response.status).toBe(200);
    expect(favoriteGamesPageSchema.safeParse(body).success).toBe(true);
    expect(favoriteGamesPageSchema.parse(body).items.map((item) => item.slug)).toEqual([
      "game-1",
      "game-3",
    ]);
  });

  it("answers 401 when signed out", async () => {
    const owner = await createTestUser();
    const { response, body } = await restJson(
      `/api/v1/users/${owner.session.user.username}/favorite-games`,
    );
    expect(response.status).toBe(401);
    expect(restErrorSchema.parse(body).error.code).toBe("UNAUTHORIZED");
  });

  it("answers 404 NOT_FOUND for an unknown or banned user", async () => {
    const viewer = await createTestUser();
    const missing = await restJson("/api/v1/users/no-such-user/favorite-games", {}, viewer);
    expect(missing.response.status).toBe(404);
    expect(restErrorSchema.parse(missing.body).error.code).toBe("NOT_FOUND");

    const banned = await createTestUser();
    await setUserBan(banned.id, { reason: "test", expiresAt: new Date(Date.now() + 60_000) });
    const hidden = await restJson(
      `/api/v1/users/${banned.session.user.username}/favorite-games`,
      {},
      viewer,
    );
    expect(hidden.response.status).toBe(404);
    expect(restErrorSchema.parse(hidden.body).error.code).toBe("NOT_FOUND");
  });

  it("redacts a private user's rail to an empty page for a non-follower", async () => {
    const owner = await createTestUser();
    const viewer = await createTestUser();
    await rest("/api/v1/me/favorite-games/game-2", { method: "PUT" }, owner);
    await db.update(user).set({ isPrivate: true }).where(eq(user.id, owner.id));

    const { response, body } = await restJson(
      `/api/v1/users/${owner.session.user.username}/favorite-games`,
      {},
      viewer,
    );
    expect(response.status).toBe(200);
    expect(favoriteGamesPageSchema.parse(body)).toEqual({ items: [], nextCursor: null });
  });

  it("refuses a NUL in the username or cursor with 400 BAD_REQUEST", async () => {
    const viewer = await createTestUser();
    const nulUser = await restJson("/api/v1/users/vitest%00/favorite-games", {}, viewer);
    expect(nulUser.response.status).toBe(400);
    expect(restErrorSchema.parse(nulUser.body).error.code).toBe("BAD_REQUEST");

    const nulCursor = await restJson(
      `/api/v1/users/${viewer.session.user.username}/favorite-games?cursor=%00`,
      {},
      viewer,
    );
    expect(nulCursor.response.status).toBe(400);
    expect(restErrorSchema.parse(nulCursor.body).error.code).toBe("BAD_REQUEST");
  });
});

describe("gates", () => {
  it("refuses a session without current legal consent with 403", async () => {
    const member = await createTestUser();
    await db.update(user).set({ legalVersion: "2000-01-01" }).where(eq(user.id, member.id));
    const stale = await freshSessionFor(member);
    const { response, body } = await restJson("/api/v1/me/favorite-games", {}, stale);
    expect(response.status).toBe(403);
    expect(restErrorSchema.parse(body).error.code).toBe("FORBIDDEN");
  });

  it("refuses a session that never completed onboarding with 403", async () => {
    const member = await createTestUser();
    await db.update(user).set({ dateOfBirth: null }).where(eq(user.id, member.id));
    const stale = await freshSessionFor(member);
    const { response, body } = await restJson("/api/v1/me/favorite-games", {}, stale);
    expect(response.status).toBe(403);
    expect(restErrorSchema.parse(body).error.code).toBe("FORBIDDEN");
  });

  it("refuses a banned account's session with 403", async () => {
    const member = await createTestUser();
    await setUserBan(member.id, { reason: "test", expiresAt: new Date(Date.now() + 60_000) });
    const stale = await freshSessionFor(member);
    const { response, body } = await restJson("/api/v1/me/favorite-games", {}, stale);
    expect(response.status).toBe(403);
    expect(restErrorSchema.parse(body).error.code).toBe("FORBIDDEN");
  });

  it("answers 429 with retryAfterSeconds once the favoriteGame budget is spent", async () => {
    rateLimiter = createRateLimiter();
    const member = await createTestUser();
    let last = 0;
    for (let i = 0; i < RATE_LIMITS.favoriteGame.limit; i += 1) {
      const { response } = await restJson(
        "/api/v1/me/favorite-games/game-5",
        { method: "PUT" },
        member,
      );
      last = response.status;
    }
    expect(last).toBe(200);
    const { response, body } = await restJson(
      "/api/v1/me/favorite-games/game-5",
      { method: "PUT" },
      member,
    );
    expect(response.status).toBe(429);
    const parsed = restErrorSchema.parse(body);
    expect(parsed.error.code).toBe("TOO_MANY_REQUESTS");
    const details = z.object({ retryAfterSeconds: z.number() }).parse(parsed.error.details);
    expect(details.retryAfterSeconds).toBeGreaterThan(0);
  });

  it("answers 503 with the maintenance message on writes during maintenance, reads still work", async () => {
    writesBlocked = true;
    try {
      const member = await createTestUser();
      const write = await restJson("/api/v1/me/favorite-games/game-5", { method: "PUT" }, member);
      expect(write.response.status).toBe(503);
      expect(write.response.headers.get("retry-after")).toBe("60");
      const parsed = restErrorSchema.parse(write.body);
      expect(parsed.error.code).toBe("SERVICE_UNAVAILABLE");
      expect(parsed.error.message).toBe(MAINTENANCE_MESSAGE);

      const read = await restJson("/api/v1/games");
      expect(read.response.status).toBe(200);
      expect(gamesPageSchema.safeParse(read.body).success).toBe(true);
    } finally {
      writesBlocked = false;
    }
  });

  it("answers 500 with no details and one content-free log line on an unexpected failure", async () => {
    failures = [];
    rateLimiter = {
      consume: () => Promise.reject(new TypeError("boom")),
    };
    try {
      // A parameterised route: the log line must carry its template, not the
      // caller-supplied slug.
      const { response, body } = await restJson("/api/v1/games/game-2");
      expect(response.status).toBe(500);
      expect(body).toEqual({
        error: { code: "INTERNAL_SERVER_ERROR", message: "Internal server error." },
      });
      expect(failures).toEqual([
        {
          event: "api_failed",
          requestId: "rest-test-request-id",
          procedure: "GET /api/v1/games/:slug",
          error: "TypeError",
          status: 500,
        },
      ]);
    } finally {
      rateLimiter = createRateLimiter();
    }
  });

  it("answers a framework HTTPException below 500 in the error format, without an api_failed log", async () => {
    failures = [];
    // A bare app with the REST error handler: the shared app's catch-all would
    // swallow a test route, and this is the handler's own contract.
    const probe = new Hono<RestEnv>();
    probe.onError(restOnError);
    probe.get("/api/v1/__probe", () => {
      throw new HTTPException(429, { message: "Slow down." });
    });
    const response = await probe.fetch(new Request("https://mytuums.test/api/v1/__probe"), {
      services: services(),
      getSession,
      createNativeSession: () => Promise.reject(new Error("These routes mint no native session.")),
      observe: (event) => failures.push(event),
      requestId: "rest-test-request-id",
    });
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({
      error: { code: "TOO_MANY_REQUESTS", message: "Slow down." },
    });
    expect(failures).toEqual([]);
  });
});

describe("CSRF: cookie-authenticated writes must come from our own origin", () => {
  it("refuses a JSON write from a foreign origin, allows our own and no Origin", async () => {
    const member = await createTestUser();
    const foreign = await rest(
      "/api/v1/me/favorite-games/game-4",
      {
        method: "PUT",
        headers: { "content-type": "application/json", origin: "https://evil.example" },
        body: "{}",
      },
      member,
    );
    expect(foreign.status).toBe(403);
    expect(restErrorSchema.parse(await foreign.json()).error.code).toBe("FORBIDDEN");

    const own = await restJson(
      "/api/v1/me/favorite-games/game-4",
      {
        method: "PUT",
        headers: { "content-type": "application/json", origin: webOrigin },
        body: "{}",
      },
      member,
    );
    expect(own.response.status).toBe(200);

    const noOrigin = await restJson(
      "/api/v1/me/favorite-games/game-4",
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: "{}",
      },
      member,
    );
    expect(noOrigin.response.status).toBe(200);
  });

  it("refuses a multipart write from a foreign origin, allows our own", async () => {
    const member = await createTestUser();
    const boundary = "----resttest";
    const multipart = (origin: string) =>
      rest(
        "/api/v1/me/favorite-games/game-6",
        {
          method: "PUT",
          headers: {
            "content-type": `multipart/form-data; boundary=${boundary}`,
            origin,
          },
          body: `--${boundary}\r\nContent-Disposition: form-data; name="f"\r\n\r\nv\r\n--${boundary}--\r\n`,
        },
        member,
      );

    expect((await multipart("https://evil.example")).status).toBe(403);
    const allowed = await multipart(webOrigin);
    expect(allowed.status).toBe(200);
    expect(favoriteResultSchema.parse(await allowed.json()).slug).toBe("game-6");
  });

  it("sees the session cookie in every spelling Better Auth accepts", async () => {
    const member = await createTestUser();
    // Better Auth trims a cookie's name, so this request is signed in.
    const response = await rest("/api/v1/me/favorite-games/game-4", {
      method: "PUT",
      headers: {
        cookie: `better-auth.session_token =${member.sessionCookie}`,
        origin: "https://evil.example",
      },
    });
    expect(response.status).toBe(403);
    expect(restErrorSchema.parse(await response.json()).error.code).toBe("FORBIDDEN");
  });

  it("treats a signed-out write as unauthenticated, not a CSRF refusal", async () => {
    const response = await rest("/api/v1/me/favorite-games/game-4", {
      method: "PUT",
      headers: { origin: "https://evil.example" },
    });
    expect(response.status).toBe(401);
    expect(restErrorSchema.parse(await response.json()).error.code).toBe("UNAUTHORIZED");
  });

  it("refuses a cookie-authenticated write whose Sec-Fetch-Site is cross-site", async () => {
    const member = await createTestUser();
    const response = await rest(
      "/api/v1/me/favorite-games/game-7",
      { method: "PUT", headers: { "sec-fetch-site": "cross-site" } },
      member,
    );
    expect(response.status).toBe(403);
    expect(restErrorSchema.parse(await response.json()).error.code).toBe("FORBIDDEN");
  });
});

describe("unknown /api/v1 paths", () => {
  it("answer 404 in the error format, not the SPA document", async () => {
    const { response, body } = await restJson("/api/v1/nope");
    expect(response.status).toBe(404);
    expect(restErrorSchema.parse(body).error.code).toBe("NOT_FOUND");
  });
});
