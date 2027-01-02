import {
  callSchema,
  gamingInternalContract,
  gamingInternalPhase1bContract,
  type Call,
  type Cs2MatchCardDto,
  type Dota2MatchCardDto,
  type Dota2RecentDto,
  type FaceitAccountDto,
  type GamingInternalService,
  type MatchCardDto,
  type Provider,
} from "@my-tuums/gaming-contract";

const sync = {
  status: "ok",
  lastSyncedAt: "2026-12-24T10:00:00.000Z",
  nextRefreshAt: null,
} as const;

const DISPLAY_NAMES = {
  steam: "Gordon",
  riot: "Faker#KR1",
  chesscom: "gordon_plays",
  faceit: "gordon_cs",
} satisfies Record<Provider, string>;

const contract = { ...gamingInternalContract, ...gamingInternalPhase1bContract };

type FakeService = Required<GamingInternalService>;

/** Counter-Strike 2 at IGDB, the one game whose data Gaming answers for a FACEIT account. */
const CS2_IGDB_ID = 242_408;

/** What the fake answers for every FACEIT account. */
export const FACEIT_ACCOUNT: FaceitAccountDto = {
  level: 8,
  elo: 1_642,
  region: "EU",
  lifetime: { matches: 912, winRatePercent: 53, headshotPercent: 46, kdRatio: 1.12 },
};

/** What the fake answers for every Steam account. */
export const DOTA2_RECENT: Dota2RecentDto = {
  matches: 50,
  wins: 27,
  kills: 405,
  deaths: 310,
  assists: 590,
  topHeroes: [
    { id: 1, name: "Anti-Mage", matches: 14, wins: 9 },
    { id: 90, name: "Keeper of the Light", matches: 9, wins: 4 },
  ],
};

/** A Teamfight Tactics match as Gaming sends one player's side of it. */
export function matchCardFixture(changes: Partial<MatchCardDto> = {}): MatchCardDto {
  return {
    v: 1,
    matchId: "EUW1_7012345678",
    game: "tft",
    queue: "Ranked",
    patch: "16.24",
    startedAt: new Date(Date.now() - 86_400_000).toISOString(),
    durationSeconds: 1_980,
    result: null,
    placement: 2,
    unit: { id: "TFT16_Ahri", name: "Ahri", iconKey: "tft/units/ahri" },
    stats: null,
    traits: [{ id: "TFT16_Sorcerer", name: "Sorcerer", tier: 3 }],
    ...changes,
  };
}

/** One map of Counter-Strike 2, as Gaming sends one player's side of it. */
export function cs2MatchCardFixture(changes: Partial<Cs2MatchCardDto> = {}): Cs2MatchCardDto {
  return {
    v: 1,
    matchId: "1-6f0c2f5e-3d0b-4c55-9d3e-0a1b2c3d4e5f",
    roomId: "1-6f0c2f5e-3d0b-4c55-9d3e-0a1b2c3d4e5f",
    map: "de_mirage",
    finishedAt: new Date(Date.now() - 86_400_000).toISOString(),
    result: "win",
    roundsWon: 13,
    roundsLost: 9,
    kills: 21,
    deaths: 14,
    assists: 5,
    headshotPercent: 47,
    mvps: 3,
    adr: 88.4,
    ...changes,
  };
}

/** A Dota 2 match, as Gaming sends one player's side of it. */
export function dota2MatchCardFixture(changes: Partial<Dota2MatchCardDto> = {}): Dota2MatchCardDto {
  return {
    v: 1,
    matchId: "8612345678",
    startedAt: new Date(Date.now() - 86_400_000).toISOString(),
    durationSeconds: 2_050,
    hero: { id: 1, name: "Anti-Mage" },
    gameMode: 23,
    isRanked: false,
    side: "radiant",
    result: "win",
    kills: 12,
    deaths: 3,
    assists: 8,
    lastHits: 210,
    denies: 14,
    goldPerMinute: 612,
    experiencePerMinute: 701,
    ...changes,
  };
}

/**
 * MyTuums-Gaming in memory. Like the real one it parses each call with the
 * contract, so an input the service would refuse throws here. `answers`
 * replaces what single methods do. It always answers achievement counts, like the
 * real one before it has heard that they were turned off, so hiding them is Core's work. The
 * same goes for Dota 2.
 */
