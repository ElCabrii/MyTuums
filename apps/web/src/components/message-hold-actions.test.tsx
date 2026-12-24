import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MessageHoldActions } from "@/components/message-hold-actions";
import { m } from "@/paraglide/messages.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

// The width of the screen used to decide, so a touch tablet had no way to act on
// a message. `matchMedia` answers false here, as it does for a wide screen.
it.each([
  ["touch", true],
  ["mouse", false],
])("a held %s on a wide screen opens the actions: %s", (pointerType, opens) => {
  render(
    <MessageHoldActions className="" enabled actions={() => <button type="button">Delete</button>}>
      Hello
    </MessageHoldActions>,
  );
  const message = screen.getByText("Hello");
  fireEvent.pointerDown(message, { pointerType, isPrimary: true });
  act(() => {
    vi.advanceTimersByTime(500);
  });
  fireEvent.pointerUp(message, { pointerType, isPrimary: true });

  const dialog = screen.queryByRole("dialog", { name: m.messages_actions() });
  if (opens) expect(dialog).toBeInTheDocument();
  else expect(dialog).not.toBeInTheDocument();
});
