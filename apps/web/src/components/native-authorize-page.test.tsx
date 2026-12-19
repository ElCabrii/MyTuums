import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { z } from "zod";
import userEvent from "@testing-library/user-event";
import type { NativeAuthorizationInput } from "@my-tuums/auth/native";
import { installTestRestFetch, RestApiError } from "@/api/rest-client";
import { renderWithProviders } from "@/test/render";
import { m } from "@/paraglide/messages.js";
import { NativeAuthorizePage } from "./native-authorize-page";

const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const search = (overrides: NativeAuthorizationInput = {}) => ({
  platform: "ios",
  redirect_uri: "mytuums://auth/callback",
  code_challenge: CHALLENGE,
  code_challenge_method: "S256",
  state: "opaque-state",
  device_name: "Gab's iPhone",
  ...overrides,
});

const assign = vi.fn<(url: string) => void>();
const rest = vi.fn<(url: string, options: RequestInit) => Promise<{ redirectUrl: string }>>();

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("location", { assign, origin: "https://mytuums.test" });
  installTestRestFetch(rest);
});
afterEach(() => vi.unstubAllGlobals());

describe("NativeAuthorizePage", () => {
  it("asks the server for a code on Allow and follows the redirect it returns", async () => {
    rest.mockResolvedValue({ redirectUrl: "mytuums://auth/callback?code=c0de&state=opaque-state" });
    await renderWithProviders(<NativeAuthorizePage search={search()} />, { signedInAs: true });
    expect(screen.getByText(/Gab's iPhone/)).toBeInTheDocument();

    await userEvent.setup().click(screen.getByRole("button", { name: m.native_authorize_allow() }));

    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith("mytuums://auth/callback?code=c0de&state=opaque-state"),
    );
    const [url, options] = rest.mock.calls[0] ?? [];
    expect(url).toBe("/api/v1/native/authorizations");
    const sent = z.string().parse(options?.body);
    expect(JSON.parse(sent)).toEqual({
      platform: "ios",
      redirect_uri: "mytuums://auth/callback",
      code_challenge: CHALLENGE,
      code_challenge_method: "S256",
      state: "opaque-state",
      device_name: "Gab's iPhone",
    });
  });

  it("answers access_denied with the app's state on Cancel, without calling the server", async () => {
    await renderWithProviders(<NativeAuthorizePage search={search()} />, { signedInAs: true });
    await userEvent.setup().click(screen.getByRole("button", { name: m.native_authorize_deny() }));
    expect(assign).toHaveBeenCalledWith(
      "mytuums://auth/callback?error=access_denied&state=opaque-state",
    );
    expect(rest).not.toHaveBeenCalled();
  });

  it("shows the server's refusal and stays on the page", async () => {
    rest.mockRejectedValue(
      new RestApiError(429, { code: "TOO_MANY_REQUESTS", message: "Slow down." }),
    );
    await renderWithProviders(<NativeAuthorizePage search={search()} />, { signedInAs: true });
    await userEvent.setup().click(screen.getByRole("button", { name: m.native_authorize_allow() }));
    expect(await screen.findByText("Slow down.")).toBeInTheDocument();
    expect(assign).not.toHaveBeenCalled();
  });

  it.each([
    ["a redirect outside the allow-list", { redirect_uri: "https://evil.example/cb" }],
    [
      "a lookalike loopback host",
      { platform: "desktop", redirect_uri: "http://127.0.0.1.evil.com:80/cb" },
    ],
    ["a missing challenge", { code_challenge: "" }],
    ["an unknown platform", { platform: "web" }],
  ])("refuses %s before showing any button", async (_label, overrides) => {
    await renderWithProviders(<NativeAuthorizePage search={search(overrides)} />, {
      signedInAs: true,
    });
    expect(screen.getByText(m.native_authorize_invalid_title())).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("falls back to the platform name when the app sends no device name", async () => {
    await renderWithProviders(<NativeAuthorizePage search={search({ device_name: "" })} />, {
      signedInAs: true,
    });
    expect(screen.getAllByText(new RegExp(m.native_platform_ios())).length).toBeGreaterThan(0);
  });
});
