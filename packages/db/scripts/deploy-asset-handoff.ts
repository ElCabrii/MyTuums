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
 * last release before REST), and only while that build is still the live one.
 * Remove this file, its step in `deploy.ts` and `fetch-depth: 0` in the
 * production deploy job right after 0.9.0 ships (plan 005): a later deploy,
 * a hotfix included, would otherwise stop at the live-pin check below, and a
 * longer chain of releases is not supported.
 */
export const PREVIOUS_RELEASE = {
  commit: "c42a72389a6f8b12cd351d15bf1364f0d1461253",
  // The old entry names every lazy chunk it loads; rebuilding it byte for byte
  // proves the rebuild reproduced the live release, not a lookalike.
  entry: "index-BgL2LzHI.js",
};

// `/` redirects signed-out visitors; the login page is the public HTML shell.
const LIVE_PAGE = "https://mytuums.com/login";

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

/** Variables a rebuild of old code must never see: credentials of this deploy. */
const secretName = /^CLOUDFLARE_|TOKEN|SECRET|PASSWORD|DATABASE_URL|_KEY$/iu;

/** The deploy's environment minus anything credential-like; `VITE_*` build inputs stay. */
export function rebuildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => name.startsWith("VITE_") || !secretName.test(name)),
  );
}

/** Read-only check that production still serves the pinned release (the files come from git). */
export async function assertPinIsLive(
  entry: string,
  fetchLive: typeof fetch = fetch,
): Promise<void> {
  const response = await fetchLive(LIVE_PAGE, {
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  const html = response.ok ? await response.text() : "";
  if (!html.includes(`/assets/${entry}`)) {
    throw new Error(
      `The live bundle is no longer ${PREVIOUS_RELEASE.commit.slice(0, 7)}; ` +
        "update or remove the asset handoff pin " +
        `(${LIVE_PAGE} answered ${response.status} without /assets/${entry}).`,
    );
  }
}

/** Stage the new web build plus the previous release's hashed chunks. */
export async function stageAssetHandoff(
  root: string,
  dist: string,
  staged: string,
  fetchLive: typeof fetch = fetch,
): Promise<void> {
  await assertPinIsLive(PREVIOUS_RELEASE.entry, fetchLive);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "inherit" });
  const old = mkdtempSync(join(tmpdir(), "mytuums-previous-release-"));
  let added = false;
  try {
    git("worktree", "add", "--detach", old, PREVIOUS_RELEASE.commit);
    added = true;
    // The old checkout uses its own lockfile and sees no deploy credentials.
    const env = rebuildEnv(process.env);
    const pnpm = (...args: string[]) =>
      execFileSync("pnpm", args, { cwd: old, stdio: "inherit", env });
    pnpm("install", "--frozen-lockfile", "--filter", "@my-tuums/web...");
    pnpm("--filter", "@my-tuums/web", "build");
    cpSync(dist, staged, { recursive: true });
    const carried = carryForwardAssets(join(old, "apps/web/dist"), staged, PREVIOUS_RELEASE.entry);
    console.log(`Carried ${carried.length} hashed assets from ${PREVIOUS_RELEASE.commit}.`);
  } finally {
    // Cleanup must never replace the error that got us here.
    try {
      if (added) git("worktree", "remove", "--force", old);
    } catch {
      console.warn(`Could not remove the previous-release worktree ${old}.`);
    }
    rmSync(old, { recursive: true, force: true });
    if (added) {
      try {
        git("worktree", "prune");
      } catch {
        console.warn("Could not prune git worktrees.");
      }
    }
  }
}
