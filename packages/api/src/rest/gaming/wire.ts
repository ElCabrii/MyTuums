import type {
  GamingAccountRow,
  readFollowedGamePlayers,
  readOwnGameData,
  readSteamLibrary,
  readUserGaming,
} from "../../gaming-accounts.js";
import type {
  readSharedCs2Matches,
  readSharedDota2Matches,
  readSharedMatches,
  readUserCs2Matches,
  readUserDota2Matches,
  readUserMatches,
} from "../../gaming-matches.js";
import { wireCs2MatchCard, wireDota2MatchCard, wireMatchCard } from "../match-card.js";
import { wireUserCard } from "../user-card.js";

/** The owner's view. The consent record and the sync revision stay inside. */
export function wireGamingAccount(account: GamingAccountRow) {
  return {
    linkId: account.linkId,
    provider: account.provider,
    displayName: account.displayName,
    visibility: account.visibility,
    showRanks: account.showRanks,
    showLibrary: account.showLibrary,
    showMatches: account.showMatches,
    publicStatsProfile: account.publicStatsProfile,
    syncAchievements: account.achievementsConsentedAt !== null,
    syncDota2: account.dota2ConsentedAt !== null,
    showOnGamePages: account.gamePagesConsentedAt !== null,
    createdAt: account.createdAt.toISOString(),
  };
}

type SteamLibrary = Awaited<ReturnType<typeof readSteamLibrary>>;
type UserGaming = Awaited<ReturnType<typeof readUserGaming>>;

function wireSync(sync: SteamLibrary["sync"]) {
  return {
    status: sync.status,
    lastSyncedAt: sync.lastSyncedAt,
    nextRefreshAt: sync.nextRefreshAt,
  };
}

function wireFaceit(faceit: UserGaming["accounts"][number]["faceit"]) {
  return (
    faceit && {
      level: faceit.level,
      elo: faceit.elo,
      region: faceit.region,
      lifetime: faceit.lifetime && {
        matches: faceit.lifetime.matches,
        winRatePercent: faceit.lifetime.winRatePercent,
        headshotPercent: faceit.lifetime.headshotPercent,
        kdRatio: faceit.lifetime.kdRatio,
      },
    }
  );
}

function wireDota2(dota2: UserGaming["accounts"][number]["dota2"]) {
  return (
    dota2 && {
      recent: dota2.recent && {
        matches: dota2.recent.matches,
        wins: dota2.recent.wins,
        kills: dota2.recent.kills,
        deaths: dota2.recent.deaths,
        assists: dota2.recent.assists,
        topHeroes: dota2.recent.topHeroes.map(({ id, name, matches, wins }) => ({
          id,
          name,
          matches,
          wins,
        })),
      },
      sync: dota2.sync && wireSync(dota2.sync),
    }
  );
}

export function wireUserGaming({ status, accounts }: UserGaming) {
  return {
    status,
    accounts: accounts.map(({ steam, sync, games, ...account }) => ({
      linkId: account.linkId,
      provider: account.provider,
      displayName: account.displayName,
      showsLibrary: account.showsLibrary,
      showsMatches: account.showsMatches,
      showsLevel: account.showsLevel,
      steam: steam && {
        gameCount: steam.gameCount,
        totalPlaytimeMinutes: steam.totalPlaytimeMinutes,
        achievementsUnlocked: steam.achievementsUnlocked,
      },
      faceit: wireFaceit(account.faceit),
      dota2: wireDota2(account.dota2),
      offersDota2: account.offersDota2,
      sync: sync && wireSync(sync),
      publicPath: account.publicPath,
      games: games.map((played) => ({
        game: played.game,
        region: played.region,
        publicPath: played.publicPath,
        sync: wireSync(played.sync),
      })),
    })),
  };
}

export function wireSteamLibrary({ items, nextCursor, sync }: SteamLibrary) {
  return {
    items: items.map((item) => ({
      appId: item.appId,
      name: item.name,
      playtimeMinutes: item.playtimeMinutes,
      playtime2wMinutes: item.playtime2wMinutes,
      lastPlayedAt: item.lastPlayedAt,
      achievements: item.achievements && {
        unlocked: item.achievements.unlocked,
        total: item.achievements.total,
      },
      game: item.game && { slug: item.game.slug, coverMediaPath: item.game.coverMediaPath },
    })),
    nextCursor,
    sync: wireSync(sync),
  };
}

