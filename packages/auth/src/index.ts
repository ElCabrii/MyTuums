import { clientIpOptions } from "./client-ip.js";
import type { AuthRateLimitStorage } from "./rate-limit-storage.js";
import { BASE_ERROR_CODES, betterAuth } from "better-auth";
import { APIError, createAuthMiddleware, isAPIError } from "better-auth/api";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { admin, bearer, lastLoginMethod, oneTap, twoFactor, username } from "better-auth/plugins";
import { passkey } from "@better-auth/passkey";
import { i18n } from "@better-auth/i18n";
import type { PgDatabase } from "@my-tuums/db";
import { cancelAccountDeletionPg } from "@my-tuums/db/account-deletion";
import { stampJoinBadgesPg } from "@my-tuums/db/stamp-join-badges";
import type { OAuthCredentials } from "./env.js";
import { validateDateOfBirthHook } from "./dob.js";
import { shortenedName, stringFieldValue, validateProfileFieldsHook } from "./profile.js";
import { stampLegalConsent, validateLegalAcceptanceHook } from "./legal.js";
import { NATIVE_SESSION_SECONDS } from "./native.js";
import { rejectBrokenText } from "./null-characters.js";
import {
  DELETION_CANCELLED_COOKIE,
  isAllowedUsernameCharset,
  isLocalePreference,
  isPlaceholderEmail,
  normalizeUsername,
  USERNAME_CANONICAL_WRITE_MESSAGE,
  USERNAME_MAX_LENGTH,
  USERNAME_MIN_LENGTH,
} from "./rules.js";
import {
  existingAccountEmail,
  localeFromRequest,
  otpEmail,
  passwordResetEmail,
  type OutgoingEmail,
  verificationEmail,
} from "./email.js";
import { fr } from "./i18n.js";
import { createSocialProviders, refuseUnverifiedProviderSignUp } from "./social.js";

/**
 * Every rule that must hold before a user row is written, in one hook because
 * Better Auth takes exactly one `before` per operation.
 *
 * Composed rather than merged into a single function so each rule stays
 * separately readable and separately testable — `./dob.ts` and `./profile.ts`
 * are both pure and neither knows about the other. Order does not matter: they
 * validate disjoint fields, and the first violation throws.
 */
type AuthUserWrite = Parameters<typeof validateDateOfBirthHook>[0] &
  Parameters<typeof validateProfileFieldsHook>[0] &
  Parameters<typeof stampLegalConsent>[0] & {
    email?: unknown;
    username?: string | null;
    displayUsername?: string | null;
  };

const validateUserWrite = async (user: AuthUserWrite) => {
  await validateDateOfBirthHook(user);
  await validateProfileFieldsHook(user);
  const consent = stampLegalConsent(user);

  if (user.username !== undefined && user.username !== null) {
    const username = normalizeUsername(user.username);
    return { data: { ...consent, username, displayUsername: username } };
  }

  // The username plugin exposes displayUsername as an update-user input even
  // though MyTuums treats it as a derived column. Letting that field through
  // independently would give sessions and search a second, conflicting
  // handle. Supported handle changes always carry username and take the branch
  // above, which deliberately overwrites any supplied display value.
  if (user.displayUsername !== undefined) {
    throw new APIError("BAD_REQUEST", { message: USERNAME_CANONICAL_WRITE_MESSAGE });
  }

  return { data: consent };
};

/**
 * The create path also requires legal acceptance, which the update path must
 * NOT: consent is a condition of *creating* an account, and
 * `lastLoginMethod({ storeInDatabase: true })` updates the row it just made
 * from inside the same `/sign-up/email` request. Running the rule on that
 * update rejected it — the body is `{ lastLoginMethod }` and carries no
 * consent — which left `last_login_method` unset on every sign-up and logged
 * a Better Auth error on each one.
 *
 * A provider's picture is dropped here, for every provider and One Tap: stored,
 * its link would make each viewer's browser contact Google, Discord or Twitch.
 */
