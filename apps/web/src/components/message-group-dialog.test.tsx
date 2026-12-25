import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { installTestRestFetch, RestApiError } from "@/api/rest-client";
import { CreateGroupButton, GroupDetailsButton } from "@/components/message-group-dialog";
import { m } from "@/paraglide/messages.js";
import { renderWithProviders } from "@/test/render";

const person = (id: string, name: string) => ({
  id,
  name,
  username: name.toLowerCase(),
  displayUsername: name,
  image: null,
});
const found = (...users: ReturnType<typeof person>[]) => ({ users, games: [], posts: [] });

/** What the people search answers, by the words asked for. */
const search = vi.fn<(words: string | null) => Promise<object>>(() => Promise.resolve(found()));
/** Every write, as "METHOD /path". */
const write = vi.fn<(request: string) => Promise<object>>(() => Promise.resolve({}));
installTestRestFetch((url: string, init: RequestInit = {}) => {
  const { pathname, searchParams } = new URL(url, "http://test.local");
  if (pathname === "/api/v1/search/typeahead") return search(searchParams.get("q"));
  return write(`${init.method} ${pathname}`);
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("inviting people", () => {
  it("searches for people on Enter, but not on the one an input method is using", async () => {
    search.mockResolvedValueOnce(found(person("u-2", "Yuki")));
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

  // Wave 9C: a failed search spoke of messages, asking again for the same words did
  // nothing, and finding nobody looked like not having searched.
  it("says why there is nobody to pick, and asks again for the same words", async () => {
    search
      .mockRejectedValueOnce(new RestApiError(400, { code: "BAD_REQUEST", message: "No." }))
      .mockResolvedValueOnce(found())
      .mockResolvedValueOnce(found(person("test-viewer", "Alex")))
      .mockResolvedValueOnce(found(person("u-2", "Alexis")));
    const user = userEvent.setup();
    await renderWithProviders(<CreateGroupButton />, { signedInAs: true });
    await user.click(screen.getByRole("button", { name: m.groups_create() }));
    const status = screen.getByRole("status");
    await user.type(screen.getByRole("textbox", { name: m.groups_invite() }), "alex");
    const ask = screen.getByRole("button", { name: m.groups_search() });

    await user.click(ask);
    expect(await screen.findByRole("alert")).toHaveTextContent(m.search_load_error());

    await user.click(ask);
    await waitFor(() => expect(status).toHaveTextContent(m.search_no_users({ query: "alex" })));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // The viewer is in the group already: found, but not somebody to add.
    await user.click(ask);
    await waitFor(() =>
      expect(status).toHaveTextContent(m.groups_search_all_added({ query: "alex" })),
    );

    await user.click(ask);
    expect(await screen.findByRole("button", { name: /Alexis/ })).toBeVisible();
    expect(status).toBeEmptyDOMElement();
  });
});

async function openDetails() {
  const user = userEvent.setup();
  const { router } = await renderWithProviders(
    <GroupDetailsButton
      conversationId="g-1"
      group={{
        name: "Friends",
        members: [person("test-viewer", "Alex"), person("u-2", "Sam"), person("u-3", "Robin")],
      }}
    />,
    { signedInAs: true },
  );
  await user.click(screen.getByRole("button", { name: m.groups_details({ count: 3 }) }));
  return { user, router };
}

// Wave 11A: the API refuses such a name without a reason, and the page blamed a full group.
it("says that a pasted name has hidden characters, and saves it without them", async () => {
  const { user } = await openDetails();
  const field = screen.getByRole("textbox", { name: m.groups_name() });
  const rename = async (name: string) => {
    await user.clear(field);
    await user.paste(name);
    await user.click(screen.getByRole("button", { name: m.groups_save() }));
  };

  await rename("Friends\u202e");
  expect(screen.getByRole("alert")).toHaveTextContent(m.groups_name_characters());
  expect(write).not.toHaveBeenCalled();

  // The API drops the spaces around a name, a tab included.
  await rename("Friends\t");
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(write.mock.calls).toEqual([["PATCH /api/v1/groups/g-1"]]);
});

describe("leaving and removing", () => {
  // Wave 9C: one press left the group, and nobody could undo it for 24 hours.
  it("asks before leaving, and leaves only when that is confirmed", async () => {
    const { user, router } = await openDetails();
    const leave = () => screen.getByRole("button", { name: m.groups_leave() });

    await user.click(leave());
    const question = screen.getByRole("group", { name: m.groups_leave_confirm() });
    expect(question).toHaveTextContent("24 hours");
    // Reads the question out, and a second Enter presses nothing.
    expect(question).toHaveFocus();
    await user.click(screen.getByRole("button", { name: m.common_cancel() }));
    expect(question).not.toBeInTheDocument();
    expect(leave()).toHaveFocus();
    expect(write).not.toHaveBeenCalled();

    await user.click(leave());
    await user.click(leave());
    await waitFor(() => expect(router.state.location.pathname).toBe("/messages"));
    expect(write.mock.calls).toEqual([["DELETE /api/v1/groups/g-1/members/me"]]);
  });

  it("names the person it is about to remove", async () => {
    const { user } = await openDetails();

    await user.click(screen.getByRole("button", { name: /^Remove Sam/ }));
    expect(screen.getByRole("group")).toHaveTextContent("Remove Sam (@sam)?");
    // Another row's button: the question follows.
    await user.click(screen.getByRole("button", { name: /^Remove Robin/ }));
    expect(screen.getByRole("group")).toHaveTextContent("Remove Robin (@robin)?");
    expect(write).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: m.groups_remove() }));
    await waitFor(() => expect(screen.queryByRole("group")).not.toBeInTheDocument());
    expect(write.mock.calls).toEqual([["DELETE /api/v1/groups/g-1/members/u-3"]]);
  });
});
