import type { clientTooOldErrorSchema, restErrorSchema } from "@my-tuums/api/rest/schema";
import type { z } from "zod";

/** The contract's error body, parsed once at the boundary. */
export type RestErrorBody =
  z.infer<typeof restErrorSchema>["error"] | z.infer<typeof clientTooOldErrorSchema>["error"];

/** One code from the contract's fixed list. */
export type RestErrorCode = RestErrorBody["code"];

/** Where a failure came from, for telemetry only: a route template and the server's own ID. */
interface RestErrorOrigin {
  route?: string | undefined;
  requestId?: string | undefined;
}

/** A failed REST call: the HTTP status plus the API's own error body. */
export class RestApiError extends Error {
  status: number;
  code: RestErrorCode;
  details: RestErrorBody["details"];
  route: string | undefined;
  requestId: string | undefined;

  constructor(status: number, body: RestErrorBody, origin: RestErrorOrigin = {}) {
    super(body.message);
    this.name = "RestApiError";
    this.status = status;
    this.code = body.code;
    this.details = body.details;
    this.route = origin.route;
    this.requestId = origin.requestId;
  }
}

/** `fetch` got no answer at all: offline, DNS, a dropped connection. */
export class RestUnreachableError extends Error {}
