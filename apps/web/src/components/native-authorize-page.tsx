import { useLocation, useNavigate } from "@tanstack/react-router";
import { useAtomValue, useSetAtom } from "jotai";
import { Loader2, MonitorSmartphone, TriangleAlert } from "lucide-react";
import { parseNativeAuthorization, type NativeAuthorizationInput } from "@my-tuums/auth/native";
import {
  allowNativeAuthorizeAtom,
  denyNativeAuthorizeAtom,
  loginIsStaleAtom,
  nativeAuthorizeStateAtom,
} from "@/atoms/native-authorize";
import { signOutAtom } from "@/atoms/auth";
import { viewerHandleAtom } from "@/atoms/session";
import { ErrorBanner } from "@/components/error-banner";
import { PageCard } from "@/components/page-card";
import { Button } from "@/components/ui/button";
import { m } from "@/paraglide/messages.js";

export function nativePlatformLabel(platform: string | null | undefined): string {
  if (platform === "ios") return m.native_platform_ios();
  if (platform === "android") return m.native_platform_android();
  if (platform === "desktop") return m.native_platform_desktop();
  return m.native_platform_unknown();
}

/**
 * `/native/authorize`: the consent step of a native app's sign-in. The app
 * opened this page in the system browser; the normal login (every method,
 * passkeys and two-factor included) has already happened by the time it
 * renders, so the app never sees a password. The parameters are validated
 * with the same rules the server enforces, and an invalid request never gets
 * a button that could redirect anywhere.
 */
export function NativeAuthorizePage({ search }: { search: NativeAuthorizationInput }) {
  const parsed = parseNativeAuthorization(search);
  const state = useAtomValue(nativeAuthorizeStateAtom);
  const handle = useAtomValue(viewerHandleAtom);
  const allow = useSetAtom(allowNativeAuthorizeAtom);
  const deny = useSetAtom(denyNativeAuthorizeAtom);
  const loginIsStale = useAtomValue(loginIsStaleAtom);
  const signOut = useSetAtom(signOutAtom);
  const navigate = useNavigate();
  const here = useLocation({ select: (location) => location.href });

  if (!parsed.ok) {
    return (
      <div className="mx-auto w-full max-w-md px-4 py-10">
        <PageCard className="space-y-3 text-center">
          <TriangleAlert className="text-destructive mx-auto h-10 w-10" aria-hidden="true" />
          <h1 className="text-xl font-bold tracking-tight">{m.native_authorize_invalid_title()}</h1>
          <p className="text-muted-foreground text-sm">{m.native_authorize_invalid_body()}</p>
        </PageCard>
      </div>
    );
  }

  const request = parsed.value;
  const device = request.deviceName ?? nativePlatformLabel(request.platform);
  const busy = state.status === "pending" || state.status === "redirecting";
  const needsFreshLogin = loginIsStale || state.status === "needs-fresh-login";
  // A desktop app listens on a loopback port; showing it lets the person see
  // where the code is going (a mobile app's scheme is fixed and not worth a line).
  const target = request.platform === "desktop" ? new URL(request.redirectUri).host : null;

  // Back through the normal login (every method), which returns to this page
  // with a brand-new session.
  const signInAgain = async () => {
    try {
      await signOut();
      void navigate({ to: "/login", search: { redirect: here } });
    } catch (error) {
      console.error("Failed to sign out", error);
    }
  };

  return (
    <div className="mx-auto w-full max-w-md px-4 py-10">
      <PageCard className="space-y-6">
        <div className="space-y-3 text-center">
          <MonitorSmartphone className="text-primary mx-auto h-10 w-10" aria-hidden="true" />
          <h1 className="text-xl font-bold tracking-tight">{m.native_authorize_title()}</h1>
          <p className="text-muted-foreground text-sm">
            {m.native_authorize_description({ device, handle: handle ? `@${handle}` : "" })}
          </p>
          <p className="text-muted-foreground text-xs">
            {nativePlatformLabel(request.platform)} · {m.native_authorize_warning()}
          </p>
          {target !== null && (
            <p className="text-muted-foreground text-xs">{m.native_authorize_target({ target })}</p>
          )}
          {needsFreshLogin && (
            <p className="text-sm" role="status">
              {m.native_authorize_reauth_description()}
            </p>
          )}
        </div>
        {state.status === "failed" && <ErrorBanner message={state.message} />}
        {state.status === "redirecting" && (
          <p className="text-muted-foreground text-center text-sm" role="status">
            {m.native_authorize_redirecting()}{" "}
            <a className="text-primary underline" href={state.redirectUrl}>
              {m.native_authorize_open_app()}
            </a>
          </p>
        )}
        <div className="flex gap-3">
          <Button
            variant="outline"
            className="flex-1 rounded-full"
            disabled={busy}
            onClick={() => deny(request)}
          >
            {m.native_authorize_deny()}
          </Button>
          {needsFreshLogin ? (
            <Button className="flex-1 rounded-full" onClick={() => void signInAgain()}>
              {m.native_authorize_reauth()}
            </Button>
          ) : (
            <Button
              className="flex-1 gap-2 rounded-full"
              disabled={busy}
              onClick={() => void allow(request)}
            >
              {busy && <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />}
              {m.native_authorize_allow()}
            </Button>
          )}
        </div>
      </PageCard>
    </div>
  );
}
