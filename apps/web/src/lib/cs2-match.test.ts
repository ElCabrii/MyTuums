import { describe, expect, it } from "vitest";
import { faceitRoomUrl, mapName } from "@/lib/cs2-match";

describe("mapName", () => {
  it.each([
    ["de_mirage", "Mirage"],
    ["de_dust2", "Dust II"],
    ["cs_office", "Office"],
    ["workshop/123/de_new_map", "New map"],
    ["de_", "de_"],
  ])("reads %s as %s", (id, name) => expect(mapName(id)).toBe(name));
});

describe("faceitRoomUrl", () => {
  it("keeps an ID from leaving the address of FACEIT", () => {
    expect(faceitRoomUrl("../x?y")).toBe("https://www.faceit.com/en/cs2/room/..%2Fx%3Fy");
  });
});
