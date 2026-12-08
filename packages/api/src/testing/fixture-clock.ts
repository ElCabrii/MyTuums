/**
 * Wall-clock values normalize to "<now>": the live run writes `now()`, and the
 * D1 fixtures were captured on 2026-12-07, so that UTC day counts as now too.
 * Every seeded date is <= 2026-10-01, so only code-generated values match.
 */
export const isFixtureNow = (ms: number): boolean =>
  Math.abs(Date.now() - ms) < 24 * 60 * 60 * 1000 ||
  (ms >= Date.UTC(2026, 11, 7) && ms < Date.UTC(2026, 11, 8));
