/**
 * The caller's own account, for app clients: its state, the actions it may
 * owe (legal consent, finishing onboarding) and self-serve deletion.
 *
 * Built from `sessionProcedure`: an account that still owes consent or
 * onboarding must reach exactly these. Writes go through Better Auth's own
 * endpoints acting as the caller (`sessionHeaders`), so the user-field hooks
 * in `packages/auth` remain the single enforcement point. The web reaches the
 * same actions through its auth client and these procedures.
 */
import { ORPCError } from "@orpc/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { session as sessionTable } from "@my-tuums/db/schema";
import { authRefusal, deleteAccountNow, sessionHeaders } from "@my-tuums/auth/app-sessions";
import {
  DOB_INVALID_MESSAGE,
  DOB_UNDER_AGE_MESSAGE,
  hasCompletedOnboarding,
  hasCurrentLegalConsent,
  isAtLeastYearsOld,
  isDeliverableEmail,
  LEGAL_VERSION,
  LOCALE_PREFERENCES,
  normalizeUsername,
  parseDateOfBirthParts,
  parseDateOnlyParts,
  USERNAME_CHARACTERS_MESSAGE,
  USERNAME_LENGTH_MESSAGE,
  usernameRuleViolation,
} from "@my-tuums/auth/rules";
import { CLIENT_LEGAL } from "./client-constants.js";
import type { Context } from "./context.js";
import { endSessionStreams } from "./message-events.js";
import { SessionUser } from "./outputs.js";
import { rateLimit, sessionProcedure } from "./procedures.js";
import { RATE_LIMITS } from "./rate-limit.js";

/** How recent a web sign-in must be to delete an account whose email cannot receive mail. */
export const FRESH_SIGN_IN_MS = 10 * 60_000;

export const AccountState = z.object({
  user: SessionUser,
  emailVerified: z.boolean(),
  role: z.string(),
  legal: z.object({
    /** True when the account must accept `currentVersion` before anything else works. */
    required: z.boolean(),
    currentVersion: z.string(),
    acceptedVersion: z.string().nullable(),
    acceptedAt: z.date().nullable(),
    termsPath: z.string(),
    privacyPath: z.string(),
  }),
  onboarding: z.object({
    /** True when the account must claim a handle or declare a date of birth first. */
    required: z.boolean(),
    missing: z.array(z.enum(["username", "dateOfBirth"])),
  }),
  ban: z.object({
    banned: z.boolean(),
    expiresAt: z.date().nullable(),
    reason: z.string().nullable(),
  }),
  /** How `account.requestDeletion` will confirm: an emailed link, or a fresh web sign-in. */
  deletionConfirmation: z.enum(["email", "fresh-sign-in"]),
});

type Account = NonNullable<Context["session"]>["user"];

/** The fields `completeOnboarding` hands Better Auth's update endpoint. */
interface OnboardingWrite {
  username?: string;
  dateOfBirth?: Date;
}

function currentUser(context: Context): Account {
  const user = context.session?.user;
  if (!user) throw new ORPCError("UNAUTHORIZED");
  return user;
}

function requireAuth(context: Context) {
  if (!context.auth) throw new ORPCError("SERVICE_UNAVAILABLE");
  return context.auth;
}

/** Headers acting as the caller's own session, for Better Auth's endpoints. */
async function asCaller(context: Context, locale: "en" | "fr" = "en") {
  const token = context.session?.session.token;
  if (!token) throw new ORPCError("UNAUTHORIZED");
  return sessionHeaders(requireAuth(context), token, locale);
}

function accountState(user: Account) {
  const missing: ("username" | "dateOfBirth")[] = [];
  if (!user.username) missing.push("username");
  const dob = parseDateOfBirthParts(user.dateOfBirth);
  if (!dob || !isAtLeastYearsOld(dob)) missing.push("dateOfBirth");
  const banned =
    user.banned === true && (!user.banExpires || user.banExpires.getTime() > Date.now());
  return {
    user,
    emailVerified: user.emailVerified,
    role: user.role ?? "user",
    legal: {
      required: !hasCurrentLegalConsent(user),
      currentVersion: LEGAL_VERSION,
      acceptedVersion: user.legalVersion ?? null,
      acceptedAt: user.legalAcceptedAt ?? null,
      termsPath: CLIENT_LEGAL.termsPath,
      privacyPath: CLIENT_LEGAL.privacyPath,
    },
    onboarding: { required: !hasCompletedOnboarding(user), missing },
    ban: {
      banned,
      expiresAt: banned ? (user.banExpires ?? null) : null,
      reason: banned ? (user.banReason ?? null) : null,
    },
    deletionConfirmation: isDeliverableEmail(user.email)
      ? ("email" as const)
      : ("fresh-sign-in" as const),
  };
}

