import type { PgDatabase } from "@my-tuums/db";
import { AppError } from "./errors.js";
import {
  gamingUnavailable,
  hasDota2,
  listGamingAccounts,
  noSuchLink,
  visibleGamingAccounts,
  type GamingAccountRow,
} from "./gaming-accounts.js";
import type { GamingClient } from "./gaming-client.js";
import {
  activeGamingLink,
  type MatchCardTokenSigner,
  type PostCs2MatchCard,
  type PostDota2MatchCard,
  type PostRiotMatchCard,
} from "./match-card.js";

/**
 * Riot matches, CS2 ones from FACEIT and Dota 2 ones from Steam, read live from Gaming. Core decides who may see what
 * before Gaming hears anything, so a hidden profile costs no call. Nothing here is stored.
 */

/** The providers whose accounts have matches. Each reads its own links alone. */
type MatchProvider = "riot" | "faceit" | "steam";
interface Page {
  cursor?: string;
  limit: number;
}
interface MatchPage extends Page {
  game?: "lol" | "tft";
}

/** A Steam account counts only while its owner has Dota 2 on, the viewer's own included. */
const linkIdsOf = (wanted: MatchProvider, accounts: GamingAccountRow[]) =>
  accounts
    .filter((account) => account.provider === wanted && (wanted !== "steam" || hasDota2(account)))
    .map(({ linkId }) => linkId);

const EMPTY = { items: [], nextCursor: null };
const NONE_SHARED = { ...EMPTY, total: 0, totalIsCapped: false };

/** An outage is an empty page that says so, as on a profile's gaming cards. */
function outageStatus(error: { code: string }) {
  if (error.code !== "BAD_CURSOR") return { status: "unavailable" as const };
  throw new AppError("BAD_REQUEST", { message: "Malformed pagination cursor." });
}

async function recentMatches(gaming: GamingClient, linkIds: string[], page: MatchPage) {
  const [first] = linkIds;
  if (!first) return { status: "ok" as const, ...EMPTY };
  const recent = await gaming.call("listRecentMatches", { linkIds, ...page });
  if (!recent.ok) return { ...outageStatus(recent.error), ...EMPTY };
  return {
    status: "ok" as const,
    // Gaming names the link of each match when it was asked for several.
    items: recent.data.items.map(({ linkId = first, ...card }) => ({ linkId, card })),
    nextCursor: recent.data.nextCursor,
  };
}

async function recentCs2Matches(gaming: GamingClient, linkIds: string[], page: Page) {
  if (linkIds.length === 0) return { status: "ok" as const, ...EMPTY };
  const recent = await gaming.call("listCs2Matches", { linkIds, ...page });
  if (!recent.ok) return { ...outageStatus(recent.error), ...EMPTY };
  return {
    status: "ok" as const,
    items: recent.data.items.map(({ linkId, ...card }) => ({ linkId, card })),
    nextCursor: recent.data.nextCursor,
  };
}

async function recentDota2Matches(gaming: GamingClient, linkIds: string[], page: Page) {
  if (linkIds.length === 0) return { status: "ok" as const, ...EMPTY };
  const recent = await gaming.call("listDota2Matches", { linkIds, ...page });
  if (!recent.ok) return { ...outageStatus(recent.error), ...EMPTY };
  return {
    status: "ok" as const,
    items: recent.data.items.map(({ linkId, ...card }) => ({ linkId, card })),
    nextCursor: recent.data.nextCursor,
  };
}

/** One of these links, or all of them. A link that is not among them leaves none. */
const only = (linkId: string | undefined, linkIds: string[]) =>
  linkId === undefined ? linkIds : linkIds.filter((id) => id === linkId);

async function ownLinks(
  db: PgDatabase,
  provider: MatchProvider,
  { userId, linkId }: { userId: string; linkId?: string },
) {
  return only(linkId, linkIdsOf(provider, await listGamingAccounts(db, userId)));
}

/** The caller's own matches, whatever they show to others: what the composer picks from. */
export async function readOwnMatches(
  db: PgDatabase,
  gaming: GamingClient,
  { userId, linkId, ...page }: MatchPage & { userId: string; linkId?: string },
) {
  return recentMatches(gaming, await ownLinks(db, "riot", { userId, linkId }), page);
}

export async function readOwnCs2Matches(
  db: PgDatabase,
  gaming: GamingClient,
  { userId, linkId, ...page }: Page & { userId: string; linkId?: string },
) {
  return recentCs2Matches(gaming, await ownLinks(db, "faceit", { userId, linkId }), page);
}

export async function readOwnDota2Matches(
  db: PgDatabase,
  gaming: GamingClient,
  { userId, linkId, ...page }: Page & { userId: string; linkId?: string },
) {
  return recentDota2Matches(gaming, await ownLinks(db, "steam", { userId, linkId }), page);
}

/** A profile, and who looks at it. */
interface Profile {
  username: string;
  viewerId: string;
}

/** The provider's links whose matches this viewer may see on a profile. */
async function visibleMatchLinks(db: PgDatabase, provider: MatchProvider, profile: Profile) {
  const { isOwner, accounts } = await visibleGamingAccounts(db, profile);
  return {
    isOwner,
    linkIds: linkIdsOf(
      provider,
      accounts.filter(({ showMatches }) => isOwner || showMatches),
    ),
  };
}

export async function readUserMatches(
  db: PgDatabase,
  gaming: GamingClient,
  { username, viewerId, linkId, ...page }: MatchPage & Profile & { linkId?: string },
) {
  const { linkIds } = await visibleMatchLinks(db, "riot", { username, viewerId });
  return recentMatches(gaming, only(linkId, linkIds), page);
}

