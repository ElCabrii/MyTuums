import type { GamingAccountRow, readSteamLibrary, readUserGaming } from "../../gaming-accounts.js";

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

export function wireUserGaming({ status, accounts }: UserGaming) {
  return {
    status,
    accounts: accounts.map(({ linkId, provider, displayName, showsLibrary, steam, sync }) => ({
      linkId,
      provider,
      displayName,
      showsLibrary,
      steam: steam && {
        gameCount: steam.gameCount,
        totalPlaytimeMinutes: steam.totalPlaytimeMinutes,
      },
      sync: sync && wireSync(sync),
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
      game: item.game && { slug: item.game.slug, coverMediaPath: item.game.coverMediaPath },
    })),
    nextCursor,
    sync: wireSync(sync),
  };
}
