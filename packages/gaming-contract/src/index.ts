/**
 * The contract between MyTuums, gaming-api and stats-web. MyTuums vendors this
 * directory byte for byte; changes are additive, and `pnpm contract:hash` records them.
 */
export const CONTRACT_VERSION = "1.8.0";

export * from "./cs2.js";
export * from "./dota2.js";
export * from "./dto.js";
export * from "./gaming-internal.js";
export * from "./publication.js";
export * from "./rpc.js";
export * from "./stats-public.js";
export * from "./url.js";
