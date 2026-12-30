import type { ProfileGamingAccount } from "@/atoms/gaming";
import { m } from "@/paraglide/messages.js";
import { getLocale } from "@/paraglide/runtime.js";

/** "Level 8" and "1,642 Elo", in words: FACEIT's level icons are not ours to use. */
export const faceitLevel = ({
  level,
  elo,
}: Pick<NonNullable<ProfileGamingAccount["faceit"]>, "level" | "elo">): string[] => [
  ...(level === null ? [] : [m.faceit_level({ level })]),
  ...(elo === null ? [] : [`${elo.toLocaleString(getLocale())} Elo`]),
];