export function fakeGaming(answers: Partial<GamingInternalService> = {}) {
  const calls: { method: string; linkId?: string }[] = [];
  /** The Riot and FACEIT accounts linked through this fake; every other link is a Steam account. */
  const linked = new Map<string, Provider>();
  const accept = <M extends keyof typeof contract>(
    method: M,
    call: Call,
    input: Parameters<NonNullable<GamingInternalService[M]>>[1],
  ) => {
    callSchema.parse(call);
    contract[method].input.parse(input);
    calls.push("linkId" in input ? { method, linkId: input.linkId } : { method });
  };
  const defaults: FakeService = {
    beginLink: (_call, { provider, returnTo, state }) =>
      Promise.resolve({
        ok: true,
        data: {
          authorizeUrl:
            provider === "steam"
              ? `https://steam.test/openid/login?openid.return_to=${encodeURIComponent(returnTo)}`
              : `https://${provider}.test/authorize?${new URLSearchParams({ redirect_uri: returnTo, state }).toString()}`,
        },
      }),
    linkAccount: (_call, { provider, linkId }) => {
      linked.set(linkId, provider);
      return Promise.resolve({
        ok: true,
        data: { displayName: DISPLAY_NAMES[provider], created: true, reusedLinkId: null },
      });
    },
    unlinkAccount: () => Promise.resolve({ ok: true, data: { removed: true } }),
    updateLinkPreferences: (_call, { linkRevision }) =>
      Promise.resolve({ ok: true, data: { appliedRevision: linkRevision } }),
    getGameData: (_call, { linkIds, igdbId }) =>
      Promise.resolve({
        ok: true,
        data: {
          items: linkIds.flatMap((linkId) => {
            if (linked.get(linkId) !== "faceit")
              return {
                linkId,
                playtimeMinutes: 8_550,
                achievements: { unlocked: 12, total: 50 },
                ranks: [],
              };
            if (igdbId !== CS2_IGDB_ID) return [];
            const faceit = FACEIT_ACCOUNT;
            return { linkId, playtimeMinutes: null, achievements: null, ranks: [], faceit };
          }),
        },
      }),
    getUserGamingSummary: (_call, { linkIds }) =>
      Promise.resolve({
        ok: true,
        data: {
          accounts: linkIds.map((linkId) => {
            const provider = linked.get(linkId) ?? "steam";
            return {
              linkId,
              provider,
              displayName: DISPLAY_NAMES[provider],
              publicPath: null,
              topRanks: [],
              sync,
              steam:
                provider === "steam"
                  ? { gameCount: 2, totalPlaytimeMinutes: 90, achievementsUnlocked: 12 }
                  : null,
              ...(provider === "steam" && { dota2: { sync, recent: DOTA2_RECENT } }),
              ...(provider === "riot" && {
                games: (["lol", "tft"] as const).map((game) => ({
                  game,
                  region: "euw",
                  publicPath: null,
                  sync,
                })),
              }),
              ...(provider === "faceit" && {
                publicPath: `/cs2/${DISPLAY_NAMES.faceit}`,
                faceit: FACEIT_ACCOUNT,
              }),
            };
          }),
        },
      }),
    getSteamLibrary: (_call, { appId }) =>
      Promise.resolve({
        ok: true,
        data: {
          items: [
            {
              appId: 70,
              name: "Half-Life",
              igdbId: 231,
              playtimeMinutes: 60,
              achievements: { unlocked: 12, total: 50 },
            },
            { appId: 71, name: "Not in our catalog", igdbId: 999, playtimeMinutes: 20 },
            { appId: 72, name: "Unmatched", igdbId: null, playtimeMinutes: 10 },
          ]
            .filter((item) => appId === undefined || item.appId === appId)
            .map((item) => ({ ...item, playtime2wMinutes: 0, lastPlayedAt: null })),
          nextCursor: "next",
          sync,
        },
      }),
    requestRefresh: () =>
      Promise.resolve({
        ok: true,
        data: { status: "queued", nextRefreshAt: "2026-12-24T10:15:00.000Z" },
      }),
    listRecentMatches: (_call, { linkIds }) =>
      Promise.resolve({
        ok: true,
        data: {
          items: linkIds.map((linkId) => ({ ...matchCardFixture(), linkId })),
          nextCursor: "next",
        },
      }),
    getMatchCard: (_call, { matchId }) => {
      const card = matchCardFixture({ matchId });
      return Promise.resolve({ ok: true, data: { ...card, matchStartedAt: card.startedAt } });
    },
    getSharedMatches: () => {
      const { matchId, game, startedAt } = matchCardFixture();
      return Promise.resolve({
        ok: true,
        data: {
          items: [
            {
              matchId,
              game,
              startedAt,
              sameTeam: false,
              viewerCard: matchCardFixture(),
              targetCard: matchCardFixture({ placement: 5 }),
            },
          ],
          nextCursor: null,
          total: 1,
          totalIsCapped: false,
        },
      });
    },
    listCs2Matches: (_call, { linkIds }) =>
      Promise.resolve({
        ok: true,
        data: {
          items: linkIds.map((linkId) => ({ ...cs2MatchCardFixture(), linkId })),
          nextCursor: "next",
        },
      }),
    getCs2MatchCard: (_call, { matchId }) =>
      Promise.resolve({ ok: true, data: cs2MatchCardFixture({ matchId }) }),
    getSharedCs2Matches: () => {
      const { matchId, finishedAt } = cs2MatchCardFixture();
      return Promise.resolve({
        ok: true,
        data: {
          items: [
            {
              matchId,
              finishedAt,
              sameTeam: false,
              viewerCard: cs2MatchCardFixture(),
              targetCard: cs2MatchCardFixture({ result: "loss", roundsWon: 9, roundsLost: 13 }),
            },
          ],
          nextCursor: null,
          total: 1,
          totalIsCapped: false,
        },
      });
    },
    listDota2Matches: (_call, { linkIds }) =>
      Promise.resolve({
        ok: true,
        data: {
          items: linkIds.map((linkId) => ({ ...dota2MatchCardFixture(), linkId })),
          nextCursor: "next",
        },
      }),
    getDota2MatchCard: (_call, { matchId }) =>
      Promise.resolve({ ok: true, data: dota2MatchCardFixture({ matchId }) }),
    getSharedDota2Matches: () => {
      const { matchId, startedAt } = dota2MatchCardFixture();
      return Promise.resolve({
        ok: true,
        data: {
          items: [
            {
              matchId,
              startedAt,
              sameTeam: false,
              viewerCard: dota2MatchCardFixture(),
              targetCard: dota2MatchCardFixture({ side: "dire", result: "loss" }),
            },
          ],
          nextCursor: null,
          total: 1,
          totalIsCapped: false,
        },
      });
    },
    reconcileLinks: () => Promise.resolve({ ok: true, data: { linkIds: [], nextCursor: null } }),
  };
  const chosen = { ...defaults, ...answers };
  const service: FakeService = {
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
    getGameData: (call, input) => {
      accept("getGameData", call, input);
      return chosen.getGameData(call, input);
    },
    getSteamLibrary: (call, input) => {
      accept("getSteamLibrary", call, input);
      return chosen.getSteamLibrary(call, input);
    },
    requestRefresh: (call, input) => {
      accept("requestRefresh", call, input);
      return chosen.requestRefresh(call, input);
    },
    listRecentMatches: (call, input) => {
      accept("listRecentMatches", call, input);
      return chosen.listRecentMatches(call, input);
    },
    getMatchCard: (call, input) => {
      accept("getMatchCard", call, input);
      return chosen.getMatchCard(call, input);
    },
    getSharedMatches: (call, input) => {
      accept("getSharedMatches", call, input);
      return chosen.getSharedMatches(call, input);
    },
    listCs2Matches: (call, input) => {
      accept("listCs2Matches", call, input);
      return chosen.listCs2Matches(call, input);
    },
    getCs2MatchCard: (call, input) => {
      accept("getCs2MatchCard", call, input);
      return chosen.getCs2MatchCard(call, input);
    },
    getSharedCs2Matches: (call, input) => {
      accept("getSharedCs2Matches", call, input);
      return chosen.getSharedCs2Matches(call, input);
    },
    listDota2Matches: (call, input) => {
      accept("listDota2Matches", call, input);
      return chosen.listDota2Matches(call, input);
    },
    getDota2MatchCard: (call, input) => {
      accept("getDota2MatchCard", call, input);
      return chosen.getDota2MatchCard(call, input);
    },
    getSharedDota2Matches: (call, input) => {
      accept("getSharedDota2Matches", call, input);
      return chosen.getSharedDota2Matches(call, input);
    },
    reconcileLinks: (call, input) => {
      accept("reconcileLinks", call, input);
      return chosen.reconcileLinks(call, input);
    },
  };
  return { service, calls };
}
