import { useEffect } from "react";
import { getRouteApi } from "@tanstack/react-router";
import { useAtomValue } from "jotai";
import { AlertCircle, Loader2, Smartphone } from "lucide-react";
import { appAuthorizationAtom } from "@/atoms/app-authorization";
import { protectedProductReadyAtom } from "@/atoms/query-readiness";
import { viewerHandleAtom } from "@/atoms/session";
import { PageCard } from "@/components/page-card";
import { Button } from "@/components/ui/button";
import {
  AUTHORIZE_PARAMS,
  authorizeSearch,
  clearPendingAppAuthorization,
  rememberPendingAppAuthorization,
} from "@/lib/app-authorization";
import { m } from "@/paraglide/messages.js";

const routeApi = getRouteApi("/authorize/");

/** The localized product name an authorize request names. */
export function appName(platform: "android" | "ios" | "desktop"): string {
  if (platform === "android") return m.app_name_android();
  if (platform === "ios") return m.app_name_ios();
  return m.app_name_desktop();
}

/**
 * The confirmation an app opens in the system browser to sign in (the native
 * client program, RFC 8252). The server page gate, the consent dialog and
 * `/welcome` have already made sure a complete account is signed in.
 *
 * The answer is a plain form POST, not a fetch: the server only issues a code
 * to a same-origin, top-level navigation and replies with a 303 straight to the
 * app's registered redirect URI, so no script on this page ever sees the code.
 * A button press, never an automatic redirect, because Android browsers may
 * refuse to hand an automatic redirect to an app.
 */
export function AuthorizePage() {
  const search = authorizeSearch(routeApi.useSearch());
  const ready = useAtomValue(protectedProductReadyAtom);
  const handle = useAtomValue(viewerHandleAtom);
  const request = useAtomValue(appAuthorizationAtom(search));

  // Remember the request so a sign-up that detours through /welcome returns here.
  useEffect(() => rememberPendingAppAuthorization(search), [search]);

  const params = new URLSearchParams(search);

  return (
    <div className="mx-auto flex w-full max-w-md flex-col gap-6 px-4 py-10">
      <PageCard className="space-y-5 text-center">
        {!ready || request.isPending ? (
          <p className="text-muted-foreground flex items-center justify-center gap-2 text-sm">
            <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />
            {m.app_authorize_checking()}
          </p>
        ) : request.isError ? (
          <div role="alert" className="space-y-3">
            <AlertCircle className="text-destructive mx-auto h-10 w-10" aria-hidden="true" />
            <p className="text-sm">{m.app_authorize_invalid()}</p>
          </div>
        ) : (
          <form method="post" action="/api/app-auth/authorize" className="space-y-5">
            <Smartphone className="text-primary mx-auto h-10 w-10" aria-hidden="true" />
            <h1 className="text-xl font-bold tracking-tight">
              {m.app_authorize_heading({
                app: appName(request.data.platform),
                handle: handle ?? "",
              })}
            </h1>
            <p className="text-muted-foreground text-sm">
              {m.app_authorize_body({ app: appName(request.data.platform) })}
            </p>
            {AUTHORIZE_PARAMS.map((name) => (
              <input key={name} type="hidden" name={name} value={params.get(name) ?? ""} />
            ))}
            <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-center">
              <Button
                type="submit"
                name="decision"
                value="deny"
                variant="outline"
                className="rounded-full"
                onClick={clearPendingAppAuthorization}
              >
                {m.app_authorize_cancel()}
              </Button>
              <Button
                type="submit"
                name="decision"
                value="allow"
                className="rounded-full"
                onClick={clearPendingAppAuthorization}
              >
                {m.app_authorize_confirm()}
              </Button>
            </div>
          </form>
        )}
      </PageCard>
    </div>
  );
}

/** Where a browser lands when no installed app captured the sign-in callback. */
export function AuthorizeCompletePage() {
  return (
    <div className="mx-auto flex w-full max-w-md flex-col gap-6 px-4 py-10">
      <PageCard className="space-y-3 text-center">
        <Smartphone className="text-primary mx-auto h-10 w-10" aria-hidden="true" />
        <h1 className="text-xl font-bold tracking-tight">{m.app_authorize_complete_heading()}</h1>
        <p className="text-muted-foreground text-sm">{m.app_authorize_complete_body()}</p>
      </PageCard>
    </div>
  );
}