/** The stable reason for each account-rule rejection a client can render. */
const RULE_CODES = new Map([
  [USERNAME_LENGTH_MESSAGE, "USERNAME_INVALID_LENGTH"],
  [USERNAME_CHARACTERS_MESSAGE, "USERNAME_INVALID_CHARACTERS"],
  [DOB_INVALID_MESSAGE, "DATE_OF_BIRTH_INVALID"],
  [DOB_UNDER_AGE_MESSAGE, "UNDER_MINIMUM_AGE"],
]);

function ruleRejection(message: string) {
  return new ORPCError("BAD_REQUEST", {
    message,
    data: { code: RULE_CODES.get(message) ?? "VALIDATION_FAILED" },
  });
}

/** Turns a Better Auth refusal into this API's error, keeping its stable reason. */
function fromAuthError(error: Error): ORPCError<string, unknown> {
  const refusal = authRefusal(error);
  if (!refusal) return new ORPCError("INTERNAL_SERVER_ERROR");
  if (refusal.code === "USERNAME_IS_ALREADY_TAKEN")
    return new ORPCError("CONFLICT", {
      message: refusal.message,
      data: { code: "USERNAME_TAKEN" },
    });
  return ruleRejection(refusal.message);
}

/** Closes every live stream of the account's sessions once they no longer exist. */
async function endAllStreams(context: Context, userId: string, sessionIds: readonly string[]) {
  for (const id of sessionIds) await endSessionStreams(context.messageNotifier, userId, id);
}

