import type { APIRequestContext } from "@playwright/test";

/** What Steam adds to the return address once the person has signed in. */
export const STEAM_ASSERTION = {
  ns: "http://specs.openid.net/auth/2.0",
  mode: "id_res",
  op_endpoint: "https://steamcommunity.com/openid/login",
  claimed_id: "https://steamcommunity.com/openid/id/76561190000000000",
  identity: "https://steamcommunity.com/openid/id/76561190000000000",
  response_nonce: "2026-12-24T10:00:00Zabc",
  assoc_handle: "1234567890",
  signed: "signed,op_endpoint,claimed_id,identity,return_to,response_nonce,assoc_handle",
  sig: "c2lnbmF0dXJl",
};

const ACCOUNTS = "/api/v1/me/gaming-accounts";

/**
 * Links "Gordon" to the signed-in account without the trip to Steam, which
 * steam-gaming.spec.ts makes, and returns the address of the link's settings.
 */
export async function linkSteamAccount(request: APIRequestContext): Promise<string> {
  const started = await request.post(`${ACCOUNTS}/link-attempts`, {
    data: { provider: "steam", consent: true },
  });
  if (!started.ok()) throw new Error(`Linking Steam did not start: ${await started.text()}`);
  // SAFETY: the API's own answer, whose shape the contract tests pin.
  const { authorizeUrl } = (await started.json()) as { authorizeUrl: string };
  const return_to = new URL(authorizeUrl).searchParams.get("openid.return_to") ?? "";
  const state = new URL(return_to).searchParams.get("state") ?? "";
  const assertion = Object.entries({ ...STEAM_ASSERTION, return_to });
  const completed = await request.post(`${ACCOUNTS}/link-completions`, {
    data: {
      state,
      entries: [["state", state], ...assertion.map(([name, value]) => [`openid.${name}`, value])],
    },
  });
  if (!completed.ok()) throw new Error(`Linking Steam failed: ${await completed.text()}`);
  // SAFETY: as above.
  const { linkId } = (await completed.json()) as { linkId: string };
  return `${ACCOUNTS}/${linkId}`;
}
