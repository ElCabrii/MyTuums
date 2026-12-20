import { describe, expect, it } from "vitest";
import { createSocialProviders } from "./social.js";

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
