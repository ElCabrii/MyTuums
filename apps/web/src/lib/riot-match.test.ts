import { afterEach, expect, it } from "vitest";
import { kdaInWords, queueName, riotName, statsOrigin } from "@/lib/riot-match";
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

it("names every Arena queue in both languages", () => {
  for (const locale of ["en", "fr"] as const) {
    overwriteGetLocale(() => locale);
    expect(["1700", "1710", "1750"].map(queueName)).toEqual(["Arena", "Arena", "Arena"]);
  }
});

it.each([
  [0, "0 kills, 0 deaths, 0 assists", "0 élimination, 0 mort, 0 assistance"],
  [1, "1 kill, 1 death, 1 assist", "1 élimination, 1 mort, 1 assistance"],
  [2, "2 kills, 2 deaths, 2 assists", "2 éliminations, 2 morts, 2 assistances"],
])("says %i of each number in both languages", (count, en, fr) => {
  const stats = { kills: count, deaths: count, assists: count, cs: 0 };
  expect(kdaInWords(stats)).toBe(en);
  overwriteGetLocale(() => "fr");
  expect(kdaInWords(stats)).toBe(fr);
});
