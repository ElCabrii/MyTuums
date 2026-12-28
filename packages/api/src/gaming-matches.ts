import type { PgDatabase } from "@my-tuums/db";
import { AppError } from "./errors.js";
import {
  gamingUnavailable,
  listGamingAccounts,
  noSuchLink,
  visibleGamingAccounts,
  type GamingAccountRow,
} from "./gaming-accounts.js";
import type { GamingClient } from "./gaming-client.js";
import { activeGamingLink, type MatchCardTokenSigner } from "./match-card.js";

/**
 * Riot matches read live from Gaming. Core decides who may see what before Gaming
 * hears anything, so a hidden profile costs no call. Nothing here is stored.
 */

interface MatchPage {
  game?: "lol" | "tft";
  cursor?: string;
  limit: number;
}

const riotLinkIds = (accounts: GamingAccountRow[]) =>
  accounts.flatMap(({ provider, linkId }) => (provider === "riot" ? [linkId] : []));

function badCursor() {
  return new AppError("BAD_REQUEST", { message: "Malformed pagination cursor." });
}

/** An outage is an empty page that says so, as on a profile's gaming cards. */
async function recentMatches(gaming: GamingClient, linkIds: string[], page: MatchPage) {
  const [first] = linkIds;
  if (!first) return { status: "ok" as const, items: [], nextCursor: null };
  const recent = await gaming.call("listRecentMatches", { linkIds, ...page });
  if (!recent.ok) {
    if (recent.error.code === "BAD_CURSOR") throw badCursor();
    return { status: "unavailable" as const, items: [], nextCursor: null };
  }
  return {
    status: "ok" as const,
    // Gaming names the link of each match when it was asked for several.
    items: recent.data.items.map(({ linkId = first, ...card }) => ({ linkId, card })),
    nextCursor: recent.data.nextCursor,
  };
}

/** One of these links, or all of them. A link that is not among them leaves none. */
const only = (linkId: string | undefined, linkIds: string[]) =>
  linkId === undefined ? linkIds : linkIds.filter((id) => id === linkId);

/** The caller's own matches, whatever they show to others: what the composer picks from. */
export async function readOwnMatches(
  db: PgDatabase,
  gaming: GamingClient,
  { userId, linkId, ...page }: MatchPage & { userId: string; linkId?: string },
) {
  const own = riotLinkIds(await listGamingAccounts(db, userId));
  return recentMatches(gaming, only(linkId, own), page);
}

/** The Riot links whose matches this viewer may see on a profile. */
async function visibleMatchLinks(db: PgDatabase, args: { username: string; viewerId: string }) {
  const { isOwner, accounts } = await visibleGamingAccounts(db, args);
  return {
    isOwner,
    linkIds: riotLinkIds(accounts.filter(({ showMatches }) => isOwner || showMatches)),
  };
}

export async function readUserMatches(
  db: PgDatabase,
  gaming: GamingClient,
  {
    username,
    viewerId,
    linkId,
    ...page
  }: MatchPage & { username: string; viewerId: string; linkId?: string },
) {
  const { linkIds } = await visibleMatchLinks(db, { username, viewerId });
  return recentMatches(gaming, only(linkId, linkIds), page);
}

/** Matches the viewer and the profile's owner were both in. Nobody shares one with themselves. */
export async function readSharedMatches(
  db: PgDatabase,
  gaming: GamingClient,
  { username, viewerId, ...page }: MatchPage & { username: string; viewerId: string },
) {
  const none = { items: [], nextCursor: null, total: 0, totalIsCapped: false };
  const target = await visibleMatchLinks(db, { username, viewerId });
  if (target.isOwner || target.linkIds.length === 0) return { status: "ok" as const, ...none };
  const viewerLinkIds = riotLinkIds(await listGamingAccounts(db, viewerId));
  if (viewerLinkIds.length === 0) return { status: "ok" as const, ...none };
  const shared = await gaming.call("getSharedMatches", {
    viewerLinkIds,
    targetLinkIds: target.linkIds,
    ...page,
  });
  if (!shared.ok) {
    if (shared.error.code === "BAD_CURSOR") throw badCursor();
    return { status: "unavailable" as const, ...none };
  }
  return { status: "ok" as const, ...shared.data };
}

/** One match of the caller's, with the token that lets `createPost` show it. */
export async function createMatchCardToken(
  db: PgDatabase,
  gaming: GamingClient,
  signer: MatchCardTokenSigner,
  { userId, linkId, matchId }: { userId: string; linkId: string; matchId: string },
) {
  const [link] = await activeGamingLink(db, "riot", { userId, linkId });
  if (!link) throw noSuchLink();
  const found = await gaming.call("getMatchCard", { linkId, matchId });
  if (!found.ok) {
    if (found.error.code !== "NOT_FOUND") throw gamingUnavailable();
    throw new AppError("NOT_FOUND", { message: "No such match." });
  }
  const { matchStartedAt, ...card } = found.data;
  const { v: version, game } = card;
  const matchCard = { version, game, matchId: card.matchId, matchStartedAt, card };
  return { matchCard, ...(await signer.sign({ userId, linkId, matchCard })) };
}
