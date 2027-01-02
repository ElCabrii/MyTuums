import { eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  follow,
  followRequest,
  game,
  gamingLinkAttempt,
  gamingSyncIntent,
  user,
  userBlock,
  userGamingAccount,
} from "@my-tuums/db/schema";
import type { GamingInternalService } from "@my-tuums/gaming-contract";
import { z } from "zod";
import { base64Url, codeChallengeOf } from "../native-auth.js";
import { DOTA2_RECENT, FACEIT_ACCOUNT, fakeGaming } from "../testing/gaming.js";
import { createTestUser, freshSessionFor, truncateAll, type TestUser } from "../testing/harness.js";
import { waitForBlocked } from "../testing/locks.js";
import { jsonRequest, restRequest } from "../testing/rest.js";
import { closeDb, db, local, testHelpers, webOrigin } from "../testing/runtime.js";
import {
  followedGamePlayersSchema,
  gamingAccountSchema,
  gamingAccountsPageSchema,
  gamingLinkAttemptSchema,
  ownGameDataSchema,
  recentCs2MatchesPageSchema,
  recentDota2MatchesPageSchema,
  recentMatchesPageSchema,
  sharedCs2MatchesPageSchema,
  sharedDota2MatchesPageSchema,
  sharedMatchesPageSchema,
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
      await waitForBlocked(local.pool);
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
      await waitForBlocked(local.pool, 2);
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

  it("refuses to link chesscom, which answers may already hold", async () => {
    const account = await createTestUser();
    const { service, calls } = fakeGaming();
    const response = await restRequest(
      `${ACCOUNTS}/link-attempts`,
      jsonRequest("POST", { provider: "chesscom", consent: true }),
      account,
      { gaming: service },
    );
    expect(response.status).toBe(400);
    expect(calls).toEqual([]);
    expect(await attempts()).toEqual([]);
  });
});

describe("linking a Riot account", () => {
  const riotReturnTo = `${webOrigin}/settings/gaming/callback/riot`;
  const CODE = "r".repeat(3_000);

  /** Starts a Riot sign-in and keeps what Gaming was asked, as Riot returns `state` by itself. */
  async function startRiot(account: TestUser, answers: Partial<GamingInternalService> = {}) {
    const begun: Parameters<GamingInternalService["beginLink"]>[1][] = [];
    const proofs: Parameters<GamingInternalService["linkAccount"]>[1][] = [];
    const { service, calls } = fakeGaming({
      beginLink: (_call, input) => {
        begun.push(input);
        return Promise.resolve({ ok: true, data: { authorizeUrl: "https://auth.riot.test/" } });
      },
      linkAccount: (_call, input) => {
        proofs.push(input);
        return Promise.resolve({
          ok: true,
          data: { displayName: "Faker#KR1", created: true, reusedLinkId: null },
        });
      },
      ...answers,
    });
    const response = await restRequest(
      `${ACCOUNTS}/link-attempts`,
      jsonRequest("POST", { provider: "riot", consent: true }),
      account,
      { gaming: service },
    );
    expect(response.status).toBe(201);
    return { service, calls, proofs, input: begun[0] };
  }

  it("proves the sign-in with the attempt's own verifier and nonce, and starts private", async () => {
    const account = await createTestUser();
    const { service, proofs, input } = await startRiot(account);
    expect(input).toMatchObject({ provider: "riot", returnTo: riotReturnTo });

    const response = await complete(account, service, input.state, [
      ["code", CODE],
      ["iss", "https://auth.riotgames.com"],
    ]);
    expect(response.status).toBe(200);
    const linked = gamingAccountSchema.parse(await response.json());
    expect(linked).toMatchObject({
      provider: "riot",
      displayName: "Faker#KR1",
      visibility: "only_me",
      showMatches: false,
      publicStatsProfile: false,
    });
    const [{ proof }] = proofs;
    if (proof.kind !== "riot_rso") throw new Error("not a Riot proof");
    expect(proof).toMatchObject({ code: CODE, nonce: input.nonce, redirectUri: riotReturnTo });
    expect(await codeChallengeOf(proof.codeVerifier)).toBe(input.codeChallenge);
    expect(await intentOf(linked.linkId)).toMatchObject({
      desiredState: "active",
      revision: 1,
      payload: { publicProfile: false },
    });

    // The public profile is the owner's to turn on, and Gaming hears of it through the queue.
    const patched = await restRequest(
      `${ACCOUNTS}/${linked.linkId}`,
      jsonRequest("PATCH", { publicStatsProfile: true }),
      account,
      { gaming: service },
    );
    expect(await patched.json()).toMatchObject({ publicStatsProfile: true });
    expect(await intentOf(linked.linkId)).toMatchObject({
      revision: 2,
      payload: { publicProfile: true },
    });
  });

  it("needs its own consent", async () => {
    const account = await createTestUser();
    const { service, calls } = fakeGaming();
    const response = await restRequest(
      `${ACCOUNTS}/link-attempts`,
      jsonRequest("POST", { provider: "riot", consent: false }),
      account,
      { gaming: service },
    );
    expect(response.status).toBe(400);
    expect(calls).toEqual([]);
    expect(await attempts()).toEqual([]);
  });

  it.each([
    ["refused at Riot", [["error", "access_denied"]]],
    [
      "with a repeated code",
      [
        ["code", "one"],
        ["code", "two"],
      ],
    ],
    ["with Steam's fields", PROOF],
  ])("ends a sign-in %s before Gaming sees it", async (_case, entries) => {
    const account = await createTestUser();
    const { service, calls, input } = await startRiot(account);
    expect(await refusal(await complete(account, service, input.state, entries))).toMatchObject({
      status: 400,
      reason: "PROOF_INVALID",
    });
    expect(calls.map(({ method }) => method)).toEqual(["beginLink"]);
    expect(await attempts()).toEqual([]);
  });

  it("ends a chesscom sign-in that a rolled-back release left, before Gaming sees its code as Riot's", async () => {
    const account = await createTestUser();
    const { service, calls, input } = await startRiot(account);
    await db.execute(sql`update gaming_link_attempt set provider = 'chesscom'`);
    const response = await complete(account, service, input.state, [["code", CODE]]);
    expect(await refusal(response)).toMatchObject({ status: 400, reason: "PROOF_INVALID" });
    expect(calls.map(({ method }) => method)).toEqual(["beginLink"]);
    expect(await attempts()).toEqual([]);
  });

  it("publishes nothing when Gaming refuses the code", async () => {
    const account = await createTestUser();
    const { service, input } = await startRiot(account, {
      linkAccount: () => Promise.resolve({ ok: false, error: { code: "PROOF_INVALID" } }),
    });
    const refused = await complete(account, service, input.state, [["code", CODE]]);
    expect(await refusal(refused)).toMatchObject({ status: 400, reason: "PROOF_INVALID" });
    expect(await attempts()).toEqual([]);
    expect(await db.select().from(userGamingAccount)).toEqual([]);
  });
});

