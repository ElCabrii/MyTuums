/**
 * Which procedures the app-client surface (`/api/v1`) mounts.
 *
 * The client surface is a second encoding of the one router, not a second API:
 * every procedure keeps the gates, budgets and visibility rules it has on
 * `/rpc`. The only procedures left out are those whose security argument is
 * tied to the web transport:
 *
 * - `moderation.appealOpen` is the signed-out appeal intake behind an emailed
 *   link. Its 16 KiB body ceiling and declared-length rule are enforced on the
 *   `/rpc` path only, and appeals open in the browser, never in an app.
 * - `appAuth.authorization` validates a request for the web's own authorize
 *   page; an app never calls it.
 *
 * Both the OpenAPI handler and the contract generator read this predicate, so
 * the published document and the mounted surface cannot disagree.
 */
const WEB_ONLY_PROCEDURES = new Set(["moderation.appealOpen", "appAuth.authorization"]);

export function isClientSurfaceProcedure(path: readonly string[]): boolean {
  return !WEB_ONLY_PROCEDURES.has(path.join("."));
}
