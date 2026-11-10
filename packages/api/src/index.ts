/**
 * The package root: the router and its type, which the web client imports
 * type-only. The browser-safe subpaths (`constants`, `dimensions`) are
 * exported separately in package.json on purpose — see ./constants.ts for why
 * the root must never be imported from the web app.
 */
export { appRouter, type AppRouter } from "./router.js";
