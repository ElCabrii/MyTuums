import { describe, expect, it } from "vitest";
import {
  moderationBanEmail,
  moderationCaseResolutionEmail,
  moderationRemovalEmail,
  moderationResolutionEmail,
  moderationSuspensionEmail,
  otpEmail,
  nativeSignInEmail,
  emailChangeApprovalEmail,
  emailChangeConfirmationEmail,
  emailChangedEmail,
  emailChangeTakenEmail,
  existingAccountEmail,
  passwordResetEmail,
  verificationEmail,
} from "./email.js";

/**
 * The email HTML rendering, tested through the exported builders.
 *
 * `EmailCopy`, `lineSegments`, `EmailButton`, `MytuumsShell` and
 * `renderBrandedEmail` (in `src/email-templates/`) are private on purpose —
 * they are the template's internals, not an interface. What the rest of the
 * repo calls is the builder per flow, so that is what the assertions go
 * through: action URLs become buttons, while moderator- and author-supplied
 * copy stays inert in an email client.
 *
 * These are `*.test.ts` and not `*.int.test.ts` for the same reason
 * `src/email.ts` is import-safe with no environment: nothing here touches the
 * database, the network or the root `.env`. The delivery path — whether a
 * notice is actually owed and sent — stays in `packages/api`'s integration
 * suites, which run the production instance against a real database.
 *
 * Escaping is structural now: every string reaches the HTML part as a React
 * text child, so React's escaper (not a hand-rolled one) produces the
 * entities below — note `'` becomes `&#x27;`.
 */

type Anchor = {
  href: string;
  text: string;
};

/** The anchors in an email's HTML part, in document order. */
function anchors(html: string): Anchor[] {
  return [...html.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)].map((match) => ({
    href: match[1],
    text: match[2],
  }));
}

