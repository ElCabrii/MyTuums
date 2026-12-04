import { ORPCError } from "@orpc/server";
import { CORSPlugin, SimpleCsrfProtectionHandlerPlugin } from "@orpc/server/plugins";
import { RPCHandler } from "@orpc/server/fetch";
import type { PgAuth } from "@my-tuums/auth/pg";
import { appRouter, createContext, type ApiServices } from "@my-tuums/api/cloudflare-app-pg";
import { failureDetails, type ApiFailureEvent } from "./api.js";

/**
 * The Postgres RPC handler, built once per isolate. Every request supplies its
 * own services and the session the page gate already read; nothing database
 * shaped lives in module scope.
 */
export function createWorkerRpc(options: {
  webOrigin: string;
  observe: (event: ApiFailureEvent) => void;
}) {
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
              options.observe(event);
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
        origin: [options.webOrigin],
        credentials: true,
        allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
        allowHeaders: ["Content-Type", "Authorization", "X-Requested-With", "X-CSRF-Token"],
      }),
      new SimpleCsrfProtectionHandlerPlugin(),
    ],
  });
  return async (
    request: Request,
    input: {
      auth: Pick<PgAuth, "api">;
      services: ApiServices;
      sessionSource: Promise<Awaited<ReturnType<PgAuth["api"]["getSession"]>>>;
      requestId: string;
    },
  ): Promise<Response | null> => {
    const context = await createContext({
      ...input.services,
      auth: input.auth,
      headers: request.headers,
      requestId: input.requestId,
      sessionSource: input.sessionSource,
    });
    const result = await handler.handle(request, { prefix: "/rpc", context });
    return result.response ?? null;
  };
}
