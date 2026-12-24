import { eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  follow,
  game,
  gamingLinkAttempt,
  gamingSyncIntent,
  user,
  userBlock,
  userGamingAccount,
} from "@my-tuums/db/schema";
import type { GamingInternalService } from "@my-tuums/gaming-contract";
import { z } from "zod";
import { base64Url } from "../native-auth.js";
import { fakeGaming } from "../testing/gaming.js";
import { createTestUser, freshSessionFor, truncateAll, type TestUser } from "../testing/harness.js";
import { jsonRequest, restRequest } from "../testing/rest.js";
import { closeDb, db, local, testHelpers, webOrigin } from "../testing/runtime.js";
import {
  gamingAccountSchema,
  gamingAccountsPageSchema,
  gamingLinkAttemptSchema,
  steamLibraryPageSchema,
  userGamingSchema,
} from "./gaming/contract.js";

/**
 * Linked gaming accounts over the REST app, with MyTuums-Gaming in memory: what
 * a sign-in may publish, who sees what, and that a Gaming outage stays inside
 * the gaming routes. The client's timeouts are in gaming-client.test.ts, the
 * delivery in gaming-sync.int.test.ts, the triggers in packages/db.
 */

beforeEach(truncateAll);
afterAll(async () => {
  await truncateAll();
  await closeDb();
});

const ACCOUNTS = "/api/v1/me/gaming-accounts";
const errorSchema = z.object({
  error: z.object({ code: z.string(), details: z.looseObject({ reason: z.string() }).optional() }),
});

const PROOF = Object.entries({
  ns: "http://specs.openid.net/auth/2.0",
  mode: "id_res",
  op_endpoint: "https://steamcommunity.com/openid/login",
  claimed_id: "https://steamcommunity.com/openid/id/76561190000000000",
  identity: "https://steamcommunity.com/openid/id/76561190000000000",
  return_to: "https://mytuums.test/",
  response_nonce: "2026-12-24T10:00:00Zabc",
  assoc_handle: "1234567890",
  signed: "signed,op_endpoint,claimed_id,identity,return_to,response_nonce,assoc_handle",
  sig: "c2lnbmF0dXJl",
}).map(([name, value]) => [`openid.${name}`, value]);

async function start(account: TestUser, gaming: GamingInternalService) {
  const response = await restRequest(
    `${ACCOUNTS}/link-attempts`,
    jsonRequest("POST", { provider: "steam", consent: true }),
    account,
    { gaming },
  );
  expect(response.status).toBe(201);
  const attempt = gamingLinkAttemptSchema.parse(await response.json());
  const returnTo = new URL(attempt.authorizeUrl).searchParams.get("openid.return_to") ?? "";
  return { ...attempt, returnTo, state: new URL(returnTo).searchParams.get("state") ?? "" };
}

const complete = (
  account: TestUser,
  gaming: GamingInternalService,
  state: string,
  entries: string[][] = PROOF,
) =>
  restRequest(
    `${ACCOUNTS}/link-completions`,
    jsonRequest("POST", { state, entries: [["state", state], ...entries] }),
    account,
    { gaming },
  );

async function refusal(response: Response) {
  const { error } = errorSchema.parse(await response.json());
  return { status: response.status, code: error.code, reason: error.details?.reason };
}

const attempts = () => db.select().from(gamingLinkAttempt);
const intentOf = async (linkId: string) =>
  (await db.select().from(gamingSyncIntent).where(eq(gamingSyncIntent.linkId, linkId))).at(0);

type Settings = Partial<typeof userGamingAccount.$inferInsert>;
async function seedLink(owner: TestUser, settings: Settings = {}) {
  const linkId = base64Url(crypto.getRandomValues(new Uint8Array(12)));
  await db.insert(userGamingAccount).values({
    linkId,
    userId: owner.id,
    provider: "steam",
    displayName: "Stored name",
    consentedAt: new Date(),
    consentVersion: "test",
    ...settings,
  });
  return linkId;
}

/** The same account in a second browser. */
async function otherLogin(account: TestUser): Promise<TestUser> {
  const { cookies } = await (await testHelpers()).login({ userId: account.id });
  const cookie = cookies.find(({ name }) => name === "better-auth.session_token");
  if (!cookie) throw new Error("the sign-in minted no session cookie");
  return freshSessionFor({ ...account, sessionCookie: cookie.value });
}

