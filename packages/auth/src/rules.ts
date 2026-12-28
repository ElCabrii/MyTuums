/**
 * The account rules — the ones the browser, the Better Auth hooks and the REST
 * API must all agree on, stated once.
 *
 * ## Why this module lives in `packages/auth`
 *
 * `packages/auth` is where these rules are *enforced*: bios, preferences and
 * dates of birth are written through `authClient.updateUser`, so the database
 * hooks in `./dob.ts` and `./profile.ts` are the only place a rule actually
 * holds. `packages/api` already depends on `packages/auth`, so putting the
 * shared statement here lets every consumer reach it without closing a cycle —
 * `packages/auth` importing `@my-tuums/api` would.
 *
 * ## Why this file has no imports, and must not gain any
 *
 * The browser reads it as `@my-tuums/auth/rules`
 * (`apps/web/src/lib/auth-validation.ts`), which is the only part of this
 * package `apps/web` may import. The package root pulls in `better-auth` and
 * `@my-tuums/db`, and importing them would bundle server code into the browser
 * — so the subpath is browser-safe exactly as long as its module graph stays
 * this one file. That is the same guarantee `@my-tuums/api/constants` carries,
 * and the lint rule in `eslint.config.ts` enforces it: this file may not import
 * server, database or runtime packages.
 *
 * ## What is deliberately NOT here
 *
 * The rules, not the plumbing that applies them. `APIError` translation and
 * the Better Auth `additionalFields`/`input: false` declarations stay in
 * `./dob.ts`, `./profile.ts` and `./index.ts`; the provider-image and
 * original-image protections stay in `./profile.ts` because they are server
 * authority rather than shared knowledge; form orchestration and the browser's
 * "this field is required" policy stay in
 * `apps/web/src/lib/auth-validation.ts`. Nothing here throws, and nothing here
 * knows which side is calling.
 *
 * ## Why the messages are literals rather than built from the bounds
 *
 * Each string below is also a *lookup key* in
 * `apps/web/src/lib/auth-error-message.ts`, which maps it to translated copy
 * and passes anything unrecognised through. Interpolating the bound into the
 * sentence would silently break that lookup the day a bound changes — the
 * server rejection would render in English instead of the user's language,
 * with nothing failing. Written out, a bound change forces the message, the
 * table entry and the message catalogue to be updated together, and
 * `packages/api/src/account-rules.test.ts` pins that the number in the
 * sentence still matches the constant.
 */

// --------------------------------------------------------------------------
// Date of birth
// --------------------------------------------------------------------------

/** The day parts of a date of birth, always read and compared through UTC. */
export type DateOfBirthParts = { y: number; m: number; d: number };

/** The age floor for an account. Both halves of the 15+ rule read it from here. */
export const MINIMUM_AGE_YEARS = 15;

/** Rejection for a date of birth under {@link MINIMUM_AGE_YEARS}. */
export const DOB_UNDER_AGE_MESSAGE = "You must be at least 15 years old to create an account.";
/** Rejection for a malformed or calendar-impossible date of birth. */
export const DOB_INVALID_MESSAGE = "Please enter a valid date of birth.";

/** Nobody alive was born earlier, and Postgres refuses some far earlier dates. */
const EARLIEST_BIRTH_YEAR = 1900;

/** The date-only wire and input form: exactly `YYYY-MM-DD`, no shorter, no longer. */
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Strict `YYYY-MM-DD`, calendar-checked.
 *
 * The round trip through `Date.UTC` and back out through UTC getters is what
 * catches an impossible date: the regex happily accepts "2025-02-30", which
 * `Date` rolls over to March 2 rather than rejecting. Reading the parts back
 * in UTC keeps any timezone out of the check entirely.
 *
 * This is the form the native date input produces, so it is what the browser
 * validates against — anything looser there would accept a value the server
 * then normalises to a different day.
 */
export function parseDateOnlyParts(value: string): DateOfBirthParts | null {
  const match = value.match(DATE_ONLY_RE);
  if (!match) return null;

  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const check = new Date(Date.UTC(y, m - 1, d));
  if (y < EARLIEST_BIRTH_YEAR) return null;
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) {
    return null;
  }
  return { y, m, d };
}