export async function readUserCs2Matches(
  db: PgDatabase,
  gaming: GamingClient,
  { username, viewerId, linkId, ...page }: Page & Profile & { linkId?: string },
) {
  const { linkIds } = await visibleMatchLinks(db, "faceit", { username, viewerId });
  return recentCs2Matches(gaming, only(linkId, linkIds), page);
}

export async function readUserDota2Matches(
  db: PgDatabase,
  gaming: GamingClient,
  { username, viewerId, linkId, ...page }: Page & Profile & { linkId?: string },
) {
  const { linkIds } = await visibleMatchLinks(db, "steam", { username, viewerId });
  return recentDota2Matches(gaming, only(linkId, linkIds), page);
}

/** Both people's links, or null when they can share no match. Nobody shares one with themselves. */
async function sharedLinks(db: PgDatabase, provider: MatchProvider, profile: Profile) {
  const target = await visibleMatchLinks(db, provider, profile);
  if (target.isOwner || target.linkIds.length === 0) return null;
  const viewerLinkIds = await ownLinks(db, provider, { userId: profile.viewerId });
  return viewerLinkIds.length === 0 ? null : { viewerLinkIds, targetLinkIds: target.linkIds };
}

/** Matches the viewer and the profile's owner were both in. */
export async function readSharedMatches(
  db: PgDatabase,
  gaming: GamingClient,
  { username, viewerId, ...page }: MatchPage & Profile,
) {
  const links = await sharedLinks(db, "riot", { username, viewerId });
  if (!links) return { status: "ok" as const, ...NONE_SHARED };
  const shared = await gaming.call("getSharedMatches", { ...links, ...page });
  if (!shared.ok) return { ...outageStatus(shared.error), ...NONE_SHARED };
  return { status: "ok" as const, ...shared.data };
}

export async function readSharedCs2Matches(
  db: PgDatabase,
  gaming: GamingClient,
  { username, viewerId, ...page }: Page & Profile,
) {
  const links = await sharedLinks(db, "faceit", { username, viewerId });
  if (!links) return { status: "ok" as const, ...NONE_SHARED };
  const shared = await gaming.call("getSharedCs2Matches", { ...links, ...page });
  if (!shared.ok) return { ...outageStatus(shared.error), ...NONE_SHARED };
  return { status: "ok" as const, ...shared.data };
}

export async function readSharedDota2Matches(
  db: PgDatabase,
  gaming: GamingClient,
  { username, viewerId, ...page }: Page & Profile,
) {
  const links = await sharedLinks(db, "steam", { username, viewerId });
  if (!links) return { status: "ok" as const, ...NONE_SHARED };
  const shared = await gaming.call("getSharedDota2Matches", { ...links, ...page });
  if (!shared.ok) return { ...outageStatus(shared.error), ...NONE_SHARED };
  return { status: "ok" as const, ...shared.data };
}

const noSuchMatch = () => new AppError("NOT_FOUND", { message: "No such match." });

interface MatchChoice {
  userId: string;
  linkId: string;
  matchId: string;
}

/** One match of the caller's, with the token that lets `createPost` show it. */
export async function createMatchCardToken(
  db: PgDatabase,
  gaming: GamingClient,
  signer: MatchCardTokenSigner,
  { userId, linkId, matchId }: MatchChoice,
) {
  const [link] = await activeGamingLink(db, "riot", { userId, linkId });
  if (!link) throw noSuchLink();
  const found = await gaming.call("getMatchCard", { linkId, matchId });
  if (!found.ok) throw found.error.code === "NOT_FOUND" ? noSuchMatch() : gamingUnavailable();
  const { matchStartedAt, ...card } = found.data;
  const { v: version, game } = card;
  const matchCard: PostRiotMatchCard = {
    version,
    game,
    matchId: card.matchId,
    matchStartedAt,
    card,
  };
  return { matchCard, ...(await signer.sign({ userId, linkId, matchCard })) };
}

/** The same for one CS2 map. `createPost` takes its token by the same name. */
export async function createCs2MatchCardToken(
  db: PgDatabase,
  gaming: GamingClient,
  signer: MatchCardTokenSigner,
  { userId, linkId, matchId }: MatchChoice,
) {
  const [link] = await activeGamingLink(db, "faceit", { userId, linkId });
  if (!link) throw noSuchLink();
  const found = await gaming.call("getCs2MatchCard", { linkId, matchId });
  if (!found.ok) throw found.error.code === "NOT_FOUND" ? noSuchMatch() : gamingUnavailable();
  const card = found.data;
  const cs2MatchCard: PostCs2MatchCard = {
    version: 2,
    game: "cs2",
    matchId: card.matchId,
    matchStartedAt: card.finishedAt,
    card,
  };
  return { cs2MatchCard, ...(await signer.sign({ userId, linkId, matchCard: cs2MatchCard })) };
}

/** The same for one Dota 2 match, while Dota 2 is on for the account. */
export async function createDota2MatchCardToken(
  db: PgDatabase,
  gaming: GamingClient,
  signer: MatchCardTokenSigner,
  { userId, linkId, matchId }: MatchChoice,
) {
  const [link] = await activeGamingLink(db, "steam", { userId, linkId });
  if (!link || !hasDota2(link)) throw noSuchLink();
  const found = await gaming.call("getDota2MatchCard", { linkId, matchId });
  if (!found.ok) throw found.error.code === "NOT_FOUND" ? noSuchMatch() : gamingUnavailable();
  const card = found.data;
  const dota2MatchCard: PostDota2MatchCard = {
    version: 3,
    game: "dota2",
    matchId: card.matchId,
    matchStartedAt: card.startedAt,
    card,
  };
  return { dota2MatchCard, ...(await signer.sign({ userId, linkId, matchCard: dota2MatchCard })) };
}
