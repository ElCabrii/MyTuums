import type { MatchCard } from "@/api/generated/model";
import { SITE_ORIGIN } from "@/lib/document-head";
import { m } from "@/paraglide/messages.js";
import { getLocale } from "@/paraglide/runtime.js";

/** How players write the two games, in every language. */
export const RIOT_GAMES = { lol: "LoL", tft: "TFT" } satisfies Record<MatchCard["game"], string>;

/** The stats site beside one of ours. Only production may link to production's players. */
export const statsOrigin = (siteOrigin: string) =>
  siteOrigin === "https://mytuums.com"
    ? "https://stats.mytuums.com"
    : "https://preview-stats.mytuums.com";
export const STATS_ORIGIN = statsOrigin(SITE_ORIGIN);

/** The public page of one game of an account. `path` is the English one. */
export function statsPageUrl(path: string): string {
  const locale = getLocale() === "fr" ? "/fr" : "";
  return `${STATS_ORIGIN}${locale}${path}`;
}

/** Riot's queue numbers, with the names stats.mytuums.com uses. */
const QUEUE_NAMES = new Map<string, () => string>([
  ["420", () => m.match_queue_solo()],
  ["440", () => m.match_queue_flex()],
  ["400", () => m.match_queue_draft()],
  ["430", () => m.match_queue_blind()],
  ["480", () => "Swiftplay"],
  ["490", () => m.match_queue_quickplay()],
  ["450", () => "ARAM"],
  ["2400", () => m.match_queue_aram_mayhem()],
  ["700", () => "Clash"],
  ["720", () => "ARAM Clash"],
  ["870", () => m.match_queue_bots()],
  ["880", () => m.match_queue_bots()],
  ["890", () => m.match_queue_bots()],
  ["900", () => "ARURF"],
  ["1900", () => "URF"],
  ["1700", () => m.match_queue_arena()],
  ["1710", () => m.match_queue_arena()],
  ["1100", () => m.match_queue_tft_ranked()],
  ["1090", () => m.match_queue_tft_normal()],
  ["1130", () => "Hyper Roll"],
  ["1160", () => "Double Up"],
]);

/** Riot opens event queues all year, so an unknown one is expected. */
export const queueName = (queue: string) => (QUEUE_NAMES.get(queue) ?? m.match_queue_other)();

/** The champions whose Riot ID is not their name with the spaces taken out. */
const UNIT_NAMES = new Map([
  ["Belveth", "Bel'Veth"],
  ["Chogath", "Cho'Gath"],
  ["DrMundo", "Dr. Mundo"],
  ["FiddleSticks", "Fiddlesticks"],
  ["Kaisa", "Kai'Sa"],
  ["Khazix", "Kha'Zix"],
  ["KogMaw", "Kog'Maw"],
  ["KSante", "K'Sante"],
  ["Leblanc", "LeBlanc"],
  ["MonkeyKing", "Wukong"],
  ["Nunu", "Nunu & Willump"],
  ["RekSai", "Rek'Sai"],
  ["Renata", "Renata Glasc"],
  ["Velkoz", "Vel'Koz"],
]);

/** The name of a champion or a trait, or one made from an ID such as "AurelionSol", "TFT19_Bruiser" or "DA_Mosher19". */
export function riotName({ id, name }: { id: string; name: string }): string {
  if (name && name !== id) return name;
  return (
    UNIT_NAMES.get(id) ??
    id.replace(/^(?:TFT\d*|DA)_|\d+$/g, "").replace(/(?<=\p{Ll})(?=\p{Lu})/gu, " ")
  );
}

/** Highest first. Tier 0 is a trait that was on the board without taking effect. */
export const activeTraits = ({ traits }: Pick<MatchCard, "traits">) =>
  traits.filter(({ tier }) => tier > 0).sort((a, b) => b.tier - a.tier);

/** Teamfight Tactics and Arena end with a placement, the other modes with a win or a loss. */
export function matchResult({ placement, result }: MatchCard): string | null {
  if (placement !== null) return m.match_placement({ place: placement });
  if (result === "win") return m.match_win();
  if (result === "loss") return m.match_loss();
  return result === "remake" ? m.match_remake() : null;
}
