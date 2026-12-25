import * as z from "zod/mini";
import { APP_ERROR_CODES } from "@my-tuums/api/rest/codes";
import { sanitizeRoutePath } from "@my-tuums/observability";
import { RestApiError, RestUnreachableError } from "@/api/rest-errors";
import { reportClientError } from "@/lib/monitoring";
import { m } from "@/paraglide/messages.js";

const errorBodySchema = z.union([
  z.object({
    error: z.object({
      code: z.enum(APP_ERROR_CODES),
      message: z.string(),
      details: z.optional(z.unknown()),
    }),
  }),
  z.object({
    error: z.object({
      code: z.literal("CLIENT_TOO_OLD"),
      message: z.string(),
      details: z.object({
        platform: z.enum(["ios", "android", "desktop"]),
        minimum: z.string(),
      }),
    }),
  }),
]);

/**
 * The one runtime the generated REST client calls (Orval mutator, plan 004
 * step 6). Same-origin cookies ride every request, and the contract's one
 * error body `{ error: { code, message, details } }` becomes a typed
 * `RestApiError`, so callers and `retryUnlessClientError` can read a status
 * and a code.
 *
 * Resolved against the current origin: the server serves the SPA in
 * production, so `window.location` is the API origin in both dev and prod.
 */

export { RestApiError, RestUnreachableError, type RestErrorCode } from "@/api/rest-errors";

/**
 * Orval's type hook for the error its generated TanStack Query code declares.
 * Every failed call is one `RestApiError`, so the declared per-status bodies
 * ride along unused: callers read `status` and `code` without narrowing a
 * union of body shapes.
 */
export type ErrorType<TDeclaredBody> = RestApiError & { readonly declaredBody?: TDeclaredBody };

/**
 * The generated client's single fetch implementation. Returns the parsed body
 * on success; throws `RestApiError` (never a bare `Error`) on any non-2xx, and
 * `RestUnreachableError` when no answer came.
 */
export let restFetch = async <T>(url: string, options: RequestInit): Promise<T> => {
  const response = await fetch(new URL(url, window.location.origin).toString(), {
    ...options,
    credentials: "include",
    // Never set `content-type`: a FormData body must keep the browser's own
    // multipart boundary, and JSON operations already declare their own.
    headers: { accept: "application/json", ...options.headers },
  }).catch((cause: unknown) => {
    // Anything else is a cancelled request, which callers recognise themselves.
    throw cause instanceof TypeError ? new RestUnreachableError(cause.message, { cause }) : cause;
  });
  const origin = {
    route: sanitizeRoutePath(url),
    requestId: response.headers.get("x-request-id") ?? undefined,
  };
  const body: unknown =
    response.status === 204
      ? null
      : await response.json().catch((cause: unknown) => {
          // A cancelled or cut-off body is not bad JSON, and a failed call is reported as itself.
          if (response.ok && cause instanceof SyntaxError) {
            reportClientError({
              area: "api",
              action: "invalid_json",
              status: response.status,
              ...origin,
            });
          }
          return null;
        });
  if (!response.ok) {
    const parsed = errorBodySchema.safeParse(body);
    throw new RestApiError(
      response.status,
      parsed.success
        ? parsed.data.error
        : // A response without the contract's body (a proxy error, say) is
          // still a server-side failure, never a client one.
          // `statusText` is empty over HTTP/2, so fall back to the generic copy.
          {
            code: "INTERNAL_SERVER_ERROR",
            message: response.statusText || m.common_something_went_wrong(),
          },
      origin,
    );
  }
  // SAFETY: the generated operation's declared 2xx payload type; contract.ts
  // is the source of both the route and that type.
  return body as T;
};

/**
 * Test-only seam: swap this module's live export for a fake. Generated operations keep
 * importing the same name, and ESM live bindings deliver the substitution.
 */
export function installTestRestFetch<TestFetch>(testFetch: TestFetch): void {
  // SAFETY: fakes answer the generated operations' declared payloads by
  // contract; the inferred generic fetch type is wider than the seam needs.
  restFetch = testFetch as typeof restFetch;
}
