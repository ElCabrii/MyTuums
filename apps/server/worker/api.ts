import { ORPCError } from "@orpc/server";
import { CORSPlugin, SimpleCsrfProtectionHandlerPlugin } from "@orpc/server/plugins";
import { RPCHandler } from "@orpc/server/fetch";
import { appRouter, createContext, type ApiServices } from "@my-tuums/api/cloudflare-app";
import type { Auth } from "@my-tuums/auth";
import { z } from "zod";

/** The content-free record of one unexpected procedure failure. */
export interface ApiFailureEvent {
  event: "api_failed";
  requestId: string;
  /** The matched procedure, such as "post.create" — never the caller's URL. */
  procedure: string;
  /** The error's class name, or "Error" when it is not a usable identifier. */
  error: string;
  /** A database code, only when it looks like one. */
  code?: string;
}

const errorName = z.string().regex(/^[A-Za-z0-9_]{1,60}$/);
const databaseCode = z.object({ code: z.string().regex(/^[A-Z0-9_]{1,40}$/) });
const causedByDatabaseCode = z.object({ cause: databaseCode });

/** Everything else the error might carry — message, SQL, parameters — stays out. */
export function failureDetails(cause: unknown) {
  const name = cause instanceof Error ? cause.constructor.name : "Error";
  return {
    error: errorName.safeParse(name).success ? name : "Error",
    // oRPC's own codes have the same shape, so only its cause can hold a database code.
    code:
      (cause instanceof ORPCError ? undefined : databaseCode.safeParse(cause).data?.code) ??
      causedByDatabaseCode.safeParse(cause).data?.cause.code,
  };
}

/** Bind the real RPC router once per isolate, after HTTP admission has bounded its request. */
export function createWorkerApi(
  auth: Pick<Auth, "api">,
  services: ApiServices,
  observe: (event: ApiFailureEvent) => void,
) {
  const handler = new RPCHandler(appRouter, {
    clientInterceptors: [
      async (options) => {
        try {
          return await options.next();
        } catch (cause) {
          // Expected refusals and a caller that disconnected are not failures.
          // Log the matched procedure, never the URL the caller supplied.
          if (!(cause instanceof ORPCError && cause.status < 500) && !options.signal?.aborted) {
            try {
              const details = failureDetails(cause);
              const event: ApiFailureEvent = {
                event: "api_failed",
                requestId: options.context.requestId,
                procedure: options.path.join("."),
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
    const context = await createContext({ ...services, auth, headers: request.headers, requestId });
    const result = await handler.handle(request, { prefix: "/rpc", context });
    return result.response ?? null;
  };
}
