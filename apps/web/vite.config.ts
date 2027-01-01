import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import { paraglideVitePlugin } from "@inlang/paraglide-js";
import { preloadInjectionPlugin } from "./build-inject-plugin.ts";
import { pwaPlugin } from "./pwa-plugin.ts";
import { crawlerDocuments } from "./crawler-documents-plugin.ts";
import { signedOutChunksPlugin } from "./signed-out-chunks-plugin.ts";
import { loadBuiltChangelog } from "./src/build/changelog.ts";
import path from "node:path";
import pkg from "./package.json" with { type: "json" };

// Where /api/auth, /api/v1 and the other server paths are proxied in dev. Overridable so the E2E suite
// can point the web app at its own server on a different port and run beside
// a live `pnpm dev` instead of fighting it for 3001.
const apiTarget = process.env.API_TARGET ?? "http://localhost:3001";
const localDevelopment = process.env.MYTUUMS_LOCAL_DEV === "1";
const siteOrigin = localDevelopment
  ? "http://localhost:5173"
  : (process.env.VITE_WEB_ORIGIN ?? "https://preview.mytuums.com");
if (
  !["http://localhost:5173", "https://preview.mytuums.com", "https://mytuums.com"].includes(
    siteOrigin,
  )
) {
  throw new Error("Unsupported Cloudflare frontend origin.");
}
const changelog = loadBuiltChangelog(path.resolve(import.meta.dirname, "changelog"), pkg.version);

