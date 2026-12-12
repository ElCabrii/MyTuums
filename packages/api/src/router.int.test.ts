import { closeDb } from "./testing/runtime.js";
import { call, isProcedure, type AnyProcedure } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { SimpleCsrfProtectionHandlerPlugin } from "@orpc/server/plugins";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appRouter } from "./router.js";
import type { Context } from "./context.js";
import { LEGAL_CONSENT_REQUIRED_MESSAGE, ONBOARDING_REQUIRED_MESSAGE } from "@my-tuums/auth/rules";
import { user } from "@my-tuums/db/schema";
import { eq } from "drizzle-orm";
import { z } from "zod";
import {
  anonContext,
  contextFor,
  createTestUser,
  freshSessionFor,
  truncateAll,
} from "./testing/harness.js";

beforeAll(async () => {
  await truncateAll();
});

// No per-test rate-limit reset needed here — testing/harness.ts registers
// its own beforeEach that gives every test in this file a fresh, isolated
// RateLimiter automatically (see the comment on `currentTestRateLimiter`).

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

const rpc = new RPCHandler(appRouter, { plugins: [new SimpleCsrfProtectionHandlerPlugin()] });

async function requestRpc(
  path: string,
  input: Record<string, string> | FormData,
  context: Context = anonContext,
) {
  const headers = new Headers({ "x-csrf-token": "orpc" });
  if (!(input instanceof FormData)) headers.set("content-type", "application/json");
  const request = new Request(`https://mytuums.com/rpc/${path}`, {
    method: "POST",
    headers,
    body: input instanceof FormData ? input : JSON.stringify({ json: input }),
  });
  const result = await rpc.handle(request, { prefix: "/rpc", context });
  return result.response ?? new Response(null, { status: 404 });
}

describe("production tabs still using /rpc", () => {
  it("keeps the profile refetch authenticated and returns the old public projection", async () => {
    const account = await createTestUser({ username: "legacyeditor", name: "Open Editor" });
    const input = { username: "legacyeditor" };
    const denied = await requestRpc("user/byUsername", input);
    expect(denied.status).toBe(401);
    expect(await denied.json()).toMatchObject({ json: { code: "UNAUTHORIZED" } });

    const context = contextFor(account);
    const profile = await requestRpc("user/byUsername", input, context);
    expect(profile.status).toBe(200);
    // The old oRPC client reconstructs Date from its metadata, not REST's ISO string.
    const body: unknown = await profile.json();
    expect(body).toMatchObject({
      json: { id: account.id, username: "legacyeditor", name: "Open Editor" },
      meta: [[1, "createdAt"]],
    });
    expect(body).not.toHaveProperty("json.email");

    const missing = await requestRpc("user/byUsername", { username: "missingprofile" }, context);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({
      json: { code: "NOT_FOUND", message: "No such user." },
    });
  });

  it("still serves the public game directory in the old wire format", async () => {
    const list = await requestRpc("game/list", { q: "legacy\u0000search" });
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({ json: { items: [], nextCursor: null } });

    const detail = await requestRpc("game/bySlug", { slug: "missing-game" });
    expect(detail.status).toBe(404);
    expect(await detail.json()).toMatchObject({
      json: { code: "NOT_FOUND", message: "No such game." },
    });
  });

  it("publishes the avatar sent in the production bundle's multipart envelope", async () => {
    const account = await createTestUser({ username: "legacyupload" });
    const context = contextFor(account);
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
      "base64",
    );
    const form = new FormData();
    form.set(
      "data",
      JSON.stringify({
        json: { kind: "avatar", original: {}, display: {} },
        maps: [["original"], ["display"]],
      }),
    );
    form.set("0", new File([png], "original.png", { type: "image/png" }));
    form.set("1", new File([png], "display.png", { type: "image/png" }));

    const upload = await requestRpc("user/uploadImage", form, context);
    expect(upload.status, await upload.clone().text()).toBe(200);
    const { json: image } = z
      .object({
        json: z.object({ kind: z.literal("avatar"), url: z.string(), originalUrl: z.string() }),
      })
      .parse(await upload.json());
    expect(image.url).toMatch(/^\/media\/avatars\/.+\.png$/);
    expect(image.originalUrl).toBe(image.url.replace(/\.png$/, ".orig.png"));
    const profile = await requestRpc("user/byUsername", { username: "legacyupload" }, context);
    expect(await profile.json()).toHaveProperty("json.image", image.url);
  });
});

type RouterTree = { readonly [key: string]: AnyProcedure | RouterTree };

function routerLeaves(router: RouterTree = appRouter, prefix = "") {
  const leaves: { path: string; procedure: AnyProcedure }[] = [];

  for (const [segment, node] of Object.entries(router)) {
    const path = prefix === "" ? segment : `${prefix}.${segment}`;
    if (isProcedure(node)) leaves.push({ path, procedure: node });
    else leaves.push(...routerLeaves(node, path));
  }
  return leaves;
}

describe("the session gate", () => {
  it("refuses an anonymous caller outside the production sessionless inventory", async () => {
    const leaves = routerLeaves();

    expect(leaves.length).toBeGreaterThan(10);

    // The deliberate exceptions. `appealOpen` is capability-gated, not
    // session-gated (a banned user cannot sign in to appeal), and the
    // public-read leaves serve the two anonymous page families: `post.thread`
    // and the reply modes of `post.list` render the public post permalink
    // (0.4.0), and `post.linkCard` renders the cards that thread's posts
    // carry. shortcut: legacy oRPC bridge, remove with it — `game.bySlug`
    // and `game.list` are the old public game directory;
    // its favorites are session-gated.
    const sessionless = new Set([
      "moderation.appealOpen",
      "post.thread",
      "post.list",
      "post.linkCard",
      "game.bySlug",
      "game.list",
    ]);

    expect(leaves.map(({ path }) => path)).toEqual(expect.arrayContaining([...sessionless]));
    for (const { path, procedure } of leaves) {
      if (sessionless.has(path)) continue;
      await expect(
        call(procedure, {}, { context: anonContext }),
        `${path} must demand a session`,
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    }
  }, 30_000);
});

describe("the consent and onboarding gates", () => {
  // `moderation.appealOpen` is the one leaf that must stay reachable without
  // them: a banned account cannot sign in, so its appeal carries no session.
  // The session-optional reads apply the same gates to signed-in callers.
  it("every procedure refuses a session whose account has no current legal consent", async () => {
    const account = await createTestUser();
    await anonContext.db
      .update(user)
      .set({ legalAcceptedAt: null, legalVersion: null })
      .where(eq(user.id, account.id));
    const stale = await freshSessionFor(account);

    for (const { path, procedure } of routerLeaves()) {
      if (path === "moderation.appealOpen") continue;
      await expect(
        call(procedure, {}, { context: contextFor(stale) }),
        `${path} must demand current legal consent`,
      ).rejects.toMatchObject({ code: "FORBIDDEN", message: LEGAL_CONSENT_REQUIRED_MESSAGE });
    }
  }, 30_000);

  it("every procedure refuses a session whose account never finished onboarding", async () => {
    const account = await createTestUser();
    await anonContext.db.update(user).set({ dateOfBirth: null }).where(eq(user.id, account.id));
    const stale = await freshSessionFor(account);

    for (const { path, procedure } of routerLeaves()) {
      if (path === "moderation.appealOpen") continue;
      await expect(
        call(procedure, {}, { context: contextFor(stale) }),
        `${path} must demand a finished onboarding`,
      ).rejects.toMatchObject({ code: "FORBIDDEN", message: ONBOARDING_REQUIRED_MESSAGE });
    }
  }, 30_000);
});