export function wireOwnGameData({ status, items }: Awaited<ReturnType<typeof readOwnGameData>>) {
  return {
    status,
    items: items.map((item) => ({
      linkId: item.linkId,
      provider: item.provider,
      displayName: item.displayName,
      playtimeMinutes: item.playtimeMinutes,
      achievements: item.achievements && {
        unlocked: item.achievements.unlocked,
        total: item.achievements.total,
      },
      ranks: item.ranks.map((rank) => ({
        game: rank.game,
        region: rank.region,
        queue: rank.queue,
        tier: rank.tier,
        division: rank.division,
        leaguePoints: rank.leaguePoints,
        wins: rank.wins,
        losses: rank.losses,
        capturedAt: rank.capturedAt,
      })),
      faceit: wireFaceit(item.faceit),
    })),
  };
}

export function wireFollowedGamePlayers(page: Awaited<ReturnType<typeof readFollowedGamePlayers>>) {
  return {
    status: page.status,
    items: page.items.map(({ user, playtimeMinutes, achievements }) => ({
      user: wireUserCard(user),
      playtimeMinutes,
      achievements: achievements && {
        unlocked: achievements.unlocked,
        total: achievements.total,
      },
    })),
    total: page.total,
    totalIsCapped: page.totalIsCapped,
  };
}

export function wireRecentMatches({
  status,
  items,
  nextCursor,
}: Awaited<ReturnType<typeof readUserMatches>>) {
  return {
    status,
    items: items.map(({ linkId, card }) => ({ linkId, card: wireMatchCard(card) })),
    nextCursor,
  };
}

export function wireSharedMatches(page: Awaited<ReturnType<typeof readSharedMatches>>) {
  return {
    status: page.status,
    items: page.items.map((match) => ({
      matchId: match.matchId,
      game: match.game,
      startedAt: match.startedAt,
      sameTeam: match.sameTeam,
      viewerCard: wireMatchCard(match.viewerCard),
      targetCard: wireMatchCard(match.targetCard),
    })),
    nextCursor: page.nextCursor,
    total: page.total,
    totalIsCapped: page.totalIsCapped,
  };
}

export function wireRecentCs2Matches({
  status,
  items,
  nextCursor,
}: Awaited<ReturnType<typeof readUserCs2Matches>>) {
  return {
    status,
    items: items.map(({ linkId, card }) => ({ linkId, card: wireCs2MatchCard(card) })),
    nextCursor,
  };
}

export function wireSharedCs2Matches(page: Awaited<ReturnType<typeof readSharedCs2Matches>>) {
  return {
    status: page.status,
    items: page.items.map((match) => ({
      matchId: match.matchId,
      finishedAt: match.finishedAt,
      sameTeam: match.sameTeam,
      viewerCard: wireCs2MatchCard(match.viewerCard),
      targetCard: wireCs2MatchCard(match.targetCard),
    })),
    nextCursor: page.nextCursor,
    total: page.total,
    totalIsCapped: page.totalIsCapped,
  };
}

export function wireRecentDota2Matches({
  status,
  items,
  nextCursor,
}: Awaited<ReturnType<typeof readUserDota2Matches>>) {
  return {
    status,
    items: items.map(({ linkId, card }) => ({ linkId, card: wireDota2MatchCard(card) })),
    nextCursor,
  };
}

export function wireSharedDota2Matches(page: Awaited<ReturnType<typeof readSharedDota2Matches>>) {
  return {
    status: page.status,
    items: page.items.map((match) => ({
      matchId: match.matchId,
      startedAt: match.startedAt,
      sameTeam: match.sameTeam,
      viewerCard: wireDota2MatchCard(match.viewerCard),
      targetCard: wireDota2MatchCard(match.targetCard),
    })),
    nextCursor: page.nextCursor,
    total: page.total,
    totalIsCapped: page.totalIsCapped,
  };
}
