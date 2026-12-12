import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Workers Static Assets serve only the selected version's own files, so a
 * release that drops the previous build's hashed chunks 404s every tab that is
 * still open on that build the moment it opens an unvisited route.
 *
 * shortcut: carries forward only the production build of this one commit (the
 * last release before REST) for the one release that retires its `/rpc`
 * clients. Delete this file, its step in `deploy.ts` and `fetch-depth: 0` in
 * the production deploy job once that release's tabs are gone (plan 005); a
 * later release must not extend the chain.
 */
export const PREVIOUS_RELEASE = {
  commit: "c42a72389a6f8b12cd351d15bf1364f0d1461253",
  // The old entry names every lazy chunk it loads; rebuilding it byte for byte
  // proves the rebuild reproduced the live release, not a lookalike.
  entry: "index-BgL2LzHI.js",
};

// Content-hashed, immutable files only: never index.html, the service worker,
// manifests or source maps, whose names carry no hash.
const hashedFilename = /^[A-Za-z0-9_][A-Za-z0-9_.-]*-[A-Za-z0-9_-]{8}\.(?:js|css|woff2)$/u;

/** Copy the old hashed files the new build does not already contain. */
export function carryForwardAssets(oldDist: string, staged: string, entry: string): string[] {
  const oldAssets = join(oldDist, "assets");
  if (!existsSync(join(oldAssets, entry))) {
    throw new Error(`The rebuilt previous release lacks its entry ${entry}; refusing to carry it.`);
  }
  const have = new Set(readdirSync(join(staged, "assets")));
  const carried = readdirSync(oldAssets).filter(
    (name) => hashedFilename.test(name) && !have.has(name),
  );
  for (const name of carried) {
    // Same name means same content hash, so the new build's copy wins.
    cpSync(join(oldAssets, name), join(staged, "assets", name), { errorOnExist: true });
  }
  return carried;
}

/** Stage the new web build plus the previous release's hashed chunks. */
export function stageAssetHandoff(root: string, dist: string, staged: string): void {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "inherit" });
  const old = mkdtempSync(join(tmpdir(), "mytuums-previous-release-"));
  try {
    git("worktree", "add", "--detach", old, PREVIOUS_RELEASE.commit);
    // The old checkout uses its own lockfile; the new build's env (VITE_*) is inherited.
    const pnpm = (...args: string[]) => execFileSync("pnpm", args, { cwd: old, stdio: "inherit" });
    pnpm("install", "--frozen-lockfile", "--filter", "@my-tuums/web...");
    pnpm("--filter", "@my-tuums/web", "build");
    cpSync(dist, staged, { recursive: true });
    const carried = carryForwardAssets(join(old, "apps/web/dist"), staged, PREVIOUS_RELEASE.entry);
    console.log(`Carried ${carried.length} hashed assets from ${PREVIOUS_RELEASE.commit}.`);
  } finally {
    try {
      git("worktree", "remove", "--force", old);
    } catch {
      rmSync(old, { recursive: true, force: true });
      git("worktree", "prune");
    }
  }
}
