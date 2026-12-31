import type { Cs2MatchCard } from "@/api/generated/model";
import { m } from "@/paraglide/messages.js";
import { getLocale } from "@/paraglide/runtime.js";

/** How players write the game, in every language. */
export const CS2 = "CS2";

/** "de_mirage" is Mirage. FACEIT can add a map at any time, so its name is made from the ID. */
export function mapName(id: string): string {
  const name = id
    // A map of the workshop has its folder in front.
    .replace(/^.*\//, "")
    .replace(/^(?:de|cs|ar)_/, "")
    .replaceAll("_", " ");
  if (name === "dust2") return "Dust II";
  return name ? name.charAt(0).toUpperCase() + name.slice(1) : id;
}

const RESULTS = {
  win: () => m.match_win(),
  loss: () => m.match_loss(),
  draw: () => m.match_draw(),
} satisfies Record<Cs2MatchCard["result"], () => string>;

/** "Win 13–9", the player's own rounds first. */
export const cs2Result = ({ result, roundsWon, roundsLost }: Cs2MatchCard) =>
  `${RESULTS[result]()} ${roundsWon}–${roundsLost}`;

/** FACEIT's own page of a match or of a player, in the reader's language. */
const faceitUrl = (path: string) => `https://www.faceit.com/${getLocale()}/${path}`;
export const faceitRoomUrl = (roomId: string) =>
  faceitUrl(`cs2/room/${encodeURIComponent(roomId)}`);
export const faceitPlayerUrl = (nickname: string) =>
  faceitUrl(`players/${encodeURIComponent(nickname)}`);

/** 53 is "53%", or "53 %" in French. */
export const formatPercent = (value: number) =>
  new Intl.NumberFormat(getLocale(), { style: "percent" }).format(value / 100);
export const formatDecimal = (value: number, digits: number) =>
  new Intl.NumberFormat(getLocale(), {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(value);
