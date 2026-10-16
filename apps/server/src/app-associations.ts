/**
 * The two association files Google and Apple fetch to let the native apps
 * open this origin's links and complete sign-in on its https callbacks:
 * `/.well-known/assetlinks.json` (Android App Links, Credential Manager) and
 * `/.well-known/apple-app-site-association` (universal links, the
 * `ASWebAuthenticationSession` https callback, shared web credentials).
 *
 * Their content comes from the environment's `APP_ASSOCIATIONS` variable: the
 * app identities are public (package names, signing-certificate digests, team
 * and bundle IDs), so they are configuration, not secrets. An environment that
 * lists no app for a platform serves 404 for that file.
 */
import { z } from "zod";
import { APP_LINKS, type AppLink } from "@my-tuums/api/app-links";

const fingerprint = z
  .string()
  .regex(/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/, "a SHA-256 certificate digest as AA:BB:...");

export const appAssociationsConfig = z
  .object({
    /** One entry per Android package (release, and a debug build where wanted). */
    android: z
      .array(
        z
          .object({
            packageName: z.string().regex(/^[A-Za-z][\w]*(?:\.[A-Za-z][\w]*)+$/),
            /** The Play App Signing key, plus upload or debug keys where needed. */
            sha256CertFingerprints: z.array(fingerprint).min(1),
          })
          .strict(),
      )
      .default([]),
    /** Apple app IDs: `<team ID>.<bundle ID>`, for the iOS (and later macOS) apps. */
    apple: z
      .array(z.string().regex(/^[A-Z0-9]{10}\.[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/))
      .default([]),
  })
  .strict();

export type AppAssociationsConfig = z.infer<typeof appAssociationsConfig>;

/** Serialized bodies, built once at startup; null when no app is configured. */
export interface AppAssociationDocuments {
  assetLinks: string | null;
  appleAppSiteAssociation: string | null;
}

function assetLinks(config: AppAssociationsConfig): string | null {
  if (config.android.length === 0) return null;
  return JSON.stringify(
    config.android.map((app) => ({
      relation: [
        "delegate_permission/common.handle_all_urls",
        // Lets Credential Manager offer this origin's passkeys and passwords in the app.
        "delegate_permission/common.get_login_creds",
      ],
      target: {
        namespace: "android_app",
        package_name: app.packageName,
        sha256_cert_fingerprints: app.sha256CertFingerprints,
      },
    })),
  );
}

/** One `applinks` component; Apple's pattern syntax treats `*` as any run of characters. */
function component(link: AppLink) {
  return { "/": link.match === "prefix" ? `${link.path}*` : link.path };
}

function appleAppSiteAssociation(config: AppAssociationsConfig): string | null {
  if (config.apple.length === 0) return null;
  return JSON.stringify({
    applinks: {
      details: [
        {
          appIDs: config.apple,
          // An allowlist: anything unlisted stays in the browser.
          components: APP_LINKS.filter((link) => link.platform !== "android").map(component),
        },
      ],
    },
    // Required for the iOS 17.4+ https callback, and shares saved passwords.
    webcredentials: { apps: config.apple },
  });
}

export function appAssociationDocuments(config: AppAssociationsConfig): AppAssociationDocuments {
  return {
    assetLinks: assetLinks(config),
    appleAppSiteAssociation: appleAppSiteAssociation(config),
  };
}
