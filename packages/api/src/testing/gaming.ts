import {
  callSchema,
  gamingInternalContract,
  gamingInternalPhase1bContract,
  type Call,
  type GamingAccountDto,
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
} satisfies Record<Provider, string>;

const DATA = {
  steam: { steam: { gameCount: 2, totalPlaytimeMinutes: 90, achievementsUnlocked: 12 } },
  riot: {
    steam: null,
    games: (["lol", "tft"] as const).map((game) => ({
      game,
      region: "euw",
      publicPath: null,
      sync,
    })),
  },
  chesscom: {
    steam: null,
    chess: {
      title: null,
      league: "Crystal",
      rapid: { current: 1512, best: 1600, wins: 30, losses: 20, draws: 10 },
      blitz: { current: 1430, best: null, wins: 3, losses: 2, draws: 1 },
      bullet: null,
      daily: null,
      puzzleHighest: 2100,
      puzzleRushBest: 31,
    },
  },
} satisfies Record<Provider, Pick<GamingAccountDto, "steam" | "games" | "chess">>;

const contract = { ...gamingInternalContract, ...gamingInternalPhase1bContract };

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

/**
 * MyTuums-Gaming in memory. Like the real one it parses each call with the
 * contract, so an input the service would refuse throws here. `answers`
 * replaces what single methods do. It always answers achievement counts, like the
 * real one before it has heard that they were turned off, so hiding them is Core's work.
 */
export function fakeGaming(answers: Partial<GamingInternalService> = {}) {
  const calls: { method: string; linkId?: string }[] = [];
  /** Whose account each link made through this fake is; any other link is a Steam account. */
  const providers = new Map<string, Provider>();
  const accept = <M extends keyof typeof contract>(
    method: M,
    call: Call,
    input: Parameters<NonNullable<GamingInternalService[M]>>[1],
  ) => {
    callSchema.parse(call);
    contract[method].input.parse(input);
    calls.push("linkId" in input ? { method, linkId: input.linkId } : { method });
  };
  const defaults: Required<GamingInternalService> = {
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
      providers.set(linkId, provider);
      return Promise.resolve({
        ok: true,
        data: { displayName: DISPLAY_NAMES[provider], created: true, reusedLinkId: null },
      });
    },
    unlinkAccount: () => Promise.resolve({ ok: true, data: { removed: true } }),
    updateLinkPreferences: (_call, { linkRevision }) =>
      Promise.resolve({ ok: true, data: { appliedRevision: linkRevision } }),
    getGameData: (_call, { linkIds }) =>
      Promise.resolve({
        ok: true,
        data: {
          items: linkIds.map((linkId) => ({
            linkId,
            playtimeMinutes: 8_550,
            achievements: { unlocked: 12, total: 50 },
            ranks: [],
          })),
        },
      }),
    getUserGamingSummary: (_call, { linkIds }) =>
      Promise.resolve({
        ok: true,
        data: {
          accounts: linkIds.map((linkId) => {
            const provider = providers.get(linkId) ?? "steam";
            return {
              linkId,
              provider,
              displayName: DISPLAY_NAMES[provider],
              publicPath: null,
              topRanks: [],
              sync,
              ...DATA[provider],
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
    reconcileLinks: () => Promise.resolve({ ok: true, data: { linkIds: [], nextCursor: null } }),
  };
  const chosen = { ...defaults, ...answers };
  const service: Required<GamingInternalService> = {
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
    reconcileLinks: (call, input) => {
      accept("reconcileLinks", call, input);
      return chosen.reconcileLinks(call, input);
    },
  };
  return { service, calls };
}