/**
 * The wire-tolerant parse, for the server side of the rule.
 *
 * Deliberately looser than {@link parseDateOnlyParts}, because a hook does not
 * get to choose what arrives: Better Auth hands it whatever the caller sent —
 * the app's own `YYYY-MM-DDT00:00:00.000Z` (see `dateOfBirthToIso` in
 * `apps/web/src/lib/auth-validation.ts`), a bare `YYYY-MM-DD`, a `Date` the
 * adapter already coerced, or something else entirely.
 *
 * The calendar check still runs on the date half of whatever string arrived,
 * *before* `new Date()` sees it. Without that, "1995-02-30T00:00:00.000Z"
 * would roll over and be stored as a day that never existed.
 */
export function parseDateOfBirthParts<Value>(value: Value): DateOfBirthParts | null {
  if (value === null || value === undefined) return null;

  const representation = Object.prototype.toString.call(value);
  const stringValue =
    representation === "[object String]" ? String.prototype.valueOf.call(value) : null;
  if (stringValue !== null) {
    const trimmed = stringValue.trim();
    if (!trimmed) return null;
    const dateHalf = trimmed.split(/[T ]/, 1)[0] ?? trimmed;
    if (DATE_ONLY_RE.test(dateHalf)) {
      const parts = parseDateOnlyParts(dateHalf);
      // An impossible calendar date is impossible whatever followed it.
      if (!parts) return null;
      // No time component at all — the strict parse already has the answer.
      if (dateHalf === trimmed) return parts;
    }
  }

  // Anything else, and an unreadable date, has no year, so it is refused here too.
  const parsed = value instanceof Date ? value : new Date(stringValue ?? "");
  if (!(parsed.getUTCFullYear() >= EARLIEST_BIRTH_YEAR)) return null;
  return {
    y: parsed.getUTCFullYear(),
    m: parsed.getUTCMonth() + 1,
    d: parsed.getUTCDate(),
  };
}

/**
 * `dob + years <= today`, compared as integer `YYYYMMDD` tuples so no clock
 * arithmetic and no timezone can move the boundary. Someone born exactly
 * `years` ago today passes.
 */
export function isAtLeastYearsOld(
  dob: DateOfBirthParts,
  years: number = MINIMUM_AGE_YEARS,
  today: Date = new Date(),
): boolean {
  const dobTuple = dob.y * 10000 + dob.m * 100 + dob.d;
  const cutoff = new Date(
    Date.UTC(today.getUTCFullYear() - years, today.getUTCMonth(), today.getUTCDate()),
  );
  const cutoffTuple =
    cutoff.getUTCFullYear() * 10000 + (cutoff.getUTCMonth() + 1) * 100 + cutoff.getUTCDate();
  return dobTuple <= cutoffTuple;
}

// --------------------------------------------------------------------------
// Email address
// --------------------------------------------------------------------------

/** The longest address a mail server accepts (RFC 5321). */
export const EMAIL_MAX_LENGTH = 254;

/** The one stored form of an address: Better Auth lowercases it on every write too. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * The domain of the address given to a provider account that has none
 * (`./social.ts`). `.invalid` is reserved by RFC 2606, so it can never receive mail.
 */
export const PLACEHOLDER_EMAIL_DOMAINS = {
  discord: "discord.invalid",
  twitch: "twitch.invalid",
} as const;

/** Whether an address is a stand-in: never mail it, show it, or accept it from a person. */
export function isPlaceholderEmail(email: string): boolean {
  const normalized = normalizeEmail(email);
  return Object.values(PLACEHOLDER_EMAIL_DOMAINS).some((domain) =>
    normalized.endsWith(`@${domain}`),
  );
}

/** The answer to a change asked from a login older than ten minutes; Settings keys on it. */
export const EMAIL_CHANGE_FRESH_LOGIN_MESSAGE = "Sign in again to change your email address.";
/** The new address is the current one, and it is already confirmed. */
export const EMAIL_CHANGE_UNCHANGED_MESSAGE = "This is already your email address.";
/** One answer for an unknown, expired, used, replaced or other account's link. */
export const EMAIL_CHANGE_LINK_MESSAGE = "This link is invalid or has expired.";
/** Somebody else took the address before it was confirmed. */
export const EMAIL_CHANGE_TAKEN_MESSAGE = "Another account now uses this email address.";

// --------------------------------------------------------------------------
// Username
// --------------------------------------------------------------------------

