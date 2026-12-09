import { ORPCError } from "@orpc/server";
import { CORSPlugin, SimpleCsrfProtectionHandlerPlugin } from "@orpc/server/plugins";
import { RPCHandler } from "@orpc/server/fetch";
import {
  appRouter,
  failureDetails,
  type ApiFailureEvent,
  type ApiServices,
  type Context,
} from "@my-tuums/api/cloudflare-app";

export type { ApiFailureEvent } from "@my-tuums/api/cloudflare-app";

/**
 * The oRPC layer's answer to an `AppError` needs no mapping: `AppError`
 * extends `ORPCError` with the same code and options, so the wire envelope
 * (`{ json: error.toJSON(), meta: [] }`) is byte-identical to before the
 * class existed — the unchanged integration suite proves it.
 */

/** Bind the real RPC router once per isolate, after HTTP admission has bounded its request. `session` is the request's one shared lookup. */
export function createWorkerApiPg(
  session: (headers: Headers) => Promise<Context["session"]>,
  services: ApiServices,
  observe: (event: ApiFailureEvent) => void,
) {
  const handler = new RPCHandler(appRouter, {
    clientInterceptors: [
      async (requestOptions) => {
        try {
          return await requestOptions.next();
        } catch (cause) {
          if (
            !(cause instanceof ORPCError && cause.status < 500) &&
            !requestOptions.signal?.aborted
          ) {
            try {
              const details = failureDetails(cause);
              const event: ApiFailureEvent = {
                event: "api_failed",
                requestId: requestOptions.context.requestId,
                procedure: requestOptions.path.join("."),
                error: details.error,
              };
              if (details.code) event.code = details.code;
              observe(event);
            } catch {
              /* Logging cannot replace the response. */
            }
          }
          throw cause;
        }
      },
    ],
    plugins: [
      new CORSPlugin({
        origin: [services.webOrigin],
        credentials: true,
        allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
        allowHeaders: ["Content-Type", "Authorization", "X-Requested-With", "X-CSRF-Token"],
      }),
      new SimpleCsrfProtectionHandlerPlugin(),
    ],
  });
  return async (request: Request, requestId: string): Promise<Response | null> => {
    const { headers } = request;
    const context: Context = { ...services, session: await session(headers), requestId, headers };
    const result = await handler.handle(request, { prefix: "/rpc", context });
    return result.response ?? null;
  };
}
