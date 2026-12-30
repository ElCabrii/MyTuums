import type {
  GamingAccountRow,
  readFollowedGamePlayers,
  readOwnGameData,
  readSteamLibrary,
  readUserGaming,
} from "../../gaming-accounts.js";
import type { readSharedMatches, readUserMatches } from "../../gaming-matches.js";
import { wireMatchCard } from "../match-card.js";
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

type Chess = NonNullable<UserGaming["accounts"][number]["chess"]>;

const wireChessRating = (rating: Chess["rapid"]) =>
  rating && {
    current: rating.current,
    best: rating.best,
    wins: rating.wins,
    losses: rating.losses,
    draws: rating.draws,
  };

export function wireUserGaming({ status, accounts }: UserGaming) {
  return {
    status,
    accounts: accounts.map(({ steam, chess, sync, games, ...account }) => ({
      linkId: account.linkId,
      provider: account.provider,
      displayName: account.displayName,
      showsLibrary: account.showsLibrary,
      showsMatches: account.showsMatches,
      showsRatings: account.showsRatings,
      steam: steam && {
        gameCount: steam.gameCount,
        totalPlaytimeMinutes: steam.totalPlaytimeMinutes,
        achievementsUnlocked: steam.achievementsUnlocked,
      },
      chess: chess && {
        title: chess.title,
        league: chess.league,
        rapid: wireChessRating(chess.rapid),
        blitz: wireChessRating(chess.blitz),
        bullet: wireChessRating(chess.bullet),
        daily: wireChessRating(chess.daily),
        puzzleHighest: chess.puzzleHighest,
        puzzleRushBest: chess.puzzleRushBest,
      },
      sync: sync && wireSync(sync),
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