export default defineConfig({
  // Share optional public build inputs from the monorepo root. Worker runtime
  // secrets are bindings and are never loaded from this file.
  envDir: path.resolve(import.meta.dirname, "../.."),
  define: {
    "import.meta.env.VITE_WEB_ORIGIN": JSON.stringify(siteOrigin),
    // Hosted entrypoints require all three provider credential pairs. Keep the
    // browser list aligned; One Tap still requires its matching public client ID.
    "import.meta.env.VITE_SOCIAL_PROVIDERS": JSON.stringify(
      localDevelopment ? "" : "google,discord,twitch",
    ),
    // The footer's "v0.4.2" and the header's alpha/beta tag come from
    // package.json's `version` field, inlined here rather than read at
    // runtime — no env file or API round-trip to drift from the release
    // the bundle was built from. Declared for TS in src/vite-env.d.ts;
    // vitest.config.ts carries a stand-in define of its own because it
    // deliberately does not load this file.
    __APP_VERSION__: JSON.stringify(pkg.version),
    // Release notes are repository-owned Markdown, compiled here so the
    // browser ships no parser, and only the running and latest announced notes.
    __APP_CHANGELOG__: JSON.stringify(changelog),
  },
  plugins: [
    crawlerDocuments(
      path.resolve(import.meta.dirname, "crawler-documents"),
      siteOrigin === "https://mytuums.com",
    ),
    {
      name: "mytuums-site-origin",
      transformIndexHtml: {
        order: "pre",
        handler: (html) => html.replaceAll("https://preview.mytuums.com", siteOrigin),
      },
    },
    tailwindcss(),
    tanstackRouter({
      target: "react",
      autoCodeSplitting: true,
      // Route tests live beside their route modules, but they do not export a
      // `Route`. Ignoring them up front keeps the generator from warning on
      // every build while preserving the colocated test layout.
      routeFileIgnorePattern: "\\.test\\.tsx$",
    }),
    react(),
    paraglideVitePlugin({
      project: "./project.inlang",
      outdir: "./src/paraglide",
      emitTsDeclarations: true,
      // Keep generated imports usable by standalone Vitest after a Vite build.
      outputStructure: "message-modules",
    }),
    // Shared font preload and non-blocking stylesheet, applied after Vite emits HTML.
    preloadInjectionPlugin(),
    // Emits a versioned, hashed-asset precache without adding a Workbox-sized
    // dependency for the app's intentionally small offline-shell policy.
    pwaPlugin(),
    signedOutChunksPlugin(),
  ],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
    },
  },
  // Pre-bundle every @base-ui module the app imports. Vite's dep optimizer
  // runs on demand: the first time a module graph that reaches a not-yet-
  // optimized dependency is requested, Vite discovers it, re-bundles, and
  // full-reloads the page. Most of the app's chunks are lazy routes, so at
  // runtime that first use can land in the middle of a user session — and in
  // the E2E suite (which boots a fresh dev server per run, playwright.config.ts)
  // it would wipe the page mid-interaction and fail the spec. Listing them
  // here moves the optimization to server start, where it belongs.
  optimizeDeps: {
    include: [
      "@base-ui/react/avatar",
      "@base-ui/react/button",
      "@base-ui/react/dialog",
      "@base-ui/react/input",
      "@base-ui/react/menu",
      "@base-ui/react/merge-props",
      "@base-ui/react/popover",
      "@base-ui/react/select",
      "@base-ui/react/tabs",
      "@base-ui/react/use-render",
    ],
  },
  build: {
    sourcemap: false,
    // The two heavy, rarely-changing runtime layers get their own chunks so a
    // cache-busting release of app code doesn't force re-downloads of them, and
    // so neither ends up duplicated across the lazy component chunks. The rest
    // of the graph stays with Vite's default splitter.
    //
    // Rolldown groups resolved module ids rather than accepting Rollup's old
    // object-form `manualChunks`. Unmatched transitives follow the default
    // splitter and remain deduplicated.
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "react-vendor",
              priority: 9,
              test: /node_modules\/(?:react|react-dom)\//,
            },
            {
              name: "router-vendor",
              priority: 9,
              test: /node_modules\/@tanstack\/react-router\//,
            },
            // Every chunk is a request through the Worker, so what the entry
            // needs travels as two files. Libraries stay apart from app code:
            // a release then leaves most of the first load cached.
            { name: "vendor", priority: 6, tags: ["$initial"], test: /node_modules/ },
            { name: "initial", priority: 5, tags: ["$initial"] },
            // Signed-out pages use these two as well (the footer has a menu).
            // In the shell's chunk they would make login load all of it.
            { name: "icons", priority: 4, minShareCount: 2, test: /lucide-react/ },
            { name: "menu", priority: 3, test: /components[\\/]ui[\\/]dropdown-menu\.tsx/ },
            // What the shell has in common with the pages signed-out people
            // read. signed-out-chunks-plugin.ts fails the build if one is missing.
            {
              name: "shared",
              priority: 2,
              test: /src[\\/](?:lib[\\/](?:query-definitions|api-error-message)|atoms[\\/]query-readiness|components[\\/](?:game-cover|user-avatar)|hooks[\\/]use-sign-out|paraglide[\\/]messages[\\/]user_(?:unknown|view_profile))\.[jt]sx?$|jotai-family/,
            },
            { name: "signed-in", priority: 1, test: /components[\\/]signed-in-shell\.tsx/ },
          ],
        },
      },
    },
  },
  server: {
    proxy: {
      "/api/auth": {
        target: apiTarget,
        changeOrigin: true,
      },
      // The REST surface (plan 004). Same-origin in production; in dev the
      // server's cross-origin write check compares the browser's Origin
      // (`http://localhost:5173`) with its local WEB_ORIGIN, so the proxy must
      // pass the request through with that Origin intact.
      "/api/v1": {
        target: apiTarget,
        changeOrigin: true,
      },
      // Stored media. Paths are kept relative (`/media/<key>`), so the browser
      // requests them here with its session cookie; the local Worker
      // authorizes each key for that viewer and streams the bytes from its R2
      // bucket back through this proxy.
      //
      // In production there is no proxy: the web app and the API are one
      // origin, which is what lets a stored `/media/...` path work unchanged
      // in both places.
      "/media": {
        target: apiTarget,
        changeOrigin: true,
      },
      // Browser error reports, sent in dev only with VITE_MONITORING_ENABLED=true.
      "/monitoring": {
        target: apiTarget,
        changeOrigin: true,
      },
      // The private-message event stream (issue #408). SSE through the dev
      // proxy works because http-proxy streams the response body as it
      // arrives; in production this is same-origin, like /api/v1 above.
      "/events": {
        target: apiTarget,
        changeOrigin: true,
      },
    },
  },
});