/**
 * The handle bounds, inclusive at both ends.
 *
 * Read by the Better Auth `username()` plugin registration
 * (`./index.ts`, `./testing.ts`), by `usernameInput` in
 * `packages/api/src/users.ts`, and by the two forms that claim a handle
 * (`/register` and `/welcome`). Four surfaces, one pair of numbers.
 */
export const USERNAME_MIN_LENGTH = 3;
export const USERNAME_MAX_LENGTH = 20;

/** Rejection for a handle outside the bounds. */
export const USERNAME_LENGTH_MESSAGE = "Username must be between 3 and 20 characters long.";
/** Rejection for a handle carrying anything outside the allowed charset. */
export const USERNAME_CHARACTERS_MESSAGE =
  "Username can only contain letters, numbers, underscores, and hyphens.";
/** Rejection for trying to mutate Better Auth's derived display handle on its own. */
export const USERNAME_CANONICAL_WRITE_MESSAGE =
  "Change a handle through the username field, not the display username field.";

/**
 * The canonical stored and displayed handle form.
 *
 * Handles are ASCII-only, so locale-independent lowercasing is sufficient.
 * Callers still validate the raw value: uppercase input is accepted and
 * normalised rather than forcing someone to retype an otherwise valid handle.
 */
export function normalizeUsername(username: string): string {
  return username.toLowerCase();
}

/**
 * The handle charset. Anchored and without the `g` flag on purpose — `test` on
 * a global regex carries `lastIndex` between calls, which would make this
 * return alternating answers for the same input.
 */
const USERNAME_RE = /^[a-zA-Z0-9_-]+$/;

/** Whether a handle carries only the allowed characters. Says nothing about length. */
export function isAllowedUsernameCharset(username: string): boolean {
  return USERNAME_RE.test(username);
}

/**
 * The first rule an already-trimmed handle violates, or `null`.
 *
 * Length before charset, because that is the order a person fixes them in and
 * the order both forms have always reported. Presence is *not* checked here:
 * an empty handle is a missing field, which is the browser form's own policy
 * (the server never sees a partially-filled form), so
 * `apps/web/src/lib/auth-validation.ts` owns that message and delegates the
 * rest here.
 */
export function usernameRuleViolation(username: string): string | null {
  if (username.length < USERNAME_MIN_LENGTH || username.length > USERNAME_MAX_LENGTH) {
    return USERNAME_LENGTH_MESSAGE;
  }
  if (!isAllowedUsernameCharset(username)) return USERNAME_CHARACTERS_MESSAGE;
  return null;
}

// --------------------------------------------------------------------------
// Legal acceptance
// --------------------------------------------------------------------------

/**
 * The machine-readable version of the Legal documents
 * accepted at sign-up. The legal pages render the same date as
 * `legal_terms_updated` / `legal_privacy_updated`; this value is what the
 * database stores so consent can be demonstrated without parsing prose.
 */
export const LEGAL_VERSION = "2026-09-06";

/**
 * Rejection for an email/password sign-up that did not record consent. The
 * wording names the two documents, not the internal "legal" model, because
 * this exact string is a key of `apps/web/src/lib/auth-error-message.ts`.
 */
export const LEGAL_ACCEPTANCE_REQUIRED_MESSAGE =
  "You must accept the Terms of Service and Privacy Policy to create an account.";

/**
 * Refusal for a signed-in account whose recorded consent is absent or not
 * `LEGAL_VERSION`. Distinct from the sign-up string above, which talks about
 * creating an account: by the time this one is reached the account exists and
 * the ask is to accept the current documents before carrying on.
 */
export const LEGAL_CONSENT_REQUIRED_MESSAGE =
  "You must accept the current Terms of Service and Privacy Policy to continue.";

/**
 * Whether a recorded acceptance is the current one.
 *
 * The single reader of "is this account's consent good?", shared by the REST
 * gate in packages/api and the web app's consent dialog so the server and the
 * browser cannot disagree about who has to be asked. Absent evidence is not
 * consent: an account created before the record existed, or through a path
 * that could not carry it, reads as stale here.
 */
export function hasCurrentLegalConsent(consent: {
  legalAcceptedAt?: Date | string | null;
  legalVersion?: string | null;
}): boolean {
  return Boolean(consent.legalAcceptedAt) && consent.legalVersion === LEGAL_VERSION;
}

// --------------------------------------------------------------------------
// Onboarding completeness
// --------------------------------------------------------------------------

