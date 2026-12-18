import { NULL_CHARACTER_MESSAGE } from "@my-tuums/auth/rules";
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createTestUser, freshSessionFor, setUserRole, truncateAll } from "../testing/harness.js";
import { jsonRequest, restRequest } from "../testing/rest.js";
import { closeDb } from "../testing/runtime.js";
import { restRoutes } from "./contract.js";

/**
 * The central NUL refusal (`noNulInput`) on every REST route that reads a JSON
 * body or a query. The walk covers the whole contract, so a new route that
 * skips the guard fails here, whichever family it is in. Multipart bodies and
 * path-only routes are not walked: the guard does not read them.
 */

const NUL = "a\u0000b";

/**
 * Routes that answer a NUL with no match, not a refusal, as their D1 answers
 * did: the search surfaces, the games list, and every route the old `post.list`
 * procedure served (the feeds, ranked snapshots, replies, profile posts and
 * bookmarks). That procedure alone skipped `noNulInput`. They must never fail
 * with a server error for any input.
 */
const NUL_SAFE = new Set<string>([
  "GET /api/v1/games",
  "GET /api/v1/search/typeahead",
  "GET /api/v1/search/users",
  "GET /api/v1/search/posts",
  "GET /api/v1/moderation/users",
  "GET /api/v1/feeds/{feed}",
  "GET /api/v1/feeds/{feed}/snapshots",
  "POST /api/v1/feeds/{feed}/snapshots",
  "GET /api/v1/users/{userId}/posts",
  "GET /api/v1/posts/{postId}/replies",
  "GET /api/v1/posts/{postId}/replies/continuation",
  "GET /api/v1/me/bookmarks",
]);

beforeEach(truncateAll);
afterAll(async () => {
  await truncateAll();
  await closeDb();
});

function concretePath(path: string) {
  return path.replace(/\{(\w+)\}/g, (_match, name: string) => {
    if (name === "feed") return "global";
    if (name === "targetType") return "post";
    return randomUUID();
  });
}

describe("the NUL refusal on every REST route that reads a JSON body or a query", () => {
  it("refuses a NUL in every JSON body or query key with the central message", async () => {
    const admin = await createTestUser();
    await setUserRole(admin.id, "admin");
    const session = await freshSessionFor(admin);

    const walked: string[] = [];
    const unguarded: string[] = [];
    for (const route of restRoutes) {
      // SAFETY: createRoute types each route's request differently; the walk reads
      // only the JSON body and the query, and every query schema is a zod object.
      const request = ("request" in route ? route.request : undefined) as
        | {
            body?: { content: { "application/json"?: unknown } };
            query?: { keyof(): { options: readonly string[] } };
          }
        | undefined;
      const readsJson = request?.body?.content["application/json"] !== undefined;
      if (!readsJson && request?.query === undefined) continue;
      const queryKeys = request?.query?.keyof().options ?? [];

      const label = `${route.method.toUpperCase()} ${route.path}`;
      const method = route.method.toUpperCase();
      const path = concretePath(route.path);
      const search = new URLSearchParams(
        Object.fromEntries((queryKeys.length ? queryKeys : ["nul"]).map((key) => [key, NUL])),
      );
      const response = await restRequest(
        readsJson ? path : `${path}?${search.toString()}`,
        readsJson ? jsonRequest(method, { nul: NUL }) : { method },
        session,
      );
      walked.push(label);

      if (NUL_SAFE.has(label)) {
        if (response.status === 500) unguarded.push(`${label} (server error)`);
        continue;
      }
      const body = await response.json();
      const refused =
        response.status === 400 &&
        JSON.stringify(body) ===
          JSON.stringify({ error: { code: "BAD_REQUEST", message: NULL_CHARACTER_MESSAGE } });
      if (!refused) unguarded.push(`${label} (${response.status})`);
    }

    // The walk must reach the families, not just the first few routes.
    expect(walked.length).toBeGreaterThan(40);
    expect(unguarded).toEqual([]);
  });
});
