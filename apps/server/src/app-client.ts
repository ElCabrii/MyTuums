/**
 * App-client identification on the client surface.
 *
 * Android, iOS and desktop apps send `X-MyTuums-Client: <platform>/<version> (<build>)`,
 * for example `android/1.4.2 (142)`. The web sends no such header and is never
 * refused. A configured per-platform floor turns an older app into HTTP 426 with
 * the stable `CLIENT_UPGRADE_REQUIRED` code; floors are deployment configuration.
 */
import { APP_PLATFORMS, type AppPlatform } from "@my-tuums/api/constants";

export const APP_CLIENT_HEADER = "x-mytuums-client";

/** Per-platform minimum versions (`major.minor.patch`); an absent platform has no floor. */
export type MinimumClientVersions = Partial<Record<AppPlatform, string>>;

export interface AppClientIdentity {
  platform: AppPlatform;
  version: readonly [number, number, number];
  build: number;
}

const header = /^(android|ios|desktop)\/(\d{1,6})\.(\d{1,6})\.(\d{1,6}) \((\d{1,9})\)$/;
const versionPattern = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/;

function isPlatform(value: string): value is AppPlatform {
  return APP_PLATFORMS.some((platform) => platform === value);
}

/** Null for an absent header; `"invalid"` for one that does not follow the format. */
export function parseAppClientHeader(value: string | null): AppClientIdentity | "invalid" | null {
  if (value === null) return null;
  const match = header.exec(value.trim());
  if (!match) return "invalid";
  const [, platform, major, minor, patch, build] = match;
  if (!isPlatform(platform)) return "invalid";
  return {
    platform,
    version: [Number(major), Number(minor), Number(patch)],
    build: Number(build),
  };
}

export function parseVersion(value: string): readonly [number, number, number] | null {
  const match = versionPattern.exec(value);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function compareVersions(
  left: readonly [number, number, number],
  right: readonly [number, number, number],
): number {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

/** The floor this client is below, or null when it may proceed. */
export function requiredUpgrade(
  client: AppClientIdentity,
  minimums: MinimumClientVersions,
): string | null {
  const minimum = minimums[client.platform];
  if (minimum === undefined) return null;
  const floor = parseVersion(minimum);
  // Configuration is validated at startup; an unparseable floor refuses nobody.
  if (!floor) return null;
  return compareVersions(client.version, floor) < 0 ? minimum : null;
}