const validateUserCreate = async (
  user: AuthUserWrite,
  context: Parameters<typeof validateLegalAcceptanceHook>[1],
) => {
  // Before the shared rules: their consent check answers with the signed-in message.
  await validateLegalAcceptanceHook(user, context);
  const shortened = shortenedName(user);
  const changes = {
    ...(shortened !== null && { name: shortened }),
    ...(context?.path !== "/sign-up/email" && { image: null }),
  };
  const normalized = await validateUserWrite({ ...user, ...changes });
  return { data: { ...changes, ...normalized.data } };
};

/**
 * The shortest time a completed `/sign-up/email` takes. Only a new address
 * writes rows, and the difference would tell which addresses have an account.
 */
export const SIGN_UP_MINIMUM_MS = 1_000;

/** Nothing reads a provider's tokens after sign-in, so none is ever stored. */
const withoutProviderTokens = () =>
  Promise.resolve({
    data: {
      accessToken: null,
      refreshToken: null,
      idToken: null,
      accessTokenExpiresAt: null,
      refreshTokenExpiresAt: null,
    },
  });

export interface AuthOptions {
  db: PgDatabase;
  origin: string;
  secret: string;
  sendEmail: (email: OutgoingEmail) => Promise<void>;
  rateLimitEnabled?: boolean;
  /**
   * REQUIRED: the Postgres schema has no `rate_limit` table, so passing
   * Better Auth's database storage would fail at the first limited request.
   * Callers pass the Durable Object-backed storage they already build.
   */
  rateLimitStorage: AuthRateLimitStorage;
  providers?: { google?: OAuthCredentials; discord?: OAuthCredentials; twitch?: OAuthCredentials };
  /**
   * Set while MAINTENANCE_MODE is `writes-blocked`: the export and the copy need
   * a still database, so a read must not write on the side. No session is
   * refreshed, no expired session is deleted and no expired verification is swept.
   */
  disableSessionRefresh?: boolean;
  /**
   * Finishes a promise after the answer (`waitUntil`). With it, no answer waits
   * for mail, so its timing cannot tell whether an address has an account.
   * Without it, answers wait: tests read the mail as soon as they get one.
   */
  runInBackground?: (promise: Promise<unknown>) => void;
  /**
   * Receives the raw error behind each 5xx auth answer, in place of the bare
   * `auth_request_failed` log. It may hold SQL, recipients or tokens: log only
   * its class and codes.
   */
  onRequestError?: (cause: unknown) => void;
}

/** Bind auth to this environment's Postgres database, origin and mail transport. */
export function createAuth({ db, ...options }: AuthOptions) {
  return configureAuth({
    ...options,
    database: drizzleAdapter(db, { provider: "pg" }),
    onUserCreated: (id) => stampJoinBadgesPg(db, id),
    onSignedIn: (id) => cancelAccountDeletionPg(db, id),
  });
}

