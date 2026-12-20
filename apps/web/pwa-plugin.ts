import en from "./messages/en.json" with { type: "json" };
import fr from "./messages/fr.json" with { type: "json" };
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Plugin } from "vite";

const STATIC_SHELL_RESOURCES = [
  "/",
  "/apple-touch-icon.png",
  "/manifest.webmanifest",
  "/mytuums.svg",
  "/mytuums-192.png",
  "/mytuums-512.png",
];

/**
 * Emits a dependency-free service worker whose PRECACHE inventory is the
 * offline shell — and only the shell. Reading `index.html`'s final markup
 * here (after the preload-injection plugin has run) is what identifies the
 * entry chunk, its modulepreload graph and the stylesheet/font the first
 * paint needs, without a second manifest or a Workbox dependency.
 *
 * The 0.4.0 change: the precache used to include EVERY generated asset —
 * 107 URLs and ~1.5 MB, 93 of them JavaScript — which quietly undid the
 * router's route splitting at install time: a first visit downloaded every
 * route's chunk before it could show anything. Route chunks are now fetched
 * on demand and remembered in a runtime cache (`/assets/*` below), so offline
 * coverage still grows with use without ever taxing the first load.
 */
export function pwaPlugin(): Plugin {
  return {
    name: "mytuums-pwa",
    apply: "build",
    enforce: "post",
    generateBundle(_options, bundle) {
      const html = bundle["index.html"];
      if (html?.type !== "asset") return;

      const shellResources = [
        ...new Set([...STATIC_SHELL_RESOURCES, ...hashedRefsOf(String(html.source))]),
      ].sort();
      const fingerprint = createHash("sha256").update(shellResources.join("\n"));
      for (const resource of STATIC_SHELL_RESOURCES) {
        if (resource === "/") continue;
        fingerprint.update(readFileSync(new URL(`./public${resource}`, import.meta.url)));
      }
      fingerprint.update(html.source);
      const version = fingerprint.digest("hex").slice(0, 12);

      this.emitFile({
        type: "asset",
        fileName: "service-worker.js",
        source: serviceWorkerSource(
          `mytuums-shell-${version}`,
          `mytuums-runtime-${version}`,
          shellResources,
        ),
      });
    },
  };
}

/**
 * The `/assets/…` references the built `index.html` itself carries: the entry
 * script, every `modulepreload`, the stylesheet, and font preloads. Those
 * are exactly the subresources the offline shell needs to boot.
 */
function hashedRefsOf(html: string): string[] {
  const refs: string[] = [];
  const patterns = [
    /<script[^>]+src="(\/assets\/[^"]+)"/g,
    /<link[^>]+rel="modulepreload"[^>]+href="(\/assets\/[^"]+)"/g,
    /<link[^>]+href="(\/assets\/[^"]+)"[^>]+rel="modulepreload"/g,
    /<link[^>]+rel="stylesheet"[^>]+href="(\/assets\/[^"]+)"/g,
    /<link[^>]+href="(\/assets\/[^"]+)"[^>]+rel="stylesheet"/g,
    /<link[^>]+rel="preload"[^>]+as="font"[^>]+href="(\/assets\/[^"]+)"/g,
    /<link[^>]+href="(\/assets\/[^"]+)"[^>]+as="font"[^>]+rel="preload"/g,
  ];
  for (const pattern of patterns) {
    for (const match of html.matchAll(pattern)) refs.push(match[1]);
  }
  return refs;
}

