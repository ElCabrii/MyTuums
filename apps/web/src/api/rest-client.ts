import { clientTooOldErrorSchema, restErrorSchema } from "@my-tuums/api/rest/schema";
import type { z } from "zod";
import { m } from "@/paraglide/messages.js";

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

/** The contract's error body, parsed once at the boundary. */
type RestErrorBody =
  z.infer<typeof restErrorSchema>["error"] | z.infer<typeof clientTooOldErrorSchema>["error"];

/** One code from the contract's fixed list. */
export type RestErrorCode = RestErrorBody["code"];

/** A failed REST call: the HTTP status plus the API's own error body. */
export class RestApiError extends Error {
  status: number;
  code: RestErrorCode;
  details: RestErrorBody["details"];

  constructor(status: number, body: RestErrorBody) {
    super(body.message);
    this.name = "RestApiError";
    this.status = status;
    this.code = body.code;
    this.details = body.details;
  }
}

/** `fetch` got no answer at all: offline, DNS, a dropped connection. */
export class RestUnreachableError extends Error {}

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
  const body: unknown = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) {
    const parsed = restErrorSchema.or(clientTooOldErrorSchema).safeParse(body);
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
