import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  favoriteResultSchema,
  gamePageSchema,
  gamesPageSchema,
  followedGamePlayersSchema,
  ownGameDataSchema,
  restErrorSchema,
} from "@my-tuums/api/rest/contract";
import { MAINTENANCE_MESSAGE } from "@my-tuums/api/maintenance";
import { RATE_LIMITS } from "@my-tuums/api/rate-limit";
import { createPgWorker } from "./worker-harness.js";

/**
 * The REST games surface over real HTTP through the actual Worker bundle:
 * the /api/v1 mount sits behind the same host/Access admission, request
 * scope and response headers as the rest of the API, with the cookie-write CSRF rule and
 * maintenance mode wired from MAINTENANCE_MODE. Every response is parsed
 * against the contract's schemas.
 */

let worker: Awaited<ReturnType<typeof createPgWorker>>;
let cookie = "";

const ORIGIN = "https://mytuums.com";

async function seedGames(): Promise<void> {
  await worker.database.pool.query(
    `insert into game (igdb_id, slug, hashtag_key, name, summary, cover_media_path,
                       cover_image_id, first_release_year, genres, platforms,
                       popularity_rank, favorite_count, hype_count, first_release_date)
     values
       (1, 'rest-alpha', 'restalpha', 'Rest Alpha', null, null, null, 1999, '{}', '{}', 1, 0, 10, null),
       (2, 'rest-zelda', 'restzelda', 'Rest Zelda', null, null, null, 2020, '{}', '{}', 3, 0, 20, null),
       (3, 'rest-mid', 'restmid', 'Rest Mid', null, null, null, null, '{}', '{}', 2, 0, 5, null)
     on conflict (igdb_id) do nothing`,
  );
}

function authed(
  path: string,
  init: { method?: string; headers?: Record<string, string> } = {},
): Promise<Response> {
  return worker.fetch(path, { method: init.method, headers: { ...init.headers, cookie } });
}

beforeAll(async () => {
  worker = await createPgWorker({ minClientIos: "1.4.2" });
  cookie = await worker.mintSessionCookie();
  await seedGames();
}, 120_000);

afterAll(async () => {
  await worker?.dispose();
});

describe("GET /api/v1/games over the Worker", () => {
  it("enforces the configured native minimum without gating auth", async () => {
    const headers = { "x-mytuums-client": "ios/1.4.1" };
    const response = await worker.fetch("/api/v1/games", { headers });
    expect(response.status).toBe(426);
    expect(await response.json()).toEqual({
      error: {
        code: "CLIENT_TOO_OLD",
        message: "Please update your app.",
        details: { platform: "ios", minimum: "1.4.2" },
      },
    });
    expect((await worker.fetch("/api/auth/get-session", { headers })).status).toBe(200);
  });
  it("serves a signed-out visitor, schema-valid, with the shared response headers", async () => {
    const response = await worker.fetch("/api/v1/games");
    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toBeTruthy();
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const page = gamesPageSchema.parse(await response.json());
    expect(page.items.map((item) => item.slug)).toEqual(["rest-alpha", "rest-mid", "rest-zelda"]);
    expect(page.nextCursor).toBeNull();
  });

  it("serves one game by slug, signed in, schema-valid", async () => {
    const response = await authed("/api/v1/games/rest-zelda");
    expect(response.status).toBe(200);
    const page = gamePageSchema.parse(await response.json());
    expect(page).toMatchObject({ slug: "rest-zelda", name: "Rest Zelda", firstReleaseYear: 2020 });
  });

  it("never lets a cache keep what the caller's own accounts hold of a game", async () => {
    const response = await authed("/api/v1/me/gaming-accounts/games/rest-zelda");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(ownGameDataSchema.parse(await response.json())).toEqual({ status: "ok", items: [] });
  });

  it("never lets a cache keep who the caller follows that has a game", async () => {
    const response = await authed("/api/v1/me/following/games/rest-zelda");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(followedGamePlayersSchema.parse(await response.json())).toMatchObject({ items: [] });
  });

  it("answers unknown games and unknown /api/v1 paths in the one error format", async () => {
    for (const path of ["/api/v1/games/no-such-game", "/api/v1/nope"]) {
      const response = await worker.fetch(path);
      expect(response.status).toBe(404);
      expect(restErrorSchema.parse(await response.json()).error.code).toBe("NOT_FOUND");
    }
  });
});

