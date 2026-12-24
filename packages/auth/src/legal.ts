/**
 * The Better Auth half of the legal acceptance rule.
 *
 * Unlike the date-of-birth and profile hooks, this rule is not only "reject a
 * present value that is invalid". Email/password sign-up is the one path that
 * presents the consent box, so the hook requires both fields on that path.
 * OAuth and passkey sign-ups are handled by the web app's global legal consent
 * dialog after sign-in, which records consent through `update-user`; requiring
 * legal consent on every create would break them.
 */
import { APIError } from "better-auth/api";
import { stringFieldValue, type BetterAuthFieldValue } from "./profile.js";
import {
  LEGAL_ACCEPTANCE_REQUIRED_MESSAGE,
  LEGAL_CONSENT_REQUIRED_MESSAGE,
  LEGAL_VERSION,
} from "./rules.js";

export interface LegalAcceptanceWrite {
  legalAcceptedAt?: BetterAuthFieldValue;
  legalVersion?: BetterAuthFieldValue;
}

type LegalHookContext = { path?: string } | null;

/** A readable date between 1970 and 9999: Postgres refuses some that JavaScript accepts. */
function isDateValue<Value>(value: Value): boolean {
  // Anything else, and an unreadable date, has no year.
  const date = value instanceof Date ? value : new Date(stringFieldValue(value) ?? "");
  const year = date.getUTCFullYear();
  return year >= 1970 && year <= 9999;
}

/**
 * The rule Better Auth runs before a user row is created.
 *
 * It only enforces on `/sign-up/email`, the one creation path that can and
 * must carry consent. Existing accounts and partial updates pass untouched;
 * the columns are nullable so accounts created before this change remain
 * `NULL` rather than being retroactively marked as accepted.
 */
export function validateLegalAcceptanceHook(
  user: LegalAcceptanceWrite,
  context: LegalHookContext,
): Promise<void> {
  if (context?.path !== "/sign-up/email") return Promise.resolve();

  if (user.legalVersion !== LEGAL_VERSION || !isDateValue(user.legalAcceptedAt)) {
    throw new APIError("BAD_REQUEST", { message: LEGAL_ACCEPTANCE_REQUIRED_MESSAGE });
  }

  return Promise.resolve();
}

/**
 * The consent a user write carries, if any. Both fields are client input, so only
 * the current documents can be accepted and the recorded time is always the
 * server's. A write that sends neither field passes with nothing to stamp.
 */
export function stampLegalConsent(user: LegalAcceptanceWrite) {
  const { legalAcceptedAt, legalVersion } = user;
  if (legalAcceptedAt === undefined && legalVersion === undefined) return {};

  const readable = legalAcceptedAt === undefined || isDateValue(legalAcceptedAt);
  if (legalVersion !== LEGAL_VERSION || !readable) {
    throw new APIError("BAD_REQUEST", { message: LEGAL_CONSENT_REQUIRED_MESSAGE });
  }
  return { legalAcceptedAt: new Date() };
}
