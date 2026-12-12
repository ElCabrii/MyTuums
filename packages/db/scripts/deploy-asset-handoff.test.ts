import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assertPinIsLive, carryForwardAssets, rebuildEnv } from "./deploy-asset-handoff.js";

function dist(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "handoff-test-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

void test("only the previous release's hashed chunks are carried; the new build wins and nothing else moves", () => {
  const old = dist({
    "index.html": "old html",
    "service-worker.js": "old worker",
    "manifest.webmanifest": "{}",
    "assets/index-AAAAAAAA.js": "old entry",
    "assets/route-BBBBBBBB.js": "old route",
    "assets/shared-CCCCCCCC.js": "shared",
    "assets/style-DDDDDDDD.css": "old css",
    "assets/inter-EEEEEEEE.woff2": "font",
    "assets/route-BBBBBBBB.js.map": "map",
    "assets/unhashed.js": "no hash",
  });
  const staged = dist({
    "index.html": "new html",
    "assets/index-ZZZZZZZZ.js": "new entry",
    "assets/shared-CCCCCCCC.js": "shared",
  });
  try {
    const carried = carryForwardAssets(old, staged, "index-AAAAAAAA.js");
    assert.deepEqual(carried.sort(), [
      "index-AAAAAAAA.js",
      "inter-EEEEEEEE.woff2",
      "route-BBBBBBBB.js",
      "style-DDDDDDDD.css",
    ]);
    assert.deepEqual(readdirSync(join(staged, "assets")).sort(), [
      "index-AAAAAAAA.js",
      "index-ZZZZZZZZ.js",
      "inter-EEEEEEEE.woff2",
      "route-BBBBBBBB.js",
      "shared-CCCCCCCC.js",
      "style-DDDDDDDD.css",
    ]);
    assert.equal(readFileSync(join(staged, "index.html"), "utf8"), "new html");
    assert.deepEqual(readdirSync(staged).sort(), ["assets", "index.html"]);
  } finally {
    rmSync(old, { recursive: true });
    rmSync(staged, { recursive: true });
  }
});

void test("a rebuild that does not reproduce the old entry is refused", () => {
  const old = dist({ "assets/index-OTHER123.js": "drifted" });
  const staged = dist({ "assets/index-ZZZZZZZZ.js": "new entry" });
  try {
    assert.throws(
      () => carryForwardAssets(old, staged, "index-AAAAAAAA.js"),
      /lacks its entry index-AAAAAAAA\.js/u,
    );
    assert.deepEqual(readdirSync(join(staged, "assets")), ["index-ZZZZZZZZ.js"]);
  } finally {
    rmSync(old, { recursive: true });
    rmSync(staged, { recursive: true });
  }
});

void test("the rebuild env drops deploy credentials and keeps what a build needs", () => {
  const env = rebuildEnv({
    PATH: "/usr/bin",
    HOME: "/home/runner",
    CI: "true",
    PNPM_HOME: "/pnpm",
    npm_config_store_dir: "/store",
    XDG_CACHE_HOME: "/cache",
    VITE_GOOGLE_CLIENT_ID: "public-id",
    VITE_WEB_ORIGIN: "https://mytuums.com",
    CLOUDFLARE_API_TOKEN: "x",
    CLOUDFLARE_ACCOUNT_ID: "x",
    GITHUB_TOKEN: "x",
    NODE_AUTH_TOKEN: "x",
    MIGRATION_DATABASE_URL: "x",
    BETTER_AUTH_SECRET: "x",
    DB_PASSWORD: "x",
    STREAM_API_KEY: "x",
    github_token: "x",
  });
  assert.deepEqual(Object.keys(env).sort(), [
    "CI",
    "HOME",
    "PATH",
    "PNPM_HOME",
    "VITE_GOOGLE_CLIENT_ID",
    "VITE_WEB_ORIGIN",
    "XDG_CACHE_HOME",
    "npm_config_store_dir",
  ]);
});

const page =
  (body: string, status = 200) =>
  () =>
    Promise.resolve(new Response(body, { status }));

void test("the pin must still be the live release before anything is carried", async () => {
  await assertPinIsLive(
    "index-AAAAAAAA.js",
    page('<script type="module" src="/assets/index-AAAAAAAA.js"></script>'),
  );
  const stale = /live bundle is no longer c42a723; update or remove the asset handoff pin/u;
  await assert.rejects(
    assertPinIsLive("index-AAAAAAAA.js", page('<script src="/assets/index-NEW00000.js">')),
    stale,
  );
  await assert.rejects(assertPinIsLive("index-AAAAAAAA.js", page("down", 503)), stale);
});
