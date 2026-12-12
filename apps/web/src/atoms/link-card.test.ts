import { beforeEach, describe, expect, it } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { linkCardQueryOptions } from "@/lib/query-definitions";
import { installPostRest, postRest, resetPostRest } from "@/test/post-rest";

installPostRest();

const URL = "https://example.com/articles/1";
const card = { url: URL, domain: "Example", title: "Title", description: null, imageUrl: null };

beforeEach(() => {
  resetPostRest();
});

// The REST split of the old session-dependent call: a public GET reads the
// server's cache, and only a signed-in miss POSTs to have the page fetched.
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

  it("never POSTs for a signed-out viewer, and keys the two viewers apart", async () => {
    postRest.linkCard.mockResolvedValue({ card: null });

    const result = await new QueryClient().fetchQuery(linkCardQueryOptions(URL, false));

    expect(result).toEqual({ card: null });
    expect(postRest.resolveLinkCard).not.toHaveBeenCalled();
    expect(linkCardQueryOptions(URL, false).queryKey).not.toEqual(
      linkCardQueryOptions(URL, true).queryKey,
    );
  });
});
