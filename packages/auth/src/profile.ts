/**
 * The Better Auth half of the editable-profile rules, wired in via
 * `databaseHooks` in `./index.ts` alongside `./dob.ts` (and deliberately NOT in
 * `./testing.ts`, for the same reason: fixtures are allowed to mint rows a
 * test needs).
 *
 * These fields are `additionalFields`, which default to `input: true` — a
 * client can put any string in any of them through `updateUser`. Nothing else
 * validates them: the column types are all bare `text`, and the web app's
 * checks are a courtesy that anyone can skip by calling the endpoint directly.
 * This hook is the only place the rules actually hold.
 *
 * The shared half — the bio limit, the preference lists, and the sentences a
 * rejection carries — is stated in `./rules.js`, which the browser reads too
 * (`@my-tuums/auth/rules`). What stays here is server authority: the
 * `APIError` translation, and the two image protections below, which exist
 * because this hook sees writes no client should be making at all rather than
 * because a form needs to check the same thing.
 */
import { APIError } from "better-auth/api";
import {
  BIO_TOO_LONG_MESSAGE,
  containsNullCharacter,
  isBioWithinLimit,
  isLocalePreference,
  isThemePreference,
  LOCALE_PREFERENCE_INVALID_MESSAGE,
  NAME_TOO_LONG_MESSAGE,
  nameRuleViolation,
  NULL_CHARACTER_MESSAGE,
  THEME_PREFERENCE_INVALID_MESSAGE,
  truncateName,
} from "./rules.js";

/** Message for any attempt to set an image field by hand — uploads are the only legitimate writer. */
export const MANAGED_IMAGE_MESSAGE = "Profile images are set by uploading a file.";

export type BetterAuthFieldValue = string | number | boolean | Date | object | null | undefined;

export interface ProfileFieldWrite {
  name?: BetterAuthFieldValue;
  bio?: BetterAuthFieldValue;
  username?: BetterAuthFieldValue;
  displayUsername?: BetterAuthFieldValue;
  image?: BetterAuthFieldValue;
  bannerImage?: BetterAuthFieldValue;
  imageOriginal?: BetterAuthFieldValue;
  bannerImageOriginal?: BetterAuthFieldValue;
  themePreference?: BetterAuthFieldValue;
  localePreference?: BetterAuthFieldValue;
  isPrivate?: BetterAuthFieldValue;
}

/** Absent in the sense every one of these rules means: nothing to check. */
const isBlank = <Value>(value: Value): boolean =>
  value === undefined || value === null || value === "";

/** The text of a string, or null for anything else, without a runtime `typeof` branch. */
export function stringFieldValue<Value>(value: Value): string | null {
  return Object.prototype.toString.call(value) === "[object String]"
    ? String.prototype.valueOf.call(value)
    : null;
}

const isBlankOrString = <Value>(value: Value): boolean =>
  isBlank(value) || stringFieldValue(value) !== null;

const isBoolean = <Value>(value: Value): boolean =>
  Object.prototype.toString.call(value) === "[object Boolean]";

function assertPreference<Value>(
  value: Value,
  isAllowed: (candidate: Value) => boolean,
  message: string,
): void {
  if (isBlank(value)) return;
  if (!isAllowed(value)) {
    throw new APIError("BAD_REQUEST", { message });
  }
}

/**
 * No client may write any image column through Better Auth: the upload
 * procedure writes them through Drizzle, which skips these hooks, so a non-blank
 * value reaching a hook is illegitimate by construction. The original-image
 * columns are also declared `input: false`, and Better Auth's own input parser
 * rejects those before they reach a hook, so for them this is defense-in-depth
 * against an upstream change. Rendering a client-chosen URL would let any account
 * make every viewer's browser contact a host it controls.
 */
function assertNoClientImageWrite<Value>(value: Value): void {
  if (!isBlank(value)) {
    throw new APIError("BAD_REQUEST", { message: MANAGED_IMAGE_MESSAGE });
  }
}

/**
 * The shortened display name for the create path, or `null` when the value is
 * absent, not a string, or already fits — i.e. when nothing needs rewriting.
 */
export function shortenedName(user: ProfileFieldWrite): string | null {
  const name = stringFieldValue(user.name);
  if (name === null) return null;
  const shortened = truncateName(name);
  return shortened === name ? null : shortened;
}

/**
 * Refuses U+0000 in any text field this hook owns. Postgres cannot store the
 * character. Run
 * before the length checks so a NUL gets the sentence about the character,
 * not a misleading length complaint.
 */
function assertNoNullCharacter<Value>(value: Value): void {
  const text = stringFieldValue(value);
  if (text !== null && containsNullCharacter(text)) {
    throw new APIError("BAD_REQUEST", { message: NULL_CHARACTER_MESSAGE });
  }
}

/**
 * The rule Better Auth runs before a user row is created or updated, beside
 * `validateDateOfBirthHook`.
 *
 * Every check returns early on an absent value, because this hook sees *partial*
 * updates: someone changing only their display name arrives here with `bio`,
 * `themePreference` and the rest all undefined, and treating absence as a
 * violation would reject every unrelated write.
 *
 * Not `async`, and returning `Promise.resolve()` explicitly — same reason as
 * `./dob.ts`: the rules are synchronous, Better Auth's hook type demands a
 * promise, and `require-await` forbids an `async` function with nothing to
 * await. The named write contract keeps the fields this module owns explicit;
 * the index module composes it with the date-of-birth contract.
 */
export function validateProfileFieldsHook(user: ProfileFieldWrite): Promise<void> {
  if (!isBlankOrString(user.username) || !isBlankOrString(user.displayUsername)) {
    throw new APIError("BAD_REQUEST", { message: "A handle must be text." });
  }
  // `null` means public; anything else Postgres would refuse with a 500.
  if (user.isPrivate !== undefined && user.isPrivate !== null && !isBoolean(user.isPrivate)) {
    throw new APIError("BAD_REQUEST", { message: "Account privacy must be true or false." });
  }

  // A handle's charset rule already refuses U+0000, but the same sentence as
  // name and bio keeps one rejection for one character.
  assertNoNullCharacter(user.username);
  assertNoNullCharacter(user.name);
  assertNoNullCharacter(user.bio);

  // Measured untrimmed, unlike the browser's counterpart: what this hook is
  // about to store is exactly what arrived, so that is what has to fit.
  if (!isBlank(user.bio)) {
    const bio = stringFieldValue(user.bio);
    if (bio === null || !isBioWithinLimit(bio)) {
      throw new APIError("BAD_REQUEST", { message: BIO_TOO_LONG_MESSAGE });
    }
  }

  if (!isBlank(user.name)) {
    const name = stringFieldValue(user.name);
    const violation = name === null ? NAME_TOO_LONG_MESSAGE : nameRuleViolation(name);
    if (violation !== null) throw new APIError("BAD_REQUEST", { message: violation });
  }

  assertNoClientImageWrite(user.image);
  assertNoClientImageWrite(user.bannerImage);
  // No legitimate client write ever touches these — see the helper's comment.
  assertNoClientImageWrite(user.imageOriginal);
  assertNoClientImageWrite(user.bannerImageOriginal);

  assertPreference(user.themePreference, isThemePreference, THEME_PREFERENCE_INVALID_MESSAGE);
  assertPreference(user.localePreference, isLocalePreference, LOCALE_PREFERENCE_INVALID_MESSAGE);

  return Promise.resolve();
}