/**
 * Refusal for a signed-in account that never finished onboarding — no claimed
 * handle, or no date of birth old enough for {@link MINIMUM_AGE_YEARS}.
 * Distinct from the sign-up strings above, which talk about creating an
 * account: by the time this one is reached the account exists, and the ask is
 * to finish `/welcome` before carrying on.
 */
export const ONBOARDING_REQUIRED_MESSAGE =
  "You must finish setting up your account before you can do that.";

/**
 * Whether a session user has completed onboarding.
 *
 * OAuth and passkey sign-ups land with neither a handle nor a date of birth —
 * no form exists to put them in — so the web app holds them at `/welcome`
 * until both are declared (`needsCompletionAtom`). A client-side redirect is a
 * courtesy anyone can skip, so this is the half that holds: the REST
 * session gate in packages/api reads it off the session user
 * fresh on every request, the same way it reads `hasCurrentLegalConsent`, and
 * an incomplete account gets FORBIDDEN rather than reaching a product route by
 * calling it directly.
 *
 * `dateOfBirth` arrives on the session user as whatever the adapter handed
 * back — a `Date` for the timestamp column, or an ISO string — so it is run
 * through {@link parseDateOfBirthParts} rather than compared raw, and the age
 * check reuses {@link isAtLeastYearsOld} so the 15+ boundary cannot differ
 * between the write hook and this read.
 */
export function hasCompletedOnboarding(
  user: {
    username?: string | null;
    dateOfBirth?: unknown;
  },
  today: Date = new Date(),
): boolean {
  if (!user.username) return false;
  const dob = parseDateOfBirthParts(user.dateOfBirth);
  if (!dob) return false;
  return isAtLeastYearsOld(dob, MINIMUM_AGE_YEARS, today);
}

// --------------------------------------------------------------------------
// The NUL character
// --------------------------------------------------------------------------

/**
 * Rejection for any text people write that carries U+0000. Postgres cannot
 * store the null character in a text column, so refusing it with a sentence is
 * the difference between a clear validation error now and a database error
 * after the move. Search queries are deliberately exempt: a NUL in a query
 * answers "no matches", not this rejection.
 */
export const NULL_CHARACTER_MESSAGE =
  "That text contains a character we can't save. Please remove it and try again.";

/**
 * Whether a string carries U+0000. Stated once here because both enforcement
 * halves read it: the REST input schemas in `packages/api` (through the one
 * shared Zod rule there) and the Better Auth profile hooks in this package.
 */
export function containsNullCharacter(value: string): boolean {
  return value.includes("\u0000");
}

// --------------------------------------------------------------------------
// Display name
// --------------------------------------------------------------------------

/**
 * Long enough for a full name, short enough that every feed row, thread and
 * DM list repeating it stays cheap. Counted in UTF-16 code units, like the bio.
 */
export const NAME_MAX_LENGTH = 50;

/** Rejection for a display name over {@link NAME_MAX_LENGTH}. */
export const NAME_TOO_LONG_MESSAGE = "Your display name must be 50 characters or fewer.";

/** Rejection for a display name {@link isReadableName} refuses. */
export const NAME_CHARACTERS_MESSAGE =
  "Your display name contains hidden characters. Please type it instead of pasting it.";

/** Control characters, and the marks and overrides that reorder the text around a name. */
const FORBIDDEN_NAME_CHARACTER = /[\p{Cc}\p{Bidi_Control}]/u;
/** Only spaces, format characters, fillers and blank glyphs: nothing anyone can see. */
const INVISIBLE_NAME = /^[\s\p{Cf}\p{Default_Ignorable_Code_Point}\u2800\u{1D159}]+$/u;

/**
 * Whether a name reads as what it is: nothing hidden that reorders the text
 * around it, and something to see. Other invisible characters are fine beside
 * visible ones: a family emoji, the flag of England, Persian and Hindi need
 * them. An empty name passes, since presence is the form's rule.
 */
export function isReadableName(name: string): boolean {
  return !FORBIDDEN_NAME_CHARACTER.test(name) && !INVISIBLE_NAME.test(name);
}

/** The first rule a display name violates, or `null`. Callers decide whether to trim first. */
export function nameRuleViolation(name: string): string | null {
  if (name.length > NAME_MAX_LENGTH) return NAME_TOO_LONG_MESSAGE;
  return isReadableName(name) ? null : NAME_CHARACTERS_MESSAGE;
}

