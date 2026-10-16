import { expect, it } from "vitest";
import { z } from "zod";
import { appAssociationDocuments, appAssociationsConfig } from "./app-associations.js";

const digest = Array.from({ length: 32 }, () => "AB").join(":");

it("lets the iOS app take its sign-in callback and app screens, but never auth or legal pages", () => {
  const { appleAppSiteAssociation } = appAssociationDocuments(
    appAssociationsConfig.parse({ apple: ["ABCDE12345.com.mytuums.app"] }),
  );
  const document = z
    .object({
      applinks: z.object({
        details: z.tuple([z.object({ components: z.array(z.object({ "/": z.string() })) })]),
      }),
      webcredentials: z.object({ apps: z.array(z.string()) }),
    })
    .parse(JSON.parse(appleAppSiteAssociation ?? "null"));
  const paths = document.applinks.details[0].components.map((component) => component["/"]);

  expect(document.webcredentials).toEqual({ apps: ["ABCDE12345.com.mytuums.app"] });
  expect(paths).toContain("/app/callback/ios");
  expect(paths).toContain("/post/*");
  expect(paths).not.toContain("/app/callback/android");
  for (const path of paths) {
    expect(path).not.toMatch(
      /^\/(login|register|authorize|appeal|delete-account|reset-password|privacy|terms)/,
    );
  }
});

it("declares each Android package with its signing digests, and refuses malformed identities", () => {
  const { assetLinks, appleAppSiteAssociation } = appAssociationDocuments(
    appAssociationsConfig.parse({
      android: [{ packageName: "com.mytuums.app", sha256CertFingerprints: [digest] }],
    }),
  );
  expect(z.unknown().parse(JSON.parse(assetLinks ?? "null"))).toEqual([
    {
      relation: [
        "delegate_permission/common.handle_all_urls",
        "delegate_permission/common.get_login_creds",
      ],
      target: {
        namespace: "android_app",
        package_name: "com.mytuums.app",
        sha256_cert_fingerprints: [digest],
      },
    },
  ]);
  expect(appleAppSiteAssociation).toBeNull();
  expect(() =>
    appAssociationsConfig.parse({
      android: [{ packageName: "com.mytuums.app", sha256CertFingerprints: ["ab:cd"] }],
    }),
  ).toThrow();
});
