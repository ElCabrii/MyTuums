import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { carryForwardAssets } from "./deploy-asset-handoff.js";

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
