import { expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { LoadErrorAlert } from "@/components/load-error-alert";
import type { FailedLoad } from "@/lib/load-error";
import { m } from "@/paraglide/messages.js";

const failed = (overrides: Partial<FailedLoad> = {}): FailedLoad => ({
  data: {},
  error: new Error("offline"),
  refetch: vi.fn(),
  ...overrides,
});

function List({ rows, query }: { rows: string[]; query: FailedLoad | null }) {
  return (
    <>
      <button type="button">elsewhere</button>
      <ul>
        {rows.map((row) => (
          <li key={row}>{row}</li>
        ))}
        {query && <LoadErrorAlert message="Failed." query={query} />}
      </ul>
    </>
  );
}

const retry = () => screen.getByRole("button", { name: m.common_try_again() });
const settled = () => new Promise((resolve) => setTimeout(resolve));

it("hands focus to the first new row when a retry succeeds", async () => {
  const { rerender } = render(<List rows={["one"]} query={failed()} />);
  retry().focus();
  // Focus waits on the button while the request runs, though it cannot be pressed twice.
  rerender(<List rows={["one"]} query={failed({ isFetching: true })} />);
  expect(retry()).toHaveFocus();

  rerender(<List rows={["one", "two"]} query={null} />);
  await settled();
  expect(screen.getByText("two")).toHaveFocus();
});

it("hands focus to the surrounding area when nothing had loaded", async () => {
  const { rerender } = render(<List rows={[]} query={failed({ data: undefined })} />);
  retry().focus();
  rerender(<List rows={["skeleton"]} query={null} />);
  await settled();
  expect(screen.getByRole("list")).toHaveFocus();
});

it.each([
  ["on another control", () => screen.getByText("elsewhere")],
  ["nowhere, as after a click elsewhere on the page", () => document.body],
])("leaves focus alone when it is %s", async (_where, focused) => {
  const { rerender } = render(<List rows={["one"]} query={failed()} />);
  focused().focus();
  rerender(<List rows={["one", "two"]} query={null} />);
  await settled();
  expect(focused()).toHaveFocus();
});

it("replaces the message on a second identical failure, so it is announced again", () => {
  const { rerender } = render(<List rows={[]} query={failed({ errorUpdateCount: 1 })} />);
  const first = screen.getByText("Failed.");
  rerender(<List rows={[]} query={failed({ errorUpdateCount: 2 })} />);
  expect(screen.getByText("Failed.")).not.toBe(first);
});
