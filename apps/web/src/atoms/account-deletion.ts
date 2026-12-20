import { atom } from "jotai";
import { atomEffect } from "jotai-effect";
import { atomWithMutation } from "jotai-tanstack-query";
import { toast } from "sonner";
import {
  ACCOUNT_DELETION_FRESH_LOGIN_MESSAGE,
  ACCOUNT_DELETION_STAFF_MESSAGE,
  DELETION_CANCELLED_COOKIE,
} from "@my-tuums/auth/rules";
import { postApiV1MeDeletion } from "@/api/generated/api";
import { RestApiError } from "@/api/rest-client";
import { loginIsStaleAtom } from "@/atoms/native-authorize";
import { isModeratorAtom, isSignedInAtom } from "@/atoms/session";
import { m } from "@/paraglide/messages.js";

/**
 * Self-service account deletion (docs/product.md): the dialog's open state and
 * typed confirmation, the one write, and the notice a sign-in shows when it
 * cancelled a pending deletion. Nothing here is cached: after the request the
 * account has no session, so the dialog ends in a full page load.
 */
export const deleteAccountDialogAtom = atom(false);
export const deleteAccountConfirmationAtom = atom("");

/** `POST /api/v1/me/deletion`; the server also needs a sign-in from the last ten minutes. */
export const deleteAccountAtom = atomWithMutation(() => ({
  mutationFn: () => postApiV1MeDeletion({ confirm: true }),
}));

/** True when the login is too old, known up front or from the server's refusal. */
export const deleteAccountNeedsFreshLoginAtom = atom((get) => {
  const { error } = get(deleteAccountAtom);
  return (
    get(loginIsStaleAtom) ||
    (error instanceof RestApiError && error.message === ACCOUNT_DELETION_FRESH_LOGIN_MESSAGE)
  );
});

/** A moderator, staff member or admin hands the role back before deleting; known up front or from the refusal. */
export const deleteAccountBlockedByRoleAtom = atom((get) => {
  const { error } = get(deleteAccountAtom);
  return (
    get(isModeratorAtom) ||
    (error instanceof RestApiError && error.message === ACCOUNT_DELETION_STAFF_MESSAGE)
  );
});

/** What the person must type: their handle, or their email before they have claimed one. */
export function confirmationMatches(typed: string, target: string): boolean {
  return typed.trim().replace(/^@/, "").toLowerCase() === target.toLowerCase();
}

/**
 * The sign-in that cancelled a pending deletion leaves one short-lived cookie
 * (DELETION_CANCELLED_COOKIE); the first signed-in render says so and clears it.
 */
export const deletionCancelledNoticeEffect = atomEffect((get) => {
  if (!get(isSignedInAtom)) return;
  const set = document.cookie.split("; ").some((part) => part === `${DELETION_CANCELLED_COOKIE}=1`);
  if (!set) return;
  document.cookie = `${DELETION_CANCELLED_COOKIE}=; Max-Age=0; path=/`;
  toast.success(m.account_deletion_cancelled(), { duration: 10_000 });
});
