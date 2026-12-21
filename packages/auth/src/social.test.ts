import { describe, expect, it } from "vitest";
import { UNVERIFIED_PROVIDER_EMAIL_CODE } from "./rules.js";
import { createSocialProviders, refuseUnverifiedProviderSignUp } from "./social.js";

const pair = { clientId: "test-client-id", clientSecret: "test-client-secret" };

describe("trustedProviders", () => {
  it("lets only Google skip the provider's email-verified check", () => {
    const { trustedProviders } = createSocialProviders({
      google: pair,
      discord: pair,
      twitch: pair,
    });
    expect(trustedProviders).toEqual(["google"]);
  });

  it("trusts no provider when Google is not configured", () => {
    const { trustedProviders } = createSocialProviders({ discord: pair, twitch: pair });
    expect(trustedProviders).toEqual([]);
  });
});

describe("refuseUnverifiedProviderSignUp", () => {
  const verdict = (
    source: { action: string; method: string; oauth?: { providerId: string } },
    user: { email: string; emailVerified: boolean },
  ) =>
    // SAFETY: only `action`, `method`, `oauth.providerId`, `email` and `emailVerified` are read.
    refuseUnverifiedProviderSignUp(
      { user, source } as Parameters<typeof refuseUnverifiedProviderSignUp>[0],
      {} as Parameters<typeof refuseUnverifiedProviderSignUp>[1],
    );
  const unverified = { email: "someone@example.com", emailVerified: false };

  it("refuses only the creation of a user from an unverified Google, Discord or Twitch email", () => {
    for (const providerId of ["google", "discord", "twitch"]) {
      const source = { action: "create-user", method: "oauth", oauth: { providerId } };
      expect(verdict(source, unverified)).toMatchObject({ error: UNVERIFIED_PROVIDER_EMAIL_CODE });
      expect(verdict(source, { ...unverified, emailVerified: true })).toBeUndefined();
    }
  });

  it("lets a Discord or Twitch profile with no email through on its placeholder", () => {
    for (const providerId of ["discord", "twitch"]) {
      const source = { action: "create-user", method: "oauth", oauth: { providerId } };
      expect(
        verdict(source, { email: `1234@${providerId}.invalid`, emailVerified: false }),
      ).toBeUndefined();
    }
  });

  it("recognises only the placeholder of the provider that is signing up", () => {
    const create = (providerId: string) => ({
      action: "create-user",
      method: "oauth",
      oauth: { providerId },
    });
    const refused = { error: UNVERIFIED_PROVIDER_EMAIL_CODE };
    expect(
      verdict(create("discord"), { email: "1234@other.invalid", emailVerified: false }),
    ).toMatchObject(refused);
    expect(
      verdict(create("twitch"), { email: "1234@discord.invalid", emailVerified: false }),
    ).toMatchObject(refused);
    expect(
      verdict(create("discord"), { email: "1234@twitch.invalid", emailVerified: false }),
    ).toMatchObject(refused);
    // Google never gets a placeholder, so nothing exempts an address that looks like one.
    expect(
      verdict(create("google"), { email: "1234@google.invalid", emailVerified: false }),
    ).toMatchObject(refused);
  });

  it("does not touch returning sign-ins, links, other providers or password sign-up", () => {
    const discord = { oauth: { providerId: "discord" } };
    expect(verdict({ action: "sign-in", method: "oauth", ...discord }, unverified)).toBeUndefined();
    expect(
      verdict({ action: "link-account", method: "oauth", ...discord }, unverified),
    ).toBeUndefined();
    expect(
      verdict({ action: "sign-in", method: "oauth", oauth: { providerId: "google" } }, unverified),
    ).toBeUndefined();
    expect(
      verdict(
        { action: "create-user", method: "oauth", oauth: { providerId: "github" } },
        unverified,
      ),
    ).toBeUndefined();
    expect(
      verdict({ action: "create-user", method: "email-password" }, unverified),
    ).toBeUndefined();
  });
});
