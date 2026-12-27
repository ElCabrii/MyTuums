import { m } from "@/paraglide/messages.js";
import { getLocale } from "@/paraglide/runtime.js";

/** "12 of 50 achievements", never rounded: "1.2K of 1.2K" would hide what is missing. */
export function achievementCount({ unlocked, total }: { unlocked: number; total: number }): string {
  const counts = {
    unlocked: unlocked.toLocaleString(getLocale()),
    total: total.toLocaleString(getLocale()),
  };
  return total === 1 ? m.steam_achievements_one(counts) : m.steam_achievements_other(counts);
}
