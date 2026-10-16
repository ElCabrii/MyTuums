/**
 * Which web URLs open in the native apps (Android App Links, iOS universal
 * links), as one table: the Worker builds `apple-app-site-association` from it,
 * `client-constants.json` ships it so the Android manifest and the apps' routers
 * are generated from the same data, and the contract doc explains it.
 *
 * Browser-safe and dependency-free. The table is an allowlist: a path that is
 * not listed stays in the browser, so a new web page is never captured by an
 * app that cannot show it. Sign-in, account recovery, email-link targets,
 * appeals, moderation, legal pages and the authorize page are deliberately
 * absent (`APP_LINK_EXCLUDED` names them for app builds that use broad
 * patterns).
 */
import { appCallbackPath } from "./app-clients.js";

/** The app screen a captured URL opens. */
export type AppLinkScreen =
  | "home"
  | "profile"
  | "post"
  | "games"
  | "game"
  | "messages"
  | "conversation"
  | "messageRequests"
  | "newMessage"
  | "notifications"
  | "discover"
  | "search"
  | "bookmarks"
  | "settings"
  | "signInCallback";

export interface AppLink {
  /** A path, matched exactly, or a prefix when `match` is `prefix`. */
  path: string;
  match: "exact" | "prefix";
  screen: AppLinkScreen;
  /** Restricts the link to one platform's app (sign-in callbacks). */
  platform?: "android" | "ios";
}

export const APP_LINKS: readonly AppLink[] = [
  {
    path: appCallbackPath("android"),
    match: "exact",
    screen: "signInCallback",
    platform: "android",
  },
  { path: appCallbackPath("ios"), match: "exact", screen: "signInCallback", platform: "ios" },
  { path: "/", match: "exact", screen: "home" },
  // `/@name` and `/@name/...`; the handle follows the `@`.
  { path: "/@", match: "prefix", screen: "profile" },
  { path: "/post/", match: "prefix", screen: "post" },
  { path: "/games", match: "exact", screen: "games" },
  { path: "/games/", match: "prefix", screen: "game" },
  { path: "/messages", match: "exact", screen: "messages" },
  { path: "/messages/requests", match: "exact", screen: "messageRequests" },
  { path: "/messages/new/", match: "prefix", screen: "newMessage" },
  { path: "/messages/", match: "prefix", screen: "conversation" },
  { path: "/notifications", match: "exact", screen: "notifications" },
  { path: "/discover", match: "exact", screen: "discover" },
  { path: "/search", match: "exact", screen: "search" },
  { path: "/bookmarks", match: "exact", screen: "bookmarks" },
  { path: "/settings/", match: "prefix", screen: "settings" },
];

/** Paths an app must leave to the browser even under a broad pattern. */
export const APP_LINK_EXCLUDED: readonly string[] = [
  "/login",
  "/register",
  "/verify-email",
  "/two-factor",
  "/forgot-password",
  "/reset-password",
  "/welcome",
  "/authorize",
  "/authorize/complete",
  "/delete-account",
  "/appeal",
  "/banned",
  "/moderation",
  "/privacy",
  "/terms",
  "/mentions-legales",
  "/api/",
  "/rpc/",
  "/media/",
  "/events/",
];
