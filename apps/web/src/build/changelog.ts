import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { marked } from "marked";
import { z } from "zod";
import { isNewerAppVersion } from "../lib/changelog.ts";

/** Rendered HTML per locale. */
type ReleaseNotes = Readonly<Record<"en" | "fr", string>>;

export interface BuiltChangelog {
  /** The running release: what the footer version opens. */
  readonly current: {
    readonly version: string;
    readonly notes: ReleaseNotes | null;
  };
  /** The newest release up to the running one marked `announce: true`: what pops up. */
  readonly latestAnnounced: { readonly version: string; readonly notes: ReleaseNotes } | null;
}

function hasSafeProtocol(href: string): boolean {
  try {
    const url = new URL(href, "https://mytuums.invalid");
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

const safeHrefSchema = z.string().refine(hasSafeProtocol);

/** Compiles repository-owned release notes and refuses raw HTML in Markdown. */
export function renderChangelogMarkdown(source: string, sourceName: string): string {
  return marked.parse(source, {
    async: false,
    gfm: true,
    walkTokens(token) {
      if (token.type === "html") {
        throw new Error(`${sourceName} contains raw HTML, which changelog files do not allow`);
      }
      if (token.type === "link" || token.type === "image") {
        const parsedHref = safeHrefSchema.safeParse(token.href);
        if (!parsedHref.success) {
          throw new Error(`${sourceName} contains a link with an unsafe protocol`);
        }
      }
    },
  });
}

const FRONTMATTER_PATTERN = /^---\r?\n(?:announce: (true|false)\r?\n)?---(?:\r?\n|$)/;

/** Splits the optional `announce` header from the notes; anything else in it fails the build. */
export function parseChangelogSource(source: string, sourceName: string) {
  // Loose on purpose: a header with a stray space, blank line or BOM must fail, not get published.
  if (!/^\s*---/.test(source)) return { announce: false, body: source };

  const match = FRONTMATTER_PATTERN.exec(source);
  if (!match) {
    throw new Error(
      `${sourceName} has invalid frontmatter: only "announce: true|false" is allowed`,
    );
  }
  return { announce: match[1] === "true", body: source.slice(match[0].length) };
}

/** One release's notes, with either locale as the other's fallback. */
function loadRelease(directory: string, version: string) {
  const readLocale = (locale: "en" | "fr") => {
    const filePath = path.join(directory, `${version}.${locale}.md`);

    try {
      const { announce, body } = parseChangelogSource(readFileSync(filePath, "utf8"), filePath);
      return { announce, html: body.trim() ? renderChangelogMarkdown(body, filePath) : null };
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
      throw error;
    }
  };

  const en = readLocale("en");
  const fr = readLocale("fr");
  if (en && fr && en.announce !== fr.announce) {
    throw new Error(`${version}.en.md and ${version}.fr.md disagree on "announce"`);
  }

  const html = { en: en?.html ?? fr?.html, fr: fr?.html ?? en?.html };
  const notes = html.en && html.fr ? { en: html.en, fr: html.fr } : null;
  return { version, notes, announced: notes !== null && (en ?? fr)?.announce === true };
}

/**
 * Loads the running release's notes and the newest announced ones up to it, so
 * a quiet patch does not swallow the announcement before it.
 */
export function loadBuiltChangelog(directory: string, version: string): BuiltChangelog {
  const versions = readdirSync(directory).flatMap(
    (name) => /^(\d+\.\d+\.\d+)\.(?:en|fr)\.md$/.exec(name)?.[1] ?? [],
  );

  let latestAnnounced: BuiltChangelog["latestAnnounced"] = null;
  // Every release is read, so a mistake in any file fails the build.
  for (const { version: candidate, notes, announced } of [...new Set(versions)].map((name) =>
    loadRelease(directory, name),
  )) {
    if (!notes || !announced || isNewerAppVersion(candidate, version)) continue;
    if (isNewerAppVersion(candidate, latestAnnounced?.version ?? null)) {
      latestAnnounced = { version: candidate, notes };
    }
  }

  const { notes } = loadRelease(directory, version);
  return { current: { version, notes }, latestAnnounced };
}
