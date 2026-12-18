import type { getGameBySlug, listGameFavorites, listGames, setGameFavorite } from "../../games.js";

type GameCard = Awaited<ReturnType<typeof listGames>>["items"][number];
type GamePage = NonNullable<Awaited<ReturnType<typeof getGameBySlug>>>;
type FavoriteGame = Awaited<ReturnType<typeof listGameFavorites>>["items"][number];
type FavoriteResult = Awaited<ReturnType<typeof setGameFavorite>>;

export function wireGameCard(game: GameCard) {
  return {
    igdbId: game.igdbId,
    slug: game.slug,
    name: game.name,
    coverMediaPath: game.coverMediaPath,
    firstReleaseYear: game.firstReleaseYear,
    firstReleaseDate: game.firstReleaseDate,
    hypeCount: game.hypeCount,
    popularityRank: game.popularityRank,
    favoriteCount: game.favoriteCount,
  };
}

export function wireGamePage(game: GamePage) {
  return {
    slug: game.slug,
    name: game.name,
    summary: game.summary,
    coverMediaPath: game.coverMediaPath,
    firstReleaseYear: game.firstReleaseYear,
    firstReleaseDate: game.firstReleaseDate,
    hypeCount: game.hypeCount,
    genres: game.genres,
    platforms: game.platforms,
    favoriteCount: game.favoriteCount,
    viewerHasFavoritedGame: game.viewerHasFavoritedGame,
  };
}

export function wireFavoriteGame(item: FavoriteGame) {
  return {
    slug: item.slug,
    name: item.name,
    coverMediaPath: item.coverMediaPath,
    firstReleaseYear: item.firstReleaseYear,
  };
}

export function wireFavoriteResult(result: FavoriteResult) {
  return {
    slug: result.slug,
    favoriteCount: result.favoriteCount,
    viewerHasFavoritedGame: result.viewerHasFavoritedGame,
  };
}