/** Holds the account's row, as a ban or a deletion does, until `work` is over. */
async function holdingAccount(
  account: TestUser,
  work: (holder: Awaited<ReturnType<typeof local.connect>>) => Promise<void>,
) {
  const holder = await local.connect();
  try {
    await holder.query("begin");
    // Under Postgres's one-second deadlock check, so a wait on a waiting request fails here.
    await holder.query("set local lock_timeout = '500ms'");
    await holder.query('select 1 from "user" where id = $1 for no key update', [account.id]);
    await work(holder);
  } finally {
    await holder.query("rollback");
    holder.release();
  }
}

/** Waits until this many of this file's statements wait for a row. */
const waiting = (count: number) =>
  expect
    .poll(
      async () =>
        (
          await db.execute(sql`select 1 from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'`)
        ).rows.length,
      { interval: 10, timeout: 5_000 },
    )
    .toBe(count);

const readGaming = (
  viewer: TestUser,
  owner: TestUser,
  gaming?: GamingInternalService,
  services: { writesBlocked?: boolean } = {},
) =>
  restRequest(`/api/v1/users/${owner.session.user.username}/gaming`, {}, viewer, {
    gaming,
    ...services,
  });
const readLibrary = (
  viewer: TestUser,
  owner: TestUser,
  gaming: GamingInternalService,
  query = "",
) =>
  restRequest(`/api/v1/users/${owner.session.user.username}/steam-library${query}`, {}, viewer, {
    gaming,
  });

