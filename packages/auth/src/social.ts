/**
 * OAuth providers, each registered only when its credentials are present.
 *
 * See ./env.ts for why absence is the default rather than an error. The
 * practical consequence is that `configuredSocialProviders` is the honest list
 * of what this deployment can actually do — the web app reads the same idea off
 * `VITE_*` variables to decide which buttons to render, so a provider without
 * secrets shows no button rather than a button that fails at the token
 * exchange.
 *
 * None of these map a username. That is deliberate: the `username` plugin does
 * not populate `user.username` on social sign-up and has no auto-generation
 * option, and this app keys every profile URL, follow list and
 * `user.byUsername` lookup on that column. Rather than invent a handle nobody
 * chose, a social sign-up lands with `username` null and the web app's
 * `/welcome` gate asks for one before the account is usable. See
 * `apps/web/src/hooks/use-require-handle.ts`.
 */
import type { BetterAuthOptions } from "better-auth";
import type { OAuthCredentials } from "./env.js";
import { UNVERIFIED_PROVIDER_EMAIL_CODE, UNVERIFIED_PROVIDER_EMAIL_MESSAGE } from "./rules.js";

type SocialProviders = NonNullable<BetterAuthOptions["socialProviders"]>;

/** Providers that report whether the address is verified and may still hand over an unverified one. */
const PROVIDERS_REFUSED_WHEN_UNVERIFIED = ["google", "discord", "twitch"];

/** The providers whose profile may carry no email, so `mapProfileToUser` gives them a placeholder. */
const PROVIDERS_WITH_PLACEHOLDER = ["discord", "twitch"];

/**
 * The address given to a provider account that has no email at all. One
 * function builds it and `refuseUnverifiedProviderSignUp` recognises it, so the
 * two cannot drift. `.invalid` is reserved by RFC 2606 so it can never route.
 */
const placeholderEmail = (providerId: string, accountId: string) =>
  `${accountId}@${providerId}.invalid`;
const isPlaceholderEmail = (providerId: string, email: string | undefined) =>
  PROVIDERS_WITH_PLACEHOLDER.includes(providerId) &&
  email?.endsWith(placeholderEmail(providerId, "")) === true;

/**
 * Better Auth's `user.validateUserInfo`, run just before a user row is written
 * (`create-user`, inside the sign-up transaction, so a refusal leaves no `user`
 * or `account` row and sends no verification email) and, for the other actions,
 * on returning sign-ins and links, which must pass untouched.
 *
 * Without this, a first Google/Discord/Twitch sign-up creates the account with
 * an address the provider says is unverified, signs the person in and mails that
 * address a link: whoever typed someone else's address into their provider
 * profile keeps the linked identity after the owner clicks it. Better Auth reads
 * `emailVerified` from the provider's claim (Google: the ID token's
 * `email_verified`) and treats a missing or non-boolean claim as `false`, so an
 * absent claim is refused too. The refusal reaches the browser
 * as `?error=provider_email_unverified` on the sign-in redirect.
 *
 * The placeholder `mapProfileToUser` below gives a provider account with no
 * email at all (this provider's own, not the other's) can never receive mail,
 * so there is no stranger's address to protect and it keeps signing up.
 */
export const refuseUnverifiedProviderSignUp: NonNullable<
  NonNullable<BetterAuthOptions["user"]>["validateUserInfo"]
> = ({ user, source }) => {
  if (source.action !== "create-user" || source.method !== "oauth") return;
  const providerId = source.oauth?.providerId ?? "";
  if (!PROVIDERS_REFUSED_WHEN_UNVERIFIED.includes(providerId)) return;
  if (user.emailVerified === true || isPlaceholderEmail(providerId, user.email)) return;
  return {
    error: UNVERIFIED_PROVIDER_EMAIL_CODE,
    errorDescription: UNVERIFIED_PROVIDER_EMAIL_MESSAGE,
  };
};

export function createSocialProviders(credentials: {
  google?: OAuthCredentials;
  discord?: OAuthCredentials;
  twitch?: OAuthCredentials;
}) {
  const { google, discord, twitch } = credentials;

  /** The OAuth providers this deployment is actually configured for, keyed by provider id (file header explains the why). */
  const socialProviders: SocialProviders = {};

  if (google) {
    socialProviders.google = {
      ...google,
      // Without this, Google silently reuses whichever account the browser
      // is already signed into, which on a shared machine signs the person
      // in as somebody else with no visible choice. It is also what makes
      // "wrong account" recoverable without clearing cookies.
      prompt: "select_account",
    };
  }

  if (discord) {
    socialProviders.discord = {
      ...discord,
      // Discord accounts verified by phone alone return no email, and
      // Better Auth requires one on every user row — without this the flow
      // dies with `error=email_not_found` after the person has already
      // consented. `.invalid` is reserved by RFC 2606 precisely so it can
      // never route, which keeps a placeholder from being mistaken for a
      // contact address by anything that later sends mail.
      mapProfileToUser: (profile) => ({
        email: profile.email ?? placeholderEmail("discord", profile.id),
      }),
    };
  }

  if (twitch) {
    socialProviders.twitch = {
      ...twitch,
      mapProfileToUser: (profile) => ({
        email: profile.email ?? placeholderEmail("twitch", profile.sub),
      }),
    };
  }

  /** Provider ids this deployment has credentials for, in the order they should be offered. */
  const configuredSocialProviders = Object.keys(socialProviders);

  /**
   * Providers whose accounts may be linked automatically to an existing user
   * with the same email address.
   *
   * This is the security-load-bearing half of `account.accountLinking`. Automatic
   * linking on an email match is an account-takeover primitive when the provider
   * does not itself verify that the person owns the address: anyone able to set
   * an arbitrary email on a provider account could claim a MyTuums account by
   * signing in through it.
   *
   * Being on this list makes better-auth SKIP the provider's own "email
   * verified" flag, so only a provider whose addresses can be relied on without
   * it belongs here. Google is the only one: its flag comes from a signed ID
   * token for an address Google itself hosts or has verified in practice, though
   * `email_verified` can be false. `refuseUnverifiedProviderSignUp` now refuses
   * a FIRST Google sign-up in that case, but this list still skips the flag when
   * linking to an EXISTING account (a Google profile with an unverified address
   * that matches a verified local account is linked), so trusting Google for
   * linking remains an accepted assumption, not a guarantee. Discord and Twitch
   * both report whether the
   * address is verified; leaving them off is what makes better-auth read that
   * flag — a matching-email sign-in with an unverified provider address is
   * REFUSED ("account not linked" — better-auth's oauth2/link-account.mjs)
   * rather than silently linked. When BOTH the provider's email and the local
   * account's email are verified, the link still happens silently, exactly as
   * it would for a trusted provider.
   *
   * Being on this list does not mean the link happens silently for everyone:
   * `accountLinking.requireLocalEmailVerified` defaults to `true`, so an
   * existing account whose email is unverified is still asked to link
   * deliberately — and most local accounts ARE unverified (sign-up does not
   * require verification). This list only says the provider is trusted enough
   * for implicit linking to be *offered* at all; the verified-email gate above
   * it decides per account.
   */
  const trustedProviders = ["google"].filter((id) => configuredSocialProviders.includes(id));

  return { socialProviders, trustedProviders };
}
