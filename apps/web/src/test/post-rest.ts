import { vi, type Mock } from "vitest";
import { z } from "zod";
import { installTestRestFetch } from "@/api/rest-client";

/**
 * The post routes' transport fake (plan 005 area 4): one mock per route, fed
 * by the one request the generated client sent. Tests drive the route they
 * care about and read what the web asked for — path params, query, and the
 * decoded body (JSON, or the multipart form with repeated `attachments`).
 */
export interface PostRestCall {
  params: Record<string, string>;
  query: Record<string, string>;
  body: RequestBody;
  signal: AbortSignal | undefined;
}
/** A JSON body's scalars, or a multipart form's text parts and repeated `attachments` files. */
interface RequestBody {
  [field: string]: string | number | File[];
}
type PostRoute = Mock<(call: PostRestCall) => Promise<object>>;
const route = (): PostRoute => vi.fn<(call: PostRestCall) => Promise<object>>();

const jsonBody = z.record(z.string(), z.union([z.string(), z.number()]));

export const postRest = {
  feed: route(),
  rankedRead: route(),
  snapshot: route(),
  userPosts: route(),
  replies: route(),
  continuation: route(),
  bookmarks: route(),
  thread: route(),
  create: route(),
  edit: route(),
  delete: route(),
  like: route(),
  unlike: route(),
  repost: route(),
  unrepost: route(),
  bookmark: route(),
  unbookmark: route(),
  linkCard: route(),
  resolveLinkCard: route(),
};

/** Every list read, whichever route served it — for "nothing was fetched" assertions. */
export const postListReads = [
  postRest.feed,
  postRest.rankedRead,
  postRest.snapshot,
  postRest.userPosts,
  postRest.replies,
  postRest.continuation,
  postRest.bookmarks,
];

function decodeBody(body: RequestInit["body"]): RequestBody {
  if (!body) return {};
  if (!(body instanceof FormData)) {
    // SAFETY: the generated operations send JSON as a string and files as FormData.
    return jsonBody.parse(JSON.parse(body as string));
  }
  const form: RequestBody = {};
  const attachments: File[] = [];
  for (const [key, value] of body.entries()) {
    if (!(value instanceof File)) form[key] = value;
    else if (key === "attachments") attachments.push(value);
  }
  if (attachments.length > 0) form["attachments"] = attachments;
  return form;
}

/** The put/delete pair of one reaction route. */
function reactionPair(kind: string | undefined): [PostRoute, PostRoute] | undefined {
  if (kind === "likes") return [postRest.like, postRest.unlike];
  if (kind === "reposts") return [postRest.repost, postRest.unrepost];
  if (kind === "bookmarks") return [postRest.bookmark, postRest.unbookmark];
  return undefined;
}

/** The route and path params one request addresses, or undefined for a non-post URL. */
function resolve(
  pathname: string,
  method: string,
): [PostRoute, Record<string, string>] | undefined {
  let m = /^\/api\/v1\/feeds\/([^/]+)\/snapshots$/.exec(pathname);
  if (m) return [method === "POST" ? postRest.snapshot : postRest.rankedRead, { feed: m[1] ?? "" }];
  m = /^\/api\/v1\/feeds\/([^/]+)$/.exec(pathname);
  if (m) return [postRest.feed, { feed: m[1] ?? "" }];
  m = /^\/api\/v1\/users\/([^/]+)\/posts$/.exec(pathname);
  if (m) return [postRest.userPosts, { userId: m[1] ?? "" }];
  if (pathname === "/api/v1/me/bookmarks") return [postRest.bookmarks, {}];
  if (pathname === "/api/v1/link-cards") {
    return [method === "POST" ? postRest.resolveLinkCard : postRest.linkCard, {}];
  }
  if (pathname === "/api/v1/posts") return [postRest.create, {}];
  m = /^\/api\/v1\/posts\/([^/]+)\/replies(\/continuation)?$/.exec(pathname);
  if (m) return [m[2] ? postRest.continuation : postRest.replies, { postId: m[1] ?? "" }];
  m = /^\/api\/v1\/posts\/([^/]+)\/(likes|reposts|bookmarks)$/.exec(pathname);
  const pair = reactionPair(m?.[2]);
  if (m && pair) return [method === "PUT" ? pair[0] : pair[1], { postId: m[1] ?? "" }];
  m = /^\/api\/v1\/posts\/([^/]+)$/.exec(pathname);
  if (m) {
    const handler =
      method === "PATCH" ? postRest.edit : method === "DELETE" ? postRest.delete : postRest.thread;
    return [handler, { postId: m[1] ?? "" }];
  }
  return undefined;
}

/**
 * Routes the post operations to {@link postRest}. Other REST requests go to
 * `others` (a test that also reads profiles or notifications passes its own
 * fake); an unmatched request fails the test loudly.
 */
export function installPostRest(
  others: (url: string, init: RequestInit) => Promise<object> = (url, init) =>
    Promise.reject(new Error(`Unexpected request ${init.method ?? "GET"} ${url}`)),
): void {
  installTestRestFetch((url: string, init: RequestInit = {}) => {
    const { pathname, searchParams } = new URL(url, "http://test.local");
    const found = resolve(pathname, init.method ?? "GET");
    if (!found) return others(url, init);
    return found[0]({
      params: found[1],
      query: Object.fromEntries(searchParams),
      body: decodeBody(init.body),
      signal: init.signal ?? undefined,
    });
  });
}

export function resetPostRest(): void {
  for (const handler of Object.values(postRest)) handler.mockReset();
}
