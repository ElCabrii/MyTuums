import { lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ClientErrorPayload } from "@my-tuums/observability";
import { shareDialogAtom } from "@/atoms/share-dialog";
import { GlobalDialogs } from "@/components/global-dialogs";
import { LazyErrorBoundary } from "@/components/lazy-error-boundary";
import {
  createReactErrorHooks,
  resetMonitoringStateForTesting,
  setMonitoringAdapterForTesting,
} from "@/lib/monitoring";
import { makePost } from "@/test/factories";
import { renderWithProviders } from "@/test/render";
import { m } from "@/paraglide/messages.js";

const reports: ClientErrorPayload[] = [];
const chunkFailure = {
  level: "warn",
  area: "ui",
  action: "chunk_load_failed",
  detailCode: "lazy_chunk",
  errorClass: "TypeError",
};

/** A chunk a newer deploy removed, as Chrome words it. */
const staleChunk = () =>
  lazy(() =>
    Promise.reject<{ default: () => null }>(
      new TypeError(
        "Failed to fetch dynamically imported module: https://mytuums.com/assets/old-1a2b.js",
      ),
    ),
  );

beforeEach(() => {
  reports.length = 0;
  resetMonitoringStateForTesting();
  setMonitoringAdapterForTesting((payload) => reports.push(payload));
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  setMonitoringAdapterForTesting(null);
  vi.restoreAllMocks();
});

it("keeps the page when a chunk is gone, and offers a reload in its place", async () => {
  const Stale = staleChunk();
  render(
    <>
      <p>The rest of the page</p>
      <LazyErrorBoundary>
        <Suspense fallback={null}>
          <Stale />
        </Suspense>
      </LazyErrorBoundary>
    </>,
  );

  expect(await screen.findByRole("alert")).toHaveTextContent(m.common_something_went_wrong());
  expect(screen.getByRole("button", { name: m.common_try_again() })).toBeInTheDocument();
  expect(screen.getByText("The rest of the page")).toBeInTheDocument();
  expect(reports).toEqual([chunkFailure]);
});

it("does not blame the chunk when what it rendered threw", () => {
  const Broken = () => {
    throw new RangeError("bad date");
  };
  render(
    <LazyErrorBoundary fallback={<p>Placeholder</p>}>
      <Broken />
    </LazyErrorBoundary>,
  );
  expect(screen.getByText("Placeholder")).toBeInTheDocument();
  expect(reports).toMatchObject([
    { level: "error", action: "lazy_render_failed", errorClass: "RangeError" },
  ]);
});

it("is reported once, as a chunk failure, under the root's own error hooks", async () => {
  const Stale = staleChunk();
  const root = createRoot(
    document.body.appendChild(document.createElement("div")),
    createReactErrorHooks(),
  );
  await act(async () => {
    root.render(
      <LazyErrorBoundary>
        <Suspense fallback={null}>
          <Stale />
        </Suspense>
      </LazyErrorBoundary>,
    );
    await Promise.resolve();
  });
  await screen.findByRole("alert");
  expect(reports).toEqual([chunkFailure]);
  act(() => root.unmount());
});

it("lets someone dismiss a global dialog that could not load, and tells them again next time", async () => {
  const Stale = staleChunk();
  const none = () => null;
  const { store } = await renderWithProviders(
    <GlobalDialogs
      dialogs={{
        ReportDialog: none,
        BlockDialog: none,
        DeletePostDialog: none,
        DeleteMessageDialog: none,
        EditPostDialog: none,
        QuoteDialog: none,
        ShareDialog: Stale,
      }}
    />,
  );
  act(() => store.set(shareDialogAtom, makePost()));
  await screen.findByRole("alert");
  await userEvent.setup().click(screen.getByRole("button", { name: m.common_close() }));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  act(() => store.set(shareDialogAtom, makePost()));
  expect(screen.getByRole("alert")).toBeInTheDocument();
});
