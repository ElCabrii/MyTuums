import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import { paraglideVitePlugin } from "@inlang/paraglide-js";
import { preloadInjectionPlugin } from "./build-inject-plugin.ts";
import { pwaPlugin } from "./pwa-plugin.ts";
import { crawlerDocuments } from "./crawler-documents-plugin.ts";
import { loadBuiltChangelog } from "./src/build/changelog.ts";
import path from "node:path";
import pkg from "./package.json" with { type: "json" };

// Where /rpc and /api/auth are proxied in dev. Overridable so the E2E suite
// can point the web app at its own server on a different port and run beside
// a live `pnpm dev` instead of fighting it for 3001.
const rpcTarget = process.env.RPC_TARGET ?? "http://localhost:3001";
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
    // Hosted entrypoints require the Google, Discord and Twitch credential
    // pairs; Sign in with Apple is optional, so a build that has its four
    // secrets on the Worker adds `apple` through VITE_SOCIAL_PROVIDERS (the
    // deployment command pins the exact list). One Tap still requires its
    // matching public client ID.
    "import.meta.env.VITE_SOCIAL_PROVIDERS": JSON.stringify(
      localDevelopment ? "" : (process.env.VITE_SOCIAL_PROVIDERS ?? "google,discord,twitch"),
    ),
    // The footer's "v0.4.2" and the header's alpha/beta tag come from
    // package.json's `version` field, inlined here rather than read at
    // runtime — no env file or API round-trip to drift from the release
    // the bundle was built from. Declared for TS in src/vite-env.d.ts;
    // vitest.config.ts carries a stand-in define of its own because it
    // deliberately does not load this file.
    __APP_VERSION__: JSON.stringify(pkg.version),
    // Release notes are repository-owned Markdown, compiled here so the
    // browser ships neither a parser nor notes from any other version.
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
    }),
    // Shared font preload and non-blocking stylesheet, applied after Vite emits HTML.
    preloadInjectionPlugin(),
    // Emits a versioned, hashed-asset precache without adding a Workbox-sized
    // dependency for the app's intentionally small offline-shell policy.
    pwaPlugin(),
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
    // Source maps for the production bundle. This is a public repo, so the
    // original TS is on GitHub anyway; the maps only ever download when
    // DevTools is open, and the server already serves assets/ with immutable
    // caching. They cost image size (~2-3x the JS) and nothing on the runtime
    // path — what they buy is a stack trace that points at source instead of
    // one 578 KB minified line. `hidden` would not do: Lighthouse (and
    // DevTools) find maps through the sourceMappingURL comment, which `hidden`
    // deliberately omits.
    //
    // Note: Lighthouse's valid-source-maps audit still flags the main chunk —
    // its gatherer fetches the map with a 1.5 s budget, and a ~3 MB map
    // exceeds it even on localhost (verified over CDP; the audit is
    // weight-0, so no score impact). The maps themselves work: DevTools
    // fetches them on demand with no such budget.
    sourcemap: true,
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
              test: /node_modules\/(?:react|react-dom)\//,
            },
            {
              name: "router-vendor",
              test: /node_modules\/@tanstack\/react-router\//,
            },
          ],
        },
      },
    },
  },
  server: {
    proxy: {
      "/rpc": {
        target: rpcTarget,
        changeOrigin: true,
      },
      "/api/auth": {
        target: rpcTarget,
        changeOrigin: true,
      },
      // The app-client surface (bearer-only OpenAPI encoding of the same router),
      // so Android, iOS and desktop builds can reach a local Worker through this
      // development origin.
      "/api/v1": {
        target: rpcTarget,
        changeOrigin: true,
      },
      // App sign-in's confirmation form and the callback fallback (both
      // answered by the Worker with a 303), so the authorize page works
      // through this development origin too.
      "/api/app-auth": {
        target: rpcTarget,
        changeOrigin: true,
      },
      "/app/callback": {
        target: rpcTarget,
        changeOrigin: true,
      },
      // Uploaded avatars and banners. The server answers these with a 302 to a
      // presigned bucket URL, so the proxy must NOT follow the redirect —
      // `autoRedirect` is off by default, and the browser has to be the one
      // that follows it or the bytes would be pulled through this dev server.
      //
      // In production there is no proxy: the web app and the API are one
      // origin, which is the same assumption `src/lib/orpc.ts` already makes
      // by resolving `/rpc` against `window.location.origin`. That is what
      // lets a stored `/media/...` path work unchanged in both places.
      "/media": {
        target: rpcTarget,
        changeOrigin: true,
      },
      // The private-message event stream (issue #408). SSE through the dev
      // proxy works because http-proxy streams the response body as it
      // arrives; in production this is same-origin, like /rpc above.
      "/events": {
        target: rpcTarget,
        changeOrigin: true,
      },
    },
  },
});
