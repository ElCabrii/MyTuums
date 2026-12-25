import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { connect } from "node:net";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { Miniflare, Response as LocalResponse, type WorkerOptions } from "miniflare";
import { z } from "zod";
import { createPgAppRole, createPgTestDatabase } from "@my-tuums/db/testing";
import { createTestAuth, testHelpers as resolveTestHelpers } from "@my-tuums/auth/testing";
import { LEGAL_VERSION } from "@my-tuums/auth/rules";

const directory = fileURLToPath(new URL("../", import.meta.url));
const run = promisify(execFile);
export const pgWorkerSecret = "pg-worker-test-secret-at-least-32-characters";

/** Bundles the Worker as a deploy does. The 15 MB build folder is deleted once it is read. */
async function bundleWorker() {
  const output = await mkdtemp(join(tmpdir(), "mytuums-pg-worker-"));
  try {
    // Wrangler's own bundling resolves pg's Node built-ins for workerd.
    await run(
      "pnpm",
      ["exec", "wrangler", "deploy", "--dry-run", "--outdir", output, "--config", "wrangler.jsonc"],
      {
        cwd: directory,
        env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
        shell: false,
        timeout: 120_000,
      },
    );
    const contents = await readFile(join(output, "index.js"), "utf8");
    // The shipped module inputs, from Wrangler's own sourcemap.
    // SAFETY: Wrangler's own sourcemap output carries a `sources` array of the
    // bundled module paths; anything else is ignored by the Array.isArray check.
    const map = JSON.parse(await readFile(join(output, "index.js.map"), "utf8")) as {
      sources?: unknown;
    };
    return { contents, bundleInputs: (Array.isArray(map.sources) ? map.sources : []).map(String) };
  } finally {
    await rm(output, { recursive: true, force: true });
  }
}

/**
 * Boots the hosted Postgres entry in workerd against a disposable Postgres
 * database. The artifact is built exactly as the Worker is, with only the
 * provider services replaced by synthetic workers.
 */
