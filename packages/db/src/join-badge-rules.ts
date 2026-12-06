/**
 * The join-badge family's ranks and ids, stated once. `stampJoinBadges` (D1)
 * and `stampJoinBadgesPg` both read this; the thresholds also mirror the join
 * half of `packages/api/src/badges.ts`, the same duplication the
 * `user_badge.badge` check constraint carries.
 */
export const SUPER_EARLY_ACCESS_RANK = 50;
export const EARLY_ACCESS_RANK = 1_000;

export type JoinBadge = "super_early_access" | "early_access";

/** The badge an account earns when `preceding` accounts already existed. */
export function joinBadgeForRank(preceding: number): JoinBadge | null {
  return preceding < SUPER_EARLY_ACCESS_RANK
    ? "super_early_access"
    : preceding < EARLY_ACCESS_RANK
      ? "early_access"
      : null;
}
