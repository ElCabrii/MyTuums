import {
  LEGAL_CONSENT_REQUIRED_MESSAGE,
  UNVERIFIED_PROVIDER_EMAIL_CODE,
} from "@my-tuums/auth/rules";
import { m } from "@/paraglide/messages.js";

/**
 * Better Auth's code for a step it refuses on an old login (a 403). `authErrorAtom`
 * holds it as-is, so the settings banner can offer "Sign in again" instead of
 * server text, and `localizeAuthError` writes the sentence.
 */
export const SESSION_NOT_FRESH = "SESSION_NOT_FRESH";

const validationMessages = {
  [SESSION_NOT_FRESH]: () => m.settings_fresh_login_required(),
  "Username is required.": () => m.validation_username_required(),
  "Username must be between 3 and 20 characters long.": () => m.validation_username_length(),
  "Username can only contain letters, numbers, underscores, and hyphens.": () =>
    m.validation_username_characters(),
  "Change a handle through the username field, not the display username field.": () =>
    m.validation_username_canonical_write(),
  // Better Auth's own sentence. The server's translations never reach it: they
  // run after an endpoint, and a taken handle is refused before one.
  "Username is already taken. Please try another.": () => m.validation_username_taken(),
  "Display Name is required.": () => m.validation_display_name_required(),
  "Your display name must be 50 characters or fewer.": () => m.validation_display_name_length(),
  "Your display name contains hidden characters. Please type it instead of pasting it.": () =>
    m.validation_display_name_characters(),
  "Please enter a valid email address.": () => m.validation_email_invalid(),
  "Password must be at least 8 characters long.": () => m.validation_password_length(),
  "Passwords do not match.": () => m.validation_password_mismatch(),
  "Please enter your username or email address.": () => m.validation_identifier_required(),
  "Please enter your password.": () => m.validation_password_required(),
  "Please enter your verification code.": () => m.validation_code_required(),
  // The date-of-birth strings from `@my-tuums/auth/rules`; the hook in
  // packages/auth/src/dob.ts throws them verbatim, so a server-rejected claim
  // lands here instead of rendering raw.
  "Date of Birth is required.": () => m.validation_dob_required(),
  "Please enter a valid date of birth.": () => m.validation_dob_invalid(),
  "You must be at least 15 years old to create an account.": () => m.validation_dob_age(),
  "You must accept the Terms of Service and Privacy Policy to create an account.": () =>
    m.validation_terms_required(),
  // The consent dialog sends the version its page was built with. The server
  // refuses it only once newer documents are out, which that page cannot show.
  [LEGAL_CONSENT_REQUIRED_MESSAGE]: () => m.legal_consent_outdated(),
  // Shared byte-for-byte with `BIO_TOO_LONG_MESSAGE` in
  // `@my-tuums/auth/rules`. The database hook in packages/auth/src/profile.ts
  // enforces it; the client check is a courtesy anyone can skip.
  "Your bio must be 160 characters or fewer.": () => m.validation_bio_length(),
  "Please choose a valid theme.": () => m.validation_preference_invalid(),
  "Please choose a valid language.": () => m.validation_preference_invalid(),
  "Profile images are set by uploading a file.": () => m.validation_image_managed(),
  // Better Auth's rate limiter, which answers without a code.
  "Too many requests. Please try again later.": () => m.api_error_too_fast(),
  "Internal Server Error": () => m.common_something_went_wrong(),
  // The admin plugin's default `bannedUserMessage`, thrown verbatim by the
  // `session.create.before` hook on the password/username/passkey paths
  // (packages/auth/src/index.ts's `admin()` registration takes no override).
  // `signInAtom`/`signInWithPasskeyAtom` navigate to `/banned` on this code
  // before it ever reaches a banner (see atoms/auth.ts) — this entry is the
  // stopgap for any path that still falls through to one, per issue #74.
  "You have been banned from this application. Please contact support if you believe this is an error.":
    () => m.auth_oauth_banned(),
} satisfies Record<string, () => string>;

/** Translates the known client-side validation messages without hiding server errors. */
export function localizeAuthError(error: string): string {
  for (const [known, translate] of Object.entries(validationMessages)) {
    if (known === error) return translate();
  }
  return error;
}

/**
 * OAuth failures arrive as a `?error=<code>` on the redirect back from
 * BetterAuth, which is a different namespace from the English literals above:
 * these are snake_case codes, not sentences, and there is no server message to
 * fall through to. An unmapped code would otherwise render as raw
 * `account_not_linked` in the alert banner.
 *
 * Only codes a person can actually provoke are mapped, and each says what to
 * *do* rather than what went wrong — `account_not_linked` in particular is not
 * a failure at all but a deliberate refusal, and without an instruction it
 * reads as the app being broken.
 */
const oauthErrorMessages = {
  // Raised when the provider's email matches an existing account whose own
  // email was never verified. BetterAuth's `requireLocalEmailVerified`
  // defaults to true and this is left on deliberately: it stops someone who
  // registered with your address (but never proved they own it) from having
  // your provider sign-in silently merged into their account.
  account_not_linked: () => m.auth_oauth_account_not_linked(),
  account_already_linked_to_different_user: () => m.auth_oauth_already_linked(),
  // A first Google/Discord/Twitch sign-up whose email the provider reports as
  // unverified is refused before any account exists
  // (`refuseUnverifiedProviderSignUp`, packages/auth/src/social.ts).
  [UNVERIFIED_PROVIDER_EMAIL_CODE]: () => m.auth_oauth_provider_email_unverified(),
  email_not_found: () => m.auth_oauth_no_email(),
  email_is_missing: () => m.auth_oauth_no_email(),
  // Settings → Account → link a provider: the server refuses when the
  // provider reports the email as unverified (no provider is trusted) or when
  // its email differs from the account's (`allowDifferentEmails` is off). The
  // fix is the same for both, so they share one message.
  unable_to_link_account: () => m.auth_oauth_link_refused(),
  email_does_not_match: () => m.auth_oauth_link_refused(),
  signup_disabled: () => m.auth_oauth_signup_disabled(),
  // The state round-trip failed — expired, replayed (back button), or the
  // flow was finished in a different browser than it started in.
  state_mismatch: () => m.auth_oauth_expired(),
  state_not_found: () => m.auth_oauth_expired(),
  state_invalid: () => m.auth_oauth_expired(),
  // Not a redirect code: `lib/one-tap.ts` gives it to a 429, which has none.
  too_many_requests: () => m.api_error_too_fast(),
  // The stopgap for issue #74: `/login` navigates straight to `/banned` on
  // this code (see `login.tsx`) rather than ever calling `localizeOAuthError`
  // with it, so this entry only fires if some future path still falls
  // through to the generic banner instead of navigating.
  BANNED_USER: () => m.auth_oauth_banned(),
} satisfies Record<string, () => string>;

/**
 * Translates the `?error=<code>` a failed OAuth round trip returns; an unknown
 * code falls back to a generic sign-in-failed message rather than raw text.
 */
export function localizeOAuthError(code: string): string {
  for (const [known, translate] of Object.entries(oauthErrorMessages)) {
    if (known === code) return translate();
  }
  return m.auth_oauth_failed();
}