describe("linking", () => {
  it("publishes a private link after a sign-in, and an attempt works once", async () => {
    const account = await createTestUser();
    let expectedReturnTo = "";
    const { service, calls } = fakeGaming({
      linkAccount: async (_call, { proof }) => {
        // Refused at once if the request still held a transaction on the attempt.
        await db.execute(sql`select 1 from gaming_link_attempt for update nowait`);
        if (proof.kind === "steam_openid") {
          ({ expectedReturnTo } = proof);
          expect(proof.params).toEqual(Object.fromEntries(PROOF));
        }
        return {
          ok: true,
          data: { displayName: "Gor\u0000don", created: true, reusedLinkId: null },
        };
      },
    });

    const attempt = await start(account, service);
    expect(attempt.returnTo).toBe(
      `${webOrigin}/settings/gaming/callback/steam?state=${attempt.state}`,
    );
    const [stored] = await attempts();
    expect(stored).toMatchObject({ userId: account.id, status: "pending" });
    expect(JSON.stringify(stored)).not.toContain(attempt.state);

    const response = await complete(account, service, attempt.state);
    expect(response.status).toBe(200);
    const linked = gamingAccountSchema.parse(await response.json());
    expect(linked).toMatchObject({
      linkId: attempt.attemptId,
      displayName: "Gordon",
      visibility: "only_me",
      showRanks: true,
      showLibrary: false,
      showMatches: false,
      publicStatsProfile: false,
    });
    expect(expectedReturnTo).toBe(attempt.returnTo);
    expect(await attempts()).toEqual([]);
    expect(await intentOf(linked.linkId)).toMatchObject({ desiredState: "active", revision: 1 });

    const list = await restRequest(ACCOUNTS, {}, account);
    expect(gamingAccountsPageSchema.parse(await list.json())).toEqual({
      items: [linked],
      nextCursor: null,
    });

    expect(await refusal(await complete(account, service, attempt.state))).toEqual({
      status: 400,
      code: "BAD_REQUEST",
      reason: "LINK_ATTEMPT_INVALID",
    });
    expect(calls.map(({ method }) => method)).toEqual(["beginLink", "linkAccount"]);
  });

  it("refuses an attempt from another account, another login, or after ten minutes", async () => {
    const [account, stranger] = await Promise.all([createTestUser(), createTestUser()]);
    const { service, calls } = fakeGaming();
    const attempt = await start(account, service);
    const invalid = { status: 400, code: "BAD_REQUEST", reason: "LINK_ATTEMPT_INVALID" };

    expect(await refusal(await complete(stranger, service, attempt.state))).toEqual(invalid);
    const second = await otherLogin(account);
    expect(await refusal(await complete(second, service, attempt.state))).toEqual(invalid);

    await db.update(gamingLinkAttempt).set({ expiresAt: new Date(Date.now() - 1000) });
    expect(await refusal(await complete(account, service, attempt.state))).toEqual(invalid);
    // None of them spent it.
    expect(await attempts()).toMatchObject([{ status: "pending" }]);
    expect(calls.map(({ method }) => method)).toEqual(["beginLink"]);
  });

  it.each([
    ["repeated", [...PROOF, ["openid.claimed_id", "https://steamcommunity.com/openid/id/1"]]],
    ["missing", PROOF.filter(([name]) => name !== "openid.sig")],
  ])("refuses a sign-in with a %s field before Gaming sees it", async (_case, entries) => {
    const account = await createTestUser();
    const { service, calls } = fakeGaming();
    const attempt = await start(account, service);
    expect(await refusal(await complete(account, service, attempt.state, entries))).toMatchObject({
      status: 400,
      reason: "PROOF_INVALID",
    });
    expect(await attempts()).toEqual([]);
    expect(calls.map(({ method }) => method)).toEqual(["beginLink"]);
  });

  it.each([
    ["ALREADY_LINKED", 409, "ALREADY_LINKED"],
    ["PROOF_INVALID", 400, "PROOF_INVALID"],
    ["LINK_ENDED", 400, "PROOF_INVALID"],
  ] as const)("ends the attempt when Gaming answers %s", async (code, status, reason) => {
    const account = await createTestUser();
    const { service } = fakeGaming({
      linkAccount: () => Promise.resolve({ ok: false, error: { code } }),
    });
    const attempt = await start(account, service);
    const response = await complete(account, service, attempt.state);
    expect(await refusal(response)).toMatchObject({ status, reason });
    expect(await attempts()).toEqual([]);
    expect(await db.select().from(userGamingAccount)).toEqual([]);
  });

  it("refuses a fourth Steam account and has Gaming undo it", async () => {
    const account = await createTestUser();
    const existing = await Promise.all([seedLink(account), seedLink(account), seedLink(account)]);
    // Another provider's accounts do not count.
    existing.push(await seedLink(account, { provider: "riot" }));
    let sent: string[] = [];
    const { service } = fakeGaming({
      linkAccount: (_call, { existingUserLinkIds }) => {
        sent = existingUserLinkIds;
        return Promise.resolve({
          ok: true,
          data: { displayName: "Fourth", created: true, reusedLinkId: null },
        });
      },
    });
    const attempt = await start(account, service);
    expect(await refusal(await complete(account, service, attempt.state))).toEqual({
      status: 409,
      code: "CONFLICT",
      reason: "LINK_LIMIT",
    });
    expect([...sent].sort()).toEqual([...existing].sort());
    expect(await db.select().from(userGamingAccount)).toHaveLength(4);
    expect(await intentOf(attempt.attemptId)).toMatchObject({ desiredState: "unlinked" });
  });

  it("returns the existing link when the same person links the same account again", async () => {
    const account = await createTestUser();
    const linkId = await seedLink(account, { visibility: "everyone" });
    const { service } = fakeGaming({
      linkAccount: () =>
        Promise.resolve({
          ok: true,
          data: { displayName: "Gordon", created: false, reusedLinkId: linkId },
        }),
    });
    const attempt = await start(account, service);
    const response = await complete(account, service, attempt.state);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ linkId, visibility: "everyone" });
    expect(await db.select().from(userGamingAccount)).toHaveLength(1);
    expect(await attempts()).toEqual([]);
  });

  it("keeps the attempt when Gaming's answer is lost, so the jobs Worker can undo the link", async () => {
    const account = await createTestUser();
    const { service, calls } = fakeGaming({
      linkAccount: () => Promise.reject(new Error("Network connection lost.")),
    });
    const attempt = await start(account, service);
    expect(await refusal(await complete(account, service, attempt.state))).toEqual({
      status: 503,
      code: "SERVICE_UNAVAILABLE",
      reason: "GAMING_UNAVAILABLE",
    });
    expect(calls.filter(({ method }) => method === "linkAccount")).toEqual([
      { method: "linkAccount", linkId: attempt.attemptId },
      { method: "linkAccount", linkId: attempt.attemptId },
    ]);
    expect(await attempts()).toMatchObject([{ linkId: attempt.attemptId, status: "verifying" }]);
    expect(await intentOf(attempt.attemptId)).toBeUndefined();
  });

  it("asks to try later when the person's own unsettled sign-in may hold the account", async () => {
    const [account, stranger] = await Promise.all([createTestUser(), createTestUser()]);
    const lost = fakeGaming({
      linkAccount: () => Promise.reject(new Error("Network connection lost.")),
    });
    const first = await start(account, lost.service);
    expect((await complete(account, lost.service, first.state)).status).toBe(503);

    const { service } = fakeGaming({
      linkAccount: () => Promise.resolve({ ok: false, error: { code: "ALREADY_LINKED" } }),
    });
    const again = await start(account, service);
    expect(await refusal(await complete(account, service, again.state))).toEqual({
      status: 503,
      code: "SERVICE_UNAVAILABLE",
      reason: "GAMING_UNAVAILABLE",
    });
    // Somebody else's unsettled sign-in explains nothing.
    const other = await start(stranger, service);
    expect(await refusal(await complete(stranger, service, other.state))).toMatchObject({
      status: 409,
      reason: "ALREADY_LINKED",
    });
    expect(await attempts()).toMatchObject([{ linkId: first.attemptId, status: "verifying" }]);
  });

  it.each([
    ["a ban", { banned: true }, 403],
    ["a deletion request", { deletionRequestedAt: new Date() }, 403],
    ["signing out", null, 400],
  ])("publishes nothing when %s arrives during the sign-in", async (_case, change, status) => {
    const account = await createTestUser();
    const { service } = fakeGaming({
      linkAccount: async () => {
        if (change) await db.update(user).set(change).where(eq(user.id, account.id));
        else await db.execute(sql`delete from session where user_id = ${account.id}`);
        return { ok: true, data: { displayName: "Late", created: true, reusedLinkId: null } };
      },
    });
    const attempt = await start(account, service);
    expect((await complete(account, service, attempt.state)).status).toBe(status);
    expect(await db.select().from(userGamingAccount)).toEqual([]);
    expect(await intentOf(attempt.attemptId)).toMatchObject({ desiredState: "unlinked" });
  });

  it("lets an account that closes meanwhile end the sign-in, instead of deadlocking with it", async () => {
    const account = await createTestUser();
    const { service } = fakeGaming();
    const { state } = await start(account, service);
    await holdingAccount(account, async (closing) => {
      const linking = complete(account, service, state);
      await waiting(1);
      // The login owns the attempt: ending it must not wait for the sign-in that waits for us.
      await closing.query("delete from session where user_id = $1", [account.id]);
      await closing.query("commit");
      expect(await refusal(await linking)).toMatchObject({ reason: "LINK_ATTEMPT_INVALID" });
    });
    expect(await db.select().from(userGamingAccount)).toEqual([]);
  });

  it("keeps the limit when two sign-ins finish at once", async () => {
    const account = await createTestUser();
    await Promise.all([seedLink(account), seedLink(account)]);
    const { service } = fakeGaming();
    const [one, two] = [await start(account, service), await start(account, service)];
    await holdingAccount(account, async (holder) => {
      const both = [one, two].map(({ state }) => complete(account, service, state));
      await waiting(2);
      await holder.query("commit");
      const statuses = (await Promise.all(both)).map(({ status }) => status);
      expect(statuses.sort()).toEqual([200, 409]);
    });
    expect(await db.select().from(userGamingAccount)).toHaveLength(3);
  });

  it("starts nothing without consent, or while Gaming cannot answer", async () => {
    const account = await createTestUser();
    const begin = (body: { provider: string; consent: boolean }, gaming?: GamingInternalService) =>
      restRequest(`${ACCOUNTS}/link-attempts`, jsonRequest("POST", body), account, { gaming });
    const agreed = { provider: "steam", consent: true };

    expect((await begin({ ...agreed, consent: false }, fakeGaming().service)).status).toBe(400);
    expect(await refusal(await begin(agreed))).toMatchObject({
      status: 503,
      reason: "GAMING_UNAVAILABLE",
    });
    const disabled = fakeGaming({
      beginLink: () => Promise.resolve({ ok: false, error: { code: "PROVIDER_DISABLED" } }),
    });
    expect(await refusal(await begin(agreed, disabled.service))).toMatchObject({
      status: 400,
      reason: "PROVIDER_DISABLED",
    });
    expect(await attempts()).toEqual([]);
  });
});

