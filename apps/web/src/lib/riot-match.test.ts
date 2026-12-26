import { expect, it } from "vitest";
import { statsOrigin } from "@/lib/riot-match";

it.each([
  ["https://mytuums.com", "https://stats.mytuums.com"],
  ["https://preview.mytuums.com", "https://preview-stats.mytuums.com"],
  ["http://localhost:5173", "https://preview-stats.mytuums.com"],
])("links %s to its own stats site", (site, stats) => {
  expect(statsOrigin(site)).toBe(stats);
});