describe("linking a FACEIT account", () => {
  const returnTo = `${webOrigin}/settings/gaming/callback/faceit`;
  const ISSUER = "https://api.faceit.com/auth";

  /** Starts a FACEIT sign-in and keeps what Gaming was asked. */
  async function startFaceit(account: TestUser) {
    const begun: Parameters<GamingInternalService["beginLink"]>[1][] = [];
    const proofs: Parameters<GamingInternalService["linkAccount"]>[1][] = [];
    const defaults = fakeGaming().service;
    const { service, calls } = fakeGaming({
      beginLink: (call, input) => {
        begun.push(input);
        return defaults.beginLink(call, input);
      },
      linkAccount: (call, input) => {
        proofs.push(input);
        return defaults.linkAccount(call, input);
      },
    });
    const response = await restRequest(
      `${ACCOUNTS}/link-attempts`,
      jsonRequest("POST", { provider: "faceit", consent: true }),
      account,
      { gaming: service },
    );
    expect(response.status).toBe(201);
    return { service, calls, proofs, input: begun[0] };
  }

  it("passes on the code and who FACEIT says it is, records the consent, and starts private", async () => {
    const account = await createTestUser();
    const { service, proofs, input } = await startFaceit(account);
    expect(input).toMatchObject({ provider: "faceit", returnTo });

    const response = await complete(account, service, input.state, [
      ["code", "one-use"],
      ["iss", ISSUER],
    ]);
    expect(response.status).toBe(200);
    expect(gamingAccountSchema.parse(await response.json())).toMatchObject({
      provider: "faceit",
      displayName: "gordon_cs",
      visibility: "only_me",
      showMatches: false,
      publicStatsProfile: false,
    });
    const [{ proof }] = proofs;
    if (proof.kind !== "faceit_oauth") throw new Error("not a FACEIT proof");
    const { codeVerifier, ...sent } = proof;
    expect(sent).toEqual({
      kind: "faceit_oauth",
      code: "one-use",
      nonce: input.nonce,
      redirectUri: returnTo,
      issuer: ISSUER,
    });
    expect(await codeChallengeOf(codeVerifier)).toBe(input.codeChallenge);
    expect(await db.select().from(userGamingAccount)).toMatchObject([
      { consentVersion: "2027-01-02.1" },
    ]);
  });

  it("leaves a missing issuer for Gaming to judge", async () => {
    const account = await createTestUser();
    const { service, proofs, input } = await startFaceit(account);
    expect((await complete(account, service, input.state, [["code", "one-use"]])).status).toBe(200);
    expect(proofs[0]?.proof).not.toHaveProperty("issuer");
  });

  it.each([
    ["refused at FACEIT", [["error", "access_denied"]]],
    [
      "with a repeated issuer",
      [
        ["code", "one-use"],
        ["iss", ISSUER],
        ["iss", "https://elsewhere.test"],
      ],
    ],
    [
      "with an issuer over the contract's bound",
      [
        ["code", "one-use"],
        ["iss", "i".repeat(257)],
      ],
    ],
  ])("ends a sign-in %s before Gaming sees it", async (_case, entries) => {
    const account = await createTestUser();
    const { service, calls, input } = await startFaceit(account);
    expect(await refusal(await complete(account, service, input.state, entries))).toMatchObject({
      status: 400,
      reason: "PROOF_INVALID",
    });
    expect(calls.map(({ method }) => method)).toEqual(["beginLink"]);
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

  it("turns achievements on and off with the consent itself, and only for Steam", async () => {
    const owner = await createTestUser();
    const linkId = await seedLink(owner);
    const others = [
      await seedLink(owner, { provider: "riot" }),
      await seedLink(owner, { provider: "faceit" }),
    ];
    // Nothing but the queue tells Gaming: a call from here could overtake a ban's revision.
    const { service, calls } = fakeGaming();
    const patch = (link: string, body: { syncAchievements: boolean; visibility?: string }) =>
      restRequest(`${ACCOUNTS}/${link}`, jsonRequest("PATCH", body), owner, { gaming: service });
    const saved = async (syncAchievements: boolean) =>
      gamingAccountSchema.parse(await (await patch(linkId, { syncAchievements })).json());
    const consentOf = async (link: string) => {
      const [row] = await db
        .select({
          at: userGamingAccount.achievementsConsentedAt,
          version: userGamingAccount.achievementsConsentVersion,
        })
        .from(userGamingAccount)
        .where(eq(userGamingAccount.linkId, link));
      return row;
    };
    const none = { at: null, version: null };
    expect(await consentOf(linkId)).toEqual(none);

    expect(await saved(true)).toMatchObject({ syncAchievements: true });
    const consent = await consentOf(linkId);
    expect(consent?.at).toBeInstanceOf(Date);
    expect(consent?.version).toBe("2027-01-02.1");
    expect(await intentOf(linkId)).toMatchObject({
      revision: 2,
      payload: { syncAchievements: true },
    });
    // A repeated save must not replace the proof of when they agreed.
    await saved(true);
    expect(await consentOf(linkId)).toEqual(consent);

    expect(await saved(false)).toMatchObject({ syncAchievements: false });
    expect(await consentOf(linkId)).toEqual(none);
    expect(await intentOf(linkId)).toMatchObject({
      revision: 3,
      payload: { syncAchievements: false },
    });

    for (const other of others) {
      for (const syncAchievements of [true, false]) {
        const refused = await patch(other, { syncAchievements, visibility: "everyone" });
        expect(await refusal(refused)).toMatchObject({ status: 400, code: "BAD_REQUEST" });
      }
      expect(await consentOf(other)).toEqual(none);
      expect(await intentOf(other)).toMatchObject({ revision: 1 });
      const list = await restRequest(ACCOUNTS, {}, owner);
      expect(gamingAccountsPageSchema.parse(await list.json()).items).toContainEqual(
        expect.objectContaining({ linkId: other, visibility: "only_me", syncAchievements: false }),
      );
    }
    expect(calls).toEqual([]);
  });

  it("records the consent to game pages once, clears it, only for Steam, and tells Gaming nothing", async () => {
    const owner = await createTestUser();
    const linkId = await seedLink(owner);
    const riot = await seedLink(owner, { provider: "riot" });
    const faceit = await seedLink(owner, { provider: "faceit" });
    const { service, calls } = fakeGaming();
    const patch = (link: string, showOnGamePages: boolean) =>
      restRequest(`${ACCOUNTS}/${link}`, jsonRequest("PATCH", { showOnGamePages }), owner, {
        gaming: service,
      });
    const saved = async (showOnGamePages: boolean) =>
      gamingAccountSchema.parse(await (await patch(linkId, showOnGamePages)).json())
        .showOnGamePages;
    const consentOf = async (link: string) => {
      const [row] = await db
        .select({
          at: userGamingAccount.gamePagesConsentedAt,
          version: userGamingAccount.gamePagesConsentVersion,
        })
        .from(userGamingAccount)
        .where(eq(userGamingAccount.linkId, link));
      return row;
    };
    const none = { at: null, version: null };
    expect(await consentOf(linkId)).toEqual(none);

    expect(await saved(true)).toBe(true);
    const consent = await consentOf(linkId);
    expect(consent?.at).toBeInstanceOf(Date);
    expect(consent?.version).toBe("2027-01-02.1");
    // As if they had agreed to an earlier text: a repeated save must not replace that proof.
    const first = { at: new Date("2026-01-01"), version: "earlier" };
    await db
      .update(userGamingAccount)
      .set({ gamePagesConsentedAt: first.at, gamePagesConsentVersion: first.version })
      .where(eq(userGamingAccount.linkId, linkId));
    expect(await saved(true)).toBe(true);
    expect(await consentOf(linkId)).toEqual(first);
    const list = await restRequest(ACCOUNTS, {}, owner);
    expect(gamingAccountsPageSchema.parse(await list.json()).items).toMatchObject([
      { linkId, showOnGamePages: true },
      { linkId: riot, showOnGamePages: false },
      { linkId: faceit, showOnGamePages: false },
    ]);

    expect(await saved(false)).toBe(false);
    expect(await consentOf(linkId)).toEqual(none);
    for (const other of [riot, faceit]) {
      for (const showOnGamePages of [true, false])
        expect(await refusal(await patch(other, showOnGamePages))).toMatchObject({
          status: 400,
          code: "BAD_REQUEST",
        });
      expect(await consentOf(other)).toEqual(none);
    }
    expect(await intentOf(linkId)).toMatchObject({ revision: 1 });
    expect(calls).toEqual([]);
  });

  it("records the consent to Dota 2 once, only for Steam, and hides the matches whenever it starts or ends", async () => {
    const owner = await createTestUser();
    const linkId = await seedLink(owner);
    const others = [
      await seedLink(owner, { provider: "riot", showMatches: true }),
      await seedLink(owner, { provider: "faceit", showMatches: true }),
    ];
    const { service, calls } = fakeGaming();
    const patch = (link: string, body: { syncDota2?: boolean; showMatches?: boolean }) =>
      restRequest(`${ACCOUNTS}/${link}`, jsonRequest("PATCH", body), owner, { gaming: service });
    const saved = async (body: Parameters<typeof patch>[1]) => {
      const answer = gamingAccountSchema.parse(await (await patch(linkId, body)).json());
      return [answer.syncDota2, answer.showMatches];
    };
    const consentOf = async (link: string) => {
      const [row] = await db
        .select({
          at: userGamingAccount.dota2ConsentedAt,
          version: userGamingAccount.dota2ConsentVersion,
        })
        .from(userGamingAccount)
        .where(eq(userGamingAccount.linkId, link));
      return row;
    };
    const none = { at: null, version: null };
    expect(await consentOf(linkId)).toEqual(none);

    // Said while Dota 2 was off, so it was no choice to show matches: they start hidden.
    await saved({ showMatches: true });
    expect(await saved({ syncDota2: true })).toEqual([true, false]);
    const consent = await consentOf(linkId);
    expect(consent?.at).toBeInstanceOf(Date);
    expect(consent?.version).toBe("2027-01-02.1");
    expect(await intentOf(linkId)).toMatchObject({ revision: 2, payload: { syncDota2: true } });

    // A repeated save replaces neither the proof of when they agreed nor the choice made since.
    expect(await saved({ showMatches: true })).toEqual([true, true]);
    expect(await saved({ syncDota2: true })).toEqual([true, true]);
    expect(await consentOf(linkId)).toEqual(consent);

    expect(await saved({ syncDota2: false, showMatches: true })).toEqual([false, false]);
    expect(await consentOf(linkId)).toEqual(none);
    expect(await intentOf(linkId)).toMatchObject({ revision: 3, payload: { syncDota2: false } });
    expect(await saved({ syncDota2: true, showMatches: true })).toEqual([true, true]);

    for (const other of others) {
      for (const syncDota2 of [true, false])
        expect(await refusal(await patch(other, { syncDota2 }))).toMatchObject({
          status: 400,
          code: "BAD_REQUEST",
        });
      expect(await consentOf(other)).toEqual(none);
      const list = await restRequest(ACCOUNTS, {}, owner);
      expect(gamingAccountsPageSchema.parse(await list.json()).items).toContainEqual(
        expect.objectContaining({ linkId: other, showMatches: true, syncDota2: false }),
      );
    }
    expect(calls).toEqual([]);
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
      displayName: "Gordon",
      showsLibrary: false,
      showsMatches: false,
      showsLevel: false,
      steam: null,
      faceit: null,
      dota2: null,
      offersDota2: false,
      sync: null,
      publicPath: null,
      games: [],
    });
    const counts = { steam: { gameCount: 2, totalPlaytimeMinutes: 90 }, showsLibrary: true };
    expect(await card(owner)).toMatchObject(counts);
    expect((await readLibrary(viewer, owner, service)).status).toBe(404);
    expect(calls.some(({ method }) => method === "getSteamLibrary")).toBe(false);

    await db.update(userGamingAccount).set({ showLibrary: true });
    expect(await card(viewer)).toMatchObject(counts);
  });

  it("shows a Riot account's games, with a public page only while Core allows one", async () => {
    const [owner, viewer] = await Promise.all([createTestUser(), createTestUser()]);
    const linkId = await seedLink(owner, { provider: "riot", visibility: "everyone" });
    const synced = { status: "ok", lastSyncedAt: null, nextRefreshAt: null } as const;
    const publicPath = "/tft/players/euw/Faker-KR1";
    const { service } = fakeGaming({
      getUserGamingSummary: () =>
        Promise.resolve({
          ok: true,
          data: {
            accounts: [
              {
                linkId,
                provider: "riot",
                displayName: "Faker#KR1",
                publicPath,
                steam: null,
                topRanks: [],
                sync: synced,
                games: [{ game: "tft", region: "euw", publicPath, sync: synced }],
              },
            ],
          },
        }),
    });
    const card = async (account: TestUser) =>
      userGamingSchema.parse(await (await readGaming(account, owner, service)).json()).accounts[0];

    const played = { game: "tft", region: "euw", publicPath: null, sync: synced };
    expect(await card(viewer)).toEqual({
      linkId,
      provider: "riot",
      displayName: "Faker#KR1",
      showsLibrary: false,
      showsMatches: false,
      showsLevel: false,
      steam: null,
      faceit: null,
      dota2: null,
      offersDota2: false,
      sync: null,
      publicPath: null,
      games: [played],
    });
    expect(await card(owner)).toMatchObject({ showsLibrary: false, showsMatches: true });

    await db.update(userGamingAccount).set({ publicStatsProfile: true, showMatches: true });
    expect(await card(viewer)).toMatchObject({
      showsMatches: true,
      games: [{ ...played, publicPath }],
    });
  });

  it("keeps a Steam card whole beside a chesscom account, which shows its name only and can be unlinked", async () => {
    const owner = await createTestUser();
    const steam = await seedLink(owner, { showLibrary: true });
    const provider = "chesscom" as const;
    const displayName = "gordon_plays";
    const other = await seedLink(owner, { provider, showLibrary: true, showMatches: true });
    const { service } = fakeGaming();
    const gaming: GamingInternalService = {
      ...service,
      getUserGamingSummary: async (call, input) => {
        const answer = await service.getUserGamingSummary(call, input);
        if (!answer.ok) return answer;
        const chess = {
          title: null,
          league: "Wood",
          rapid: { current: 1512, best: 1600, wins: 3, losses: 2, draws: 1 },
          blitz: null,
          bullet: null,
          daily: null,
          puzzleHighest: null,
          puzzleRushBest: null,
        };
        const accounts = answer.data.accounts.map((account) =>
          account.linkId === other
            ? { ...account, provider, displayName, steam: null, chess }
            : account,
        );
        return { ok: true, data: { accounts } };
      },
    };
    const answer = userGamingSchema.parse(await (await readGaming(owner, owner, gaming)).json());
    expect(answer.status).toBe("ok");
    expect(answer.accounts).toHaveLength(2);
    expect(answer.accounts.find(({ linkId }) => linkId === steam)).toMatchObject({
      provider: "steam",
      showsLibrary: true,
      steam: { gameCount: 2 },
    });
    expect(answer.accounts.find(({ linkId }) => linkId === other)).toEqual({
      linkId: other,
      provider,
      displayName,
      showsLibrary: false,
      showsMatches: false,
      showsLevel: false,
      steam: null,
      faceit: null,
      dota2: null,
      offersDota2: false,
      sync: null,
      publicPath: null,
      games: [],
    });

    const list = async () =>
      gamingAccountsPageSchema.parse(await (await restRequest(ACCOUNTS, {}, owner)).json()).items;
    expect((await list()).find(({ linkId }) => linkId === other)).toMatchObject({
      provider,
      displayName,
      syncAchievements: false,
    });

    const removed = await restRequest(`${ACCOUNTS}/${other}`, { method: "DELETE" }, owner, {
      gaming,
    });
    expect(await removed.json()).toEqual({ removed: true });
    expect(await intentOf(other)).toMatchObject({ desiredState: "unlinked" });
    expect((await list()).map(({ linkId }) => linkId)).toEqual([steam]);
  });

  it("shows a FACEIT account's level, matches and public page each only while its owner allows it", async () => {
    const [owner, viewer] = await Promise.all([createTestUser(), createTestUser()]);
    const linkId = await seedLink(owner, {
      provider: "faceit",
      visibility: "everyone",
      showRanks: false,
    });
    const synced = { status: "ok", lastSyncedAt: null, nextRefreshAt: null } as const;
    const publicPath = "/cs2/gordon_cs";
    // Gaming's own answer never hides anything: it may not have heard of a change yet.
    const { service } = fakeGaming({
      getUserGamingSummary: () =>
        Promise.resolve({
          ok: true,
          data: {
            accounts: [
              {
                linkId,
                provider: "faceit",
                displayName: "gordon_cs",
                publicPath,
                steam: null,
                topRanks: [],
                sync: synced,
                faceit: FACEIT_ACCOUNT,
              },
            ],
          },
        }),
    });
    const card = async (account: TestUser) =>
      userGamingSchema.parse(await (await readGaming(account, owner, service)).json()).accounts[0];

    const hidden = {
      linkId,
      provider: "faceit",
      displayName: "gordon_cs",
      showsLibrary: false,
      showsMatches: false,
      showsLevel: false,
      steam: null,
      faceit: null,
      dota2: null,
      offersDota2: false,
      sync: null,
      publicPath: null,
      games: [],
    };
    const level = { showsLevel: true, faceit: FACEIT_ACCOUNT, sync: synced };
    expect(await card(viewer)).toEqual(hidden);
    expect(await card(owner)).toEqual({ ...hidden, ...level, showsMatches: true });

    for (const [setting, shown] of [
      [{ showRanks: true }, level],
      [{ showMatches: true }, { showsMatches: true, sync: synced }],
      [{ publicStatsProfile: true }, { publicPath }],
    ] as const) {
      const none = { showRanks: false, showMatches: false, publicStatsProfile: false };
      await db.update(userGamingAccount).set({ ...none, ...setting });
      expect(await card(viewer)).toEqual({ ...hidden, ...shown });
    }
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
      { displayName: "Gordon" },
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
          showsMatches: false,
          showsLevel: false,
          steam: null,
          faceit: null,
          dota2: null,
          offersDota2: false,
          sync: null,
          publicPath: null,
          games: [],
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
  it("hides achievements from everyone, their order included, as soon as they are off", async () => {
    const [owner, viewer] = await Promise.all([createTestUser(), createTestUser()]);
    const linkId = await seedLink(owner, { visibility: "everyone", showLibrary: true });
    // `fakeGaming` still answers the counts: the withdrawal reaches the real one minutes later.
    const { service } = fakeGaming();
    const sorts: string[] = [];
    const gaming: GamingInternalService = {
      ...service,
      getSteamLibrary: (call, query) => {
        sorts.push(query.sort);
        return service.getSteamLibrary(call, query);
      },
    };
    const save = (syncAchievements: boolean) =>
      restRequest(`${ACCOUNTS}/${linkId}`, jsonRequest("PATCH", { syncAchievements }), owner);
    const shown = async (account: TestUser) => {
      const card = userGamingSchema.parse(await (await readGaming(account, owner, gaming)).json());
      const library = steamLibraryPageSchema.parse(
        await (await readLibrary(account, owner, gaming, "?sort=achievements")).json(),
      );
      return {
        unlocked: card.accounts[0].steam?.achievementsUnlocked,
        games: library.items.map(({ achievements }) => achievements),
        sort: sorts.at(-1),
      };
    };
    const on = { unlocked: 12, games: [{ unlocked: 12, total: 50 }, null, null] };
    const off = { unlocked: null, games: [null, null, null], sort: "playtime" };

    for (const account of [owner, viewer]) expect(await shown(account)).toEqual(off);
    expect((await save(true)).status).toBe(200);
    for (const account of [owner, viewer])
      expect(await shown(account)).toEqual({ ...on, sort: "achievements" });
    expect((await save(false)).status).toBe(200);
    for (const account of [owner, viewer]) expect(await shown(account)).toEqual(off);
  });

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

describe("a game's page", () => {
  const PATH = `${ACCOUNTS}/games/half-life`;
  const read = async (account: TestUser, gaming?: GamingInternalService, path = PATH) => {
    const response = await restRequest(path, {}, account, { gaming });
    expect(response.status).toBe(200);
    return ownGameDataSchema.parse(await response.json());
  };
  const seedGame = () =>
    db
      .insert(game)
      .values({ igdbId: 231, slug: "half-life", hashtagKey: "halflife", name: "Half-Life" });
  const counted = { playtimeMinutes: 90, achievements: { unlocked: 12, total: 50 }, ranks: [] };

  it("shows the owner their own accounts, in Core's order, whatever the settings and Gaming say", async () => {
    const [owner, stranger] = await Promise.all([createTestUser(), createTestUser()]);
    await seedGame();
    const consented = { achievementsConsentedAt: new Date(), achievementsConsentVersion: "test" };
    // The defaults: `only_me`, and the library not shown.
    const second = await seedLink(owner, { ...consented, displayName: "Alyx" });
    const first = await seedLink(owner, { createdAt: new Date("2026-01-01") });
    const without = await seedLink(owner);
    await seedLink(owner, { provider: "riot" });
    const foreign = await seedLink(stranger, { ...consented, visibility: "everyone" });
    const asked: { linkIds: string[]; igdbId: number }[] = [];
    const { service } = fakeGaming({
      getGameData: (_call, input) => {
        asked.push(input);
        // It still sends counts for an account without the consent.
        const items = [foreign, second, first].map((linkId) => ({ linkId, ...counted }));
        return Promise.resolve({ ok: true, data: { items } });
      },
    });

    const steam = { provider: "steam", ...counted, faceit: null };
    expect(await read(owner, service)).toEqual({
      status: "ok",
      items: [
        { ...steam, linkId: first, displayName: "Stored name", achievements: null },
        { ...steam, linkId: second, displayName: "Alyx" },
      ],
    });
    expect(asked).toEqual([{ linkIds: [first, second, without], igdbId: 231 }]);
  });

  it("adds FACEIT accounts for Counter-Strike 2, and never asks about them for another game", async () => {
    const [both, faceitOnly] = await Promise.all([createTestUser(), createTestUser()]);
    await seedGame();
    await db.insert(game).values({
      igdbId: 242_408,
      slug: "counter-strike-2",
      hashtagKey: "counterstrike2",
      name: "Counter-Strike 2",
    });
    const steam = await seedLink(both, { createdAt: new Date("2026-01-01") });
    const settings = { provider: "faceit", showRanks: false } as const;
    const links = [await seedLink(both, settings), await seedLink(faceitOnly, settings)];
    const asked: string[][] = [];
    const { service } = fakeGaming({
      getGameData: (_call, { linkIds }) => {
        asked.push(linkIds);
        const items = linkIds.map((linkId) =>
          links.includes(linkId)
            ? {
                linkId,
                playtimeMinutes: null,
                achievements: null,
                ranks: [],
                faceit: FACEIT_ACCOUNT,
              }
            : { linkId, ...counted },
        );
        return Promise.resolve({ ok: true, data: { items } });
      },
    });
    const cs2 = `${ACCOUNTS}/games/counter-strike-2`;
    const faceit = {
      provider: "faceit",
      displayName: "Stored name",
      playtimeMinutes: null,
      achievements: null,
      ranks: [],
      faceit: FACEIT_ACCOUNT,
    };
    expect((await read(both, service, cs2)).items).toEqual([
      expect.objectContaining({ linkId: steam, playtimeMinutes: 90, faceit: null }),
      { ...faceit, linkId: links[0] },
    ]);
    expect((await read(faceitOnly, service, cs2)).items).toEqual([{ ...faceit, linkId: links[1] }]);
    expect((await read(both, service)).items).toHaveLength(1);
    expect(await read(faceitOnly, service)).toEqual({ status: "ok", items: [] });
    expect(asked).toEqual([[steam, links[0]], [links[1]], [steam]]);
  });

  it("asks Gaming nothing for a visitor, an unknown game, or without a Steam account", async () => {
    const [owner, riotOnly, unlinked] = await Promise.all([
      createTestUser(),
      createTestUser(),
      createTestUser(),
    ]);
    await seedGame();
    await seedLink(owner);
    await seedLink(riotOnly, { provider: "riot" });
    const { service: gaming, calls } = fakeGaming();

    expect((await restRequest(PATH, {}, undefined, { gaming })).status).toBe(401);
    const unknown = await restRequest(`${ACCOUNTS}/games/no-such-game`, {}, owner, { gaming });
    expect(unknown.status).toBe(404);
    for (const account of [riotOnly, unlinked])
      expect(await read(account, gaming)).toEqual({ status: "ok", items: [] });
    // The page itself never waits for Gaming, even for somebody with a linked account.
    expect((await restRequest("/api/v1/games/half-life", {}, owner, { gaming })).status).toBe(200);
    expect(calls).toEqual([]);
  });

  it("answers an empty page that says so while Gaming is down or older", async () => {
    const owner = await createTestUser();
    await seedGame();
    await seedLink(owner);
    for (const gaming of [
      undefined,
      // A Gaming deployed before contract 1.3.0 does not have the method.
      { ...fakeGaming().service, getGameData: undefined },
      fakeGaming({ getGameData: () => Promise.reject(new Error("down")) }).service,
    ])
      expect(await read(owner, gaming)).toEqual({ status: "unavailable", items: [] });
  });
});

describe("the people someone follows on a game's page", () => {
  const PATH = "/api/v1/me/following/games/half-life";
  const readBody = async (account: TestUser, gaming?: GamingInternalService) => {
    const response = await restRequest(PATH, {}, account, { gaming });
    expect(response.status).toBe(200);
    return response.text();
  };
  const read = async (account: TestUser, gaming?: GamingInternalService) =>
    followedGamePlayersSchema.parse(JSON.parse(await readBody(account, gaming)));
  const EMPTY = { status: "ok", items: [], total: 0, totalIsCapped: false };

  const shown: Settings = {
    visibility: "followers",
    showLibrary: true,
    gamePagesConsentedAt: new Date(),
    gamePagesConsentVersion: "test",
  };
  const counted: Settings = {
    achievementsConsentedAt: new Date(),
    achievementsConsentVersion: "test",
  };
  const followed = (viewer: TestUser, person: TestUser, createdAt = new Date()) =>
    db.insert(follow).values({ followerId: viewer.id, followingId: person.id, createdAt });
  /** Gaming with these play times, and counts for everybody, consent or not. */
  const playing = (minutes: Record<string, number | null>) => {
    const asked: { linkIds: string[]; igdbId: number }[] = [];
    const { service } = fakeGaming({
      getGameData: (_call, input) => {
        asked.push(input);
        const items = Object.entries(minutes).map(([linkId, playtimeMinutes]) => ({
          linkId,
          playtimeMinutes,
          achievements: { unlocked: 12, total: 50 },
          ranks: [],
        }));
        return Promise.resolve({ ok: true, data: { items } });
      },
    });
    return { service, asked };
  };

  beforeEach(async () => {
    await db
      .insert(game)
      .values({ igdbId: 231, slug: "half-life", hashtagKey: "halflife", name: "Half-Life" });
  });

  it("asks Gaming only about accepted follows who agreed to it and whose library the viewer may see", async () => {
    const viewer = await createTestUser();
    await seedLink(viewer, shown);
    const person = async (settings: Settings = {}, isFollowed = true) => {
      const account = await createTestUser();
      const linkId = await seedLink(account, { ...shown, ...settings });
      if (isFollowed) await followed(viewer, account);
      return { account, linkId };
    };
    const change = (account: TestUser, settings: Partial<typeof user.$inferInsert>) =>
      db.update(user).set(settings).where(eq(user.id, account.id));

    const eligible = [await person(), await person({ visibility: "everyone" })];
    // A private account that accepted the viewer is no different.
    await change(eligible[0].account, { isPrivate: true });

    await person({ visibility: "only_me" });
    await person({ showLibrary: false });
    await person({ gamePagesConsentedAt: null, gamePagesConsentVersion: null });
    for (const provider of ["riot", "faceit"] as const)
      await person({ provider, gamePagesConsentedAt: null, gamePagesConsentVersion: null });
    await person({ visibility: "everyone" }, false);
    const pending = await person({}, false);
    await db.insert(followRequest).values({ requesterId: viewer.id, targetId: pending.account.id });
    // Follows the viewer, who does not follow back.
    await followed((await person({}, false)).account, viewer);
    const blocker = await person();
    const blocked = await person();
    await db.insert(userBlock).values([
      { blockerId: blocker.account.id, blockedId: viewer.id },
      { blockerId: viewer.id, blockedId: blocked.account.id },
    ]);
    await change((await person()).account, { banned: true });
    await change((await person()).account, { deletionRequestedAt: new Date() });
    await change((await person()).account, { username: null });

    const linkIds = eligible.map(({ linkId }) => linkId);
    const { service, asked } = playing(Object.fromEntries(linkIds.map((linkId) => [linkId, 60])));
    const page = await read(viewer, service);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.igdbId).toBe(231);
    expect(asked[0]?.linkIds.sort()).toEqual(linkIds.sort());
    expect(page.items.map(({ user: { id } }) => id).sort()).toEqual(
      eligible.map(({ account }) => account.id).sort(),
    );
  });

  it("names each person once, for the account they played most, and never by their Steam name", async () => {
    const [viewer, twice, tied, hidden, without] = await Promise.all(
      Array.from({ length: 5 }, () => createTestUser()),
    );
    const day = (date: number) => new Date(Date.UTC(2026, 0, date));
    for (const [index, account] of [twice, tied, hidden, without].entries())
      await followed(viewer, account, day(index + 1));
    const first = { ...shown, createdAt: day(1) };
    const less = await seedLink(twice, { ...first, ...counted });
    const more = await seedLink(twice, shown);
    // Equal play times: the one linked first, which here is the one whose counts may show.
    const kept = await seedLink(tied, { ...first, ...counted });
    const equal = await seedLink(tied, shown);
    const unplayed = await seedLink(hidden, shown);
    await seedLink(without, shown);
    const foreign = await seedLink(await createTestUser(), shown);

    const { service } = playing({
      [foreign]: 9_999,
      [equal]: 60,
      [unplayed]: null,
      [more]: 90,
      [less]: 30,
      [kept]: 60,
    });
    const body = await readBody(viewer, service);
    const card = ({ session }: TestUser) => ({
      id: session.user.id,
      name: session.user.name,
      username: session.user.username,
      displayUsername: session.user.displayUsername,
      image: null,
    });
    expect(JSON.parse(body)).toEqual({
      status: "ok",
      items: [
        { user: card(twice), playtimeMinutes: 90, achievements: null },
        { user: card(tied), playtimeMinutes: 60, achievements: { unlocked: 12, total: 50 } },
        { user: card(hidden), playtimeMinutes: 0, achievements: null },
      ],
      total: 3,
      totalIsCapped: false,
    });
    for (const secret of ["Stored name", less, more, kept, equal, unplayed])
      expect(body).not.toContain(secret);
  });

  it("checks the 200 latest links, and names 12 people of all it counts", async () => {
    const viewer = await createTestUser();
    const linkOf = (index: number) => `person-${String(index).padStart(9, "0")}`;
    const people = Array.from({ length: 201 }, (_, index) => `followed-${index}`);
    await db.insert(user).values(
      people.map((id) => ({
        id,
        name: id,
        username: id.replace("-", "_"),
        email: `${id}@example.test`,
      })),
    );
    await db.insert(follow).values(
      people.map((id, index) => ({
        followerId: viewer.id,
        followingId: id,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)),
      })),
    );
    await db.insert(userGamingAccount).values(
      people.map((id, index) => ({
        linkId: linkOf(index),
        userId: id,
        provider: "steam" as const,
        displayName: "Stored name",
        consentedAt: new Date(),
        consentVersion: "test",
        ...shown,
      })),
    );
    const { service, asked } = playing(
      Object.fromEntries(people.map((_, index) => [linkOf(index), 60])),
    );
    const latestFirst = people.map((_, index) => index).reverse();

    const page = await read(viewer, service);
    // The oldest follow is the one left out, though Gaming answers for it too.
    expect(asked.map(({ linkIds }) => linkIds)).toEqual([
      latestFirst.slice(0, 200).map((index) => linkOf(index)),
    ]);
    expect(page).toMatchObject({ status: "ok", total: 200, totalIsCapped: true });
    // Equal play times keep the latest follow first.
    expect(page.items.map(({ user: { id } }) => id)).toEqual(
      latestFirst.slice(0, 12).map((index) => `followed-${index}`),
    );

    await db.delete(follow).where(eq(follow.followingId, "followed-0"));
    expect(await read(viewer, service)).toMatchObject({ total: 200, totalIsCapped: false });
  });

  it("asks Gaming nothing for a visitor, an unknown game, or when nobody may be shown", async () => {
    const [viewer, person] = await Promise.all([createTestUser(), createTestUser()]);
    await seedLink(viewer, shown);
    const { service: gaming, calls } = fakeGaming();
    expect((await restRequest(PATH, {}, undefined, { gaming })).status).toBe(401);
    expect(await read(viewer, gaming)).toEqual(EMPTY);
    await followed(viewer, person);
    await seedLink(person, { visibility: "everyone", showLibrary: true });
    expect(await read(viewer, gaming)).toEqual(EMPTY);

    await seedLink(person, shown);
    const unknown = await restRequest("/api/v1/me/following/games/no-such-game", {}, viewer, {
      gaming,
    });
    expect(unknown.status).toBe(404);
    // The page itself never waits for Gaming, even for somebody who follows an owner.
    expect((await restRequest("/api/v1/games/half-life", {}, viewer, { gaming })).status).toBe(200);
    expect(calls).toEqual([]);
  });

  it("answers an empty page that says so while Gaming is down, older, or refuses the input", async () => {
    const [viewer, person] = await Promise.all([createTestUser(), createTestUser()]);
    await followed(viewer, person);
    await seedLink(person, shown);
    for (const gaming of [
      undefined,
      { ...fakeGaming().service, getGameData: undefined },
      fakeGaming({ getGameData: () => Promise.reject(new Error("down")) }).service,
      // A Gaming with contract 1.3.0, asked for more than ten links.
      fakeGaming({
        getGameData: () => Promise.resolve({ ok: false, error: { code: "INVALID_ARGUMENT" } }),
      }).service,
    ])
      expect(await read(viewer, gaming)).toEqual({ ...EMPTY, status: "unavailable" });
  });
});

describe("Riot matches", () => {
  const read = (viewer: TestUser, path: string, gaming?: GamingInternalService) =>
    restRequest(path, {}, viewer, { gaming });
  const of = (owner: TestUser, list: "matches" | "shared-matches") =>
    `/api/v1/users/${owner.session.user.username}/${list}`;
  const LISTS = ["matches", "shared-matches"] as const;

  it("asks Gaming only about links whose matches this viewer may see", async () => {
    const [owner, viewer] = await Promise.all([createTestUser(), createTestUser()]);
    const mine = await seedLink(viewer, { provider: "riot" });
    const shown = await seedLink(owner, {
      provider: "riot",
      visibility: "everyone",
      showMatches: true,
    });
    // Visible with its matches kept back; hidden; and a Steam account.
    const kept = await seedLink(owner, { provider: "riot", visibility: "everyone" });
    const hidden = await seedLink(owner, { provider: "riot", showMatches: true });
    await seedLink(owner, { visibility: "everyone", showMatches: true });
    const asked: object[] = [];
    const defaults = fakeGaming().service;
    const { service } = fakeGaming({
      listRecentMatches: (call, input) => {
        asked.push({ ...input, linkIds: [...input.linkIds].sort() });
        return defaults.listRecentMatches(call, input);
      },
      getSharedMatches: (call, input) => {
        asked.push(input);
        return defaults.getSharedMatches(call, input);
      },
    });

    const recent = recentMatchesPageSchema.parse(
      await (await read(viewer, `${of(owner, "matches")}?game=tft&limit=5`, service)).json(),
    );
    expect(recent).toMatchObject({
      status: "ok",
      items: [{ linkId: shown, card: { matchId: "EUW1_7012345678", placement: 2 } }],
      nextCursor: "next",
    });
    const shared = sharedMatchesPageSchema.parse(
      await (await read(viewer, of(owner, "shared-matches"), service)).json(),
    );
    expect(shared).toMatchObject({
      status: "ok",
      items: [{ sameTeam: false, viewerCard: { placement: 2 }, targetCard: { placement: 5 } }],
      total: 1,
    });
    expect((await read(owner, of(owner, "matches"), service)).status).toBe(200);
    expect((await read(owner, `${ACCOUNTS}/matches?linkId=${kept}`, service)).status).toBe(200);
    expect(asked).toEqual([
      { linkIds: [shown], game: "tft", limit: 5 },
      { viewerLinkIds: [mine], targetLinkIds: [shown], limit: 10 },
      { linkIds: [shown, kept, hidden].sort(), limit: 10 },
      { linkIds: [kept], limit: 10 },
    ]);
  });

  it("reads one of several accounts of a profile, and nothing for a link this viewer may not see", async () => {
    const [owner, viewer] = await Promise.all([createTestUser(), createTestUser()]);
    const settings = { provider: "riot", visibility: "everyone", showMatches: true } as const;
    const first = await seedLink(owner, settings);
    const second = await seedLink(owner, settings);
    const hidden = await seedLink(owner, { ...settings, visibility: "only_me" });
    const kept = await seedLink(owner, { ...settings, showMatches: false });
    const steam = await seedLink(owner, { visibility: "everyone", showMatches: true });
    const foreign = await seedLink(viewer, settings);
    const asked: string[][] = [];
    const defaults = fakeGaming().service;
    const { service } = fakeGaming({
      listRecentMatches: (call, input) => {
        asked.push([...input.linkIds].sort());
        return defaults.listRecentMatches(call, input);
      },
    });
    const matchesOf = async (linkId: string) =>
      recentMatchesPageSchema.parse(
        await (await read(viewer, `${of(owner, "matches")}?linkId=${linkId}`, service)).json(),
      );

    for (const linkId of [hidden, kept, steam, foreign, "no-such-link"])
      expect(await matchesOf(linkId)).toEqual({ status: "ok", items: [], nextCursor: null });
    expect(asked).toEqual([]);

    expect((await matchesOf(second)).items).toMatchObject([{ linkId: second }]);
    expect((await read(viewer, of(owner, "matches"), service)).status).toBe(200);
    expect(asked).toEqual([[second], [first, second].sort()]);
  });

  it("never calls Gaming for a hidden or locked profile, or when either side has no matches", async () => {
    const [owner, viewer] = await Promise.all([createTestUser(), createTestUser()]);
    const { service, calls } = fakeGaming();
    const expectEmpty = async (why: string) => {
      for (const list of LISTS) {
        const response = await read(viewer, of(owner, list), service);
        expect(await response.json(), `${why}: ${list}`).toMatchObject({ status: "ok", items: [] });
      }
    };
    await expectEmpty("no link");
    const linkId = await seedLink(owner, { provider: "riot", visibility: "everyone" });
    await expectEmpty("matches kept back");
    await db.update(userGamingAccount).set({ visibility: "only_me", showMatches: true });
    await expectEmpty("link hidden");
    await db.update(userGamingAccount).set({ visibility: "everyone" });

    // Shared matches need a Riot account of the viewer, and two different people.
    for (const account of [viewer, owner]) {
      const response = await read(account, of(owner, "shared-matches"), service);
      expect(await response.json()).toMatchObject({ status: "ok", items: [], total: 0 });
    }
    const foreign = await read(viewer, `${ACCOUNTS}/matches?linkId=${linkId}`, service);
    expect(await foreign.json()).toMatchObject({ status: "ok", items: [] });

    await seedLink(viewer, { provider: "riot" });
    await db.update(user).set({ isPrivate: true }).where(eq(user.id, owner.id));
    for (const list of LISTS) {
      expect((await read(viewer, of(owner, list), service)).status, list).toBe(404);
    }
    await db.update(user).set({ isPrivate: false }).where(eq(user.id, owner.id));
    await db.insert(userBlock).values({ blockerId: owner.id, blockedId: viewer.id });
    for (const list of LISTS) {
      expect((await read(viewer, of(owner, list), service)).status, list).toBe(404);
    }
    expect(calls).toEqual([]);
  });

  it("answers an empty page that says so while Gaming is down or older", async () => {
    const [owner, viewer] = await Promise.all([createTestUser(), createTestUser()]);
    const settings = { provider: "riot", visibility: "everyone", showMatches: true } as const;
    await Promise.all([seedLink(owner, settings), seedLink(viewer, settings)]);
    const down = () => Promise.reject(new Error("down"));
    // A Gaming deployed before contract 1.1.0 has neither method.
    const older = {
      ...fakeGaming().service,
      listRecentMatches: undefined,
      getSharedMatches: undefined,
    };
    for (const gaming of [
      undefined,
      older,
      fakeGaming({ listRecentMatches: down, getSharedMatches: down }).service,
    ]) {
      for (const path of [`${ACCOUNTS}/matches`, ...LISTS.map((list) => of(owner, list))]) {
        const response = await read(viewer, path, gaming);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          status: "unavailable",
          items: [],
          nextCursor: null,
        });
      }
    }
    const { service } = fakeGaming({
      listRecentMatches: () => Promise.resolve({ ok: false, error: { code: "BAD_CURSOR" } }),
    });
    expect((await read(viewer, `${ACCOUNTS}/matches?cursor=old`, service)).status).toBe(400);
  });
});

