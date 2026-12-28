import { MessageSquare } from "lucide-react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { RestApiError, RestUnreachableError } from "@/api/rest-client";
import { PaginatedState, type PaginatedStateQuery } from "@/components/paginated-state";
import { m } from "@/paraglide/messages.js";

/**
 * The four-state skeleton (spinner / retry alert / dashed empty / Load more)
 * is owned HERE, once. The seven consumer components each only prove their own
 * wiring — that their atom's data reaches their row renderer — and restate
 * none of these branches (see the comments on their trimmed test files).
 */
const queryState = (overrides: Partial<PaginatedStateQuery> = {}): PaginatedStateQuery => ({
  isPending: false,
  isError: false,
  error: null,
  refetch: vi.fn(),
  ...overrides,
});

const ui = (query: PaginatedStateQuery) => (
  <PaginatedState
    query={query}
    errorMessage="fallback message"
    emptyIcon={MessageSquare}
    emptyMessage="Nothing here yet."
    isEmpty={false}
  >
    <p>row one</p>
  </PaginatedState>
);

describe("PaginatedState", () => {
  it("shows a spinner while the query is pending", () => {
    const { container } = render(ui(queryState({ isPending: true })));

    expect(container.querySelector("svg.animate-spin")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(m.messages_loading());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows the caller's skeleton instead of the spinner when one is passed", () => {
    render(
      <PaginatedState
        query={queryState({ isPending: true })}
        errorMessage="fallback"
        emptyIcon={MessageSquare}
        emptyMessage="empty"
        isEmpty={false}
        loadingFallback={<p>row-shaped skeleton</p>}
      >
        rows
      </PaginatedState>,
    );

    expect(screen.getByText("row-shaped skeleton")).toBeInTheDocument();
    expect(screen.queryByText("rows")).not.toBeInTheDocument();
  });

  it("shows a retryable alert that explains the error, and refetches on Try again", async () => {
    const user = userEvent.setup();
    const refetch = vi.fn();
    render(
      ui(
        queryState({ isError: true, error: new RestUnreachableError("Failed to fetch"), refetch }),
      ),
    );

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(m.api_error_offline());
    await user.click(screen.getByRole("button", { name: m.common_try_again() }));
    expect(refetch).toHaveBeenCalledOnce();
  });

  it("falls back to the caller's message when the error says nothing useful", () => {
    render(ui(queryState({ isError: true, error: new Error("raw") })));

    expect(screen.getByRole("alert")).toHaveTextContent("fallback message");
  });

  it("shows the dashed empty state with the caller's message and action instead of rows", () => {
    render(
      <PaginatedState
        query={queryState()}
        errorMessage="fallback"
        emptyIcon={MessageSquare}
        emptyMessage="Nothing here yet."
        isEmpty={true}
        emptyAction={<button type="button">Find people to follow</button>}
      >
        <p>row one</p>
      </PaginatedState>,
    );

    expect(screen.getByText("Nothing here yet.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Find people to follow" })).toBeInTheDocument();
    expect(screen.queryByText("row one")).not.toBeInTheDocument();
  });

  it("renders the loaded children", () => {
    render(ui(queryState()));

    expect(screen.getByText("row one")).toBeInTheDocument();
  });

  it("offers Load more only when there is a next page, disabled while it is in flight, and fetches on click", async () => {
    const user = userEvent.setup();
    const fetchNextPage = vi.fn();
    const { rerender } = render(
      <PaginatedState
        query={queryState({ hasNextPage: true, fetchNextPage })}
        errorMessage="fallback"
        emptyIcon={MessageSquare}
        emptyMessage="empty"
        isEmpty={false}
      >
        rows
      </PaginatedState>,
    );

    const more = screen.getByRole("button", { name: m.common_load_more() });
    expect(more).toBeEnabled();
    await user.click(more);
    expect(fetchNextPage).toHaveBeenCalledOnce();

    rerender(
      <PaginatedState
        query={queryState({ hasNextPage: true, isFetchingNextPage: true, fetchNextPage })}
        errorMessage="fallback"
        emptyIcon={MessageSquare}
        emptyMessage="empty"
        isEmpty={false}
      >
        rows
      </PaginatedState>,
    );
    expect(screen.getByRole("button", { name: m.common_load_more() })).toBeDisabled();

    rerender(
      <PaginatedState
        query={queryState({ hasNextPage: false, fetchNextPage })}
        errorMessage="fallback"
        emptyIcon={MessageSquare}
        emptyMessage="empty"
        isEmpty={false}
      >
        rows
      </PaginatedState>,
    );
    expect(screen.queryByRole("button", { name: m.common_load_more() })).not.toBeInTheDocument();
  });

  describe("a failure after rows have loaded", () => {
    const loaded = { data: { pages: [] }, isError: true, hasNextPage: true };

    it("keeps the rows and retries the page that failed", async () => {
      const user = userEvent.setup();
      const query = queryState({
        ...loaded,
        error: new Error("Page two failed."),
        isFetchNextPageError: true,
        fetchNextPage: vi.fn(),
      });
      render(ui(query));

      expect(screen.getByText("row one")).toBeInTheDocument();
      expect(screen.getByRole("alert")).toHaveTextContent("fallback message");
      await user.click(screen.getByRole("button", { name: m.common_try_again() }));
      expect(query.fetchNextPage).toHaveBeenCalledOnce();
      expect(query.refetch).not.toHaveBeenCalled();
    });

    it("keeps the rows and refetches when a background refresh failed, with Load more still offered", async () => {
      const user = userEvent.setup();
      const query = queryState({ ...loaded, fetchNextPage: vi.fn() });
      render(ui(query));

      expect(screen.getByText("row one")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: m.common_load_more() })).toBeEnabled();
      await user.click(screen.getByRole("button", { name: m.common_try_again() }));
      expect(query.refetch).toHaveBeenCalledOnce();
      expect(query.fetchNextPage).not.toHaveBeenCalled();
    });

    it.each([401, 403, 404])("drops the rows when the server answers %i", (status) => {
      const error = new RestApiError(status, {
        code: status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
        message: "No longer yours.",
      });
      render(ui(queryState({ ...loaded, error })));

      expect(screen.queryByText("row one")).not.toBeInTheDocument();
      expect(screen.getByRole("alert")).toHaveTextContent(
        status === 401 ? m.api_error_signed_out() : "fallback message",
      );
    });

    it("stops loading automatically while the next page is in error", () => {
      const observe = vi.fn();
      vi.stubGlobal(
        "IntersectionObserver",
        class {
          observe = observe;
          disconnect() {}
        },
      );
      const auto = (query: PaginatedStateQuery) => (
        <PaginatedState
          autoLoad
          query={query}
          errorMessage="fallback"
          emptyIcon={MessageSquare}
          emptyMessage="empty"
          isEmpty={false}
        >
          rows
        </PaginatedState>
      );
      const base = queryState({ data: { pages: [] }, hasNextPage: true, fetchNextPage: vi.fn() });
      const { rerender } = render(auto(base));
      expect(observe).toHaveBeenCalledOnce();

      rerender(auto({ ...base, isError: true, isFetchNextPageError: true, isFetching: true }));
      rerender(auto({ ...base, isError: true, isFetchNextPageError: true }));
      expect(observe).toHaveBeenCalledOnce();
      vi.unstubAllGlobals();
    });
  });
});
