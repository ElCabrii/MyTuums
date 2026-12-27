import type { GamingInternalService } from "@my-tuums/gaming-contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGamingClient, type GamingClient } from "./gaming-client.js";
import { fakeGaming } from "./testing/gaming.js";

/** What a caller gets when Gaming misbehaves: always an answer, in bounded time, and one log line. */

const requestId = "0b9f6a52-6f0e-4c8e-9d2f-3a1c5e7b9d10";
const linkId = "AbCdEfGh01234567";
const unavailable = { ok: false, error: { code: "UNAVAILABLE" } };
const never = () => new Promise<never>(() => {});
const token = "s".repeat(43);
const proof: Parameters<GamingInternalService["linkAccount"]>[1] = {
  linkId,
  provider: "steam",
  existingUserLinkIds: [],
  proof: { kind: "steam_openid", params: {}, expectedReturnTo: "https://mytuums.test/return" },
};

const warnings = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  warnings.mockReset();
  vi.spyOn(console, "warn").mockImplementation(warnings);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const client = (
  gaming: Parameters<typeof createGamingClient>[0],
  service: "server" | "jobs" = "server",
) => createGamingClient(gaming, { service, requestId });

describe("createGamingClient", () => {
  it.each([
    [
      "getUserGamingSummary",
      800,
      (gaming) => gaming.call("getUserGamingSummary", { linkIds: [linkId] }),
    ],
    [
      "getGameData",
      800,
      (gaming) => gaming.call("getGameData", { linkIds: [linkId], igdbId: 231 }),
    ],
    [
      "getSteamLibrary",
      1_500,
      (gaming) => gaming.call("getSteamLibrary", { linkId, sort: "name", limit: 5 }),
    ],
    [
      "beginLink",
      2_000,
      (gaming) =>
        gaming.call("beginLink", {
          provider: "steam",
          state: token,
          nonce: token,
          codeChallenge: token,
          returnTo: "https://mytuums.test/",
        }),
    ],
    [
      "listRecentMatches",
      1_500,
      (gaming) => gaming.call("listRecentMatches", { linkIds: [linkId], limit: 5 }),
    ],
    [
      "getSharedMatches",
      1_500,
      (gaming) =>
        gaming.call("getSharedMatches", {
          viewerLinkIds: [linkId],
          targetLinkIds: [linkId],
          limit: 5,
        }),
    ],
    ["getMatchCard", 2_000, (gaming) => gaming.call("getMatchCard", { linkId, matchId: "EUW1_1" })],
    ["requestRefresh", 2_000, (gaming) => gaming.call("requestRefresh", { linkId })],
    ["unlinkAccount", 2_000, (gaming) => gaming.call("unlinkAccount", { linkId })],
  ] satisfies [string, number, (gaming: GamingClient) => Promise<object>][])(
    "gives up on a hung %s after its own limit",
    async (method, limit, call) => {
      const { service, calls } = fakeGaming({ [method]: never });
      let answer: object | undefined;
      const pending = call(client(service)).then((result) => {
        answer = result;
      });
      await vi.advanceTimersByTimeAsync(limit - 1);
      expect(answer).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(answer).toEqual(unavailable);
      expect(calls).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(warnings.mock.calls).toEqual([
        [
          {
            event: "gaming_call_failed",
            level: "warn",
            service: "server",
            method,
            outcome: "timeout",
            durationMs: limit,
          },
        ],
      ]);
    },
  );

  it("waits ten seconds for the jobs Worker, and sends that as the deadline", async () => {
    const seen: string[] = [];
    const { service } = fakeGaming({
      unlinkAccount: (call) => {
        seen.push(call.deadline);
        return never();
      },
    });
    const started = Date.now();
    const pending = client(service, "jobs").call("unlinkAccount", { linkId });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await pending).toEqual(unavailable);
    expect(seen).toEqual([new Date(started + 10_000).toISOString()]);
  });

  it("retries linking once with the same link ID, and takes the second answer", async () => {
    let tries = 0;
    const { service, calls } = fakeGaming({
      linkAccount: () => {
        tries += 1;
        return tries === 1
          ? Promise.reject(new Error("Network connection lost."))
          : Promise.resolve({
              ok: true,
              data: { displayName: "Gordon", created: false, reusedLinkId: null },
            });
      },
    });
    const result = await client(service).call("linkAccount", proof);
    expect(result).toMatchObject({ ok: true, data: { displayName: "Gordon" } });
    expect(calls).toEqual([
      { method: "linkAccount", linkId },
      { method: "linkAccount", linkId },
    ]);
  });

  it("never waits for a link past the moment Gaming stops committing", async () => {
    const { service, calls } = fakeGaming({ linkAccount: never });
    const deadline = new Date(Date.now() + 15_000);
    const pending = client(service).call("linkAccount", proof, deadline);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await pending).toEqual(unavailable);
    expect(calls).toHaveLength(2);
    expect(Date.now()).toBe(deadline.getTime());
  });

  it("does not retry a refusal or any other call", async () => {
    const refusing = fakeGaming({
      linkAccount: () => Promise.resolve({ ok: false, error: { code: "PROOF_INVALID" } }),
    });
    expect(await client(refusing.service).call("linkAccount", proof)).toEqual({
      ok: false,
      error: { code: "PROOF_INVALID" },
    });
    expect(refusing.calls).toHaveLength(1);
    // A refusal is an answer, not a failure.
    expect(warnings).not.toHaveBeenCalled();

    const failing = fakeGaming({ unlinkAccount: () => Promise.reject(new Error("secret text")) });
    expect(await client(failing.service).call("unlinkAccount", { linkId })).toEqual(unavailable);
    expect(failing.calls).toHaveLength(1);
    expect(JSON.stringify(warnings.mock.calls)).not.toMatch(/secret text|AbCdEfGh/);
  });

  it("treats an answer outside the contract, and a missing service, as unavailable", async () => {
    const { service } = fakeGaming({
      // SAFETY: a drifted service, which the types cannot describe.
      unlinkAccount: () => Promise.resolve({ ok: true, data: { removed: "yes" } } as never),
    });
    expect(await client(service).call("unlinkAccount", { linkId })).toEqual(unavailable);
    expect(await client(undefined).call("unlinkAccount", { linkId })).toEqual(unavailable);
    expect(warnings.mock.calls).toMatchObject([
      [{ outcome: "invalid_output" }],
      [{ outcome: "unbound" }],
    ]);
  });
});
