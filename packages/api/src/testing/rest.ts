/**
 * Call the REST app the way a Worker request does, over the real `_test`
 * database and the real Better Auth instance. For suites whose reads and
 * writes go through `/api/v1` and that need the HTTP answer (status
 * and error code), not just the service function.
 */
import { createNativeSession, slideNativeSession } from "@my-tuums/auth";
import { user } from "@my-tuums/db/schema";
import { eq } from "drizzle-orm";
import { appealToken, auth, db, matchCardToken, steamGameCardToken, webOrigin } from "./runtime.js";
import { testEmailSender, testMessageNotifier, testStorage, type TestUser } from "./harness.js";
import { createLinkFetchTransport } from "../link-card-node.js";
import { createRateLimiter } from "./rate-limiter.js";
import { createRestApp } from "../rest/server.js";
import type { ApiServices, Context } from "../context.js";
import type { RestBindings } from "../rest/middleware.js";

/** A UUID, as in the Worker: the Gaming contract refuses anything else. */
export const REST_TEST_REQUEST_ID = "00000000-0000-4000-8000-000000000001";

const app = createRestApp();
const linkTransport = createLinkFetchTransport();
const getSession = (headers: Headers): Promise<Context["session"]> =>
  auth.api.getSession({ headers }).then((found) => slideNativeSession(auth, found));

export function restRequest(
  path: string,
  init: RequestInit = {},
  testUser?: TestUser,
  services: Partial<ApiServices> = {},
  /** A seam for the one binding a test must interpose on, e.g. to race the exchange. */
  createNativeSessionOverride?: RestBindings["createNativeSession"],
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (testUser) headers.set("cookie", `better-auth.session_token=${testUser.sessionCookie}`);
  const request = new Request(`https://mytuums.test${path}`, { ...init, headers });
  return Promise.resolve(
    app.fetch(request, {
      services: {
        db,
        webOrigin,
        appealToken,
        matchCardToken,
        steamGameCardToken,
        // A fresh limiter per request: these suites assert behavior, not budgets.
        rateLimiter: createRateLimiter(),
        storage: testStorage,
        videoUploads: null,
        videoJobs: null,
        linkTransport,
        emailSender: testEmailSender,
        messageNotifier: testMessageNotifier,
        writesBlocked: false,
        ...services,
      },
      getSession,
      createNativeSession:
        createNativeSessionOverride ?? ((input) => createNativeSession(auth, input)),
      observe: () => {
        /* Unexpected 500s surface as status codes in these suites. */
      },
      requestId: REST_TEST_REQUEST_ID,
    }),
  );
}

type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };

/**
 * Fills an account's public profile and answers what the wire must show of it:
 * the user card, and the card with the profile fields. No field is null, and only
 * the two handles are equal (a trigger keeps them so): a dropped or mixed-up field differs.
 */
export async function fillProfile({ id, session }: TestUser) {
  const { name, username, createdAt } = session.user;
  const shown = {
    image: `/media/avatars/${id}.png`,
    bio: `Bio of ${id}`,
    bannerImage: `/media/banners/${id}.png`,
  };
  await db.update(user).set(shown).where(eq(user.id, id));
  const { image, bio, bannerImage } = shown;
  const handle = username ?? null;
  const card = { id, name, username: handle, displayUsername: handle, image };
  return {
    card,
    profile: { ...card, bio, bannerImage, createdAt: createdAt.toISOString(), isPrivate: false },
  };
}

/** A JSON body for `restRequest`. */
export function jsonRequest(method: string, body: Json): RequestInit {
  return { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

/** A multipart body for `restRequest`; an array value becomes repeated parts. */
export function formRequest(
  fields: Record<string, string | File | readonly File[]>,
  method = "POST",
): RequestInit {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    for (const part of Array.isArray(value) ? value : [value]) data.append(key, part);
  }
  return { method, body: data };
}
