import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { z } from "zod";
import { installTestRestFetch, RestApiError } from "@/api/rest-client";
import { GamingCallbackPage } from "@/components/gaming-callback-page";
import type { LinkableProvider } from "@/lib/gaming-providers";
import { m } from "@/paraglide/messages.js";
import { setTestSession, signedInSession } from "@/test/auth-fixture";
import { renderWithProviders } from "@/test/render";

const pathOf = (provider: LinkableProvider) => `/settings/gaming/callback/${provider}`;
const PATH = pathOf("steam");
const RETURNED = "?state=s3cret&openid.mode=id_res&openid.sig=a%2Bb&openid.sig=twice";

const rest = vi.fn<(url: string, options: RequestInit) => Promise<object>>();

/** Opens the page as the provider's redirect does; the component reads the real address bar. */
function open(search: string, provider: LinkableProvider = "steam", signedIn = true) {
  window.history.replaceState(null, "", `${pathOf(provider)}${search}`);
  return renderWithProviders(
    <StrictMode>
      <GamingCallbackPage provider={provider} />
    </StrictMode>,
    {
      signedInAs: signedIn && { username: "alex", displayUsername: "Alex" },
      initialPath: pathOf(provider),
    },
  );
}
const confirmButton = () => screen.getByRole("button", { name: m.gaming_callback_confirm() });

beforeEach(() => {
  rest.mockReset();
  installTestRestFetch(rest);
});
afterEach(() => window.history.replaceState(null, "", "/"));

describe("GamingCallbackPage for Steam", () => {
  it("clears the address bar and links nothing until the named account is confirmed", async () => {
    rest.mockResolvedValue({ linkId: "link-1", displayName: "Gordon" });
    const { router } = await open(RETURNED);

    expect(window.location.search).toBe("");
    expect(window.location.pathname).toBe(PATH);
    expect(
      screen.getByRole("heading", {
        name: m.gaming_callback_title({ provider: "Steam", handle: "alex" }),
      }),
    ).toBeInTheDocument();
    expect(rest).not.toHaveBeenCalled();

    await userEvent.setup().click(confirmButton());

    await waitFor(() => expect(router.state.location.pathname).toBe("/settings/account"));
    const [url, options] = rest.mock.calls[0] ?? [];
    expect(url).toBe("/api/v1/me/gaming-accounts/link-completions");
    // Every pair as it came, the repeated one included: refusing it is the server's job.
    expect(JSON.parse(z.string().parse(options?.body))).toEqual({
      state: "s3cret",
      entries: [
        ["state", "s3cret"],
        ["openid.mode", "id_res"],
        ["openid.sig", "a+b"],
        ["openid.sig", "twice"],
      ],
    });
  });

  it("leaves the answer in the address for the sign-in gate until someone is signed in", async () => {
    await open(RETURNED, "steam", false);
    expect(window.location.search).toBe(RETURNED);
    expect(screen.getByRole("status")).toHaveTextContent(m.messages_loading());

    act(() => setTestSession(signedInSession({ username: "alex", displayUsername: "Alex" })));
    expect(await screen.findByRole("button", { name: m.gaming_callback_confirm() })).toBeEnabled();
    expect(window.location.search).toBe("");
  });

  it("links nothing on Cancel", async () => {
    const { router } = await open(RETURNED);
    await userEvent.setup().click(screen.getByRole("button", { name: m.common_cancel() }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/settings/account"));
    expect(rest).not.toHaveBeenCalled();
  });

  it.each([
    ["nothing came back", ""],
    ["the person cancelled at Steam", "?state=s3cret&openid.mode=cancel"],
    ["the state is missing", "?openid.mode=id_res&openid.sig=x"],
  ])("offers no confirmation when %s", async (_name, search) => {
    await open(search);
    expect(screen.getByRole("alert")).toHaveTextContent(
      m.gaming_callback_incomplete({ provider: "Steam" }),
    );
    expect(screen.getByRole("link", { name: m.gaming_callback_back() })).toHaveAttribute(
      "href",
      "/settings/account",
    );
    expect(screen.queryByRole("button", { name: m.gaming_callback_confirm() })).toBeNull();
    expect(window.location.search).toBe("");
  });

  it("explains a refusal, and offers no second try with a spent attempt", async () => {
    rest.mockRejectedValue(
      new RestApiError(409, {
        code: "CONFLICT",
        message: "This account is already linked to someone else.",
        details: { reason: "ALREADY_LINKED" },
      }),
    );
    await open(RETURNED);
    await userEvent.setup().click(confirmButton());
    expect(
      await screen.findByText(m.gaming_error_already_linked({ provider: "Steam" })),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: m.gaming_callback_confirm() })).toBeNull();
  });
});

