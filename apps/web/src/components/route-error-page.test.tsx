import { afterEach, describe, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import { screen } from "@testing-library/react";

import { renderWithProviders } from "@/test/render";
import { RouteErrorPage } from "@/components/route-error-page";

describe("RouteErrorPage", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows the generic message and reloads the page on Try again", async () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, reload });
    const user = userEvent.setup();
    await renderWithProviders(<RouteErrorPage />);

    expect(screen.getByRole("heading", { name: "Something went wrong." })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Try again" }));

    expect(reload).toHaveBeenCalledOnce();
  });
});
