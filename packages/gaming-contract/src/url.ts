import * as z from "zod";
import type { RiotGame } from "./dto.js";

export const localeSchema = z.enum(["en", "fr"]);
export type Locale = z.infer<typeof localeSchema>;

/** The region words in profile URLs. */
export const regionSchema = z.enum([
  "br",
  "eune",
  "euw",
  "jp",
  "kr",
  "lan",
  "las",
  "me",
  "na",
  "oce",
  "ru",
  "sg",
  "tr",
  "tw",
  "vn",
]);
export type Region = z.infer<typeof regionSchema>;

export type RiotId = { gameName: string; tagLine: string };

/** Riot allows 16 characters and 5; only the maximum is enforced, as old accounts may be shorter. */
const GAME_NAME = /^[^\p{Cc}\p{Cf}\p{Cs}#/]{1,16}$/u;
const TAG_LINE = /^[\p{L}\p{M}\p{N}]{1,5}$/u;

/**
 * Reads the decoded "Name-TAG" segment of a profile URL. A name may contain "-" and
 * a tag may not, so the last one splits them. Null means 404.
 */
export function parseRiotIdSlug(slug: string): RiotId | null {
  const normalized = slug.normalize("NFC");
  const separator = normalized.lastIndexOf("-");
  if (separator === -1) return null;
  const gameName = normalized.slice(0, separator).trim();
  const tagLine = normalized.slice(separator + 1).trim();
  return GAME_NAME.test(gameName) && TAG_LINE.test(tagLine) ? { gameName, tagLine } : null;
}

export type LocalizedPath = { locale: Locale; path: string };

/** Splits `URL.pathname` into its locale and its English path. The path never starts with "//". */
export function stripLocale(pathname: string): LocalizedPath {
  const isFrench = /^\/fr(?=\/|$)/.test(pathname);
  const path = isFrench ? pathname.slice("/fr".length) : pathname;
  // "/fr//evil.example" would otherwise become a protocol-relative redirect target.
  return { locale: isFrench ? "fr" : "en", path: `/${path.replace(/^\/+/, "")}` };
}

/** Puts a locale on an English path: `/fr` for French, nothing for English. */
export function localizePath(path: string, locale: Locale): string {
  if (locale === "en") return path;
  return path === "/" ? "/fr" : `/fr${path}`;
}

/** The one URL of a Riot profile. The IDs must come from `parseRiotIdSlug` or from Riot. */
export function canonicalStatsPath(
  profile: RiotId & { game: RiotGame; region: Region },
  locale: Locale = "en",
): string {
  const slug = `${profile.gameName}-${profile.tagLine}`.normalize("NFC");
  return localizePath(`/${profile.game}/${profile.region}/${encodeURIComponent(slug)}`, locale);
}

/** The page of one match, seen from one profile. */
export function canonicalMatchPath(
  profile: Parameters<typeof canonicalStatsPath>[0],
  matchId: string,
  locale: Locale = "en",
): string {
  return `${canonicalStatsPath(profile, locale)}/match/${encodeURIComponent(matchId)}`;
}

/** The one URL of a FACEIT player's CS2 profile. */
export const canonicalCs2Path = (nickname: string, locale: Locale = "en") =>
  localizePath(`/cs2/${encodeURIComponent(nickname)}`, locale);

/** The page of one map, seen from one profile. */
export const canonicalCs2MatchPath = (nickname: string, matchId: string, locale: Locale = "en") =>
  `${canonicalCs2Path(nickname, locale)}/match/${encodeURIComponent(matchId)}`;

/**
 * FACEIT's opt-out. A client there has one redirect address, which cannot be changed, so `callback`
 * is the same in both languages and `optOutStateLocale` says which one to answer in.
 */
export const faceitOptOutPath = (step: "start" | "callback", locale: Locale = "en") =>
  localizePath(`/opt-out/faceit/${step}`, step === "callback" ? "en" : locale);

/**
 * The language that an opt-out began in, which Gaming puts first in its `state`. Nobody has checked
 * that `state` yet, so this chooses the words of a page and nothing else.
 */
export const optOutStateLocale = (state: string | undefined): Locale =>
  state?.startsWith("fr.") ? "fr" : "en";

/**
 * The opt-out: `info` explains it, a link to `start` leads to Riot, and `callback` is where
 * Riot sends the person back. GET asks for a confirmation there, POST carries it out.
 */
export function optOutPath(step: "info" | "start" | "callback", locale: Locale = "en"): string {
  return localizePath(step === "info" ? "/opt-out" : `/opt-out/${step}`, locale);
}
