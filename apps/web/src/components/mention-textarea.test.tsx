import { expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { installTestRestFetch } from "@/api/rest-client";
import { MentionTextarea } from "@/components/mention-textarea";
import { renderWithProviders } from "@/test/render";

const search = vi.fn<(q: string | null) => void>();
installTestRestFetch((url: string) => {
  const q = new URL(url, "http://test.local").searchParams.get("q");
  search(q);
  const game = {
    slug: `${q}-game`,
    hashtagKey: `${q}game`,
    name: `Game for ${q}`,
    coverMediaPath: null,
    firstReleaseYear: 2015,
  };
  return Promise.resolve({ users: [], games: [game], posts: [] });
});

function Field() {
  const [value, setValue] = useState("");
  return (
    <MentionTextarea
      value={value}
      onValueChange={setValue}
      mentionScope="debounce"
      enableGameSuggestions
    />
  );
}

it("searches once per pause in typing, and never offers one tag's games for another", async () => {
  const user = userEvent.setup();
  await renderWithProviders(<Field />, { signedInAs: true });
  const field = screen.getByRole("textbox");

  await user.type(field, "#witcher");
  await screen.findByRole("option", { name: /Game for witcher/ });
  expect(search.mock.calls).toEqual([["witcher"]]);

  // The space closes the token, and the list with it.
  await user.type(field, " ");
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();

  await user.type(field, "#hades");
  expect(screen.queryByRole("option")).not.toBeInTheDocument();
  await waitFor(() =>
    expect(screen.getByRole("option", { name: /Game for hades/ })).toBeInTheDocument(),
  );
  expect(search.mock.calls).toEqual([["witcher"], ["hades"]]);
});

it("leaves the keys of an input method that is still composing alone", async () => {
  const user = userEvent.setup();
  await renderWithProviders(<Field />, { signedInAs: true });
  const field = screen.getByRole("textbox");
  await user.type(field, "#witcher");
  await screen.findByRole("option", { name: /Game for witcher/ });
  await user.keyboard("{ArrowDown}");

  fireEvent.keyDown(field, { key: "Enter", isComposing: true });
  expect(field).toHaveValue("#witcher");

  await user.keyboard("{Enter}");
  expect(field).toHaveValue("#witchergame");
});