/** The rendered paragraphs of the HTML part, in document order. */
function paragraphs(html: string): string[] {
  return [...html.matchAll(/<p style="[^"]*">([\s\S]*?)<\/p>/g)].map((match) => match[1]);
}

/** Removes tags so assertions inspect visible copy rather than attributes. */
function visibleHtml(html: string): string {
  return html.replaceAll(/<[^>]*>/g, "");
}

describe("branded email HTML", () => {
  it("uses a branded, table-based letter layout", async () => {
    const email = await verificationEmail(
      "https://mytuums.test",
      "https://mytuums.test/verify",
      "en",
    );

    expect(email.html).toContain('id="email-title"');
    expect(email.html).toContain('alt="MyTuums logo"');
    expect(email.html).toContain("border-top:3px solid #c6005c");
  });

  it.each(["en", "fr"] as const)("tells screen readers its language (%s)", async (locale) => {
    const email = await existingAccountEmail("https://mytuums.test", locale);
    expect(email.html).toMatch(new RegExp(`<html[^>]* lang="${locale}"`));
  });

  it("keeps supplied moderator and author content escaped in the HTML part", async () => {
    const email = await moderationRemovalEmail(
      "https://mytuums.test",
      {
        postText: '<img src="x" onerror="alert(1)"> & "quoted"',
        attachmentCount: 0,
        reason: "&<>\"'",
        appealUrl: "https://mytuums.test/appeal",
        appealDays: 7,
      },
      "en",
    );

    expect(email.html).toContain("Reason: &amp;&lt;&gt;&quot;&#x27;");
    expect(email.html).toContain(
      "&lt;img src=&quot;x&quot; onerror=&quot;alert(1)&quot;&gt; &amp; &quot;quoted&quot;",
    );
    expect(email.html).not.toContain('<img src="x"');
    expect(email.html).not.toContain('onerror="alert(1)"');
  });

  it("escapes & first, so an & next to markup is not double-escaped", async () => {
    const email = await moderationRemovalEmail(
      "https://mytuums.test",
      {
        postText: "remove me",
        attachmentCount: 0,
        reason: "Tom & <b>Jerry</b>",
        appealUrl: "https://mytuums.test/appeal",
        appealDays: 7,
      },
      "en",
    );

    expect(email.html).toContain("Reason: Tom &amp; &lt;b&gt;Jerry&lt;/b&gt;");
    expect(email.html).not.toContain("&amp;lt;");
  });

  it.each([
    {
      name: "English verification",
      build: () =>
        verificationEmail(
          "https://mytuums.test",
          "https://mytuums.test/action?token=one&next=%2Fhome",
          "en",
        ),
      label: "Verify my email address",
    },
    {
      name: "French verification",
      build: () =>
        verificationEmail(
          "https://mytuums.test",
          "https://mytuums.test/action?token=one&next=%2Fhome",
          "fr",
        ),
      label: "Vérifier mon adresse e-mail",
    },
    {
      name: "English password reset",
      build: () =>
        passwordResetEmail(
          "https://mytuums.test",
          "https://mytuums.test/action?token=two&next=%2Fhome",
          "en",
        ),
      label: "Reset my password",
    },
    {
      name: "French password reset",
      build: () =>
        passwordResetEmail(
          "https://mytuums.test",
          "https://mytuums.test/action?token=two&next=%2Fhome",
          "fr",
        ),
      label: "Réinitialiser mon mot de passe",
    },
    ...(["en", "fr"] as const).map((locale) => ({
      name: `${locale === "en" ? "English" : "French"} native sign-in notice`,
      build: () =>
        nativeSignInEmail(
          "https://mytuums.test",
          { platform: "android", deviceName: "Pixel <9>", at: new Date("2026-12-19T10:30:00Z") },
          locale,
        ),
      label: locale === "en" ? "Review my logins" : "Voir mes connexions",
    })),
    ...(["en", "fr"] as const).map((locale) => ({
      name: `${locale === "en" ? "English" : "French"} existing account notice`,
      build: () => existingAccountEmail("https://mytuums.test", locale),
      label: locale === "en" ? "Sign in" : "Me connecter",
    })),
    ...(["en", "fr"] as const).flatMap((locale) => [
      {
        name: `${locale === "en" ? "English" : "French"} email change approval`,
        build: () =>
          emailChangeApprovalEmail(
            "https://mytuums.test",
            "https://mytuums.test/settings/email?step=approve&token=one",
            locale,
          ),
        label: locale === "en" ? "Approve email change" : "Approuver le changement",
      },
      {
        name: `${locale === "en" ? "English" : "French"} email change confirmation`,
        build: () =>
          emailChangeConfirmationEmail(
            "https://mytuums.test",
            "https://mytuums.test/settings/email?token=two",
            locale,
          ),
        label: locale === "en" ? "Confirm this address" : "Confirmer cette adresse",
      },
      {
        name: `${locale === "en" ? "English" : "French"} changed email notice`,
        build: () => emailChangedEmail("https://mytuums.test", new Date(0), locale),
        label: locale === "en" ? "Review my logins" : "Voir mes connexions",
      },
    ]),
  ])("renders a localized $name CTA instead of visible URL text", async ({ build, label }) => {
    const email = await build();
    const actionUrl = email.text.match(/https?:\/\/\S+/)?.[0];

    if (!actionUrl) throw new Error("expected the text fallback to contain an action URL");

    const escapedActionUrl = actionUrl.replaceAll("&", "&amp;");
    expect(email.text).toContain(actionUrl);
    expect(anchors(email.html)).toContainEqual({
      href: escapedActionUrl,
      text: label,
    });
    expect(email.html).toContain(`href="${escapedActionUrl}"`);
    expect(visibleHtml(email.html)).not.toContain(actionUrl);
  });

  it("keeps a moderation appeal URL in text and as an escaped CTA href", async () => {
    const appealUrl =
      "https://mytuums.test/appeal?token=signed-capability&callbackURL=%2Fmoderation%3Ftab%3Dappeals";

    const email = await moderationRemovalEmail(
      "https://mytuums.test",
      { postText: "remove me", attachmentCount: 0, reason: "spam", appealUrl, appealDays: 7 },
      "en",
    );

    expect(email.text).toContain(appealUrl);
    expect(anchors(email.html)).toContainEqual({
      href: appealUrl.replaceAll("&", "&amp;"),
      text: "Appeal this decision",
    });
    expect(email.html).not.toContain(`href="${appealUrl}"`);
    expect(visibleHtml(email.html)).not.toContain(appealUrl);
  });

  it("places the primary action before the fallback safety note", async () => {
    const email = await verificationEmail(
      "https://mytuums.test",
      "https://mytuums.test/verify",
      "en",
    );

    expect(email.html.indexOf(">Verify my email address</a>")).toBeLessThan(
      email.html.indexOf("If you didn&#x27;t create a MyTuums account"),
    );
  });

  it("keeps arbitrary URLs in quoted posts as ordinary safe links, separate from the CTA", async () => {
    const postUrl = "https://author.test/post?ref=moderation&part=quote";
    const appealUrl = "https://mytuums.test/appeal?token=signed-capability";
    const email = await moderationRemovalEmail(
      "https://mytuums.test",
      {
        postText: `See ${postUrl}`,
        attachmentCount: 0,
        reason: "spam",
        appealUrl,
        appealDays: 7,
      },
      "en",
    );

    expect(anchors(email.html)).toContainEqual({
      href: postUrl.replaceAll("&", "&amp;"),
      text: postUrl.replaceAll("&", "&amp;"),
    });
    expect(anchors(email.html)).toContainEqual({
      href: appealUrl,
      text: "Appeal this decision",
    });
    expect(visibleHtml(email.html)).toContain("https://author.test/post");
    expect(visibleHtml(email.html)).not.toContain(appealUrl);
  });

  it("preserves the plain text's paragraph structure while placing the CTA after the copy", async () => {
    const email = await moderationRemovalEmail(
      "https://mytuums.test",
      {
        postText: "remove me",
        attachmentCount: 0,
        reason: "spam",
        appealUrl: "https://mytuums.test/appeal",
        appealDays: 7,
      },
      "en",
    );

    const rendered = paragraphs(email.html);
    expect(rendered).toHaveLength(5);
    expect(rendered[0]).toBe("A moderator removed your post.");
    expect(rendered[1]).toBe("Reason: spam");
    expect(rendered[2]).toBe("Your post:<br/>&quot;remove me&quot;");
    expect(rendered[3]).toBe("If you believe this was a mistake, you can appeal the decision:");
    // "With the link above": the button comes first.
    expect(rendered[4]).toContain("You can appeal with the link above for 7 days.");
    expect(email.html.indexOf(">Appeal this decision</a>")).toBeLessThan(
      email.html.indexOf("with the link above"),
    );
  });

  it("renders the French subject into <title> and <h1> while the header stays unescaped", async () => {
    const email = await moderationRemovalEmail(
      "https://mytuums.test",
      {
        postText: "remove me",
        attachmentCount: 0,
        reason: "spam",
        appealUrl: "https://mytuums.test/appeal",
        appealDays: 7,
      },
      "fr",
    );

    expect(email.subject).toBe("Votre publication a été retirée de MyTuums");
    expect(email.html).toContain(`<title>${email.subject}</title>`);
    expect(email.html).toContain(`>${email.subject}</h1>`);
  });
});

describe("moderation notices", () => {
  const origin = "https://mytuums.test";
  const appealUrl = `${origin}/appeal?token=t`;
  const decision = { reason: "Insults", appealUrl, appealDays: 7 };
  const footer = {
    en: (how: string) =>
      `If you believe this was a mistake, you can appeal the decision:\n${appealUrl}\n\n` +
      `This decision was made by a person, ${how}. It is based on section 5 of our Terms of Service and, where the reason says so, on the law. ` +
      `You can appeal with the link above for 7 days. After that, write to contact@mytuums.com. You can also go to court.`,
    fr: (how: string) =>
      `Si vous pensez qu'il s'agit d'une erreur, vous pouvez faire appel de cette décision :\n${appealUrl}\n\n` +
      `Cette décision a été prise par une personne, ${how}. Elle repose sur la section 5 de nos Conditions d'utilisation et, si le motif le précise, sur la loi. ` +
      `Vous pouvez la contester pendant 7 jours avec le lien ci-dessus. Passé ce délai, écrivez à contact@mytuums.com. Vous pouvez aussi saisir la justice.`,
  };

  // The whole text: what a removal, a suspension and a ban must each say.
  it.each([
    {
      locale: "en" as const,
      reported: true,
      how: "after a report",
      removed: 'A moderator removed your post.\n\nReason: Insults\n\nYour post:\n"hello"',
      suspended:
        "Your MyTuums account has been suspended until January 2, 2027 at 3:04 PM UTC.\n\nReason: Insults",
      banned: "Your MyTuums account has been permanently banned.\n\nReason: Insults",
    },
    {
      locale: "fr" as const,
      reported: false,
      how: "de notre propre initiative",
      removed:
        "Un modérateur a retiré votre publication.\n\nMotif : Insults\n\nVotre publication :\n« hello »",
      suspended:
        "Votre compte MyTuums a été suspendu jusqu'au 2 janvier 2027 à 15:04 UTC.\n\nMotif : Insults",
      banned: "Votre compte MyTuums a été banni définitivement.\n\nMotif : Insults",
    },
  ])(
    "state the decision, its basis and every way to contest it ($locale)",
    async ({ locale, reported, how, removed, suspended, banned }) => {
      const args = { ...decision, reported };
      const text = (body: string) => `${body}\n\n${footer[locale](how)}`;
      const removal = { ...args, postText: "hello", attachmentCount: 0 };
      const suspension = { ...args, expiresAt: new Date("2027-01-02T15:04:00Z") };
      expect((await moderationRemovalEmail(origin, removal, locale)).text).toBe(text(removed));
      expect(
        // Node and Workers disagree on the space before AM/PM.
        (await moderationSuspensionEmail(origin, suspension, locale)).text.replace("\u202f", " "),
      ).toBe(text(suspended));
      expect((await moderationBanEmail(origin, args, locale)).text).toBe(text(banned));
    },
  );

  it.each([
    { reported: true, locale: "fr" as const, says: "à la suite d'un signalement" },
    { reported: false, locale: "en" as const, says: "on our own initiative" },
  ])("name the other origin too ($locale)", async ({ reported, locale, says }) => {
    const email = await moderationBanEmail(origin, { ...decision, reported }, locale);
    expect(email.text).toContain(footer[locale](says));
  });

  it("never present an outcome as the last word", async () => {
    for (const outcome of ["upheld", "overturned"] as const) {
      expect((await moderationResolutionEmail(origin, { outcome }, "en")).text).toMatch(
        /\n\nThis closes our internal review\. You can still go to court\.$/,
      );
      expect((await moderationResolutionEmail(origin, { outcome }, "fr")).text).toMatch(
        /\n\nNotre examen interne est terminé\. Vous pouvez toujours saisir la justice\.$/,
      );
    }
    for (const outcome of ["actioned", "dismissed"] as const) {
      expect((await moderationCaseResolutionEmail(origin, { outcome }, "en")).text).toMatch(
        /\n\nIf you disagree, write to contact@mytuums\.com\. You can also go to court\.$/,
      );
      expect((await moderationCaseResolutionEmail(origin, { outcome }, "fr")).text).toMatch(
        /\n\nSi vous n'êtes pas d'accord, écrivez à contact@mytuums\.com\. Vous pouvez aussi saisir la justice\.$/,
      );
    }
  });
});

describe("emailChangeTakenEmail", () => {
  it.each(["en", "fr"] as const)(
    "offers nothing to click: signing in would cancel a pending deletion (%s)",
    async (locale) => {
      const email = await emailChangeTakenEmail("https://mytuums.test", locale);
      expect(anchors(email.html)).toEqual([]);
      expect(email.text).not.toMatch(/https?:/);
    },
  );
});

describe("otpEmail", () => {
  it("keeps the code in the text fallback and gives it restrained emphasis in HTML", async () => {
    const email = await otpEmail("https://mytuums.test", "123456", "en");

    expect(email.text).toContain("123456");
    expect(email.html).toContain(">123456</strong>");
    expect(email.html).toContain("letter-spacing:3px");
    expect(email.html).not.toContain("href=");
  });

  it("rejects a malformed explicit origin instead of falling back to another deployment", async () => {
    await expect(otpEmail("not an origin", "123456", "en")).rejects.toThrow();
  });

  it("keeps concurrent deployments' email origins separate", async () => {
    const [first, second] = await Promise.all([
      otpEmail("https://first.example.test", "123456", "en"),
      otpEmail("https://second.example.test", "654321", "fr"),
    ]);
    expect(first.html).toContain('src="https://first.example.test/mytuums-192.png"');
    expect(first.html).not.toContain("second.example.test");
    expect(second.html).toContain('src="https://second.example.test/mytuums-192.png"');
    expect(second.html).not.toContain("first.example.test");
  });
});
