/**
 * App push transports: Firebase Cloud Messaging HTTP v1 (Android) and Apple
 * Push Notification service (iOS). Both carry only a kind and opaque ids,
 * never private content (see `src/device-push.ts` for what is sent when).
 *
 * Credentials are minted with Web Crypto: FCM needs an OAuth2 access token
 * obtained with a service-account assertion (RS256), cached until shortly
 * before it expires; APNs uses token authentication (an ES256 provider JWT),
 * reused for up to fifty minutes because Apple refuses tokens older than an
 * hour and throttles minting more often than every twenty. A Worker's
 * outbound fetch negotiates HTTP/2 with APNs (verified on the edge; see the
 * contract doc), so iOS does not need to route through FCM.
 */
import { z } from "zod";
import { importSigningKey, signJwt, type SigningKey } from "@my-tuums/auth/jwt";

export type PushChannelName = "fcm" | "apns";

/** What a push says: a kind and opaque ids. The app fetches everything else with its token. */
export type DevicePushPayload =
  { kind: "notification"; notificationId: string } | { kind: "message"; conversationId: string };

export interface DeviceTarget {
  token: string;
  /** APNs only: which gateway issued the token. */
  environment: "production" | "sandbox" | null;
}

export type DevicePushResult = "sent" | "gone" | "retry";

export interface DevicePushSender {
  channel: PushChannelName;
  send(device: DeviceTarget, payload: DevicePushPayload): Promise<DevicePushResult>;
}

const TIMEOUT_MS = 5000;
/** Undelivered pushes expire with the delivery window: a day-old alert is noise. */
const PUSH_TTL_SECONDS = 24 * 60 * 60;

function collapseKey(payload: DevicePushPayload): string {
  return payload.kind === "message" ? payload.conversationId : "notifications";
}

function dataFields(payload: DevicePushPayload): Record<string, string> {
  return payload.kind === "message"
    ? { kind: "message", conversationId: payload.conversationId }
    : { kind: "notification", notificationId: payload.notificationId };
}

// --- FCM ---------------------------------------------------------------------

const serviceAccount = z.object({
  project_id: z.string().min(1),
  client_email: z.string().email(),
  private_key: z.string().includes("BEGIN PRIVATE KEY"),
});

const accessTokenResponse = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive(),
});

const fcmError = z.object({
  error: z.object({
    status: z.string().optional(),
    details: z.array(z.object({ errorCode: z.string().optional() })).optional(),
  }),
});

export function createFcmSender(
  serviceAccountJson: string,
  transport: typeof fetch = fetch,
): DevicePushSender {
  const account = serviceAccount.parse(JSON.parse(serviceAccountJson));
  let key: Promise<SigningKey> | null = null;
  let cached: { token: string; expiresAt: number } | null = null;

  async function accessToken(): Promise<string> {
    if (cached && cached.expiresAt - 60_000 > Date.now()) return cached.token;
    key ??= importSigningKey(account.private_key, "RS256");
    const issuedAt = Math.floor(Date.now() / 1000);
    const assertion = await signJwt(await key, "RS256", {
      iss: account.client_email,
      scope: "https://www.googleapis.com/auth/firebase.messaging",
      aud: "https://oauth2.googleapis.com/token",
      iat: issuedAt,
      exp: issuedAt + 3600,
    });
    const response = await transport("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("FCM access token request was refused.");
    }
    const granted = accessTokenResponse.parse(await response.json());
    cached = { token: granted.access_token, expiresAt: Date.now() + granted.expires_in * 1000 };
    return cached.token;
  }

  return {
    channel: "fcm",
    async send(device, payload) {
      const response = await transport(
        `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(account.project_id)}/messages:send`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${await accessToken()}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            message: {
              token: device.token,
              // A data message: the app posts its own notification after
              // fetching the details with its session token.
              data: dataFields(payload),
              android: {
                priority: "high",
                collapse_key: collapseKey(payload),
                ttl: `${PUSH_TTL_SECONDS}s`,
              },
            },
          }),
          redirect: "error",
          signal: AbortSignal.timeout(TIMEOUT_MS),
        },
      );
      if (response.ok) {
        await response.body?.cancel();
        return "sent";
      }
      if (response.status === 401) cached = null;
      const failure = fcmError.safeParse(await response.json().catch(() => null));
      const codes = failure.success
        ? (failure.data.error.details ?? []).map((detail) => detail.errorCode)
        : [];
      if (response.status === 404 || codes.includes("UNREGISTERED")) return "gone";
      if (response.status === 400 && codes.includes("INVALID_ARGUMENT")) return "gone";
      return "retry";
    },
  };
}

// --- APNs --------------------------------------------------------------------

export interface ApnsCredentials {
  teamId: string;
  keyId: string;
  /** The `.p8` token-signing key (PKCS #8 PEM). */
  privateKey: string;
  /** The iOS app's bundle ID. */
  topic: string;
}

/** Localization keys the iOS app's catalogs must define (see the contract doc). */
export const APNS_LOC_KEYS = {
  // Shared with browser push: "You have new notifications".
  notification: "push_notification_body",
  // App-only: "You have a new message".
  message: "appclient_push_message_body",
} as const;

const PROVIDER_TOKEN_REUSE_MS = 50 * 60_000;

const apnsError = z.object({ reason: z.string() });

export function createApnsSender(
  credentials: ApnsCredentials,
  transport: typeof fetch = fetch,
): DevicePushSender {
  let key: Promise<SigningKey> | null = null;
  let cached: { token: string; issuedAt: number } | null = null;

  async function providerToken(): Promise<string> {
    if (cached && Date.now() - cached.issuedAt < PROVIDER_TOKEN_REUSE_MS) return cached.token;
    key ??= importSigningKey(credentials.privateKey, "ES256");
    const issuedAt = Date.now();
    const token = await signJwt(
      await key,
      "ES256",
      { iss: credentials.teamId, iat: Math.floor(issuedAt / 1000) },
      credentials.keyId,
    );
    cached = { token, issuedAt };
    return token;
  }

  return {
    channel: "apns",
    async send(device, payload) {
      const host =
        device.environment === "sandbox" ? "api.sandbox.push.apple.com" : "api.push.apple.com";
      const response = await transport(
        `https://${host}/3/device/${encodeURIComponent(device.token)}`,
        {
          method: "POST",
          headers: {
            authorization: `bearer ${await providerToken()}`,
            "apns-topic": credentials.topic,
            "apns-push-type": "alert",
            "apns-priority": "10",
            "apns-expiration": String(Math.floor(Date.now() / 1000) + PUSH_TTL_SECONDS),
            "apns-collapse-id": collapseKey(payload),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            aps: {
              // A generic localized line; the Notification Service Extension
              // (enabled by mutable-content) may replace it after fetching the
              // details with the app's own token.
              alert: { "loc-key": APNS_LOC_KEYS[payload.kind] },
              "mutable-content": 1,
              "thread-id": collapseKey(payload),
              sound: "default",
            },
            ...dataFields(payload),
          }),
          redirect: "error",
          signal: AbortSignal.timeout(TIMEOUT_MS),
        },
      );
      if (response.ok) {
        await response.body?.cancel();
        return "sent";
      }
      if (response.status === 410) {
        await response.body?.cancel();
        return "gone";
      }
      const reason = apnsError.safeParse(await response.json().catch(() => null)).data?.reason;
      if (reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic") return "gone";
      if (reason === "ExpiredProviderToken") cached = null;
      return "retry";
    },
  };
}
