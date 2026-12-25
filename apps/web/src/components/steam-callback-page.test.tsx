import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { z } from "zod";
import { installTestRestFetch, RestApiError } from "@/api/rest-client";
import { SteamCallbackPage } from "@/components/steam-callback-page";
import { m } from "@/paraglide/messages.js";
import { renderWithProviders } from "@/test/render";

const PATH = "/settings/gaming/callback/steam";
const RETURNED = "?state=s3cret&openid.mode=id_res&openid.sig=a%2Bb&openid.sig=twice";

const rest = vi.fn<(url: string, options: RequestInit) => Promise<object>>();

/** Opens the page as Steam's redirect does; the component reads the real address bar. */
function open(search: string) {
  window.history.replaceState(null, "", `${PATH}${search}`);
  return renderWithProviders(
    <StrictMode>
      <SteamCallbackPage />
    </StrictMode>,
    { signedInAs: { username: "alex", displayUsername: "Alex" }, initialPath: PATH },
  );
}
const confirmButton = () => screen.getByRole("button", { name: m.gaming_callback_confirm() });

beforeEach(() => {
  rest.mockReset();
  installTestRestFetch(rest);
});
afterEach(() => window.history.replaceState(null, "", "/"));

describe("SteamCallbackPage", () => {
  it("clears the address bar and links nothing until the named account is confirmed", async () => {
    rest.mockResolvedValue({ linkId: "link-1", displayName: "Gordon" });
    const { router } = await open(RETURNED);

    expect(window.location.search).toBe("");
    expect(window.location.pathname).toBe(PATH);
    expect(
      screen.getByRole("heading", { name: m.gaming_callback_title({ handle: "alex" }) }),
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
    expect(screen.getByRole("alert")).toHaveTextContent(m.gaming_callback_incomplete());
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
    expect(await screen.findByText(m.gaming_error_already_linked())).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: m.gaming_callback_confirm() })).toBeNull();
  });
});
