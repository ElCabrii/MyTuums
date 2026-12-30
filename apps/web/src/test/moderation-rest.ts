import { vi } from "vitest";
import { installTestRestFetch } from "@/api/rest-client";

/**
 * A fake for the moderation and appeals REST surface (plan 005 area 7): one
 * `vi.fn` per route, called with what reached the wire — the pathname, the
 * query and the parsed JSON body. Tests stub a route's answer with
 * `moderationApi.removePost.mockResolvedValue(...)` and assert on the request
 * with `expect.objectContaining({ path, body })`.
 *
 * Answers are wire payloads (dates as ISO text, or `Date`s a test already
 * holds — the hydrators accept both), because the production `queryFn`s and
 * mutation functions run unchanged over this fake.
 */
export type WirePayload = object;

export interface FakeRequest {
  path: string;
  query: Record<string, string>;
  body: WirePayload | undefined;
}

type Handler = ReturnType<typeof vi.fn<(request: FakeRequest) => Promise<WirePayload>>>;

const handler = (): Handler => vi.fn<(request: FakeRequest) => Promise<WirePayload>>();

export const moderationApi = {
  report: handler(),
  listBlocked: handler(),
  blockUser: handler(),
  unblockUser: handler(),
  checkAppeal: handler(),
  openAppeal: handler(),
  previewAppeal: handler(),
  reviewAppeal: handler(),
  queue: handler(),
  case: handler(),
  caseReports: handler(),
  resolve: handler(),
  removePost: handler(),
  restorePost: handler(),
  suspendUser: handler(),
  banUser: handler(),
  unbanUser: handler(),
  setRole: handler(),
  team: handler(),
  searchUsers: handler(),
  auditLog: handler(),
};

const routes: { method: string; pattern: RegExp; handler: Handler }[] = [
  { method: "POST", pattern: /^\/api\/v1\/reports$/, handler: moderationApi.report },
  { method: "GET", pattern: /^\/api\/v1\/me\/blocks$/, handler: moderationApi.listBlocked },
  { method: "PUT", pattern: /^\/api\/v1\/me\/blocks\/[^/]+$/, handler: moderationApi.blockUser },
  {
    method: "DELETE",
    pattern: /^\/api\/v1\/me\/blocks\/[^/]+$/,
    handler: moderationApi.unblockUser,
  },
  { method: "POST", pattern: /^\/api\/v1\/appeals$/, handler: moderationApi.openAppeal },
  { method: "POST", pattern: /^\/api\/v1\/appeals\/checks$/, handler: moderationApi.checkAppeal },
  {
    method: "GET",
    pattern: /^\/api\/v1\/appeals\/previews$/,
    handler: moderationApi.previewAppeal,
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/appeals\/[^/]+\/reviews$/,
    handler: moderationApi.reviewAppeal,
  },
  { method: "GET", pattern: /^\/api\/v1\/moderation\/cases$/, handler: moderationApi.queue },
  {
    method: "GET",
    pattern: /^\/api\/v1\/moderation\/cases\/[^/]+\/[^/]+$/,
    handler: moderationApi.case,
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/moderation\/cases\/[^/]+\/[^/]+\/reports$/,
    handler: moderationApi.caseReports,
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/moderation\/cases\/[^/]+\/[^/]+\/resolutions$/,
    handler: moderationApi.resolve,
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/moderation\/posts\/[^/]+\/removals$/,
    handler: moderationApi.removePost,
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/moderation\/posts\/[^/]+\/restorations$/,
    handler: moderationApi.restorePost,
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/moderation\/users\/[^/]+\/suspensions$/,
    handler: moderationApi.suspendUser,
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/moderation\/users\/[^/]+\/bans$/,
    handler: moderationApi.banUser,
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/moderation\/users\/[^/]+\/unbans$/,
    handler: moderationApi.unbanUser,
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/moderation\/users\/[^/]+\/role-changes$/,
    handler: moderationApi.setRole,
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/moderation\/team-members$/,
    handler: moderationApi.team,
  },
  { method: "GET", pattern: /^\/api\/v1\/moderation\/users$/, handler: moderationApi.searchUsers },
  { method: "GET", pattern: /^\/api\/v1\/moderation\/actions$/, handler: moderationApi.auditLog },
];

/**
 * Routes every moderation URL to its `moderationApi` handler. Anything else
 * goes to `otherwise` (a test's own REST surface, say profiles) or fails
 * loudly, so an unexpected call never silently succeeds.
 */
export function installModerationRest(
  otherwise?: (url: string, init: RequestInit) => Promise<WirePayload>,
) {
  installTestRestFetch(async (url: string, init: RequestInit = {}) => {
    const parsed = new URL(url, "http://localhost");
    const method = (init.method ?? "GET").toUpperCase();
    const route = routes.find((r) => r.method === method && r.pattern.test(parsed.pathname));
    if (!route) {
      if (otherwise) return otherwise(url, init);
      throw new Error(`Unexpected REST call: ${method} ${parsed.pathname}`);
    }
    // SAFETY: every moderation write sends `JSON.stringify`'d object text.
    const body = init.body ? (JSON.parse(init.body as string) as WirePayload) : undefined;
    return route.handler({
      path: parsed.pathname,
      query: Object.fromEntries(parsed.searchParams),
      body,
    });
  });
}