export async function createPgWorker(
  options: {
    connectionString?: string;
    /** Derive the Worker's address from the app-role URL (e.g. a proxy). */
    connectionStringFor?: (appUrl: string) => string;
    maintenanceMode?: "off" | "writes-blocked";
    minClientIos?: string;
  } = {},
) {
  const database = await createPgTestDatabase();
  const appRole = await createPgAppRole(database);
  const connectionString =
    options.connectionStringFor?.(appRole.url) ?? options.connectionString ?? appRole.url;
  const { contents, bundleInputs } = await bundleWorker();
  const variables = {
    WEB_ORIGIN: "https://mytuums.com",
    ACCESS_TEAM_DOMAIN: "https://mytuums.cloudflareaccess.com",
    ACCESS_MODE: "public",
    CLOUDFLARE_ACCOUNT_ID: "734f3b84571b1967e6940140a0b7d75f",
    STREAM_NAMESPACE: "mytuums-production",
    EMAIL_FROM: "noreply@mytuums.com",
    BETTER_AUTH_SECRET: "pg-worker-test-secret-at-least-32-characters",
    APPEAL_TOKEN_SECRET: "pg-worker-appeal-secret-at-least-32-chars",
    STREAM_API_TOKEN: "synthetic",
    GOOGLE_CLIENT_ID: "synthetic",
    GOOGLE_CLIENT_SECRET: "synthetic",
    DISCORD_CLIENT_ID: "synthetic",
    DISCORD_CLIENT_SECRET: "synthetic",
    TWITCH_CLIENT_ID: "synthetic",
    TWITCH_CLIENT_SECRET: "synthetic",
    MAINTENANCE_MODE: options.maintenanceMode ?? "off",
    RELEASE: "0.10.7+f273c208",
    MIN_CLIENT_IOS: options.minClientIos ?? "",
  } satisfies Record<string, string>;
  const worker: WorkerOptions = {
    config: {
      name: "pg-worker-test",
      compatibilityDate: "2026-12-08",
      compatibilityFlags: ["nodejs_compat"],
      manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents } } },
      exports: {
        RateLimitCounter: { type: "durable-object", storage: "sqlite" },
        AuthRateLimitCounter: { type: "durable-object", storage: "sqlite" },
        MessageHub: { type: "durable-object", storage: "sqlite" },
      },
      env: {
        ...Object.fromEntries(
          Object.entries(variables).map(([name, value]) => [
            name,
            { type: "json" as const, value },
          ]),
        ),
        DATABASE_URL: { type: "json", value: connectionString },
        MEDIA: { type: "r2", name: "mytuums-pg-worker-test", jurisdiction: "eu" },
        IMAGES: { type: "images", dev: { remote: false } },
        STREAM: { type: "worker", worker: "pg-providers" },
        EMAIL: { type: "worker", worker: "pg-providers" },
        VIDEO_WORKFLOW: { type: "worker", worker: "pg-providers" },
        API_COUNTERS: {
          type: "durable-object",
          worker: "pg-worker-test",
          exportName: "RateLimitCounter",
        },
        AUTH_COUNTERS: {
          type: "durable-object",
          worker: "pg-worker-test",
          exportName: "AuthRateLimitCounter",
        },
        MESSAGE_HUB: { type: "durable-object", worker: "pg-worker-test", exportName: "MessageHub" },
        LINK_FETCHER: { type: "fetcher", handler: () => new LocalResponse(null, { status: 502 }) },
        ASSETS: { type: "assets" },
      },
      assets: {
        directory: join(directory, "../web/dist"),
        hasUserWorker: true,
        runWorkerFirst: true,
        htmlHandling: "none",
        notFoundHandling: "none",
      },
    },
    dev: {
      outboundService: {
        type: "fetcher",
        handler: () => new LocalResponse(null, { status: 502 }),
      },
    },
  };
  const providers: WorkerOptions = {
    config: {
      name: "pg-providers",
      compatibilityDate: "2026-12-08",
      manifest: {
        mainModule: "providers.js",
        modules: {
          "providers.js": {
            type: "esm",
            // Mail is slow on purpose: an answer that waits for it is easy to tell apart.
            contents: `import { WorkerEntrypoint } from "cloudflare:workers";
              const sent = [];
              export default class extends WorkerEntrypoint {
                fetch(request) {
                  return new URL(request.url).pathname === "/sent-emails"
                    ? Response.json(sent)
                    : new Response(null, { status: 502 });
                }
                async send(email) {
                  await new Promise((resolve) => setTimeout(resolve, 1500));
                  sent.push(email.to);
                }
              }`,
          },
        },
      },
    },
  };
  const runtime = new Miniflare({ host: "127.0.0.1", port: 0, workers: [worker, providers] });
  const local = await runtime.ready;
  // The hosted entry refuses a Worker whose markers do not match; these tests
  // run a production-shaped Worker against their own database and bucket.
  await database.pool.query(
    `insert into environment_identity (id, environment) values (true, 'production')
     on conflict (id) do update set environment = excluded.environment`,
  );
  const media = await runtime.getR2Bucket("MEDIA", "pg-worker-test");
  await media.put("environment.json", JSON.stringify({ environment: "production" }));
  return {
    database,
    bundleInputs,
    async fetch(path: string, init?: Parameters<typeof runtime.dispatchFetch>[1]) {
      return runtime.dispatchFetch(`https://mytuums.com${path}`, init);
    },
    /** A multipart request as a browser sends it: a Request sets the boundary, dispatch gets its bytes. */
    async fetchForm(path: string, headers: Record<string, string>, body: FormData) {
      const request = new Request(`https://mytuums.com${path}`, { method: "POST", headers, body });
      return runtime.dispatchFetch(`https://mytuums.com${path}`, {
        method: "POST",
        headers: Object.fromEntries(request.headers),
        body: new Uint8Array(await request.arrayBuffer()),
      });
    },
    /**
     * Starts a large post over a raw socket and leaves its body unfinished. `reset`
     * drops the connection as a lost network does (TCP RST): workerd then cancels
     * the request outright, which aborting a `fetch` does not reproduce.
     */
    async startUpload(headers: Record<string, string>) {
      const socket = connect(Number(local.port), local.hostname);
      socket.on("error", () => {});
      await once(socket, "connect");
      const lines = Object.entries({
        host: local.host,
        "mf-original-url": "https://mytuums.com/api/v1/posts",
        "content-type": "multipart/form-data; boundary=x",
        "content-length": "1000000",
        ...headers,
      }).map(([name, value]) => `${name}: ${value}`);
      socket.write(`POST /api/v1/posts HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
      socket.write(Buffer.alloc(200_000));
      return { reset: () => socket.resetAndDestroy() };
    },
    /** Addresses the mail provider has finished accepting. */
    async sentEmails(): Promise<string[]> {
      const provider = await runtime.getWorker("pg-providers");
      return z
        .array(z.string())
        .parse(await (await provider.fetch("https://providers.test/sent-emails")).json());
    },
    async fetchOrigin(url: string) {
      return runtime.dispatchFetch(url);
    },
    async workerConnections(): Promise<number> {
      const { rows } = await database.pool.query<{ n: number }>(
        `select count(*)::int as n from pg_stat_activity
         where datname = $1 and application_name = 'mytuums-app'`,
        [database.name],
      );
      return rows[0]?.n ?? 0;
    },
    /** Counts the app's statements that read the session table, from Postgres' own log of them. */
    async sessionReads(): Promise<number> {
      const { rows } = await database.pool.query<{ n: number }>(
        `select coalesce(sum(idx_scan + seq_scan), 0)::int as n from pg_stat_user_tables
         where relname = 'session'`,
      );
      return rows[0]?.n ?? 0;
    },
    async settleWorkerConnections(): Promise<number> {
      for (let attempt = 0; attempt < 40; attempt += 1) {
        const count = await this.workerConnections();
        if (count === 0) return 0;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return this.workerConnections();
    },
    async putMedia(key: string, bytes: Uint8Array, contentType: string): Promise<void> {
      const bucket = await runtime.getR2Bucket("MEDIA", "pg-worker-test");
      await bucket.put(key, bytes, { httpMetadata: { contentType } });
    },
    /** Every object and its immutable identity, for a before/after snapshot. */
    async listMedia(): Promise<Record<string, string>> {
      const bucket = await runtime.getR2Bucket("MEDIA", "pg-worker-test");
      const listed = await bucket.list();
      return Object.fromEntries(
        listed.objects.map((object) => [object.key, `${object.size}:${object.etag}`]),
      );
    },
    async mintSessionCookie(
      account = { email: "pg-worker@example.test", username: "pgworker" },
    ): Promise<string> {
      const auth = createTestAuth(database.database, "https://mytuums.com", pgWorkerSecret);
      const helpers = await resolveTestHelpers(auth);
      const created = helpers.createUser({
        email: account.email,
        name: "PG Worker",
        emailVerified: true,
        username: account.username,
        role: "user",
        dateOfBirth: new Date("1995-01-01"),
        legalAcceptedAt: new Date(),
        legalVersion: LEGAL_VERSION,
      });
      await helpers.saveUser(created);
      const login = await helpers.login({ userId: created.id });
      const named = login.cookies.find(
        (c) =>
          c.name === "better-auth.session_token" || c.name === "__Secure-better-auth.session_token",
      );
      if (!named) throw new Error("No session cookie.");
      return `${named.name}=${named.value}`;
    },
    async dispose() {
      await runtime.dispose();
      await database.drop();
      await appRole.drop();
    },
  };
}
