import type { Dota2MatchCard } from "@/api/generated/model";

/** How players write the game and its two sides, in every language. */
export const DOTA2 = "Dota 2";
export const DOTA2_SIDES = {
  radiant: "Radiant",
  dire: "Dire",
} satisfies Record<Dota2MatchCard["side"], string>;

/** Valve's mode numbers, named as the game does in English. Valve adds modes, so one may be missing. */
const GAME_MODES = new Map([
  [1, "All Pick"],
  [2, "Captains Mode"],
  [3, "Random Draft"],
  [4, "Single Draft"],
  [5, "All Random"],
  [16, "Captains Draft"],
  [18, "Ability Draft"],
  [20, "All Random Deathmatch"],
  [22, "All Pick"],
  [23, "Turbo"],
]);

export const gameModeName = (gameMode: number): string | undefined => GAME_MODES.get(gameMode);
