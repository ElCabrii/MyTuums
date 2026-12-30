import type { GetUserGaming200, StartGamingLinkBody } from "@/api/generated/model";

/** The brand names, the same in every language. */
export const PROVIDER_NAMES = {
  steam: "Steam",
  riot: "Riot Games",
  chesscom: "Chess.com",
  faceit: "FACEIT",
} satisfies Record<GetUserGaming200["accounts"][number]["provider"], string>;

export type GamingProvider = keyof typeof PROVIDER_NAMES;

/** Those a person can link here. An answer may already hold an account of another one. */
export type LinkableProvider = StartGamingLinkBody["provider"];
