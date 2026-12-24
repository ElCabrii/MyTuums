import { expect, it, vi } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { installTestRestFetch } from "@/api/rest-client";
import { CreateGroupButton } from "@/components/message-group-dialog";
import { renderWithProviders } from "@/test/render";

const search = vi.fn<(q: string | null) => void>();
installTestRestFetch((url: string) => {
  search(new URL(url, "http://test.local").searchParams.get("q"));
  const user = { id: "u-2", name: "Yuki", username: "yuki", displayUsername: "Yuki", image: null };
  return Promise.resolve({ users: [user], games: [], posts: [] });
});

it("searches for people on Enter, but not on the one an input method is using", async () => {
  const user = userEvent.setup();
  await renderWithProviders(<CreateGroupButton />, { signedInAs: true });
  await user.click(screen.getByRole("button", { name: "New group" }));
  const field = screen.getByRole("textbox", { name: "Invite people" });
  await user.type(field, "ゆき");

  fireEvent.keyDown(field, { key: "Enter", isComposing: true });
  expect(search).not.toHaveBeenCalled();

  await user.keyboard("{Enter}");
  expect(await screen.findByRole("button", { name: /Yuki/ })).toBeVisible();
  expect(search.mock.calls).toEqual([["ゆき"]]);
});
