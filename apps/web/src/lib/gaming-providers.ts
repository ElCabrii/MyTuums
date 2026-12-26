import type { GetUserGaming200 } from "@/api/generated/model";

/** The brand names, the same in every language. */
export const PROVIDER_NAMES = {
  steam: "Steam",
  riot: "Riot Games",
} satisfies Record<GetUserGaming200["accounts"][number]["provider"], string>;

export type GamingProvider = keyof typeof PROVIDER_NAMES;
