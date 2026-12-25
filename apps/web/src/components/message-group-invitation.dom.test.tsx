import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { installTestRestFetch } from "@/api/rest-client";
import { renderWithProviders } from "@/test/render";
import { JoinGroupButton } from "@/components/message-group-invitation";

const join = vi.fn<(body: { confirmBlocked: boolean }) => Promise<object>>();
installTestRestFetch((url: string, options: RequestInit = {}) => {
  if (options.method === "PUT" && url === "/api/v1/groups/c/members/me") {
    // SAFETY: `joinGroup` always sends its JSON body as text.
    return join(JSON.parse(options.body as string) as { confirmBlocked: boolean });
  }
  throw new Error(`Unexpected request ${options.method} ${url}`);
});

beforeEach(() => {
  join.mockReset();
});

it("a join requiring confirmation opens a warning and cancellation leaves the invitation unaccepted", async () => {
  join.mockResolvedValue({ conversationId: "c", requiresConfirmation: true });
  await renderWithProviders(<JoinGroupButton conversationId="c" nameId="group-name" />, {
    signedInAs: true,
  });
  fireEvent.click(screen.getByRole("button", { name: "Join" }));
  expect(
    await screen.findByRole("dialog", { name: "A blocked member is in this group" }),
  ).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(screen.getByRole("button", { name: "Join" })).toBeVisible();
  // The first attempt never confirms; only the warning's confirmation does.
  expect(join).toHaveBeenCalledExactlyOnceWith({ confirmBlocked: false });
});
