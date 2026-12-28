import { describe, expect, it } from "vitest";
import { screen } from "@testing-library/react";
import { PostCard } from "@/components/post-card";
import { m } from "@/paraglide/messages.js";
import { makeAuthor, makePost } from "@/test/factories";
import { lolMatch, postMatch, tftMatch } from "@/test/match-fixtures";
import { installPostRest } from "@/test/post-rest";
import { renderWithProviders } from "@/test/render";

installPostRest();

describe("the match a post shows", () => {
  it("says how a League of Legends match went, with names people read", async () => {
    await renderWithProviders(<PostCard post={makePost({ matchCard: postMatch(lolMatch()) })} />);
    for (const text of ["Wukong", m.match_win(), "8 / 2 / 11", "214 CS", "32 min", "Patch 16.24"])
      expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.getByText(`LoL ${m.match_queue_solo()}`)).toBeInTheDocument();
    expect(screen.getByText("Dec 20, 2026")).toBeInTheDocument();
  });

  it("says how a Teamfight Tactics match went, without the traits that had no effect", async () => {
    const { container } = await renderWithProviders(
      <PostCard post={makePost({ matchCard: postMatch(tftMatch()) })} />,
    );
    expect(screen.getByText("#2")).toBeInTheDocument();
    expect(screen.getByText(`TFT ${m.match_queue_tft_ranked()}`)).toBeInTheDocument();
    expect([...container.querySelectorAll("bdi")].map((name) => name.textContent)).toEqual([
      "Bruiser 3",
      "Arcanist 1",
    ]);
  });

  it("names a remake, and a queue Riot opened since", async () => {
    const card = lolMatch({ result: "remake", queue: "9999", unit: null, stats: null });
    await renderWithProviders(<PostCard post={makePost({ matchCard: postMatch(card) })} />);
    expect(screen.getByText(m.match_remake())).toBeInTheDocument();
    expect(screen.getByText(`LoL ${m.match_queue_other()}`)).toBeInTheDocument();
  });

  it("shows the match of a quoted post, no picture, and nothing for a post without one", async () => {
    const { id, content, attachments } = makePost({ content: "The quoted words" });
    const quoted = {
      id,
      content,
      attachments,
      createdAt: new Date(),
      deleted: false,
      removed: false,
      removedReason: null,
      author: makeAuthor(),
      matchCard: postMatch(
        lolMatch({ unit: { id: "Ahri", name: "Ahri", iconKey: "lol/units/ahri" } }),
      ),
      steamGameCard: null,
    };
    const { container } = await renderWithProviders(
      <PostCard post={makePost({ matchCard: null, quotedPostId: id, quoted })} />,
    );
    expect(screen.getAllByText("Ahri")).toHaveLength(1);
    expect(container.querySelector("img")).toBeNull();
  });
});