describe("CS2 matches", () => {
  const read = (viewer: TestUser, path: string, gaming?: GamingInternalService) =>
    restRequest(path, {}, viewer, { gaming });
  const OWN = `${ACCOUNTS}/cs2-matches`;
  const of = (owner: TestUser, list: "cs2-matches" | "shared-cs2-matches") =>
    `/api/v1/users/${owner.session.user.username}/gaming/${list}`;
  const LISTS = ["cs2-matches", "shared-cs2-matches"] as const;

  it("asks Gaming only about FACEIT links whose matches this viewer may see", async () => {
    const [owner, viewer] = await Promise.all([createTestUser(), createTestUser()]);
    const mine = await seedLink(viewer, { provider: "faceit" });
    await seedLink(viewer, { provider: "riot" });
    const open = { provider: "faceit", visibility: "everyone", showMatches: true } as const;
    const shown = await seedLink(owner, open);
    // Its matches kept back; hidden; and other providers that show theirs.
    const kept = await seedLink(owner, { ...open, showMatches: false });
    const hidden = await seedLink(owner, { ...open, visibility: "only_me" });
    const riot = await seedLink(owner, { ...open, provider: "riot" });
    await seedLink(owner, { ...open, provider: "steam" });
    const asked: object[] = [];
    const defaults = fakeGaming().service;
    const { service } = fakeGaming({
      listCs2Matches: (call, input) => {
        asked.push({ ...input, linkIds: [...input.linkIds].sort() });
        return defaults.listCs2Matches?.(call, input) ?? Promise.reject(new Error("missing"));
      },
      getSharedCs2Matches: (call, input) => {
        asked.push(input);
        return defaults.getSharedCs2Matches?.(call, input) ?? Promise.reject(new Error("missing"));
      },
    });

    const recent = recentCs2MatchesPageSchema.parse(
      await (await read(viewer, `${of(owner, "cs2-matches")}?limit=5`, service)).json(),
    );
    expect(recent).toMatchObject({
      status: "ok",
      items: [{ linkId: shown, card: { map: "de_mirage", result: "win", adr: 88.4 } }],
      nextCursor: "next",
    });
    const shared = sharedCs2MatchesPageSchema.parse(
      await (await read(viewer, of(owner, "shared-cs2-matches"), service)).json(),
    );
    expect(shared).toMatchObject({
      status: "ok",
      items: [{ sameTeam: false, viewerCard: { result: "win" }, targetCard: { result: "loss" } }],
      total: 1,
    });
    expect((await read(owner, of(owner, "cs2-matches"), service)).status).toBe(200);
    expect((await read(owner, `${OWN}?linkId=${kept}`, service)).status).toBe(200);
    const expected = [
      { linkIds: [shown], limit: 5 },
      { viewerLinkIds: [mine], targetLinkIds: [shown], limit: 10 },
      { linkIds: [shown, kept, hidden].sort(), limit: 10 },
      { linkIds: [kept], limit: 10 },
    ];
    expect(asked).toEqual(expected);

    // Neither provider's lists take the other's link.
    for (const path of [`${OWN}?linkId=${riot}`, `${ACCOUNTS}/matches?linkId=${kept}`])
      expect(await (await read(owner, path, service)).json(), path).toMatchObject({ items: [] });
    for (const linkId of [hidden, kept, riot, mine]) {
      const page = await read(viewer, `${of(owner, "cs2-matches")}?linkId=${linkId}`, service);
      expect(await page.json()).toEqual({ status: "ok", items: [], nextCursor: null });
    }
    expect(asked).toEqual(expected);
  });

  it("never calls Gaming for a private or blocking profile", async () => {
    const [owner, viewer] = await Promise.all([createTestUser(), createTestUser()]);
    const { service, calls } = fakeGaming();
    for (const account of [owner, viewer])
      await seedLink(account, { provider: "faceit", visibility: "everyone", showMatches: true });
    const expectHidden = async () => {
      for (const list of LISTS)
        expect((await read(viewer, of(owner, list), service)).status, list).toBe(404);
    };
    await db.update(user).set({ isPrivate: true }).where(eq(user.id, owner.id));
    await expectHidden();
    await db.update(user).set({ isPrivate: false }).where(eq(user.id, owner.id));
    await db.insert(userBlock).values({ blockerId: owner.id, blockedId: viewer.id });
    await expectHidden();
    expect(calls).toEqual([]);
  });

  it("answers an empty page that says so while Gaming is down or older", async () => {
    const [owner, viewer] = await Promise.all([createTestUser(), createTestUser()]);
    for (const account of [owner, viewer])
      await seedLink(account, { provider: "faceit", visibility: "everyone", showMatches: true });
    const down = () => Promise.reject(new Error("down"));
    // A Gaming deployed before contract 1.7.0 has neither method.
    const older = {
      ...fakeGaming().service,
      listCs2Matches: undefined,
      getSharedCs2Matches: undefined,
    };
    for (const gaming of [
      undefined,
      older,
      fakeGaming({ listCs2Matches: down, getSharedCs2Matches: down }).service,
    ]) {
      for (const path of [OWN, ...LISTS.map((list) => of(owner, list))]) {
        const response = await read(viewer, path, gaming);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          status: "unavailable",
          items: [],
          nextCursor: null,
        });
      }
    }
    const { service } = fakeGaming({
      listCs2Matches: () => Promise.resolve({ ok: false, error: { code: "BAD_CURSOR" } }),
    });
    expect((await read(viewer, `${OWN}?cursor=old`, service)).status).toBe(400);
  });
});

