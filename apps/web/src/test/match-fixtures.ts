import type { Cs2MatchCard, Dota2MatchCard, MatchCard } from "@/api/generated/model";

/** A match as Gaming sends one player's side of it: queues by number, names as Riot's IDs. */
export function lolMatch(overrides: Partial<MatchCard> = {}): MatchCard {
  return {
    matchId: "EUW1_1",
    game: "lol",
    queue: "420",
    patch: "16.24",
    startedAt: "2026-12-20T18:00:00.000Z",
    durationSeconds: 1_920,
    result: "win",
    placement: null,
    unit: { id: "MonkeyKing", name: "MonkeyKing", iconKey: null },
    stats: { kills: 8, deaths: 2, assists: 11, cs: 214 },
    traits: [],
    ...overrides,
  };
}

export function tftMatch(overrides: Partial<MatchCard> = {}): MatchCard {
  return {
    ...lolMatch(),
    matchId: "EUW1_2",
    game: "tft",
    queue: "1100",
    result: null,
    placement: 2,
    unit: null,
    stats: null,
    traits: [
      { id: "TFT16_Sorcerer", name: "TFT16_Sorcerer", tier: 1 },
      { id: "DA_Bruiser19", name: "DA_Bruiser19", tier: 3 },
      { id: "TFT16_Ionia", name: "TFT16_Ionia", tier: 0 },
    ],
    ...overrides,
  };
}

export function cs2Match(overrides: Partial<Cs2MatchCard> = {}): Cs2MatchCard {
  return {
    matchId: "1-cs2",
    roomId: "1-cs2",
    finishedAt: "2026-12-21T19:40:00.000Z",
    map: "de_mirage",
    result: "win",
    roundsWon: 13,
    roundsLost: 9,
    kills: 21,
    deaths: 14,
    assists: 5,
    headshotPercent: 47,
    mvps: 3,
    adr: 88.4,
    ...overrides,
  };
}

export function dota2Match(overrides: Partial<Dota2MatchCard> = {}): Dota2MatchCard {
  return {
    matchId: "8612345678",
    startedAt: "2026-12-28T19:40:00.000Z",
    durationSeconds: 2_050,
    hero: { id: 90, name: "Keeper of the Light" },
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
    ...overrides,
  };
}

/** The same match as a post carries it. FACEIT gives the end of the map, not its start. */
export const postCs2Match = (card: Cs2MatchCard) => ({
  matchId: card.matchId,
  matchStartedAt: card.finishedAt,
  card,
});

/** The same match as a post carries it. */
export const postMatch = (card: MatchCard) => ({
  version: 1,
  game: card.game,
  matchId: card.matchId,
  matchStartedAt: card.startedAt,
  card,
});
