/**
 * The key of a game cover (issue #314). A cover is public catalog content this
 * app mirrored, so anyone may fetch one (`isPublicMediaKey` in `./image.ts`).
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
