/**
 * The serving half of game covers (issue #314): key shape and authorization —
 * the games counterpart of
 * `./profile-media-authorization.ts`, minus everything that made profile
 * media need a module of rules.
 *
 * A cover is public catalog content this app mirrored, exactly like a stored
 * link preview's lead image (see `canViewLinkCardMedia`): no per-viewer
 * decision exists to make, so the authorizer is a constant and the whole
 * module is shape + authorizer.
 *
 * New keys include the catalog version: games/<igdbId>-<imageId>.<version>.<ext>.
 * An unchanged cover is retained without upload; a changed cover gets a fresh
 * immutable path even if IGDB returns to an older image. Delayed cleanup from
 * an earlier run can therefore never delete a later run's upload.
 */

/** Retry-stable within one catalog version, never reused by another version. */
export function gameCoverObjectKey(
  igdbId: number,
  imageId: string,
  ext: string,
  version: string,
): string {
  return `games/${igdbId}-${imageId}.${version.replaceAll("-", "")}.${ext}`;
}

/**
 * Whether the viewer may fetch a game-cover key. `true` for every viewer —
 * including the anonymous reader of the public `/games` pages — because the
 * catalog is public by design (issue Q6); the signature is in the JSDoc above.
 */
export function canViewGameCoverMedia(): Promise<boolean> {
  return Promise.resolve(true);
}