/**
 * A name made storable, for the create path only (OAuth and One Tap sign-ups
 * must not fail on a provider's name): forbidden characters dropped, then cut to
 * the bound, never on half of a surrogate pair. Empty when nothing can be seen,
 * which shows as the handle.
 */
export function truncateName(name: string): string {
  const kept = name.split(FORBIDDEN_NAME_CHARACTER).join("");
  const cut = kept.slice(0, NAME_MAX_LENGTH).replace(/[\uD800-\uDBFF]+$/, "");
  return isReadableName(cut) ? cut : "";
}

// --------------------------------------------------------------------------
// Bio
// --------------------------------------------------------------------------

/**
 * Short enough to stay a one-line strapline rather than a second post.
 *
 * Counted in UTF-16 code units rather than grapheme clusters, matching what
 * `String.length` gives the enforcing hook. An emoji costing two is a rough
 * edge, but it is one both the counter and the check share — which is the
 * property that matters.
 */
export const BIO_MAX_LENGTH = 160;

/** Rejection for a bio over {@link BIO_MAX_LENGTH}. */
export const BIO_TOO_LONG_MESSAGE = "Your bio must be 160 characters or fewer.";

/** Whether a bio fits. Callers decide whether to trim first — the two sides differ, deliberately. */
export function isBioWithinLimit(bio: string): boolean {
  return bio.length <= BIO_MAX_LENGTH;
}

// --------------------------------------------------------------------------
// Stored preferences
// --------------------------------------------------------------------------

/** The themes the settings page offers and the server will accept. */
export const THEME_PREFERENCES = ["light", "dark", "system"] as const;
/** The locales the settings page offers and the server will accept. */
export const LOCALE_PREFERENCES = ["en", "fr"] as const;

/** A valid `themePreference` value. */
export type ThemePreference = (typeof THEME_PREFERENCES)[number];
/** A valid `localePreference` value. */
export type LocalePreference = (typeof LOCALE_PREFERENCES)[number];

/** Whether an untrusted value is one of the stored theme preferences. */
export function isThemePreference<Value>(value: Value): value is Value & ThemePreference {
  return THEME_PREFERENCES.some((preference) => Object.is(preference, value));
}

/** Whether an untrusted value is one of the stored locale preferences. */
export function isLocalePreference<Value>(value: Value): value is Value & LocalePreference {
  return LOCALE_PREFERENCES.some((preference) => Object.is(preference, value));
}

/**
 * A first sign-up through Google, Discord or Twitch is refused while the provider
 * reports the email address as unverified (`./social.ts`). The code is the
 * `?error=` value the browser lands on; the web maps it to a translated message.
 */
export const UNVERIFIED_PROVIDER_EMAIL_CODE = "provider_email_unverified";
export const UNVERIFIED_PROVIDER_EMAIL_MESSAGE =
  "Your email address isn't verified with that provider yet. Verify it there, then sign in again.";

/** Rejection for a theme outside {@link THEME_PREFERENCES}. */
export const THEME_PREFERENCE_INVALID_MESSAGE = "Please choose a valid theme.";
/** Rejection for a locale outside {@link LOCALE_PREFERENCES}. */
export const LOCALE_PREFERENCE_INVALID_MESSAGE = "Please choose a valid language.";

// --------------------------------------------------------------------------
// Account deletion
// --------------------------------------------------------------------------

/**
 * Asking to delete an account deactivates it at once and purges it this many
 * days later. Signing in during that time cancels the deletion (owner
 * decision, 2026-12-19). The server stores the resulting date, so changing the
 * constant never moves an account already scheduled.
 */
export const ACCOUNT_DELETION_GRACE_DAYS = 30;
/** The reminder email goes out this many days before the purge. */
export const ACCOUNT_DELETION_REMINDER_DAYS = 3;
/** The answer to a request from a login older than ten minutes; the settings dialog keys on it. */
export const ACCOUNT_DELETION_FRESH_LOGIN_MESSAGE = "Sign in again to delete your account.";
/** The answer to a moderator, staff member or admin: the role goes back first (docs/product.md). */
export const ACCOUNT_DELETION_STAFF_MESSAGE = "Hand back your moderation role first.";
/**
 * Set (readable by page script, no secret in it) by the sign-in that cancelled a
 * pending deletion, so the app can say so once. The app clears it after showing it.
 */
export const DELETION_CANCELLED_COOKIE = "mytuums_deletion_cancelled";
