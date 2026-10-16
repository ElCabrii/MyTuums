import { describe, expect, it } from "vitest";
import { createApnsSender, createFcmSender } from "./device-push-senders.js";

async function pkcs8Pem(
  algorithm:
    | { name: "ECDSA"; namedCurve: "P-256" }
    | {
        name: "RSASSA-PKCS1-v1_5";
        modulusLength: number;
        publicExponent: Uint8Array<ArrayBuffer>;
        hash: "SHA-256";
      },
): Promise<string> {
  const pair = await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);
  const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  return `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----`;
}

interface Recorded {
  url: string;
  headers: Headers;
  body: string;
}

/** A transport that records requests and answers from a queue. */
function recorder(...responses: (() => Response)[]) {
  const requests: Recorded[] = [];
  const transport: typeof fetch = async (url, init) => {
    const request = new Request(url, init);
    requests.push({ url: request.url, headers: request.headers, body: await request.text() });
    const next = responses.shift();
    return next ? next() : new Response(null, { status: 200 });
  };
  return { requests, transport };
}

const notificationPush = { kind: "notification", notificationId: "n-1" } as const;
const messagePush = { kind: "message", conversationId: "c-1" } as const;

describe("createFcmSender", () => {
  async function account() {
    return JSON.stringify({
      project_id: "mytuums-test",
      client_email: "push@mytuums-test.iam.gserviceaccount.com",
      private_key: await pkcs8Pem({
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      }),
    });
  }
  const token = () =>
    Response.json({ access_token: "oauth-token", expires_in: 3600, token_type: "Bearer" });

  it("sends a high-priority data message carrying only a kind and opaque ids", async () => {
    const { requests, transport } = recorder(token);
    const sender = createFcmSender(await account(), transport);

    expect(await sender.send({ token: "device", environment: null }, messagePush)).toBe("sent");

    const send = requests[1];
    expect(send?.url).toBe("https://fcm.googleapis.com/v1/projects/mytuums-test/messages:send");
    expect(send?.headers.get("authorization")).toBe("Bearer oauth-token");
    expect(JSON.parse(send?.body ?? "")).toEqual({
      message: {
        token: "device",
        data: { kind: "message", conversationId: "c-1" },
        android: { priority: "high", collapse_key: "c-1", ttl: "86400s" },
      },
    });
  });

  it("obtains its access token with a service-account assertion and reuses it until near expiry", async () => {
    const { requests, transport } = recorder(token);
    const sender = createFcmSender(await account(), transport);

    await sender.send({ token: "device", environment: null }, notificationPush);
    await sender.send({ token: "device", environment: null }, notificationPush);

    const grants = requests.filter(
      (request) => request.url === "https://oauth2.googleapis.com/token",
    );
    expect(grants).toHaveLength(1);
    const grant = new URLSearchParams(grants[0]?.body);
    expect(grant.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    expect(grant.get("assertion")?.split(".")).toHaveLength(3);
  });

  it("reports an unregistered token as gone so its registration is removed", async () => {
    const { transport } = recorder(token, () =>
      Response.json(
        { error: { status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } },
        { status: 404 },
      ),
    );
    const sender = createFcmSender(await account(), transport);
    expect(await sender.send({ token: "stale", environment: null }, notificationPush)).toBe("gone");
  });

  it("retries a provider outage", async () => {
    const { transport } = recorder(token, () => new Response("unavailable", { status: 503 }));
    const sender = createFcmSender(await account(), transport);
    expect(await sender.send({ token: "device", environment: null }, notificationPush)).toBe(
      "retry",
    );
  });
});

describe("createApnsSender", () => {
  async function credentials() {
    return {
      teamId: "ABCDE12345",
      keyId: "KEY1234567",
      privateKey: await pkcs8Pem({ name: "ECDSA", namedCurve: "P-256" }),
      topic: "com.mytuums.ios",
    };
  }

  it("sends a generic localized alert the service extension may enrich, with collapse and thread ids", async () => {
    const { requests, transport } = recorder();
    const sender = createApnsSender(await credentials(), transport);

    expect(await sender.send({ token: "abc123", environment: "production" }, messagePush)).toBe(
      "sent",
    );

    const sent = requests[0];
    expect(sent?.url).toBe("https://api.push.apple.com/3/device/abc123");
    expect(sent?.headers.get("apns-topic")).toBe("com.mytuums.ios");
    expect(sent?.headers.get("apns-push-type")).toBe("alert");
    expect(sent?.headers.get("apns-collapse-id")).toBe("c-1");
    expect(sent?.headers.get("authorization")).toMatch(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(JSON.parse(sent?.body ?? "")).toEqual({
      aps: {
        alert: { "loc-key": "appclient_push_message_body" },
        "mutable-content": 1,
        "thread-id": "c-1",
        sound: "default",
      },
      kind: "message",
      conversationId: "c-1",
    });
  });

  it("uses the sandbox gateway for development builds and reuses its provider token", async () => {
    const { requests, transport } = recorder();
    const sender = createApnsSender(await credentials(), transport);

    await sender.send({ token: "dev", environment: "sandbox" }, notificationPush);
    await sender.send({ token: "dev", environment: "sandbox" }, notificationPush);

    expect(requests[0]?.url).toBe("https://api.sandbox.push.apple.com/3/device/dev");
    expect(requests[0]?.headers.get("authorization")).toBe(
      requests[1]?.headers.get("authorization"),
    );
  });

  it("reports 410 and BadDeviceToken as gone", async () => {
    const { transport } = recorder(
      () => Response.json({ reason: "Unregistered" }, { status: 410 }),
      () => Response.json({ reason: "BadDeviceToken" }, { status: 400 }),
    );
    const sender = createApnsSender(await credentials(), transport);
    const device = { token: "stale", environment: "production" } as const;
    expect(await sender.send(device, notificationPush)).toBe("gone");
    expect(await sender.send(device, notificationPush)).toBe("gone");
  });
});
