import { atom } from "jotai";
import {
  NATIVE_AUTHORIZE_FRESH_SECONDS,
  NATIVE_FRESH_LOGIN_MESSAGE,
  nativeRedirectUrl,
  type NativeAuthorization,
} from "@my-tuums/auth/native";
import { postApiV1NativeAuthorizations } from "@/api/generated/api";
import type { PostApiV1NativeAuthorizationsBody } from "@/api/generated/model";
import { RestApiError } from "@/api/rest-client";
import { sessionAtom } from "@/atoms/session";
import { localizeApiError } from "@/lib/api-error-message";
import { m } from "@/paraglide/messages.js";

/**
 * The consent page's one write: ask the server for the single-use code, then
 * hand the browser back to the app (docs/native-auth.md). The redirect target
 * is built by the server from an allow-listed URI, so the page only follows it.
 */
export const nativeAuthorizeStateAtom = atom<
  | { status: "idle" }
  | { status: "pending" }
  | { status: "redirecting"; redirectUrl: string }
  | { status: "needs-fresh-login" }
  | { status: "failed"; message: string }
>({ status: "idle" });

/** True when the browser login is too old for the server to let it approve an app. */
export const loginIsStaleAtom = atom((get) => {
  const createdAt = get(sessionAtom).data?.session.createdAt;
  return (
    createdAt !== undefined &&
    Date.now() - new Date(createdAt).getTime() > NATIVE_AUTHORIZE_FRESH_SECONDS * 1000
  );
});

/** Navigation lives behind an atom write so a test can observe it without a real page load. */
function leaveFor(url: string) {
  window.location.assign(url);
}

export const allowNativeAuthorizeAtom = atom(
  null,
  async (_get, set, request: NativeAuthorization) => {
    set(nativeAuthorizeStateAtom, { status: "pending" });
    try {
      const body: PostApiV1NativeAuthorizationsBody = {
        platform: request.platform,
        redirect_uri: request.redirectUri,
        code_challenge: request.codeChallenge,
        code_challenge_method: "S256",
        state: request.state,
      };
      if (request.deviceName !== null) body.device_name = request.deviceName;
      const { redirectUrl } = await postApiV1NativeAuthorizations(body);
      set(nativeAuthorizeStateAtom, { status: "redirecting", redirectUrl });
      leaveFor(redirectUrl);
    } catch (error) {
      if (error instanceof RestApiError && error.message === NATIVE_FRESH_LOGIN_MESSAGE) {
        set(nativeAuthorizeStateAtom, { status: "needs-fresh-login" });
        return;
      }
      set(nativeAuthorizeStateAtom, {
        status: "failed",
        message: localizeApiError(
          error instanceof Error ? error : null,
          m.common_something_went_wrong(),
        ),
      });
    }
  },
);

/** Cancel: tell the app no, in the form RFC 6749 section 4.1.2.1 defines. */
export const denyNativeAuthorizeAtom = atom(null, (_get, _set, request: NativeAuthorization) => {
  leaveFor(
    nativeRedirectUrl(request.redirectUri, { error: "access_denied", state: request.state }),
  );
});
