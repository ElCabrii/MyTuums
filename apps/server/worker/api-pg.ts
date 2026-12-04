import { ORPCError } from "@orpc/server";
import { CORSPlugin, SimpleCsrfProtectionHandlerPlugin } from "@orpc/server/plugins";
import { RPCHandler } from "@orpc/server/fetch";
import { appRouter, type ApiServices, type Context } from "@my-tuums/api/cloudflare-app-pg";
import { failureDetails, type ApiFailureEvent } from "./api.js";

/** The Postgres twin of `createWorkerApi`. `session` is the request's one shared lookup. */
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