/**
 * The worker source, as a string because it ships as its own top-level script
 * rather than through Vite's module graph. Two constraints are easy to break
 * here and invisible until production:
 *
 * - **The worker only answers for paths it precached, plus `/assets/*` at
 *   runtime.** Every other same-origin GET is left to the browser, `/media`
 *   above all. The application Worker authorizes each `/media/<key>` request
 *   for the requesting viewer and answers `private, no-store`: stored objects
 *   stream from R2 (`apps/server/worker/media.ts`), and video manifests,
 *   covers and previews 302 to a Stream URL signed for one hour. This
 *   worker's caches belong to the origin, not the account — they survive
 *   sign-out, ignore `no-store` and never see a block, deletion or moderation
 *   purge — so a cached copy would serve one account's media to the next and
 *   outlive both the server's refusal and the Stream token. Uncached,
 *   intercepting gains nothing, and a `fetch()` issued *from* a worker is
 *   checked against `connect-src`, not the `img-src` or `media-src` that
 *   governs the browser following the Stream redirect itself
 *   (`apps/server/src/worker-response-headers.ts`).
 * - **The shell clone is taken synchronously.** `caches.open()` is disk-backed
 *   and settles well after the navigation response is handed back, by which
 *   point the browser has consumed its body and `clone()` throws. Cloning
 *   before returning costs nothing and is the only ordering that works.
 *
 * One accepted wrinkle (0.4.0): the server injects per-route crawler heads
 * into `index.html` (`apps/server/src/public-heads.ts`), and this worker
 * caches successful HTML navigations under the single key `/` as the offline
 * shell — so the document served offline may carry another route's title.
 * Offline is best-effort; the SPA replaces the head the moment it boots.
 */
export function serviceWorkerSource(
  cacheName: string,
  runtimeCacheName: string,
  resources: string[],
): string {
  return `const CACHE_NAME = ${JSON.stringify(cacheName)};
const RUNTIME_CACHE_NAME = ${JSON.stringify(runtimeCacheName)};
const APP_SHELL = ${JSON.stringify(resources)};
const SHELL_PATHS = new Set(APP_SHELL);

self.addEventListener("push", (event) => {
  event.waitUntil(self.registration.showNotification("MyTuums", {
    body: self.navigator.language.startsWith("fr") ? ${JSON.stringify(fr.push_notification_body)} : ${JSON.stringify(en.push_notification_body)},
    icon: "/mytuums-192.png",
    badge: "/mytuums-monochrome-192.png",
    tag: "mytuums-inbox",
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const sameOrigin = (client) => new URL(client.url).origin === self.location.origin;
    const windows = (await self.clients.matchAll({ type: "window", includeUncontrolled: true })).filter(sameOrigin);
    const inbox = windows.find((client) => new URL(client.url).pathname === "/notifications");
    if (inbox) return inbox.focus();
    // navigate() rejects for a window this worker does not control, and a worker cannot read client.controller:
    // matchAll without includeUncontrolled lists only the controlled ones.
    const controlled = new Set((await self.clients.matchAll({ type: "window" })).map((client) => client.id));
    const target = windows.find((client) => controlled.has(client.id));
    const moved = target && (await target.navigate("/notifications").catch(() => null));
    if (moved) return moved.focus();
    return self.clients.openWindow("/notifications");
  })());
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "ACTIVATE_BROWSER_PUSH") event.waitUntil(self.skipWaiting());
});

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(
          names
            .filter(
              (name) =>
                (name.startsWith("mytuums-shell-") || name.startsWith("mytuums-runtime-")) &&
                name !== CACHE_NAME &&
                name !== RUNTIME_CACHE_NAME,
            )
            .map((name) => caches.delete(name)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
          if (response.ok && new URL(response.url).origin === self.location.origin && contentType === "text/html") {
            const shell = response.clone();
            event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.put("/", shell)));
          }
          return response;
        })
        .catch(() => caches.match("/").then((response) => response ?? Response.error())),
    );
    return;
  }

  if (SHELL_PATHS.has(url.pathname)) {
    event.respondWith(caches.match(request).then((response) => response ?? fetch(request)));
    return;
  }

  // Route chunks and every other hashed asset: fetched on demand, remembered
  // here. Cache-first is safe because the names are content-hashed — a build
  // mints new names, and activate above has already dropped the old caches.
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(
      caches.open(RUNTIME_CACHE_NAME).then((cache) =>
        cache.match(request).then((hit) => {
          if (hit) return hit;
          return fetch(request).then((response) => {
            if (response.ok) event.waitUntil(cache.put(request, response.clone()));
            return response;
          });
        }),
      ),
    );
  }
});
`;
}