describe("managing a link", () => {
  it("changes, refreshes and unlinks only the caller's own", async () => {
    const [owner, stranger] = await Promise.all([createTestUser(), createTestUser()]);
    const linkId = await seedLink(owner);
    const { service, calls } = fakeGaming();
    const path = `${ACCOUNTS}/${linkId}`;
    const patch = (account: TestUser, body: { showLibrary?: boolean; visibility?: string }) =>
      restRequest(path, jsonRequest("PATCH", body), account, { gaming: service });
    const refresh = (account: TestUser) =>
      restRequest(`${path}/refreshes`, { method: "POST" }, account, { gaming: service });
    const remove = async (account: TestUser) =>
      (await restRequest(path, { method: "DELETE" }, account, { gaming: service })).json();

    expect((await patch(stranger, { showLibrary: true })).status).toBe(404);
    expect((await refresh(stranger)).status).toBe(404);
    expect(await remove(stranger)).toEqual({ removed: false });
    expect(calls).toEqual([]);

    expect((await patch(owner, {})).status).toBe(400);
    const changed = await patch(owner, { showLibrary: true, visibility: "followers" });
    expect(await changed.json()).toMatchObject({
      linkId,
      showLibrary: true,
      visibility: "followers",
      showRanks: true,
    });
    expect(await intentOf(linkId)).toMatchObject({ desiredState: "active", revision: 2 });

    const queued = await refresh(owner);
    expect(queued.status).toBe(202);
    expect(await queued.json()).toMatchObject({ status: "queued" });

    expect(await remove(owner)).toEqual({ removed: true });
    expect(await remove(owner)).toEqual({ removed: false });
    expect(await intentOf(linkId)).toMatchObject({ desiredState: "unlinked" });
    expect(calls).toEqual([
      { method: "requestRefresh", linkId },
      { method: "unlinkAccount", linkId },
    ]);
  });

  it("changes nothing once the account is being deleted", async () => {
    const owner = await createTestUser();
    const linkId = await seedLink(owner);
    // A request that had passed the session check when the deletion was committed.
    await db.update(user).set({ deletionRequestedAt: new Date() }).where(eq(user.id, owner.id));
    const { service, calls } = fakeGaming();
    for (const [path, init] of [
      [`${ACCOUNTS}/link-attempts`, jsonRequest("POST", { provider: "steam", consent: true })],
      [`${ACCOUNTS}/${linkId}`, jsonRequest("PATCH", { showLibrary: true })],
      [`${ACCOUNTS}/${linkId}`, { method: "DELETE" }],
      [`${ACCOUNTS}/${linkId}/refreshes`, { method: "POST" }],
    ] as const) {
      expect((await restRequest(path, init, owner, { gaming: service })).status, path).toBe(403);
    }
    expect(calls).toEqual([]);
    expect(await db.select().from(userGamingAccount)).toMatchObject([{ showLibrary: false }]);
  });

  it("passes on the refresh cooldown, and unlinks even while Gaming is down", async () => {
    const owner = await createTestUser();
    const linkId = await seedLink(owner);
    const { service } = fakeGaming({
      requestRefresh: () =>
        Promise.resolve({ ok: false, error: { code: "COOLDOWN", retryAfterSeconds: 840 } }),
      unlinkAccount: () => Promise.reject(new Error("down")),
    });
    const path = `${ACCOUNTS}/${linkId}`;
    const cooling = await restRequest(`${path}/refreshes`, { method: "POST" }, owner, {
      gaming: service,
    });
    expect(cooling.status).toBe(429);
    expect(await cooling.json()).toMatchObject({
      error: {
        code: "TOO_MANY_REQUESTS",
        details: { reason: "REFRESH_COOLDOWN", retryAfterSeconds: 840 },
      },
    });
    const removed = await restRequest(path, { method: "DELETE" }, owner, { gaming: service });
    expect(await removed.json()).toEqual({ removed: true });
    expect(await intentOf(linkId)).toMatchObject({ desiredState: "unlinked" });
  });
});

