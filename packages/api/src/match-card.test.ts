import { expect, it } from "vitest";
import {
  readPostMatchCard,
  type PostCs2MatchCard,
  type PostDota2MatchCard,
  type PostMatchCard,
} from "./match-card.js";

/**
 * A row as version 1 stored it. Never edit it to follow the contract: rows like this
 * exist in production, and a card that no longer parses disappears from its post.
 */
const STORED_V1: PostMatchCard = {
  version: 1,
  game: "tft",
  matchId: "EUW1_7012345678",
  matchStartedAt: "2026-12-20T18:00:00.000Z",
  card: {
    v: 1,
    matchId: "EUW1_7012345678",
    game: "tft",
    queue: "1100",
    patch: "16.24",
    startedAt: "2026-12-20T18:00:00.000Z",
    durationSeconds: 2103,
    result: null,
    placement: 2,
    unit: null,
    stats: null,
    traits: [{ id: "TFT16_Sorcerer", name: "Sorcerer", tier: 1 }],
  },
};

it("reads a stored version 1 card, also one with a field from later on", () => {
  expect(readPostMatchCard(STORED_V1)).toEqual(STORED_V1);
  const later = { ...STORED_V1, card: { ...STORED_V1.card, rank: "GOLD" } };
  expect(readPostMatchCard(later)).toEqual(STORED_V1);
});

/** A row as version 2 stored it, under the same rule. */
const STORED_V2: PostCs2MatchCard = {
  version: 2,
  game: "cs2",
  matchId: "1-6f0c2f5e-3d0b-4c55-9d3e-0a1b2c3d4e5f.2",
  matchStartedAt: "2026-12-29T20:00:00.000Z",
  card: {
    v: 1,
    matchId: "1-6f0c2f5e-3d0b-4c55-9d3e-0a1b2c3d4e5f.2",
    roomId: "1-6f0c2f5e-3d0b-4c55-9d3e-0a1b2c3d4e5f",
    map: "de_mirage",
    finishedAt: "2026-12-29T20:00:00.000Z",
    result: "draw",
    roundsWon: 12,
    roundsLost: 12,
    kills: 21,
    deaths: 14,
    assists: 5,
    headshotPercent: 47,
    mvps: 3,
    adr: null,
  },
};

it("reads a stored version 2 card, and hides a damaged one", () => {
  expect(readPostMatchCard(STORED_V2)).toEqual(STORED_V2);
  const damaged = { ...STORED_V2, card: { ...STORED_V2.card, kills: -1 } };
  expect(readPostMatchCard(damaged)).toBeNull();
});

/** A row as version 3 stored it, under the same rule. */
const STORED_V3: PostDota2MatchCard = {
  version: 3,
  game: "dota2",
  matchId: "8612345678",
  matchStartedAt: "2027-01-01T20:00:00.000Z",
  card: {
    v: 1,
    matchId: "8612345678",
    startedAt: "2027-01-01T20:00:00.000Z",
    durationSeconds: 2050,
    hero: { id: 90, name: "Keeper of the Light" },
    gameMode: 22,
    isRanked: true,
    side: "dire",
    result: "loss",
    kills: 2,
    deaths: 9,
    assists: 17,
    lastHits: 48,
    denies: 3,
    goldPerMinute: 288,
    experiencePerMinute: 402,
  },
};

it("reads a stored version 3 card, and hides a damaged one", () => {
  expect(readPostMatchCard(STORED_V3)).toEqual(STORED_V3);
  const damaged = { ...STORED_V3, card: { ...STORED_V3.card, kills: -1 } };
  expect(readPostMatchCard(damaged)).toBeNull();
});
