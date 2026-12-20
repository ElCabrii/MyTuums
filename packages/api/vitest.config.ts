import { defineConfig } from "vitest/config";

/**
 * Two projects. `unit` holds the pure tests that never open a database, so the
 * fast gate needs no Postgres. `integration` runs every database-backed suite —
 * the former D1 `*.int.test.ts` files now run on Postgres with their real
 * imports, together with the former `src/pg` suites that moved up — and needs
 * the local test server (`pnpm --filter @my-tuums/db db:test:setup`).
 */
const DB_TESTS = [
  "src/app-role.int.test.ts",
  "src/badges.test.ts",
  "src/auth.test.ts",
  "src/ban-writes.int.test.ts",
  "src/bans.int.test.ts",
  "src/catalog.int.test.ts",
  "src/cleanup.int.test.ts",
  "src/follow-lifecycle.test.ts",
  "src/follows.concurrent.int.test.ts",
  "src/game-translations.test.ts",
  "src/games.concurrent.int.test.ts",
  "src/games-fixture.int.test.ts",
  "src/games.test.ts",
  "src/jobs.scheduled.int.test.ts",
  "src/jobs.test.ts",
  "src/link-card.test.ts",
  "src/media.int.test.ts",
  "src/messages.concurrent.int.test.ts",
  "src/messages.explain.int.test.ts",
  "src/messages.guards.int.test.ts",
  "src/messages.safety.int.test.ts",
  "src/messages.trips.int.test.ts",
  "src/moderation.concurrent.int.test.ts",
  "src/moderation.explain.int.test.ts",
  "src/moderation.focused.int.test.ts",
  "src/moderation.matrix.int.test.ts",
  "src/moderation.races.int.test.ts",
  "src/moderation.regressions.int.test.ts",
  "src/moderation.retry.int.test.ts",
  "src/moderation.trips.int.test.ts",
  "src/notifications.lifecycle.int.test.ts",
  "src/posts.badges.int.test.ts",
  "src/posts.concurrent.int.test.ts",
  "src/posts.explain.int.test.ts",
  "src/posts.guards.int.test.ts",
  "src/posts.ranked.cases.int.test.ts",
  "src/posts.ranked.concurrent.int.test.ts",
  "src/posts.ranked.correctness.int.test.ts",
  "src/posts.ranked.explain.int.test.ts",
  "src/posts.ranked.lifecycle.int.test.ts",
  "src/posts.ranked.trips.int.test.ts",
  "src/posts.trips.int.test.ts",
  "src/posts.writes.int.test.ts",
  "src/privacy.test.ts",
  "src/profile-media-authorization.test.ts",
  "src/profile-media.test.ts",
  "src/public-head.int.test.ts",
  "src/public-heads.int.test.ts",
  "src/push.test.ts",
  "src/search-folding.int.test.ts",
  "src/search-text.test.ts",
  "src/tools.int.test.ts",
  "src/transactions.int.test.ts",
  "src/trips.report.int.test.ts",
  "src/trips.int.test.ts",
  "src/users.test.ts",
  "src/video-media.test.ts",
  "src/videos.concurrent.int.test.ts",
  "src/videos.explain.int.test.ts",
  "src/videos.retry.int.test.ts",
  "src/videos.safety.int.test.ts",
  "src/videos.int.test.ts",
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
