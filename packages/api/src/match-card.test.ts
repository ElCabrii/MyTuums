import { expect, it } from "vitest";
import { readPostMatchCard, type PostMatchCard } from "./match-card.js";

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