/** Shared with schema generation so its plugins and additional fields cannot drift. */
export function configureAuth({
  origin: webOrigin,
  secret,
  sendEmail,
  rateLimitEnabled = true,
  rateLimitStorage,
  providers = {},
  disableSessionRefresh = false,
  runInBackground,
  onRequestError,
  database,
  onUserCreated,
  onSignedIn,
}: Omit<AuthOptions, "db" | "rateLimitStorage"> & {
  database: ReturnType<typeof drizzleAdapter>;
  onUserCreated: (id: string) => Promise<void>;
  /** Resolves true when this sign-in cancelled a pending account deletion. */
  onSignedIn: (id: string) => Promise<boolean>;
  rateLimitStorage?: AuthRateLimitStorage;
}) {
  // customStorage is what keeps limits shared across isolates; without it Better Auth would count per isolate.
  if (rateLimitEnabled && !rateLimitStorage) {
    throw new Error("Rate limiting needs the shared rate-limit storage");
  }
  const passkeyRpId = new URL(webOrigin).hostname;
  const { socialProviders } = createSocialProviders(providers);
  const signUpMinimum = new WeakMap<Request, Promise<void>>();
  const reportRequestError = (cause: unknown) => {
    // The hook writes the event itself; a second bare one would double every failure.
    if (!onRequestError) {
      console.error({ event: "auth_request_failed" });
      return;
    }
    try {
      onRequestError(cause);
    } catch {
      // Reporting cannot replace the sanitized answer.
    }
  };
  return betterAuth({
    baseURL: webOrigin,
    secret,
    // Also the default TOTP issuer — this is the label that shows up beside the
    // code in an authenticator app, so without it every entry would read
    // "Better Auth" and be indistinguishable from any other app using it.
    appName: "MyTuums",

    database,

    // Dependency messages and arguments can contain SQL parameters, provider
    // responses and email capabilities. Keep severity without forwarding them.
    logger: {
      level: "warn",
      log(level) {
        // Bots, bad origins and expired states land here at "error", and Workers Issues
        // groups `console.error`. A real failure already reaches `onRequestError`.
        console.warn({ event: "auth_diagnostic", level: "warn", severity: level });
      },
    },
    onAPIError: {
      onError(error) {
        // Better Auth otherwise also uses a global logger in this path,
        // bypassing the configured logger for some API errors.
        if (!isAPIError(error)) {
          reportRequestError(error);
          // Better Call otherwise logs the original failure after this callback.
          // Its APIError path preserves a 500 without printing SQL or providers.
          throw new APIError("INTERNAL_SERVER_ERROR", {
            code: "INTERNAL_SERVER_ERROR",
            message: "Internal Server Error",
          });
        }
        if (error.statusCode >= 500) reportRequestError(error);
      },
    },

    // The session cookie cache is pinned OFF explicitly. It happens to be the
    // upstream default (`enabled: false`), but the guarantee is load-bearing:
    // the cached `GET /get-session` path serves the signed `session_data` cookie
    // WITHOUT re-validating the session token against the database
    // (better-auth/api/routes/session.mjs), so a revoked session would keep
    // authenticating for up to the cache cookie's lifetime — 5 minutes by
    // default (`cookieCache.maxAge`) — exactly the window
    // `revokeSessionsOnPasswordReset` below (and the moderation ban flow) exists
    // to close. Pinning it makes the config carry the guarantee rather than
    // inheriting it, so a future tweak here cannot silently re-enable the cache.
    // The cold-load splash the cache would shorten is already solved client-side
    // by the static splash in apps/web/index.html.
    session: {
      cookieCache: { enabled: false },
      disableSessionRefresh,
      // Without it, the read that finds an expired session deletes the row.
      deferSessionRefresh: disableSessionRefresh,
      // Which app and device a native login belongs to, so the sessions list
      // can name it (null for browser sessions). Written only by
      // `createNativeSession`, never from a request body.
      additionalFields: {
        clientPlatform: { type: "string", required: false, input: false },
        deviceName: { type: "string", required: false, input: false },
      },
    },

    // Without it, opening a password-reset link deletes every expired row.
    verification: { disableCleanup: disableSessionRefresh },

    emailAndPassword: {
      enabled: true,
      // The server's half of the rule apps/web/src/lib/auth-validation.ts already
      // enforces in the browser. It happened to match Better Auth's default
      // before; pinning it means changing one no longer silently diverges from
      // the other.
      minPasswordLength: 8,
      // On: a password sign-up creates the account and sends the verification
      // email, but issues NO session — and a password sign-in is rejected until
      // the email is verified (see `sendOnSignIn` below for the recovery resend).
      // An unverified password account therefore never holds a session, which is
      // what lets the existing session gates — the server page gate and
      // `protectedProcedure` in packages/api — cover every access path without a
      // separate `emailVerified` check (a blanket one would lock out OAuth
      // accounts whose provider returned an unverified email, which this config
      // deliberately leaves alone). Existing accounts were grandfathered by the
      // `email_verified = true` backfill migration so this flip did not lock
      // them out; see docs/security.md.
      requireEmailVerification: true,
      // Reset is the one moment the old password is known-or-likely-compromised;
      // leaving existing sessions alive would let whoever held the old password
      // (or the email inbox) keep acting as the user. Revoking every session
      // forces re-authentication everywhere, in the same class as the
      // two-factor plugin's account lockout.
      revokeSessionsOnPasswordReset: true,
      // The sign-up answer cannot say that the address has an account, so its
      // owner reads it in their mail. Better Auth runs this after the answer.
      onExistingUserSignUp: async ({ user }, request) => {
        // Anyone can sign up with someone else's address: one mail an hour.
        const budget = { window: 3600, max: 1 };
        const key = `existing-account-email:${user.id}`;
        if (rateLimitStorage && !(await rateLimitStorage.consume(key, budget)).allowed) return;
        // SAFETY: the row carries every field declared below; Better Auth's type names only its own.
        const { localePreference } = user as { localePreference?: string | null };
        const locale = isLocalePreference(localePreference)
          ? localePreference
          : localeFromRequest(request?.headers);
        await existingAccountEmail(webOrigin, locale)
          .then((content) => sendEmail({ to: user.email, ...content }))
          .catch(() => console.error({ event: "existing_account_email_failed" }));
      },
      sendResetPassword: async ({ user, url }, request) => {
        await sendEmail({
          to: user.email,
          ...(await passwordResetEmail(webOrigin, url, localeFromRequest(request?.headers))),
        });
      },
    },

    emailVerification: {
      sendOnSignUp: true,
      // The recovery path for an expired, lost, or never-arrived verification
      // link: an unverified password sign-in is rejected (above) AND re-sends the
      // verification email, so "try to sign in" is how someone asks for a new
      // link without a separate surface. The sign-in error this produces is
      // translated in apps/web/src/lib/auth-error-message.ts.
      sendOnSignIn: true,
      autoSignInAfterVerification: true,
      // Better Auth's signed-out resend awaits this and passes a failure on, and
      // only for an unverified account. So it never waits and never fails.
      sendVerificationEmail: async ({ user, url }, request) => {
        const sent = verificationEmail(webOrigin, url, localeFromRequest(request?.headers))
          .then((content) => sendEmail({ to: user.email, ...content }))
          .catch(() => console.error({ event: "verification_email_failed" }));
        if (runInBackground) runInBackground(sent);
        else await sent;
      },
    },

    socialProviders,

    account: {
      accountLinking: {
        enabled: true,
        // No provider is trusted, deliberately and explicitly. A trusted provider
        // makes Better Auth skip the provider's own "email verified" flag when a
        // sign-in's address matches an existing account, so a profile with an
        // unverified address could be attached to someone else's account. With
        // an empty list that flag is always read: a matching-email sign-in links
        // (silently, to a verified local account) only when the provider reports
        // the address verified, and is refused as "account not linked" otherwise.
        // A trusted provider also lets Settings link an unverified address.
        trustedProviders: [],
      },
    },

    user: {
      // Refuses a first Google/Discord/Twitch sign-up whose email the provider
      // reports unverified, before any row exists (see ./social.ts).
      validateUserInfo: refuseUnverifiedProviderSignUp,

      // Every one of these is `required: false`, and that is load-bearing rather
      // than a courtesy: Better Auth throws MISSING_FIELD at parse time for any
      // required field absent from the body, and OAuth sign-ups arrive with none
      // of them — required would break every social sign-up. The columns are
      // nullable for the same reason.
      additionalFields: {
        // The 15+ age rule's data, enforced by the hooks below (see ./dob.ts).
        // The web app holds accounts that never declared one at /welcome until
        // they do.
        dateOfBirth: { type: "date", required: false },

        // The editable profile (see ./profile.ts for the rules). `bannerImage`
        // is the banner's counterpart to Better Auth's own `image`, and both
        // hold a `/media/<key>` path written by the upload procedure.
        bio: { type: "string", required: false },
        bannerImage: { type: "string", required: false },

        // The untouched original of each upload, kept beside the display form
        // so a future crop/reposition editor has every pixel the user picked
        // (the display form is the browser-made WebP the feeds render).
        //
        // `input: false` — deliberately not client-writable, unlike every other
        // field here. The upload procedure is the ONLY legitimate writer, and it
        // writes through Drizzle, which bypasses hooks entirely; a client write
        // reaching this field is illegitimate by construction, so Better Auth
        // should not even accept it as input. `returned` stays default-true so
        // the session carries them to the settings page.
        imageOriginal: { type: "string", required: false, input: false },
        bannerImageOriginal: { type: "string", required: false, input: false },

        // Stored *defaults* for theme and language, not the live values. The
        // header and footer switchers still write to localStorage and the
        // PARAGLIDE_LOCALE cookie, which win on the device that set them; these
        // are what a device with no choice of its own falls back to, so a
        // preference follows someone to a new browser. See apps/web/src/atoms/
        // theme.ts and locale.ts for the resolution order.
        themePreference: { type: "string", required: false },
        localePreference: { type: "string", required: false },

        // Consent evidence for the Legal documents. The
        // email/password sign-up path requires both; existing accounts and
        // OAuth/passkey sign-ups leave them null until the web app's global
        // legal consent dialog records them. Only the current version is
        // accepted, and the stored time is the server's (./legal.ts).
        legalAcceptedAt: { type: "date", required: false },
        legalVersion: { type: "string", required: false },

        // Account privacy (issue #328): when true, posts/replies/follow lists
        // are visible only to the author and approved followers. Nullable for
        // the same OAuth reason as every other field here — null reads as
        // public (false) everywhere, so no backfill can lock anyone out.
        // Writable via `updateUser` (settings toggle); no hook validation
        // needed beyond the boolean type.
        isPrivate: { type: "boolean", required: false, defaultValue: false },

        // Account deletion (docs/product.md): written only by packages/api
        // (request, cancel, purge) and the sign-in hook below, never by a
        // client, and never part of a session response.
        deletionRequestedAt: { type: "date", required: false, input: false, returned: false },
        deletionScheduledFor: { type: "date", required: false, input: false, returned: false },
        deletionRemindedAt: { type: "date", required: false, input: false, returned: false },
      },
    },

    // After the body is parsed, before any endpoint handler (and any database work).
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        // See ./null-characters.ts for why this cannot live in databaseHooks.
        rejectBrokenText(ctx);
        if (ctx.path !== "/sign-up/email") return;
        // Better Auth creates no row for a registered address, so the create
        // hook below never judges that sign-up. Judging every one here is what
        // makes a refusal say nothing about the address.
        // SAFETY: unparsed JSON; every rule reads its fields as unknown values.
        const body = (ctx.body ?? {}) as Parameters<typeof validateUserCreate>[0];
        await validateUserCreate(body, ctx);
        // `42@discord.invalid` belongs to Discord account 42, whose own sign-up would then be
        // refused. Before any lookup, with the answer of any other invalid address.
        if (isPlaceholderEmail(stringFieldValue(body.email) ?? "")) {
          throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_EMAIL);
        }
        if (!ctx.request) return;
        signUpMinimum.set(
          ctx.request,
          new Promise((resolve) => setTimeout(resolve, SIGN_UP_MINIMUM_MS)),
        );
      }),
      after: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== "/sign-up/email" || isAPIError(ctx.context.returned)) return;
        if (ctx.request) await signUpMinimum.get(ctx.request);
        // Better Auth's own answer differs: a new account's row has fields its
        // stand-in for a registered address lacks. The app reads neither.
        return ctx.json({ token: null, user: null });
      }),
    },

    databaseHooks: {
      session: {
        // Better Auth's refresh writes `now + expiresIn` (7 days). A native
        // login is read through the same refresh, so without this it would be
        // cut back from 30 days to 7. `ctx.context.session` is the session
        // being refreshed (set by get-session before it updates).
        update: {
          before: (data, ctx) => {
            const refreshed = ctx?.context.session?.session;
            if (!data.expiresAt || !refreshed?.clientPlatform) return Promise.resolve();
            return Promise.resolve({
              data: { expiresAt: new Date(Date.now() + NATIVE_SESSION_SECONDS * 1000) },
            });
          },
        },
      },
      user: {
        // Both creation paths — email/password and OAuth — run these. The
        // date-of-birth and profile rules return early on an absent value, so a
        // sign-up that supplies none of those fields passes through untouched;
        // legal acceptance is the exception and is required, on `/sign-up/email`
        // only (see ./legal.ts and validateUserCreate above).
        create: {
          before: validateUserCreate,
          // Join badges are stamped the moment the account exists (issue #308):
          // creation rank is fixed at that instant and no later event can earn
          // or change it (see @my-tuums/db/stamp-join-badges). A failure here
          // fails the sign-up loudly on purpose — pre-deploy migrations
          // guarantee `user_badge` exists before this code takes traffic, so
          // anything thrown is a deployment error, not a cosmetic badge worth
          // swallowing while accounts silently earn nothing. The test instance
          // (./testing.ts) deliberately carries no hooks at all, so fixtures
          // never carry join badges.
          after: async (created) => {
            await onUserCreated(created.id);
          },
        },
        // updateUser is how the /welcome claim and every settings edit arrive;
        // the same field rules, and this is the only place they actually hold —
        // the columns are bare `text` and the client's checks are skippable.
        // Consent is checked when sent, but never required: see validateUserCreate.
        update: { before: validateUserWrite },
      },
      account: {
        create: { before: withoutProviderTokens },
        update: { before: withoutProviderTokens },
      },
    },

    plugins: [
      // Native apps authenticate with `Authorization: Bearer <signed session
      // token>` instead of a cookie. The plugin turns that header into the
      // session cookie for ANY endpoint it reaches, so the Worker admits the
      // header only on the few routes a native app needs
      // (apps/server/src/worker-request-handler.ts); this plugin must never be
      // the thing that decides where a bearer token works.
      // `requireSignature` refuses a bare session token: `list-sessions` shows
      // raw tokens, and only the signed form that `createNativeSession` hands
      // out may authenticate.
      bearer({ requireSignature: true }),

      // The bounds, charset and canonical lowercase form come from ./rules.js,
      // so the plugin, `usernameInput` in packages/api/src/users.ts and the two
      // forms that claim a handle cannot disagree. Both database columns are
      // normalised: profile URLs, visible @handles and session data therefore
      // carry one representation. `databaseHooks.user.update.before` above also
      // mirrors a changed username into displayUsername because Better Auth's
      // update hook otherwise leaves the old display value in place.
      username({
        minUsernameLength: USERNAME_MIN_LENGTH,
        maxUsernameLength: USERNAME_MAX_LENGTH,
        usernameValidator: isAllowedUsernameCharset,
        usernameNormalization: normalizeUsername,
        displayUsernameNormalization: normalizeUsername,
      }),

      // The roles and ban fields the moderation system runs on (issue #38).
      //
      // `defaultRole` is what makes every account `user` until someone is
      // promoted — the admin plugin's `user.create.before` hook injects the
      // default into the insert, so the column does land in `user` for every
      // account created through Better Auth. It is NOT a database default: the
      // column is bare nullable text, so a row written outside the auth flow
      // (a direct Drizzle insert) holds NULL — which is why `packages/api`'s
      // gates and `setRole`'s audit trail read `role ?? "user"`.
      // `session.user.role` is typed from this plugin, so `packages/api`'s
      // role-gated procedures read it off the session without any
      // `additionalFields` wiring.
      //
      // Two deliberate non-uses, both covered elsewhere:
      // - The plugin's own `/api/auth/admin/*` endpoints are unreachable —
      //   `apps/server/src/worker-request-handler.ts` 404s the prefix. They gate on
      //   `adminRoles` only, which cannot express our staff-vs-admin hierarchy,
      //   and every moderation action must go through the `/api/v1/moderation`
      //   routes, which enforce that hierarchy AND write the audit log.
      // - There is no `auditLog` option in better-auth 1.7.30; the
      //   `moderation_action` table (packages/db) is the hand-rolled audit log.
      admin({ defaultRole: "user" }),

      twoFactor({
        // TOTP and backup codes work with no email transport configured at all,
        // which is why they are the primary path. `sendOTP` adds email as a
        // second option through the configured native email transport. Delivery
        // failures are sanitized; codes must never be printed in diagnostics.
        otpOptions: {
          sendOTP: async ({ user, otp }, ctx) => {
            await sendEmail({
              to: user.email,
              ...(await otpEmail(
                webOrigin,
                otp,
                localeFromRequest(ctx?.request?.headers ?? ctx?.headers),
              )),
            });
          },
        },
      }),

      // Deliberate decision (code review, priority #5): a passkey IS the second
      // factor. A 2FA-enabled account signing in with a passkey skips the
      // TOTP/OTP challenge on purpose — the passkey itself is the second factor,
      // so a code challenge would be a second second factor. The alternative —
      // blocking passkey registration for 2FA-enabled accounts — was considered
      // and rejected.
      //
      // `userVerification: "required"` (vs the plugin default "preferred") is
      // requested at REGISTRATION: the browser refuses to create a passkey on
      // an authenticator that cannot prove the person (fingerprint/PIN). That is
      // the whole enforcement — the plugin's sign-in side never re-checks the
      // uv flag (it hardcodes "preferred" and `requireUserVerification: false`),
      // so the guarantee is "requested at registration, trusted thereafter".
      // Passkeys registered before this option shipped are not upgraded.
      passkey({
        rpID: passkeyRpId,
        rpName: "MyTuums",
        origin: webOrigin,
        authenticatorSelection: {
          userVerification: "required",
        },
      }),

      // Registered unconditionally even though it is useless without Google
      // credentials. Spreading it in conditionally would make the plugin list
      // non-static, which is what degrades Better Auth's type inference across
      // the whole instance; the web client only ever calls it when
      // VITE_GOOGLE_CLIENT_ID is set, so an unconfigured deployment simply never
      // reaches the endpoint.
      oneTap(),

      // `storeInDatabase` so the hint survives a cleared cookie and a new device.
      // Note the column is deliberately NOT in `publicUserColumns`
      // (packages/api/src/users.ts) — which provider someone signs in with is
      // reconnaissance, not public profile data.
      lastLoginMethod({ storeInDatabase: true }),

      // Translates Better Auth's own error messages, which the web app's
      // catalogue cannot reach. `PARAGLIDE_LOCALE` is the cookie the web app
      // already sets (see docs/product.md), so one cookie decides the language
      // of both client copy and server errors. Header detection is the fallback
      // for a first visit, before any locale has been chosen.
      i18n({
        translations: { fr },
        detection: ["cookie", "header"],
        localeCookie: "PARAGLIDE_LOCALE",
      }),

      // A sign-in cancels a pending account deletion. This reads
      // `newSession` AFTER the two-factor plugin's own hook (it must stay below
      // `twoFactor` in this list): that hook clears `newSession` while a second
      // factor is still owed, so a password alone cannot cancel a deletion for
      // an account protected by 2FA; the session minted by the code check can.
      // The cookie only lets the app tell the person once; it carries no data.
      {
        id: "account-deletion-cancel",
        hooks: {
          after: [
            {
              matcher: () => true,
              handler: createAuthMiddleware(async (ctx) => {
                const created = ctx.context.newSession;
                if (!created || !(await onSignedIn(created.user.id))) return;
                ctx.setCookie(DELETION_CANCELLED_COOKIE, "1", {
                  path: "/",
                  maxAge: 600,
                  sameSite: "lax",
                  secure: webOrigin.startsWith("https:"),
                });
              }),
            },
          ],
        },
      },
    ],

    trustedOrigins: [webOrigin],
    disabledPaths: [
      // Nothing here calls it, and it only has the default budget of 100 requests
      // in 10 seconds: with a stolen session, a fast way to guess the password.
      "/verify-password",
      // packages/api/src/email-change.ts owns this. Better Auth's link still works
      // after a password reset, on a plain GET, and leaves a new address unconfirmed.
      "/change-email",
    ],
    advanced: {
      // One query instead of two for each session, account and email lookup.
      database: { joins: true },
      ipAddress: clientIpOptions,
      ...(runInBackground && { backgroundTasks: { handler: runInBackground } }),
    },

    rateLimit: {
      enabled: rateLimitEnabled,
      // customStorage takes precedence; memory avoids declaring an unused DB table.
      storage: "memory",
      customStorage: rateLimitStorage,
      // Everything not named here keeps Better Auth's default budget. These are
      // the endpoints where a low ceiling *is* the security control rather than
      // abuse protection: each one either lets an attacker test a secret, or
      // makes this server send mail on request.
      customRules: {
        // Keep actionable handle errors, but bound anonymous probing and the
        // verification emails from successful sign-ups (issue #380). The core
        // sign-up default only pauses three attempts for ten seconds. The
        // username plugin's availability endpoint and its update-user hook
        // expose the same lookup, the latter only after the session guard.
        "/sign-up/email": { window: 60, max: 3 },
        "/is-username-available": { window: 60, max: 10 },
        "/update-user": { window: 60, max: 10 },
        "/sign-in/email": { window: 60, max: 10 },
        "/sign-in/username": { window: 60, max: 10 },
        // The plugin's own account lockout (10 consecutive failures) is the real
        // defence for these — it follows the account across IPs, where this
        // follows the IP across accounts. Both, because either alone is evadable.
        "/two-factor/verify-totp": { window: 60, max: 10 },
        "/two-factor/verify-otp": { window: 60, max: 10 },
        "/two-factor/verify-backup-code": { window: 60, max: 5 },
        // Mail-sending endpoints, limited by what they cost rather than what they
        // reveal: without a ceiling either one turns this server into a way to
        // deliver unsolicited mail to an address of the caller's choosing. The
        // path is /request-password-reset in Better Auth core — "/forget-password"
        // (the email-otp plugin's spelling) would be a dead key, which is why
        // the endpoint was silently running on Better Auth's weaker default.
        "/two-factor/send-otp": { window: 60, max: 3 },
        "/request-password-reset": { window: 300, max: 3 },
        "/send-verification-email": { window: 300, max: 3 },
      },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;

// Re-exported for packages/api — the one external consumer. The moderation
// router (packages/api/src/moderation-actions.ts) builds its email copy here
// and sends through the same `sendEmail` pipe as the auth flows, reads the
// locale the same way, and points appeal links at `webOrigin`. The package's
// exports map also exposes `./testing`, `./rules` and `./client-ip`; the public
// surface is whatever this file names — plus the browser-safe account rules,
// which are the one part of this package `apps/web` may import.
export {
  localeFromRequest,
  moderationBanEmail,
  moderationCaseResolutionEmail,
  moderationRemovalEmail,
  moderationResolutionEmail,
  moderationRestoreEmail,
  moderationRoleEmail,
  moderationSuspensionEmail,
  moderationUnbanEmail,
  moderationUnsuspensionEmail,
  nativeSignInEmail,
  createEmailSender,
  EmailDeliveryError,
  type EmailLocale,
  type OutgoingEmail,
} from "./email.js";
export { createNativeSession, slideNativeSession } from "./native-session.js";
