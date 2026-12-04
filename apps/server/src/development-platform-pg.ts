import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Miniflare, Response as LocalResponse, type WorkerOptions } from "miniflare";
import { seedGamesFixture } from "@my-tuums/api/pg/games-fixture";
import { createR2Storage } from "@my-tuums/api/cloudflare-app-pg";
import { createPgDatabase, createPgPool } from "@my-tuums/db/pg";
import { createLinkFetchTransport } from "../../../packages/api/src/link-card-node.js";
import { createLinkFetchHandler, linkFetchRequestSchema } from "../../link-fetcher/src/handler.js";

const run = promisify(execFile);
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

/** Wrangler's bundling resolves pg's Node built-ins for workerd, as the E2E server does. */
async function bundle(name: string, entry: string, outDir: string): Promise<string> {
  const directory = join(outDir, name);
  await mkdir(directory, { recursive: true });
  const config = join(directory, "wrangler.jsonc");
  await writeFile(
    config,
    JSON.stringify({
      name: `development-${name}`,
      main: entry,
      compatibility_date: "2026-09-12",
      compatibility_flags: ["nodejs_compat"],
    }),
  );
  await run(
    "pnpm",
    ["exec", "wrangler", "deploy", "--dry-run", "--outdir", directory, "--config", config],
    {
      cwd: repoRoot,
      env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
      timeout: 120_000,
    },
  );
  return readFile(join(directory, basename(entry).replace(/\.ts$/u, ".js")), "utf8");
}

/**
 * The Postgres twin of `createDevelopmentPlatform`: the same loopback-only
 * app/jobs composition, with one local database and no Stream.
 */
export async function createDevelopmentPlatformPg(
  directory: string,
  connectionString: string,
  port = 3001,
) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const output = join(directory, "pg-bundle");
  const app = await bundle(
    "app",
    fileURLToPath(new URL("../worker/development-pg.ts", import.meta.url)),
    output,
  );
  const jobs = await bundle(
    "jobs",
    fileURLToPath(new URL("../../jobs/src/pg.ts", import.meta.url)),
    output,
  );
  const workflows = {
    VIDEO_WORKFLOW: {
      type: "workflow",
      name: "development-video",
      worker: "development-jobs",
      exportName: "VideoWorkflow",
    },
    MAINTENANCE_WORKFLOW: {
      type: "workflow",
      name: "development-maintenance",
      worker: "development-jobs",
      exportName: "MaintenanceWorkflow",
    },
    GAME_SYNC_WORKFLOW: {
      type: "workflow",
      name: "development-game-sync",
      worker: "development-jobs",
      exportName: "GameSyncWorkflow",
    },
  } as const;
  function config(name: string, module: string, contents: string): WorkerOptions["config"] {
    return {
      name,
      type: "worker",
      compatibilityDate: "2026-09-12",
      compatibilityFlags: ["nodejs_compat"],
      manifest: {
        mainModule: `${module}.js`,
        modules: { [`${module}.js`]: { type: "esm", contents } },
      },
    };
  }
  const linkFetch = createLinkFetchHandler(createLinkFetchTransport());
  const runtime = new Miniflare({
    host: "127.0.0.1",
    port,
    resourcePersistencePath: join(directory, "resources"),
    isolatedResourcePersistencePath: join(directory, "runtime"),
    workers: [
      {
        config: {
          ...config("development-app", "app", app),
          exports: {
            RateLimitCounter: { type: "durable-object", storage: "sqlite" },
            AuthRateLimitCounter: { type: "durable-object", storage: "sqlite" },
            MessageHub: { type: "durable-object", storage: "sqlite" },
          },
          env: {
            HYPERDRIVE: { type: "json", value: { connectionString } },
            MEDIA: { type: "r2", name: "mytuums-development_test", jurisdiction: "eu" },
            IMAGES: { type: "images", dev: { remote: false } },
            API_COUNTERS: {
              type: "durable-object",
              worker: "development-app",
              exportName: "RateLimitCounter",
            },
            AUTH_COUNTERS: {
              type: "durable-object",
              worker: "development-app",
              exportName: "AuthRateLimitCounter",
            },
            MESSAGE_HUB: {
              type: "durable-object",
              worker: "development-app",
              exportName: "MessageHub",
            },
            MAINTENANCE_WORKFLOW: workflows.MAINTENANCE_WORKFLOW,
            LINK_FETCHER: {
              type: "fetcher",
              async handler(request) {
                try {
                  const input = linkFetchRequestSchema.parse({
                    path: new URL(request.url).pathname,
                    input: await request.json(),
                  });
                  const response = await linkFetch(input);
                  return new LocalResponse(await response.arrayBuffer(), {
                    status: response.status,
                    headers: Object.fromEntries(response.headers),
                  });
                } catch {
                  return new LocalResponse(null, { status: 502 });
                }
              },
            },
          },
        },
        dev: {
          outboundService: {
            type: "fetcher",
            handler: () => new LocalResponse(null, { status: 502 }),
          },
        },
      },
      {
        config: {
          ...config("development-jobs", "jobs", jobs),
          env: {
            HYPERDRIVE: { type: "json", value: { connectionString } },
            MEDIA: { type: "r2", name: "mytuums-development_test", jurisdiction: "eu" },
            ...workflows,
            EMAIL: { type: "worker", worker: "development-app", exportName: "DevelopmentEmail" },
            STREAM: { type: "stream", dev: { remote: false } },
            CLOUDFLARE_ACCOUNT_ID: { type: "json", value: "00000000000000000000000000000000" },
            STREAM_NAMESPACE: { type: "json", value: "mytuums-development" },
            STREAM_API_TOKEN: { type: "json", value: "local-development-no-provider-access" },
            APPEAL_TOKEN_SECRET: {
              type: "json",
              value: "mytuums-local-development-only-not-a-hosted-secret",
            },
            EMAIL_FROM: { type: "json", value: "noreply@mytuums.test" },
            WEB_ORIGIN: { type: "json", value: "http://localhost:5173" },
            GAME_TRANSLATION_ENABLED: { type: "json", value: "false" },
          },
        },
        dev: {
          outboundService: {
            type: "fetcher",
            handler: () => new LocalResponse(null, { status: 502 }),
          },
        },
      },
    ],
  });
  try {
    await runtime.ready;
    return {
      runtime,
      /** Seeds the committed game fixture and its covers into the running local stack. */
      async seed(): Promise<void> {
        const bucket = await runtime.getR2Bucket("MEDIA", "development-app");
        const pool = createPgPool(connectionString);
        try {
          await seedGamesFixture({ db: createPgDatabase(pool), storage: createR2Storage(bucket) });
        } finally {
          await pool.end();
        }
      },
      /**
       * The database lives in a Docker volume every checkout shares, but the
       * files live in this checkout. Seed again when a stored cover is missing here.
       */
      async coversMissing(): Promise<boolean> {
        const bucket = await runtime.getR2Bucket("MEDIA", "development-app");
        const pool = createPgPool(connectionString);
        try {
          const { rows } = await pool.query<{ path: string }>(
            "select cover_media_path as path from game where cover_media_path is not null limit 1",
          );
          const path = rows[0]?.path;
          return path !== undefined && !(await bucket.head(path.slice("/media/".length)));
        } finally {
          await pool.end();
        }
      },
      dispose: () => runtime.dispose(),
    };
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
}
