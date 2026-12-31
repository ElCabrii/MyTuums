import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import webPackage from "../../package.json" with { type: "json" };
import {
  loadBuiltChangelog,
  parseChangelogSource,
  renderChangelogMarkdown,
} from "@/build/changelog";

describe("renderChangelogMarkdown", () => {
  it("renders headings and lists during the build", () => {
    const html = renderChangelogMarkdown("## Highlights\n\n- Better feeds\n", "test.md");

    expect(html).toContain("<h2>Highlights</h2>");
    expect(html).toContain("<li>Better feeds</li>");
  });

  it("rejects raw HTML in repository changelogs", () => {
    expect(() => renderChangelogMarkdown("<script>alert('no')</script>", "test.md")).toThrow(
      "test.md contains raw HTML",
    );
  });

  it.each(["[Unsafe](javascript:alert('no'))", "![Unsafe](data:image/svg+xml,boom)"])(
    "rejects unsafe link protocols in %s",
    (source) => {
      expect(() => renderChangelogMarkdown(source, "test.md")).toThrow(
        "test.md contains a link with an unsafe protocol",
      );
    },
  );

  it("allows web and relative links", () => {
    expect(
      renderChangelogMarkdown(
        "[Website](https://mytuums.com) [Settings](/settings/account)",
        "test.md",
      ),
    ).toContain('<a href="https://mytuums.com">Website</a>');
  });
});

describe("parseChangelogSource", () => {
  it.each([
    ["## Notes\n", { announce: false, body: "## Notes\n" }],
    ["---\nannounce: true\n---\n\n## Notes\n", { announce: true, body: "\n## Notes\n" }],
    ["---\r\nannounce: false\r\n---\r\n## Notes", { announce: false, body: "## Notes" }],
    // A rule further down is Markdown, not frontmatter.
    ["## Notes\n\n---\n\nMore", { announce: false, body: "## Notes\n\n---\n\nMore" }],
  ])("splits %j", (source, expected) => {
    expect(parseChangelogSource(source, "test.md")).toEqual(expected);
  });

  it.each([
    "---\nanounce: true\n---\nNotes",
    "---\nannounce: yes\n---\nNotes",
    "---\nNotes",
    "\n---\nannounce: true\n---\nNotes",
    "\uFEFF---\nannounce: true\n---\nNotes",
    "--- \nannounce: true\n---\nNotes",
  ])("rejects a header it does not understand: %j", (source) => {
    expect(() => parseChangelogSource(source, "test.md")).toThrow(
      "test.md has invalid frontmatter",
    );
  });
});

describe("loadBuiltChangelog", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), "changelog-"));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true });
  });

  function writeRelease(version: string, en = false, fr = en) {
    for (const [locale, announce] of Object.entries({ en, fr })) {
      writeFileSync(
        path.join(directory, `${version}.${locale}.md`),
        `${announce ? "---\nannounce: true\n---\n\n" : ""}Notes ${version} ${locale}\n`,
      );
    }
  }

  it("keeps the last announced release behind quiet ones, and never one from the future", () => {
    writeRelease("0.9.0", true);
    writeRelease("0.20.0", true);
    writeRelease("0.20.1");
    writeRelease("0.21.0", true);

    expect(loadBuiltChangelog(directory, "0.20.1")).toEqual({
      current: {
        version: "0.20.1",
        notes: { en: "<p>Notes 0.20.1 en</p>\n", fr: "<p>Notes 0.20.1 fr</p>\n" },
      },
      latestAnnounced: {
        version: "0.20.0",
        notes: { en: "<p>Notes 0.20.0 en</p>\n", fr: "<p>Notes 0.20.0 fr</p>\n" },
      },
    });
    expect(loadBuiltChangelog(directory, "0.21.0").latestAnnounced?.version).toBe("0.21.0");
  });

  it("has nothing to show without notes, or with only a header", () => {
    writeFileSync(path.join(directory, "0.5.0.en.md"), "---\nannounce: true\n---\n");

    for (const version of ["0.5.0", "0.6.0"]) {
      expect(loadBuiltChangelog(directory, version)).toEqual({
        current: { version, notes: null },
        latestAnnounced: null,
      });
    }
  });

  it("refuses a release whose locales disagree on the announcement", () => {
    writeRelease("0.19.0", true, false);
    writeRelease("0.20.0");

    expect(() => loadBuiltChangelog(directory, "0.20.0")).toThrow(
      '0.19.0.en.md and 0.19.0.fr.md disagree on "announce"',
    );
  });

  it("builds this repository's notes", () => {
    const { current, latestAnnounced } = loadBuiltChangelog(
      path.resolve(import.meta.dirname, "../../changelog"),
      webPackage.version,
    );

    expect(current.notes?.en).toContain(`MyTuums ${webPackage.version}`);
    expect(current.notes?.fr).toContain(`MyTuums ${webPackage.version}`);
    expect(latestAnnounced?.notes.en).not.toContain("announce");
  });
});
