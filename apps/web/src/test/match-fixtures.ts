import type { MatchCard } from "@/api/generated/model";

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

/** The same match as a post carries it. */
export const postMatch = (card: MatchCard) => ({
  version: 1,
  game: card.game,
  matchId: card.matchId,
  matchStartedAt: card.startedAt,
  card,
});