describe("a profile's gaming accounts", () => {
  it("asks Gaming only about links this viewer may see", async () => {
    const [owner, follower, stranger] = await Promise.all([
      createTestUser(),
      createTestUser(),
      createTestUser(),
    ]);
    await db.insert(follow).values({ followerId: follower.id, followingId: owner.id });
    const open = await seedLink(owner, { visibility: "everyone" });
    const followers = await seedLink(owner, { visibility: "followers" });
    const hidden = await seedLink(owner);
    const asked: string[][] = [];
    const { service } = fakeGaming({
      getUserGamingSummary: (_call, { linkIds }) => {
        asked.push([...linkIds].sort());
        return Promise.resolve({ ok: true, data: { accounts: [] } });
      },
    });
    for (const viewer of [stranger, follower, owner]) {
      expect((await readGaming(viewer, owner, service)).status).toBe(200);
    }
    expect(asked).toEqual([[open], [open, followers].sort(), [open, followers, hidden].sort()]);
  });

  it("answers 404 or an empty list without calling Gaming when nothing may be seen", async () => {
    const [owner, viewer] = await Promise.all([createTestUser(), createTestUser()]);
    const { service, calls } = fakeGaming();
    await seedLink(owner);
    const empty = await readGaming(viewer, owner, service);
    expect(await empty.json()).toEqual({ status: "ok", accounts: [] });

    await db.update(userGamingAccount).set({ visibility: "everyone", showLibrary: true });
    const change = (settings: Partial<typeof user.$inferInsert>) =>
      db.update(user).set(settings).where(eq(user.id, owner.id));
    const expectHidden = async (why: string) => {
      expect((await readGaming(viewer, owner, service)).status, why).toBe(404);
      expect((await readLibrary(viewer, owner, service)).status, why).toBe(404);
    };
    await change({ isPrivate: true });
    await expectHidden("private");
    await change({ isPrivate: false, banned: true });
    await expectHidden("banned");
    await change({ banned: false, deletionRequestedAt: new Date() });
    await expectHidden("closing");
    await change({ deletionRequestedAt: null });
    for (const [blocker, blocked] of [
      [owner, viewer],
      [viewer, owner],
    ]) {
      await db.insert(userBlock).values({ blockerId: blocker.id, blockedId: blocked.id });
      await expectHidden("blocked");
      await db.delete(userBlock);
    }
    expect(calls).toEqual([]);
  });

  it("shows the library counts to others only when the owner shares the library", async () => {
    const [owner, viewer] = await Promise.all([createTestUser(), createTestUser()]);
    const linkId = await seedLink(owner, { visibility: "everyone" });
    const { service, calls } = fakeGaming();
    const card = async (account: TestUser) =>
      userGamingSchema.parse(await (await readGaming(account, owner, service)).json()).accounts[0];

    expect(await card(viewer)).toEqual({
      linkId,
      provider: "steam",
      displayName: "Live name",
      showsLibrary: false,
      steam: null,
      sync: null,
    });
    const counts = { steam: { gameCount: 2, totalPlaytimeMinutes: 90 }, showsLibrary: true };
    expect(await card(owner)).toMatchObject(counts);
    expect((await readLibrary(viewer, owner, service)).status).toBe(404);
    expect(calls.some(({ method }) => method === "getSteamLibrary")).toBe(false);

    await db.update(userGamingAccount).set({ showLibrary: true });
    expect(await card(viewer)).toMatchObject(counts);
  });

  it("saves the name Gaming answers with for each link, without queueing anything for Gaming", async () => {
    const [owner, viewer] = await Promise.all([createTestUser(), createTestUser()]);
    const seed = () => seedLink(owner, { visibility: "everyone", displayName: "Steam Player" });
    const links = [await seed(), await seed()];
    const queued = await Promise.all(links.map(intentOf));
    const { service } = fakeGaming();
    const gaming: GamingInternalService = {
      ...service,
      getUserGamingSummary: async (call, input) => {
        const answer = await service.getUserGamingSummary(call, input);
        if (!answer.ok) return answer;
        const accounts = answer.data.accounts.map((account) => ({
          ...account,
          displayName: `Live ${account.linkId}`,
        }));
        return { ok: true, data: { accounts } };
      },
    };

    expect((await readGaming(viewer, owner, gaming)).status).toBe(200);

    const list = await restRequest(ACCOUNTS, {}, owner);
    const { items } = gamingAccountsPageSchema.parse(await list.json());
    expect(new Map(items.map(({ linkId, displayName }) => [linkId, displayName]))).toEqual(
      new Map(links.map((linkId) => [linkId, `Live ${linkId}`])),
    );
    expect(await Promise.all(links.map(intentOf))).toEqual(queued);
  });

  it("shows the live name but saves nothing while writes are paused", async () => {
    const [owner, viewer] = await Promise.all([createTestUser(), createTestUser()]);
    await seedLink(owner, { visibility: "everyone" });
    const response = await readGaming(viewer, owner, fakeGaming().service, { writesBlocked: true });
    expect(userGamingSchema.parse(await response.json()).accounts).toMatchObject([
      { displayName: "Live name" },
    ]);
    expect(await db.select().from(userGamingAccount)).toMatchObject([
      { displayName: "Stored name" },
    ]);
  });

  it.each([
    ["is not deployed", undefined],
    ["throws", () => Promise.reject(new Error("down"))],
    ["hangs", () => new Promise<never>(() => {})],
  ])("still answers when Gaming %s, and so does the profile", async (_case, summary) => {
    const [owner, viewer] = await Promise.all([createTestUser(), createTestUser()]);
    const linkId = await seedLink(owner, { visibility: "everyone", showLibrary: true });
    const gaming = summary && fakeGaming({ getUserGamingSummary: summary }).service;
    const response = await readGaming(viewer, owner, gaming);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "unavailable",
      accounts: [
        {
          linkId,
          provider: "steam",
          displayName: "Stored name",
          showsLibrary: true,
          steam: null,
          sync: null,
        },
      ],
    });
    const profile = await restRequest(
      `/api/v1/users/${owner.session.user.username}`,
      {},
      viewer,
      gaming ? { gaming } : {},
    );
    expect(profile.status).toBe(200);
  });
});

