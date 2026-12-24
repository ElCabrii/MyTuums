import {
  callSchema,
  gamingInternalContract,
  type Call,
  type GamingInternalService,
} from "@my-tuums/gaming-contract";

const sync = {
  status: "ok",
  lastSyncedAt: "2026-12-24T10:00:00.000Z",
  nextRefreshAt: null,
} as const;

/**
 * MyTuums-Gaming in memory. Like the real one it parses each call with the
 * contract, so an input the service would refuse throws here. `answers`
 * replaces what single methods do.
 */
export function fakeGaming(answers: Partial<GamingInternalService> = {}) {
  const calls: { method: string; linkId?: string }[] = [];
  const accept = <M extends keyof typeof gamingInternalContract>(
    method: M,
    call: Call,
    input: Parameters<GamingInternalService[M]>[1],
  ) => {
    callSchema.parse(call);
    gamingInternalContract[method].input.parse(input);
    calls.push("linkId" in input ? { method, linkId: input.linkId } : { method });
  };
  const defaults: GamingInternalService = {
    beginLink: (_call, { returnTo }) =>
      Promise.resolve({
        ok: true,
        data: {
          authorizeUrl: `https://steam.test/openid/login?openid.return_to=${encodeURIComponent(returnTo)}`,
        },
      }),
    linkAccount: () =>
      Promise.resolve({
        ok: true,
        data: { displayName: "Gordon", created: true, reusedLinkId: null },
      }),
    unlinkAccount: () => Promise.resolve({ ok: true, data: { removed: true } }),
    updateLinkPreferences: (_call, { linkRevision }) =>
      Promise.resolve({ ok: true, data: { appliedRevision: linkRevision } }),
    getUserGamingSummary: (_call, { linkIds }) =>
      Promise.resolve({
        ok: true,
        data: {
          accounts: linkIds.map((linkId) => ({
            linkId,
            provider: "steam",
            displayName: "Live name",
            publicPath: null,
            steam: { gameCount: 2, totalPlaytimeMinutes: 90 },
            topRanks: [],
            sync,
          })),
        },
      }),
    getSteamLibrary: () =>
      Promise.resolve({
        ok: true,
        data: {
          items: [
            { appId: 70, name: "Half-Life", igdbId: 231, playtimeMinutes: 60 },
            { appId: 71, name: "Not in our catalog", igdbId: 999, playtimeMinutes: 20 },
            { appId: 72, name: "Unmatched", igdbId: null, playtimeMinutes: 10 },
          ].map((item) => ({ ...item, playtime2wMinutes: 0, lastPlayedAt: null })),
          nextCursor: "next",
          sync,
        },
      }),
    requestRefresh: () =>
      Promise.resolve({
        ok: true,
        data: { status: "queued", nextRefreshAt: "2026-12-24T10:15:00.000Z" },
      }),
    reconcileLinks: () => Promise.resolve({ ok: true, data: { linkIds: [], nextCursor: null } }),
  };
  const chosen = { ...defaults, ...answers };
  const service: GamingInternalService = {
    beginLink: (call, input) => {
      accept("beginLink", call, input);
      return chosen.beginLink(call, input);
    },
    linkAccount: (call, input) => {
      accept("linkAccount", call, input);
      return chosen.linkAccount(call, input);
    },
    unlinkAccount: (call, input) => {
      accept("unlinkAccount", call, input);
      return chosen.unlinkAccount(call, input);
    },
    updateLinkPreferences: (call, input) => {
      accept("updateLinkPreferences", call, input);
      return chosen.updateLinkPreferences(call, input);
    },
    getUserGamingSummary: (call, input) => {
      accept("getUserGamingSummary", call, input);
      return chosen.getUserGamingSummary(call, input);
    },
    getSteamLibrary: (call, input) => {
      accept("getSteamLibrary", call, input);
      return chosen.getSteamLibrary(call, input);
    },
    requestRefresh: (call, input) => {
      accept("requestRefresh", call, input);
      return chosen.requestRefresh(call, input);
    },
    reconcileLinks: (call, input) => {
      accept("reconcileLinks", call, input);
      return chosen.reconcileLinks(call, input);
    },
  };
  return { service, calls };
}
