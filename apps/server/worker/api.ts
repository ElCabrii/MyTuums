import { CORSPlugin, SimpleCsrfProtectionHandlerPlugin } from "@orpc/server/plugins";
import { RPCHandler } from "@orpc/server/fetch";
import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { experimental_ZodSmartCoercionPlugin as ZodSmartCoercionPlugin } from "@orpc/zod/zod4";
import {
  appRouter,
  createContext,
  isClientSurfaceProcedure,
  slideAppSession,
  type ApiServices,
} from "@my-tuums/api/cloudflare-app";
import type { Auth } from "@my-tuums/auth";

/** Bind the real RPC router once per isolate, after HTTP admission has bounded its request. */
export function createWorkerApi(auth: Auth, services: ApiServices) {
  const handler = new RPCHandler(appRouter, {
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
  return async (
    request: Request,
    requestId: string,
    waitUntil?: (promise: Promise<unknown>) => void,
  ): Promise<Response | null> => {
    const context = await createContext({
      ...services,
      auth,
      headers: request.headers,
      requestId,
      waitUntil,
    });
    const result = await handler.handle(request, { prefix: "/rpc", context });
    return result.response ?? null;
  };
}

/**
 * The app-client surface: the same router and gates in oRPC's OpenAPI encoding.
 *
 * It deliberately has no CORS plugin (no web page may call it with ambient
 * credentials) and no CSRF plugin (the HTTP boundary removes cookies before
 * this runs, so there is no ambient credential to forge). The session comes
 * only from the bearer credential the boundary admitted.
 */
export function createWorkerClientApi(auth: Auth, services: ApiServices) {
  const handler = new OpenAPIHandler(appRouter, {
    filter: ({ path }) => isClientSurfaceProcedure(path),
    // Multipart fields arrive as strings. Coerce them to the type the input
    // schema declares (`isPrivate=true` → boolean) before validation; values
    // that do not convert cleanly stay strings and fail validation as before.
    plugins: [new ZodSmartCoercionPlugin()],
  });
  return async (
    request: Request,
    requestId: string,
    waitUntil?: (promise: Promise<unknown>) => void,
  ): Promise<Response | null> => {
    const context = await createContext({
      ...services,
      auth,
      headers: request.headers,
      requestId,
      waitUntil,
    });
    await slideAppSession(services.db, context.session);
    const result = await handler.handle(request, { prefix: "/api/v1", context });
    return result.response ?? null;
  };
}
