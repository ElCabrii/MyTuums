import { accountDeletionRoutes } from "./account/contract.js";
import { gameRoutes } from "./games/contract.js";
import { gamingRoutes } from "./gaming/contract.js";
import { messageRoutes } from "./messages/contract.js";
import { moderationRoutes } from "./moderation/contract.js";
import { nativeRoutes } from "./native/contract.js";
import { notificationRoutes } from "./notifications/contract.js";
import { postRoutes } from "./posts/contract.js";
import { pushRoutes } from "./push/contract.js";
import { searchRoutes } from "./search/contract.js";
import { userRoutes } from "./users/contract.js";
import { videoRoutes } from "./videos/contract.js";

export * from "./account/contract.js";
export * from "./games/contract.js";
export * from "./gaming/contract.js";
export * from "./notifications/contract.js";
export * from "./push/contract.js";
export * from "./search/contract.js";
export * from "./users/contract.js";
export {
  clientTooOldErrorSchema,
  restErrorCodeSchema,
  restErrorBodySchema,
  restErrorSchema,
} from "./schema.js";
export { searchPostItemSchema } from "./posts/contract.js";

/**
 * The REST contract (plan 004 step 1): route definitions and zod schemas
 * only — no server code, no database. The OpenAPI document is generated from
 * it (scripts/generate-openapi.ts). The web app may import only `./schema.ts`:
 * this file would put every route's schemas in its first download.
 *
 * Paths carry the `/api/v1` prefix the Worker mounts them under. Input limits
 * are fixed here; response schemas
 * name every field. Dates are ISO 8601 text — the games surface carries no
 * date columns, only unix-second integers, which stay integers here.
 */

/** Every route the REST surface defines, in mounting order. */
export const restRoutes = [
  ...gameRoutes,
  ...searchRoutes,
  ...notificationRoutes,
  ...pushRoutes,
  ...userRoutes,
  ...postRoutes,
  ...videoRoutes,
  ...messageRoutes,
  ...moderationRoutes,
  ...nativeRoutes,
  ...accountDeletionRoutes,
  ...gamingRoutes,
] as const;
