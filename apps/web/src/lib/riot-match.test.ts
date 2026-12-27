import { afterEach, expect, it } from "vitest";
import { riotName, statsOrigin } from "@/lib/riot-match";
import { overwriteGetLocale } from "@/paraglide/runtime.js";

afterEach(() => overwriteGetLocale(() => "en"));

it.each([
  ["https://mytuums.com", "https://stats.mytuums.com"],
  ["https://preview.mytuums.com", "https://preview-stats.mytuums.com"],
  ["http://localhost:5173", "https://preview-stats.mytuums.com"],
])("links %s to its own stats site", (site, stats) => {
  expect(statsOrigin(site)).toBe(stats);
});

it.each([
  ["Riot's own names", "DA_Mosher19", "", "Slayer", "Bourreau"],
  ["the ID sent as the name", "FiddleSticks", "FiddleSticks", "Fiddlesticks", "Fiddlesticks"],
  ["the name the match gives", "DA_Mosher19", "Mosher", "Mosher", "Mosher"],
  ["an ID newer than our copy", "TFT99_BigShot", "", "Big Shot", "Big Shot"],
])("names champions and traits in both languages: %s", (_case, id, name, en, fr) => {
  expect(riotName({ id, name })).toBe(en);
  overwriteGetLocale(() => "fr");
  expect(riotName({ id, name })).toBe(fr);
});