describe("a Steam library", () => {
  it("joins our game pages, and passes the filters on", async () => {
    const [owner, viewer] = await Promise.all([createTestUser(), createTestUser()]);
    const first = await seedLink(owner, {
      visibility: "everyone",
      showLibrary: true,
      createdAt: new Date("2026-01-01"),
    });
    const second = await seedLink(owner, { visibility: "everyone", showLibrary: true });
    await db.insert(game).values({
      igdbId: 231,
      slug: "half-life",
      hashtagKey: "halflife",
      name: "Half-Life",
      coverMediaPath: "/media/games/231.webp",
    });
    const { service, calls } = fakeGaming();
    const page = await readLibrary(viewer, owner, service);
    expect(page.status).toBe(200);
    const { items, nextCursor } = steamLibraryPageSchema.parse(await page.json());
    expect(items.map((item) => [item.name, item.game])).toEqual([
      ["Half-Life", { slug: "half-life", coverMediaPath: "/media/games/231.webp" }],
      ["Not in our catalog", null],
      ["Unmatched", null],
    ]);
    expect(nextCursor).toBe("next");

    const filtered = await readLibrary(
      viewer,
      owner,
      fakeGaming({
        getSteamLibrary: (_call, query) => {
          expect(query).toEqual({
            linkId: second,
            sort: "recent",
            q: "half",
            matchedOnly: false,
            minPlaytimeMinutes: 30,
            cursor: "next",
            limit: 5,
          });
          return Promise.resolve({ ok: false, error: { code: "BAD_CURSOR" } });
        },
      }).service,
      `?linkId=${second}&sort=recent&q=half&matchedOnly=false&minPlaytimeMinutes=30&cursor=next&limit=5`,
    );
    expect(filtered.status).toBe(400);
    expect(calls).toEqual([{ method: "getSteamLibrary", linkId: first }]);
  });

  it("answers 503 while Gaming is down", async () => {
    const owner = await createTestUser();
    await seedLink(owner);
    const { service } = fakeGaming({
      getSteamLibrary: () => Promise.resolve({ ok: false, error: { code: "MAINTENANCE" } }),
    });
    expect(await refusal(await readLibrary(owner, owner, service))).toMatchObject({
      status: 503,
      reason: "GAMING_UNAVAILABLE",
    });
  });
});
