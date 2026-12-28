import { atom } from "jotai";
import { atomWithMutation, atomWithQuery } from "jotai-tanstack-query";
import { toast } from "sonner";
import { EMAIL_CHANGE_FRESH_LOGIN_MESSAGE } from "@my-tuums/auth/rules";
import {
  postApiV1MeEmailChange,
  postApiV1MeEmailChangeApproval,
  postApiV1MeEmailChangeApprovalCheck,
  postApiV1MeEmailChangeConfirmation,
} from "@/api/generated/api";
import type {
  PostApiV1MeEmailChange200,
  PostApiV1MeEmailChangeApproval200,
  PostApiV1MeEmailChangeConfirmation200,
} from "@/api/generated/model";
import { RestApiError } from "@/api/rest-client";
import { loginIsStaleAtom } from "@/atoms/native-authorize";
import { retryUnlessClientError } from "@/lib/api-types";
import { refreshSession } from "@/lib/session-sync";
import { m } from "@/paraglide/messages.js";

/**
 * Changing the account's email address (docs/security.md, "Email address
 * change"): the request from Settings, then the emailed links. A confirmed
 * account approves from its current address before the new one confirms.
 */
export const requestEmailChangeAtom = atomWithMutation<PostApiV1MeEmailChange200, string, Error>(
  () => ({ mutationFn: (email) => postApiV1MeEmailChange({ email }) }),
);

/** The token of the approval link that was opened, once somebody is signed in. */
export const approvalLinkTokenAtom = atom<string | null>(null);

/**
 * The address that link would change to, for the person to read before they
 * approve: the request may not be the one they made. It is asked again on focus,
 * so a link replaced in the meantime shows as dead.
 */
export const approvalLinkCheckAtom = atomWithQuery((get) => {
  const token = get(approvalLinkTokenAtom);
  return {
    queryKey: ["email-change-approval", token],
    queryFn: () => postApiV1MeEmailChangeApprovalCheck({ token: token ?? "" }),
    enabled: token !== null,
    retry: retryUnlessClientError,
    gcTime: 0,
  };
});

export const approveEmailChangeAtom = atomWithMutation<
  PostApiV1MeEmailChangeApproval200,
  string,
  Error
>(() => ({ mutationFn: (token) => postApiV1MeEmailChangeApproval({ token }) }));

/** The change skips the auth client, so the session has to be told to read the address again. */
export const confirmEmailChangeAtom = atomWithMutation<
  PostApiV1MeEmailChangeConfirmation200,
  string,
  Error
>(() => ({
  mutationFn: (token) => postApiV1MeEmailChangeConfirmation({ token }),
  onSuccess: async ({ email }) => {
    await refreshSession();
    toast.success(m.email_confirm_done({ email }));
  },
}));

/** True when the login is too old to ask, known up front or from the server's refusal. */
export const emailChangeNeedsFreshLoginAtom = atom((get) => {
  const { error } = get(requestEmailChangeAtom);
  return (
    get(loginIsStaleAtom) ||
    (error instanceof RestApiError && error.message === EMAIL_CHANGE_FRESH_LOGIN_MESSAGE)
  );
});
