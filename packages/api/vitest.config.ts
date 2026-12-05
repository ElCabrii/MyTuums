import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { defineConfig, type Plugin } from "vitest/config";

const src = join(import.meta.dirname, "src");

/** Integration files that already pass on Postgres. At the switch this becomes every file. */
const ON_POSTGRES = [
  "appeal-intake",
  "appeal-preview",
  "appeal-review",
  "audit-retention",
  "auth",
  "auth-nul",
  "badges",
  "bookmarks",
  "bootstrap",
  "client-ip",
  "discover-filters",
  "feed-continuation",
  "feed-rank",
  "feed-rank-lifecycle",
  "feed-rank-reply-count",
  "follow-lifecycle",
  "follows",
  "game-catalog",
  "game-favorite-lifecycle",
  "game-translations",
  "games",
  "games-favorites",
  "games-mentions",
  "games-sync",
  "id-sweep",
  "images",
  "jobs",
  "likes",
  "link-card",
  "media-intents",
  "message-groups",
  "messages",
  "moderation",
  "moderation-effects",
  "moderation-email",
  "moderation-post",
  "moderation-user",
  "notification-lifecycle",
  "notifications",
  "nul-character",
  "onboarding-gate",
  "page-walks",
  "post-media",
  "post-mutations",
  "post-publication",
  "post-reactions",
  "post-read",
  "posts",
  "privacy",
  "privacy-projection",
  "procedures",
  "profile-media",
  "profile-media-authorization",
  "push",
  "reposts",
  "router",
  "search",
  "search-text",
  "search-unicode",
  "signed-out-read",
  "stream-job",
  "stream-processing",
  "users",
  "video-lifecycle",
  "video-media",
  "video-uploads",
  "visibility",
];

/**
 * Runs the same integration file against Postgres: an import of `src/x` becomes
 * `src/pg/x` when that file exists, and the D1 schema becomes the Postgres one.
 */
const onPostgres: Plugin = {
  name: "on-postgres",
  enforce: "pre",
  resolveId(source, importer) {
    if (!importer?.endsWith(".int.test.ts")) return null;
    if (source === "@my-tuums/db/schema") return this.resolve("@my-tuums/db/pg/schema", importer);
    if (!source.startsWith(".")) return null;
    const file = resolve(dirname(importer), source).replace(/\.js$/, ".ts");
    const twin = join(src, "pg", file.slice(src.length + 1));
    return file.startsWith(src) && existsSync(twin) ? twin : null;
  },
};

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
          exclude: ["src/**/*.int.test.ts", "src/pg/**"],
        },
      },
      {
        test: {
          name: "integration",
          root: import.meta.dirname,
          environment: "node",
          include: ["src/**/*.int.test.ts"],
          exclude: ["src/pg/**"],
          // Each file has its own ephemeral workerd database; keep startup
          // bounded while running the existing integration portfolio.
          fileParallelism: false,
          testTimeout: 15_000,
          hookTimeout: 30_000,
          env: integrationEnvironment,
        },
      },
      {
        plugins: [onPostgres],
        test: {
          name: "integration-pg",
          root: import.meta.dirname,
          environment: "node",
          include: ON_POSTGRES.map((name) => `src/${name}.int.test.ts`),
          fileParallelism: false,
          testTimeout: 15_000,
          hookTimeout: 60_000,
          env: integrationEnvironment,
        },
      },
      {
        test: {
          name: "pg",
          root: import.meta.dirname,
          environment: "node",
          include: ["src/pg/**/*.test.ts"],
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