describe("Dota 2 matches", () => {
  const consented = { dota2ConsentedAt: new Date(), dota2ConsentVersion: "test" };
  const open = { ...consented, visibility: "everyone", showMatches: true } as const;
  const read = (viewer: TestUser, path: string, gaming?: GamingInternalService) =>
    restRequest(path, {}, viewer, { gaming });
  const OWN = `${ACCOUNTS}/dota2-matches`;
  const of = (owner: TestUser, list: "dota2-matches" | "shared-dota2-matches") =>
    `/api/v1/users/${owner.session.user.username}/gaming/${list}`;
  const LISTS = ["dota2-matches", "shared-dota2-matches"] as const;

  /** Gaming with every question about Dota 2 matches written down. */
  function listening() {
    const asked: object[] = [];
    const defaults = fakeGaming().service;
    const missing = () => Promise.reject(new Error("missing"));
    const { service, calls } = fakeGaming({
      listDota2Matches: (call, input) => {
        asked.push({ ...input, linkIds: [...input.linkIds].sort() });
        return defaults.listDota2Matches?.(call, input) ?? missing();
      },
      getSharedDota2Matches: (call, input) => {
        asked.push(input);
        return defaults.getSharedDota2Matches?.(call, input) ?? missing();
      },
    });
    return { asked, service, calls };
  }

  it("shows the account's numbers as its owner allows, and its sync state to them alone", async () => {
    const [owner, viewer] = await Promise.all([createTestUser(), createTestUser()]);
    await seedLink(owner, { visibility: "everyone", showMatches: true });
    const { service } = fakeGaming();
    const card = async (account: TestUser, gaming: GamingInternalService = service) => {
      const answer = await (await readGaming(account, owner, gaming)).json();
      const [{ showsMatches, dota2, offersDota2 }] = userGamingSchema.parse(answer).accounts;
      return { showsMatches, dota2, offersDota2 };
    };
    const set = (settings: Settings) => db.update(userGamingAccount).set(settings);
    const hidden = { showsMatches: false, dota2: null, offersDota2: false };
    const synced = {
      status: "ok",
      lastSyncedAt: "2026-12-24T10:00:00.000Z",
      nextRefreshAt: null,
    };

    // `fakeGaming` still answers them: a withdrawal reaches the real one minutes later.
    expect(await card(viewer)).toEqual(hidden);
    expect(await card(owner)).toEqual({ ...hidden, offersDota2: true });

    await set({ ...consented, showMatches: false });
    expect(await card(viewer)).toEqual(hidden);
    const shown = { showsMatches: true, dota2: { recent: DOTA2_RECENT, sync: null } };
    expect(await card(owner)).toEqual({
      showsMatches: true,
      dota2: { recent: DOTA2_RECENT, sync: synced },
      offersDota2: true,
    });

    await set({ showMatches: true });
    expect(await card(viewer)).toEqual({ ...shown, offersDota2: false });

    // Off for the account at Gaming is an offer. Closed there, or older than 1.8.0, is none.
    for (const [dota2, offersDota2] of [
      [null, true],
      [undefined, false],
    ] as const) {
      const gaming = fakeGaming({
        getUserGamingSummary: async (call, input) => {
          const answer = await service.getUserGamingSummary(call, input);
          if (!answer.ok) return answer;
          const accounts = answer.data.accounts.map((account) => ({ ...account, dota2 }));
          return { ok: true, data: { accounts } };
        },
      }).service;
      expect(await card(owner, gaming)).toEqual({ showsMatches: true, dota2: null, offersDota2 });
      expect(await card(viewer, gaming)).toEqual({ ...hidden, showsMatches: true });
    }
  });

  it("asks Gaming only about Steam links with the consent whose matches this viewer may see", async () => {
    const [owner, viewer] = await Promise.all([createTestUser(), createTestUser()]);
    const mine = await seedLink(viewer, consented);
    // Without the consent, on either side, a link is never named to Gaming.
    const unasked = await seedLink(viewer);
    const without = await seedLink(owner, { visibility: "everyone", showMatches: true });
    const shown = await seedLink(owner, open);
    const kept = await seedLink(owner, { ...open, showMatches: false });
    const faceit = await seedLink(owner, {
      provider: "faceit",
      visibility: "everyone",
      showMatches: true,
    });
    const { asked, service } = listening();

    const recent = recentDota2MatchesPageSchema.parse(
      await (await read(viewer, `${of(owner, "dota2-matches")}?limit=5`, service)).json(),
    );
    expect(recent).toMatchObject({
      status: "ok",
      items: [{ linkId: shown, card: { hero: { name: "Anti-Mage" }, gameMode: 23 } }],
      nextCursor: "next",
    });
    const shared = sharedDota2MatchesPageSchema.parse(
      await (await read(viewer, of(owner, "shared-dota2-matches"), service)).json(),
    );
    expect(shared).toMatchObject({
      status: "ok",
      items: [{ sameTeam: false, viewerCard: { result: "win" }, targetCard: { result: "loss" } }],
      total: 1,
    });
    expect((await read(owner, of(owner, "dota2-matches"), service)).status).toBe(200);
    expect((await read(owner, `${OWN}?linkId=${kept}`, service)).status).toBe(200);
    const expected = [
      { linkIds: [shown], limit: 5 },
      { viewerLinkIds: [mine], targetLinkIds: [shown], limit: 10 },
      { linkIds: [shown, kept].sort(), limit: 10 },
      { linkIds: [kept], limit: 10 },
    ];
    expect(asked).toEqual(expected);

    for (const [reader, path] of [
      [owner, `${OWN}?linkId=${without}`],
      [owner, `${OWN}?linkId=${faceit}`],
      [viewer, `${OWN}?linkId=${unasked}`],
      ...[without, kept, faceit, mine].map(
        (linkId) => [viewer, `${of(owner, "dota2-matches")}?linkId=${linkId}`] as const,
      ),
      // Nobody shares a match with themselves.
      [owner, of(owner, "shared-dota2-matches")],
    ] as const)
      expect(await (await read(reader, path, service)).json(), path).toMatchObject({
        status: "ok",
        items: [],
      });
    // A viewer who has not turned it on shares none, whatever the profile shows.
    await db.delete(userGamingAccount).where(eq(userGamingAccount.linkId, mine));
    const none = await read(viewer, of(owner, "shared-dota2-matches"), service);
    expect(await none.json()).toMatchObject({ status: "ok", items: [], total: 0 });
    expect(asked).toEqual(expected);
  });

  it("never calls Gaming for a private or blocking profile", async () => {
    const [owner, viewer] = await Promise.all([createTestUser(), createTestUser()]);
    const { service, calls } = fakeGaming();
    for (const account of [owner, viewer]) await seedLink(account, open);
    const expectHidden = async () => {
      for (const list of LISTS)
        expect((await read(viewer, of(owner, list), service)).status, list).toBe(404);
    };
    await db.update(user).set({ isPrivate: true }).where(eq(user.id, owner.id));
    await expectHidden();
    await db.update(user).set({ isPrivate: false }).where(eq(user.id, owner.id));
    await db.insert(userBlock).values({ blockerId: owner.id, blockedId: viewer.id });
    await expectHidden();
    expect(calls).toEqual([]);
  });

  it("answers an empty page that says so while Gaming is down or older", async () => {
    const [owner, viewer] = await Promise.all([createTestUser(), createTestUser()]);
    for (const account of [owner, viewer]) await seedLink(account, open);
    const down = () => Promise.reject(new Error("down"));
    // A Gaming deployed before contract 1.8.0 has neither method.
    const older = {
      ...fakeGaming().service,
      listDota2Matches: undefined,
      getSharedDota2Matches: undefined,
    };
    for (const gaming of [
      older,
      fakeGaming({ listDota2Matches: down, getSharedDota2Matches: down }).service,
    ]) {
      for (const path of [OWN, ...LISTS.map((list) => of(owner, list))]) {
        const response = await read(viewer, path, gaming);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          status: "unavailable",
          items: [],
          nextCursor: null,
        });
      }
    }
    const { service } = fakeGaming({
      listDota2Matches: () => Promise.resolve({ ok: false, error: { code: "BAD_CURSOR" } }),
    });
    expect((await read(viewer, `${OWN}?cursor=old`, service)).status).toBe(400);
  });
});
