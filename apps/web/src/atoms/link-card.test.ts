import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { linkCardQueryOptions } from "@/lib/query-definitions";
import { installPostRest, postRest, resetPostRest } from "@/test/post-rest";

installPostRest();

const URL = "https://example.com/articles/1";
const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
const card = {
  url: URL,
  domain: "Example",
  title: "Title",
  description: null,
  imageUrl: null,
  fetchedAt: daysAgo(6),
};

beforeEach(() => {
  resetPostRest();
});

// The REST split of the old session-dependent call: a public GET reads the server's
// cache, and only a signed-in viewer POSTs to have a missing or old page fetched.
describe("linkCardQueryOptions", () => {
  it("answers a cached card from the GET alone", async () => {
    postRest.linkCard.mockResolvedValue({ card });

    const result = await new QueryClient().fetchQuery(linkCardQueryOptions(URL, true));

    expect(result).toEqual({ card });
    expect(postRest.linkCard.mock.calls[0]?.[0].query).toEqual({ url: URL });
    expect(postRest.resolveLinkCard).not.toHaveBeenCalled();
  });

  it("asks the server to fetch the page when a signed-in viewer's GET misses", async () => {
    postRest.linkCard.mockResolvedValue({ card: null });
    postRest.resolveLinkCard.mockResolvedValue({ card });

    const result = await new QueryClient().fetchQuery(linkCardQueryOptions(URL, true));

    expect(result).toEqual({ card });
    expect(postRest.resolveLinkCard.mock.calls[0]?.[0].body).toEqual({ url: URL });
  });

  // The server deletes a card 90 days after its last fetch, however often people see it.
  it("shows a card over a week old to a signed-in viewer while the server fetches it again", async () => {
    const old = { card: { ...card, title: "Old title", fetchedAt: daysAgo(8) } };
    postRest.linkCard.mockResolvedValue(old);
    postRest.resolveLinkCard.mockResolvedValue({ card });
    const client = new QueryClient();
    const options = linkCardQueryOptions(URL, true);

    expect(await client.fetchQuery(options)).toEqual(old);

    await vi.waitFor(() => expect(client.getQueryData(options.queryKey)).toEqual({ card }));
    expect(postRest.resolveLinkCard.mock.calls.map(([call]) => call.body)).toEqual([{ url: URL }]);
  });

  it("keeps the old card when that refresh fails", async () => {
    const old = { card: { ...card, fetchedAt: daysAgo(8) } };
    postRest.linkCard.mockResolvedValue(old);
    postRest.resolveLinkCard.mockRejectedValue(new Error("offline"));
    const client = new QueryClient();
    const options = linkCardQueryOptions(URL, true);

    await client.fetchQuery(options);
    await vi.waitFor(() => expect(postRest.resolveLinkCard).toHaveBeenCalled());

    expect(client.getQueryState(options.queryKey)).toMatchObject({ data: old, error: null });
  });

  it("never POSTs for a signed-out viewer, and keys the two viewers apart", async () => {
    const old = { card: { ...card, fetchedAt: daysAgo(8) } };
    for (const answer of [{ card: null }, old]) {
      postRest.linkCard.mockResolvedValue(answer);
      const result = await new QueryClient().fetchQuery(linkCardQueryOptions(URL, false));
      expect(result).toEqual(answer);
    }

    expect(postRest.resolveLinkCard).not.toHaveBeenCalled();
    expect(linkCardQueryOptions(URL, false).queryKey).not.toEqual(
      linkCardQueryOptions(URL, true).queryKey,
    );
  });
});
