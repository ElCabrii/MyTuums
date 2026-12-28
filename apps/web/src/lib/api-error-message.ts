import {
  EMAIL_CHANGE_TAKEN_MESSAGE,
  EMAIL_CHANGE_UNCHANGED_MESSAGE,
  LEGAL_CONSENT_REQUIRED_MESSAGE,
  NULL_CHARACTER_MESSAGE,
  ONBOARDING_REQUIRED_MESSAGE,
} from "@my-tuums/auth/rules";
import { RestApiError, RestUnreachableError, type RestErrorCode } from "@/api/rest-client";
import { m } from "@/paraglide/messages.js";

/**
 * The API's refusals that tell the person something the fallback does not. The
 * English literals are the server's own (packages/api/src), as in
 * `localizeAuthError`; the test checks that each still exists there. A refusal
 * missing here is not shown raw: the person reads the code's message or the
 * page's fallback, in their language.
 */
export const knownApiMessages = new Map<string, () => string>([
  [LEGAL_CONSENT_REQUIRED_MESSAGE, () => m.legal_consent_missing_description()],
  [ONBOARDING_REQUIRED_MESSAGE, () => m.api_error_onboarding()],
  [NULL_CHARACTER_MESSAGE, () => m.api_error_character()],
  [EMAIL_CHANGE_UNCHANGED_MESSAGE, () => m.email_change_unchanged()],
  [EMAIL_CHANGE_TAKEN_MESSAGE, () => m.email_confirm_taken()],
  ["Your account is banned.", () => m.auth_oauth_banned()],
  [
    "MyTuums is being moved. Browsing still works, but changes are paused for a few minutes.",
    () => m.api_error_maintenance(),
  ],
  // Publishing and editing
  ["Post cannot be empty.", () => m.post_cannot_be_empty()],
  ["That image is too large.", () => m.validation_image_too_large()],
  [
    "That image format isn't supported. Use a PNG, JPEG, WebP or GIF.",
    () => m.validation_image_type(),
  ],
  ["That file doesn't look like an image.", () => m.validation_image_unreadable()],
  ["This video is no longer available.", () => m.api_error_video_gone()],
  ["The post you replied to no longer exists.", () => m.api_error_reply_target_gone()],
  ["The post you quoted no longer exists.", () => m.api_error_quote_target_gone()],
  [
    "This post was removed by a moderator and can no longer be edited.",
    () => m.post_edit_removed(),
  ],
  ["This post was deleted and can no longer be edited.", () => m.post_edit_deleted()],
  // Gaming accounts
  [
    "Gaming accounts are unavailable right now. Try again later.",
    () => m.gaming_error_unavailable(),
  ],
  ["This match can no longer be posted. Choose it again.", () => m.composer_match_dropped()],
  ["This game can no longer be posted. Choose it again.", () => m.composer_steam_dropped()],
  // Appeals
  ["This appeal link is invalid or has expired.", () => m.api_error_appeal_expired()],
  ["This appeal link is no longer valid.", () => m.api_error_appeal_expired()],
  ["This appeal link has already been used.", () => m.api_error_appeal_used()],
  ["There's already an open appeal for this action.", () => m.api_error_appeal_open()],
  [
    "This action has already been appealed, and the review is final.",
    () => m.api_error_appeal_final(),
  ],
  [
    "There's nothing to appeal anymore — this action was already undone.",
    () => m.api_error_appeal_undone(),
  ],
  ["A newer moderation action has superseded this one.", () => m.api_error_appeal_superseded()],
  ["This action can't be appealed.", () => m.api_error_appeal_refused()],
  ["You can only appeal your own posts.", () => m.api_error_appeal_not_yours()],
  // Moderation
  ["This account isn't banned or suspended.", () => m.api_error_not_banned()],
  ["You can't moderate your own post.", () => m.api_error_moderation_own_post()],
  ["This post is already removed.", () => m.api_error_moderation_already_removed()],
  [
    "This post was deleted by its author and can no longer be moderated.",
    () => m.api_error_moderation_post_deleted(),
  ],
  ["You can't resolve a case about yourself.", () => m.api_error_moderation_own_case()],
  ["This case has no open reports to resolve.", () => m.api_error_moderation_no_open_reports()],
  [
    "This account is permanently banned. Unban it before suspending.",
    () => m.api_error_moderation_banned_before_suspend(),
  ],
  ["This account is already permanently banned.", () => m.api_error_moderation_already_banned()],
  ["Only staff can shorten a suspension.", () => m.api_error_moderation_shorten_suspension()],
  ["This account already has that role.", () => m.api_error_moderation_same_role()],
  ["This appeal has already been resolved.", () => m.api_error_moderation_appeal_resolved()],
  ["You can't review your own action.", () => m.api_error_moderation_own_action()],
  ["You can't review your own appeal.", () => m.api_error_moderation_own_appeal()],
  [
    "There's nothing left to overturn — this action was already undone.",
    () => m.api_error_moderation_overturn_undone(),
  ],
]);

/**
 * What a code says by itself; null when only the page knows what failed. Every
 * code must be listed, so adding one to the API fails the typecheck here.
 */
const codeMessages = {
  UNAUTHORIZED: () => m.api_error_signed_out(),
  TOO_MANY_REQUESTS: () => m.api_error_too_fast(),
  PAYLOAD_TOO_LARGE: () => m.api_error_too_large(),
  SERVICE_UNAVAILABLE: () => m.api_error_unavailable(),
  BAD_REQUEST: null,
  FORBIDDEN: null,
  NOT_FOUND: null,
  CONFLICT: null,
  PRECONDITION_FAILED: null,
  NOT_IMPLEMENTED: null,
  INTERNAL_SERVER_ERROR: null,
  // Native apps only: the web app sends no client version.
  CLIENT_TOO_OLD: null,
} satisfies Record<RestErrorCode, (() => string) | null>;

/** Answers from in front of the API carry no error code, only a status. */
const statusCodes = new Map<number, RestErrorCode>([
  [413, "PAYLOAD_TOO_LARGE"],
  [429, "TOO_MANY_REQUESTS"],
  [502, "SERVICE_UNAVAILABLE"],
  [503, "SERVICE_UNAVAILABLE"],
  [504, "SERVICE_UNAVAILABLE"],
]);

/** A failed API call in the person's language, or `fallback` when nothing more useful is known. */
export function localizeApiError(error: Error | null | undefined, fallback: string): string {
  if (error instanceof RestUnreachableError) return m.api_error_offline();
  if (!(error instanceof RestApiError)) return fallback;
  const code = statusCodes.get(error.status) ?? error.code;
  return knownApiMessages.get(error.message)?.() ?? codeMessages[code]?.() ?? fallback;
}
