import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import type { Workflow } from "@cloudflare/workers-types";
import { z } from "zod";
import { createPgPool } from "@my-tuums/db";
import {
  DEVELOPMENT_DATABASE,
  assertDevelopmentDatabaseName,
  assertDevelopmentHost,
  developmentDatabaseUrl,
  prepareDevelopmentDatabase,
} from "@my-tuums/db/development";
import { pgTestAdminUrl } from "@my-tuums/db/testing";
import { LEGAL_VERSION } from "@my-tuums/auth/rules";
import { createDevelopmentPlatform } from "./development-platform.js";

async function canReach(): Promise<boolean> {
  if (!process.env.PG_TEST_ADMIN_URL) return false;
  const pool = createPgPool(pgTestAdminUrl());
  try {
    await pool.query("select 1");
    return true;
  } catch {
    return false;
  } finally {
    await pool.end();
  }
}

async function dropDevelopmentDatabase(): Promise<void> {
  const pool = createPgPool(pgTestAdminUrl());
  try {
    await pool.query(`DROP DATABASE IF EXISTS "${DEVELOPMENT_DATABASE}" WITH (FORCE)`);
  } finally {
    await pool.end();
  }
}

const reachable = await canReach();

describe.skipIf(!reachable)("Postgres development stack", () => {
  it("creates, migrates and seeds once, then keeps its data", async () => {
    const adminUrl = pgTestAdminUrl();
    const directory = await mkdtemp(join(tmpdir(), "mytuums-development-"));
    let platform: Awaited<ReturnType<typeof createDevelopmentPlatform>> | undefined;
    try {
      await dropDevelopmentDatabase();
      const first = await prepareDevelopmentDatabase({ adminUrl });
      expect(first.fresh).toBe(true);

      platform = await createDevelopmentPlatform(directory, developmentDatabaseUrl(adminUrl), 0);
      await platform.seed();

      for (const url of [
        "https://localhost:3001/health",
        "http://attacker.example:3001/health",
        "https://mytuums.com/health",
      ])
        expect((await platform.runtime.dispatchFetch(url)).status).toBe(404);
      expect((await platform.runtime.dispatchFetch("http://localhost:3001/live")).status).toBe(200);
      const page = await platform.runtime.dispatchFetch("http://localhost:3001/", {
        redirect: "manual",
      });
      expect(page.status).toBe(302);
      expect(page.headers.get("location")).toMatch(/^\/login/u);

      const signup = await platform.runtime.dispatchFetch(
        "http://localhost:3001/api/auth/sign-up/email",
        {
          method: "POST",
          headers: { "content-type": "application/json", origin: "http://localhost:5173" },
          body: JSON.stringify({
            name: "Local Developer",
            username: "localdev",
            email: "local@example.test",
            password: "local-test-password-123",
            dateOfBirth: "2000-01-01T00:00:00.000Z",
            legalVersion: LEGAL_VERSION,
            legalAcceptedAt: new Date().toISOString(),
          }),
        },
      );
      expect(signup.status).toBe(200);

      const inbox = await platform.runtime.dispatchFetch("http://localhost:3001/__dev/emails");
      const messages = z
        .array(z.object({ message: z.object({ to: z.string(), text: z.string() }) }))
        .parse(await inbox.json());
      expect(messages).toHaveLength(1);
      expect(messages[0]?.message.to).toBe("local@example.test");
      const verification = messages[0]?.message.text.match(
        /http:\/\/localhost:5173\/api\/auth\/verify-email\?[^\s]+/u,
      )?.[0];
      if (!verification) throw new Error("Local email did not contain a verification link.");
      const confirmed = await platform.runtime.dispatchFetch(
        verification.replace(":5173/", ":3001/"),
        { redirect: "manual" },
      );
      expect([200, 302]).toContain(confirmed.status);

      const signin = await platform.runtime.dispatchFetch(
        "http://localhost:3001/api/auth/sign-in/email",
        {
          method: "POST",
          headers: { "content-type": "application/json", origin: "http://localhost:5173" },
          body: JSON.stringify({
            email: "local@example.test",
            password: "local-test-password-123",
          }),
        },
      );
      expect(signin.status).toBe(200);
      const cookie = signin.headers
        .get("set-cookie")
        ?.match(/better-auth\.session_token=[^;]+/u)?.[0];
      if (!cookie) throw new Error("Sign-in did not set a session cookie.");
      const rpc = await platform.runtime.dispatchFetch(
        "http://localhost:3001/rpc/message/unreadCount",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": String(JSON.stringify({ json: {} }).length),
            origin: "http://localhost:5173",
            "x-csrf-token": "orpc",
            cookie,
          },
          body: JSON.stringify({ json: {} }),
        },
      );
      expect(rpc.status).toBe(200);

      // One loopback maintenance run cleans media debt across the app/jobs stack.
      const bucket = await platform.runtime.getR2Bucket("MEDIA", "development-app");
      const key = `posts/localdev/${crypto.randomUUID()}/${crypto.randomUUID()}.webp`;
      await bucket.put(key, "local disposable image");
      const intentPool = createPgPool(developmentDatabaseUrl(adminUrl));
      try {
        await intentPool.query(
          `insert into media_intent (id, scope, kind, paths, ready_at)
           values ($1, 'local-test', 'cleanup', $2::text[], to_timestamp(0))`,
          [crypto.randomUUID(), [`/media/${key}`]],
        );
        expect(
          Number(
            (await intentPool.query<{ n: number }>("select count(*)::int as n from media_intent"))
              .rows[0]?.n,
          ),
        ).toBe(1);
      } finally {
        await intentPool.end();
      }
      const cleanup = await platform.runtime.dispatchFetch(
        "http://localhost:3001/__dev/maintenance",
        { method: "POST", headers: { "x-mytuums-local-dev": "1" } },
      );
      expect(cleanup.status).toBe(202);
      const { id } = z.object({ id: z.string() }).parse(await cleanup.json());
      const bindings = await platform.runtime.getBindings<{
        MAINTENANCE_WORKFLOW: Workflow<{ entityId: string }>;
      }>("development-app");
      const instance = await bindings.MAINTENANCE_WORKFLOW.get(id);
      await expect
        .poll(async () => (await instance.status()).status, { timeout: 20_000 })
        .toBe("complete");
      expect(Boolean(await bucket.head(key))).toBe(false);
      const checkPool = createPgPool(developmentDatabaseUrl(adminUrl));
      try {
        expect((await checkPool.query("select * from media_intent")).rows).toEqual([]);
      } finally {
        await checkPool.end();
      }

      const pool = createPgPool(developmentDatabaseUrl(adminUrl));
      let games = 0;
      try {
        games = Number(
          (await pool.query<{ n: number }>("select count(*)::int as n from game")).rows[0]?.n ?? 0,
        );
        expect(games).toBeGreaterThan(0);
      } finally {
        await pool.end();
      }

      await platform.dispose();
      platform = undefined;
      const second = await prepareDevelopmentDatabase({ adminUrl });
      expect(second.fresh).toBe(false);

      const again = createPgPool(developmentDatabaseUrl(adminUrl));
      try {
        expect(
          Number(
            (await again.query<{ n: number }>("select count(*)::int as n from game")).rows[0]?.n,
          ),
        ).toBe(games);
        const user = await again.query<{ n: number }>(
          'select count(*)::int as n from "user" where email = $1',
          ["local@example.test"],
        );
        expect(Number(user.rows[0]?.n)).toBe(1);
      } finally {
        await again.end();
      }
    } finally {
      await platform?.dispose();
      await dropDevelopmentDatabase();
      await rm(directory, { recursive: true, force: true });
    }
  }, 180_000);

  it("refuses a test database name and a non-loopback host", async () => {
    expect(() => assertDevelopmentDatabaseName("mytuums_development_test")).toThrow(/_test/u);
    expect(() =>
      assertDevelopmentHost("postgres://user:pass@db.example.com:5432/postgres"),
    ).toThrow(/localhost/u);
    await expect(
      prepareDevelopmentDatabase({ adminUrl: "postgres://user:pass@198.51.100.1:5432/postgres" }),
    ).rejects.toThrow(/localhost/u);
  });
});
