import { describe, expect, it } from "vitest";
import { screen } from "@testing-library/react";
import { PostCard } from "@/components/post-card";
import { m } from "@/paraglide/messages.js";
import { makeAuthor, makePost } from "@/test/factories";
import {
  cs2Match,
  dota2Match,
  lolMatch,
  postCs2Match,
  postMatch,
  tftMatch,
} from "@/test/match-fixtures";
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
      cs2MatchCard: null,
      dota2MatchCard: null,
      steamGameCard: null,
    };
    const { container } = await renderWithProviders(
      <PostCard post={makePost({ matchCard: null, quotedPostId: id, quoted })} />,
    );
    expect(screen.getAllByText("Ahri")).toHaveLength(1);
    expect(container.querySelector("img")).toBeNull();
  });

  it("says how a CS2 match went, names FACEIT, and links to the match there", async () => {
    await renderWithProviders(
      <PostCard post={makePost({ cs2MatchCard: postCs2Match(cs2Match()) })} />,
    );
    for (const text of [
      "Mirage",
      `${m.match_win()} 13–9`,
      "21 / 14 / 5",
      "47% HS",
      "88.4 ADR",
      "3 MVP",
      "CS2",
      "Dec 21, 2026",
      m.faceit_attribution(),
    ])
      expect(screen.getByText(text)).toBeInTheDocument();
    // The letters are for the eye; these are the words behind them.
    for (const words of [
      `${m.match_headshots_label()} 47%`,
      `${m.match_adr_label()} 88.4`,
      `${m.match_mvps_label()} 3`,
    ])
      expect(screen.getByText(words)).toBeInTheDocument();
    expect(
      screen.getByRole("link", {
        name: `${m.faceit_view_match()}: Mirage, ${m.match_win()} 13–9, Dec 21, 2026`,
      }),
    ).toHaveAttribute("href", "https://www.faceit.com/en/cs2/room/1-cs2");
  });

  it("says how a Dota 2 match went, and names Steam", async () => {
    await renderWithProviders(
      <PostCard post={makePost({ dota2MatchCard: { card: dota2Match({ isRanked: true }) } })} />,
    );
    for (const text of [
      "Keeper of the Light",
      m.match_win(),
      "12 / 3 / 8",
      "210 LH",
      "14 DN",
      "612 GPM",
      "701 XPM",
      "Dota 2",
      "Turbo",
      m.dota2_ranked(),
      "Radiant",
      "34 min",
      "Dec 28, 2026",
      m.dota2_attribution(),
      `${m.match_gpm_label()} 612`,
    ])
      expect(screen.getByText(text)).toBeInTheDocument();
  });

  it("leaves out a Dota 2 mode Valve added since, and the word for a match that was not ranked", async () => {
    await renderWithProviders(
      <PostCard post={makePost({ dota2MatchCard: { card: dota2Match({ gameMode: 99 }) } })} />,
    );
    expect(screen.getByText("Dota 2").parentElement).toHaveTextContent(
      /^Dota 2Radiant34 minDec 28, 2026$/,
    );
  });
});