describe("writes over the Worker", () => {
  it("favorites with our origin, refuses a foreign origin, and requires a session", async () => {
    const foreign = await authed("/api/v1/me/favorite-games/rest-alpha", {
      method: "PUT",
      headers: { origin: "https://evil.example" },
    });
    expect(foreign.status).toBe(403);
    expect(restErrorSchema.parse(await foreign.json()).error.code).toBe("FORBIDDEN");

    const allowed = await authed("/api/v1/me/favorite-games/rest-alpha", {
      method: "PUT",
      headers: { origin: ORIGIN },
    });
    expect(allowed.status).toBe(200);
    expect(favoriteResultSchema.parse(await allowed.json())).toMatchObject({
      slug: "rest-alpha",
      favoriteCount: 1,
      viewerHasFavoritedGame: true,
    });

    const anonymous = await worker.fetch("/api/v1/me/favorite-games/rest-alpha", {
      method: "PUT",
      headers: { origin: "https://evil.example" },
    });
    expect(anonymous.status).toBe(401);

    const listed = await authed("/api/v1/me/favorite-games");
    expect(listed.status).toBe(200);
    const body = z
      .object({ items: z.array(z.object({ slug: z.string() })) })
      .parse(await listed.json());
    expect(body.items.map((item) => item.slug)).toEqual(["rest-alpha"]);
  });

  it("answers 429 once the favoriteGame budget is spent through the real Durable Object", async () => {
    let last = 0;
    for (let i = 0; i <= RATE_LIMITS.favoriteGame.limit; i += 1) {
      const response = await authed("/api/v1/me/favorite-games/rest-mid", {
        method: "PUT",
        headers: { origin: ORIGIN },
      });
      last = response.status;
    }
    expect(last).toBe(429);
  });
});

describe("admission", () => {
  it("refuses another host before any REST route", async () => {
    const response = await worker.fetchOrigin("https://other.example/api/v1/games");
    expect(response.status).toBe(404);
  });
});

describe("maintenance mode", () => {
  it("pauses writes with the maintenance message and keeps reads", async () => {
    const paused = await createPgWorker({ maintenanceMode: "writes-blocked" });
    try {
      const pausedCookie = await paused.mintSessionCookie();
      await paused.database.pool.query(
        `insert into game (igdb_id, slug, hashtag_key, name, summary, cover_media_path,
                           cover_image_id, first_release_year, genres, platforms,
                           popularity_rank, favorite_count, hype_count, first_release_date)
         values (9, 'rest-paused', 'restpaused', 'Rest Paused', null, null, null, 2024, '{}', '{}', 9, 0, 0, null)
         on conflict (igdb_id) do nothing`,
      );
      const write = await paused.fetch("/api/v1/me/favorite-games/rest-paused", {
        method: "PUT",
        headers: { cookie: pausedCookie, origin: ORIGIN },
      });
      expect(write.status).toBe(503);
      expect(write.headers.get("retry-after")).toBe("60");
      const parsed = restErrorSchema.parse(await write.json());
      expect(parsed.error.code).toBe("SERVICE_UNAVAILABLE");
      expect(parsed.error.message).toBe(MAINTENANCE_MESSAGE);

      const read = await paused.fetch("/api/v1/games");
      expect(read.status).toBe(200);
      expect(gamesPageSchema.parse(await read.json()).items[0]?.slug).toBe("rest-paused");
    } finally {
      await paused.dispose();
    }
  });
});