export const accountRouter = {
  /**
   * Who the caller is and what the account still owes. Call at startup and
   * after any `LEGAL_CONSENT_REQUIRED` or `ONBOARDING_REQUIRED` error.
   */
  state: sessionProcedure
    .use(rateLimit(RATE_LIMITS.read))
    .input(z.object({}).optional())
    .output(AccountState)
    .handler(({ context }) => accountState(currentUser(context))),

  /** Records acceptance of the current Terms of Service and Privacy Policy. */
  acceptLegal: sessionProcedure
    .use(rateLimit(RATE_LIMITS.write))
    .input(z.object({ version: z.string().max(64) }))
    .output(AccountState)
    .handler(async ({ input, context }) => {
      // The client names what it showed; a stale screen must not record consent to a newer text.
      if (input.version !== LEGAL_VERSION)
        throw new ORPCError("CONFLICT", {
          message: "The legal documents changed. Show the current version and ask again.",
          data: { code: "LEGAL_VERSION_OUTDATED" },
        });
      const auth = requireAuth(context);
      try {
        await auth.api.updateUser({
          headers: await asCaller(context),
          body: { legalAcceptedAt: new Date(), legalVersion: LEGAL_VERSION },
        });
      } catch (error) {
        throw error instanceof Error ? fromAuthError(error) : error;
      }
      const updated = await auth.api.getSession({ headers: await asCaller(context) });
      if (!updated) throw new ORPCError("UNAUTHORIZED");
      return accountState(updated.user);
    }),

  /**
   * Claims a handle and/or declares a date of birth (`YYYY-MM-DD`): what an
   * OAuth or passkey sign-up still owes. First-time onboarding normally
   * happens on the authorize page; this is for an app that finds it owed.
   */
  completeOnboarding: sessionProcedure
    .use(rateLimit(RATE_LIMITS.write))
    .input(
      z
        .object({
          username: z.string().trim().max(64).optional(),
          dateOfBirth: z.string().trim().max(32).optional(),
        })
        .refine((value) => value.username !== undefined || value.dateOfBirth !== undefined, {
          message: "Provide a username, a date of birth, or both.",
        }),
    )
    .output(AccountState)
    .handler(async ({ input, context }) => {
      const body: OnboardingWrite = {};
      if (input.username !== undefined) {
        const violation = usernameRuleViolation(input.username);
        if (violation) throw ruleRejection(violation);
        body.username = normalizeUsername(input.username);
      }
      if (input.dateOfBirth !== undefined) {
        const parts = parseDateOnlyParts(input.dateOfBirth);
        if (!parts) throw ruleRejection(DOB_INVALID_MESSAGE);
        if (!isAtLeastYearsOld(parts)) throw ruleRejection(DOB_UNDER_AGE_MESSAGE);
        body.dateOfBirth = new Date(Date.UTC(parts.y, parts.m - 1, parts.d));
      }
      const auth = requireAuth(context);
      try {
        await auth.api.updateUser({ headers: await asCaller(context), body });
      } catch (error) {
        throw error instanceof Error ? fromAuthError(error) : error;
      }
      const updated = await auth.api.getSession({ headers: await asCaller(context) });
      if (!updated) throw new ORPCError("UNAUTHORIZED");
      return accountState(updated.user);
    }),

  /**
   * Starts self-serve deletion. For an address that can receive mail, emails
   * a one-hour link to the web page that states what is deleted and confirms
   * it (`email`). Otherwise the caller may confirm at once only from a web
   * session signed in within ten minutes (`confirm`); anyone else must sign
   * in again on the web first (`reauthenticate`).
   */
  requestDeletion: sessionProcedure
    .use(rateLimit(RATE_LIMITS.accountDeletion))
    .input(z.object({ locale: z.enum(LOCALE_PREFERENCES).optional() }).optional())
    .output(z.object({ method: z.enum(["email", "confirm", "reauthenticate"]) }))
    .handler(async ({ input, context }) => {
      const user = currentUser(context);
      if (isDeliverableEmail(user.email)) {
        try {
          await requireAuth(context).api.deleteUser({
            headers: await asCaller(context, input?.locale),
            body: {},
          });
        } catch (error) {
          throw error instanceof Error ? fromAuthError(error) : error;
        }
        return { method: "email" as const };
      }
      const active = context.session?.session;
      const fresh =
        active !== undefined &&
        !active.clientId &&
        Date.now() - active.createdAt.getTime() < FRESH_SIGN_IN_MS;
      return { method: fresh ? ("confirm" as const) : ("reauthenticate" as const) };
    }),

  /**
   * Deletes the caller's account. With the emailed `token`, Better Auth checks
   * it belongs to this account's session. Without one, only an account that
   * cannot receive mail, on a fresh web sign-in, may delete. Every session is
   * revoked and their live streams closed; the row's deletion cascades and
   * schedules storage and Stream cleanup through the existing durable paths.
   */
  confirmDeletion: sessionProcedure
    .use(rateLimit(RATE_LIMITS.write))
    .input(z.object({ token: z.string().min(16).max(128).optional() }).optional())
    .output(z.object({ deleted: z.boolean() }))
    .handler(async ({ input, context }) => {
      const user = currentUser(context);
      const auth = requireAuth(context);
      const sessions = await context.db
        .select({ id: sessionTable.id })
        .from(sessionTable)
        .where(eq(sessionTable.userId, user.id));
      if (input?.token) {
        try {
          await auth.api.deleteUser({
            headers: await asCaller(context),
            body: { token: input.token },
          });
        } catch (error) {
          if (error instanceof Error && authRefusal(error)?.status === 404)
            throw new ORPCError("BAD_REQUEST", {
              message: "This deletion link is invalid or has expired. Request a new one.",
              data: { code: "INVALID_DELETION_TOKEN" },
            });
          throw error instanceof Error ? fromAuthError(error) : error;
        }
      } else {
        const active = context.session?.session;
        const allowed =
          !isDeliverableEmail(user.email) &&
          active !== undefined &&
          !active.clientId &&
          Date.now() - active.createdAt.getTime() < FRESH_SIGN_IN_MS;
        if (!allowed)
          throw new ORPCError("FORBIDDEN", {
            message: "Confirm the deletion from the link in your email, or sign in again first.",
            data: { code: "REAUTHENTICATION_REQUIRED" },
          });
        await deleteAccountNow(auth, user.id);
      }
      await endAllStreams(
        context,
        user.id,
        sessions.map((row) => row.id),
      );
      return { deleted: true };
    }),
};
