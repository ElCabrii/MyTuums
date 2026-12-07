import { defineConfig } from "vitest/config";

/**
 * Two projects. `unit` holds the pure tests that never open a database, so the
 * fast gate needs no Postgres. `integration` runs every database-backed suite —
 * the former D1 `*.int.test.ts` files now run on Postgres with their real
 * imports, together with the former `src/pg` suites that moved up — and needs
 * the local test server (`pnpm --filter @my-tuums/db db:test:setup`).
 */
const DB_TESTS = [
  "src/app-role.test.ts",
  "src/badges.test.ts",
  "src/auth.test.ts",
  "src/ban-writes.test.ts",
  "src/bans.test.ts",
  "src/catalog.test.ts",
  "src/cleanup.test.ts",
  "src/copy.test.ts",
  "src/follow-lifecycle.test.ts",
  "src/follows.concurrent.test.ts",
  "src/game-translations.test.ts",
  "src/games-sync.test.ts",
  "src/games.concurrent.test.ts",
  "src/games-fixture.test.ts",
  "src/games.equivalence.test.ts",
  "src/games.test.ts",
  "src/input-nul.test.ts",
  "src/jobs.scheduled.test.ts",
  "src/jobs.test.ts",
  "src/link-card.test.ts",
  "src/media.test.ts",
  "src/messages.concurrent.test.ts",
  "src/messages.equivalence.test.ts",
  "src/messages.explain.test.ts",
  "src/messages.guards.test.ts",
  "src/messages.random.test.ts",
  "src/messages.safety.test.ts",
  "src/messages.trips.test.ts",
  "src/moderation.concurrent.test.ts",
  "src/moderation.d1-trips.test.ts",
  "src/moderation.equivalence.test.ts",
  "src/moderation.explain.test.ts",
  "src/moderation.focused.test.ts",
  "src/moderation.matrix.test.ts",
  "src/moderation.races.test.ts",
  "src/moderation.random.test.ts",
  "src/moderation.regressions.test.ts",
  "src/moderation.retry.test.ts",
  "src/moderation.trips.test.ts",
  "src/notifications.lifecycle.test.ts",
  "src/posts.badges.test.ts",
  "src/posts.concurrent.test.ts",
  "src/posts.equivalence.test.ts",
  "src/posts.explain.test.ts",
  "src/posts.guards.test.ts",
  "src/posts.random.test.ts",
  "src/posts.ranked.cases.test.ts",
  "src/posts.ranked.concurrent.test.ts",
  "src/posts.ranked.correctness.test.ts",
  "src/posts.ranked.equivalence.test.ts",
  "src/posts.ranked.explain.test.ts",
  "src/posts.ranked.lifecycle.test.ts",
  "src/posts.ranked.random.test.ts",
  "src/posts.ranked.trips.test.ts",
  "src/posts.trips.test.ts",
  "src/posts.writes.test.ts",
  "src/privacy.test.ts",
  "src/profile-media-authorization.test.ts",
  "src/profile-media.test.ts",
  "src/public-head.test.ts",
  "src/public-heads.test.ts",
  "src/push.test.ts",
  "src/search-folding.test.ts",
  "src/search-text.test.ts",
  "src/tools.test.ts",
  "src/transactions.test.ts",
  "src/trips.report.test.ts",
  "src/trips.test.ts",
  "src/users.equivalence.test.ts",
  "src/users.test.ts",
  "src/video-media.test.ts",
  "src/videos.concurrent.test.ts",
  "src/videos.explain.test.ts",
  "src/videos.random.test.ts",
  "src/videos.retry.test.ts",
  "src/videos.safety.test.ts",
  "src/videos.test.ts",
  "src/visibility.test.ts",
];

const integrationEnvironment = {
  BETTER_AUTH_SECRET: "vitest-integration-secret-at-least-32-chars",
  BETTER_AUTH_URL: "http://localhost:3001",
  WEB_ORIGIN: "http://localhost:3001",
};

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          root: import.meta.dirname,
          environment: "node",
          include: ["src/**/*.test.ts"],
          exclude: ["src/**/*.int.test.ts", ...DB_TESTS],
        },
      },
      {
        test: {
          name: "integration",
          root: import.meta.dirname,
          environment: "node",
          include: ["src/**/*.int.test.ts", ...DB_TESTS],
          fileParallelism: false,
          // GitHub's machine is about three times slower than a laptop.
          testTimeout: 180_000,
          hookTimeout: 180_000,
          env: integrationEnvironment,
        },
      },
    ],
  },
});
