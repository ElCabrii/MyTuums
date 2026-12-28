import type { CreateSteamGameCard201 } from "@/api/generated/model";

type SteamGameCard = CreateSteamGameCard201["steamGameCard"];

/** A game with everything a card can show. */
export const steamGame = (overrides: Partial<SteamGameCard> = {}): SteamGameCard => ({
  appId: 70,
  name: "Half-Life",
  playtimeMinutes: 14_940,
  achievements: { unlocked: 12, total: 57 },
  capturedAt: "2026-12-28T10:00:00.000Z",
  game: { slug: "half-life", coverMediaPath: null },
  ...overrides,
});