describe("GamingCallbackPage for Riot", () => {
  it("sends back every pair Riot returned, once the named account is confirmed", async () => {
    rest.mockResolvedValue({ linkId: "link-1", displayName: "Faker#KR1" });
    const { router } = await open(
      "?code=a%2Bb&iss=https%3A%2F%2Friot.test&state=s3cret&code=twice",
      "riot",
    );
    expect(window.location.search).toBe("");
    expect(
      screen.getByRole("heading", {
        name: m.gaming_callback_title({ provider: "Riot Games", handle: "alex" }),
      }),
    ).toBeInTheDocument();
    expect(rest).not.toHaveBeenCalled();

    await userEvent.setup().click(confirmButton());
    await waitFor(() => expect(router.state.location.pathname).toBe("/settings/account"));
    expect(JSON.parse(z.string().parse(rest.mock.calls[0]?.[1].body))).toEqual({
      state: "s3cret",
      entries: [
        ["code", "a+b"],
        ["iss", "https://riot.test"],
        ["state", "s3cret"],
        ["code", "twice"],
      ],
    });
  });

  it.each([
    ["the person cancelled at Riot", "?error=access_denied&state=s3cret"],
    ["the code is missing", "?state=s3cret"],
    ["the state is missing", "?code=abc"],
  ])("offers no confirmation when %s", async (_name, search) => {
    await open(search, "riot");
    expect(screen.getByRole("alert")).toHaveTextContent(
      m.gaming_callback_incomplete({ provider: "Riot Games" }),
    );
    expect(screen.getByRole("link", { name: m.gaming_callback_back() })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: m.gaming_callback_confirm() })).toBeNull();
  });

  it.each([
    [400, "BAD_REQUEST", "PROOF_INVALID", m.gaming_error_proof_invalid({ provider: "Riot Games" })],
    [503, "SERVICE_UNAVAILABLE", "GAMING_UNAVAILABLE", m.gaming_error_unavailable()],
  ] as const)("explains a %i %s answer, with the way back", async (status, code, reason, text) => {
    rest.mockRejectedValue(
      new RestApiError(status, { code, message: "Server text", details: { reason } }),
    );
    await open("?code=abc&state=s3cret", "riot");
    await userEvent.setup().click(confirmButton());
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: m.gaming_callback_back() })).toBeInTheDocument();
  });
});

describe("GamingCallbackPage for FACEIT", () => {
  it("sends back the code with the issuer FACEIT returned", async () => {
    rest.mockResolvedValue({ linkId: "link-1", displayName: "gordon_cs" });
    const { router } = await open(
      "?code=abc&state=s3cret&iss=https%3A%2F%2Fapi.faceit.com%2Fauth",
      "faceit",
    );
    await userEvent.setup().click(confirmButton());
    await waitFor(() => expect(router.state.location.pathname).toBe("/settings/account"));
    expect(JSON.parse(z.string().parse(rest.mock.calls[0]?.[1].body))).toEqual({
      state: "s3cret",
      entries: [
        ["code", "abc"],
        ["state", "s3cret"],
        ["iss", "https://api.faceit.com/auth"],
      ],
    });
  });
});
