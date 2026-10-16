import { Link } from "@tanstack/react-router";
import { Fragment } from "react";
import type { ReactNode } from "react";
// The other half of a mutual import: ProfileLink's hover card renders
// LinkedText for the bio. See profile-link.tsx for why the cycle is
// intentional and runtime-safe (hover-card content renders lazily on hover).
import { ProfileLink } from "@/components/profile-link";
import { GameHashtagLink } from "@/components/game-hashtag-link";
import { linkedSegments, type Segment } from "@/lib/linked-segments";

function renderSegment(segment: Segment, gameMentions?: Record<string, string>): ReactNode {
  switch (segment.kind) {
    case "mention":
      return (
        <ProfileLink
          username={segment.username}
          className="text-link hover:text-link/80 underline underline-offset-2"
        >
          {segment.label}
        </ProfileLink>
      );
    case "url":
      // The label is what the author typed and the `href` is what the parser
      // made of it, so a percent-encoded or punycoded address still reads the
      // way it was written. `noopener`/`noreferrer` keep an untrusted
      // destination away from this tab and its URL; `nofollow ugc` states what
      // the link is.
      return (
        <a
          href={segment.href}
          target="_blank"
          rel="noopener noreferrer nofollow ugc"
          className="text-link hover:text-link/80 underline underline-offset-2"
        >
          {segment.label}
        </a>
      );
    case "hashtag": {
      // A RESOLVED tag is a game hashtag (issue #314, Q3, as revised by the
      // Discover feedback): hovering shows the game's card and clicking lands
      // on Discover filtered to that game (`/discover?game=slug`), where the
      // conversation about it lives. The server's per-batch map answers the
      // canonical tag with the catalog's slug, and that answer is the whole
      // mechanism — nothing is guessed client-side. Everything else keeps the
      // original meaning: a link into post search filtered to itself, the
      // query carrying the `#` so it matches hash-marked occurrences rather
      // than the bare word. Post search is a substring scan, so a longer tag
      // (`#tag_expo`), a glued word (`word#tag`) or a URL fragment still
      // matches. The label stays as typed while the link carries the
      // canonical target, the same split as a mention's label versus its
      // `/@handle` href.
      const gameSlug = gameMentions?.[segment.tag];
      if (gameSlug !== undefined) {
        return <GameHashtagLink label={segment.label} slug={gameSlug} />;
      }
      return (
        <Link
          to="/search"
          search={{ q: `#${segment.tag}` }}
          className="text-link hover:text-link/80 underline underline-offset-2"
        >
          {segment.label}
        </Link>
      );
    }
    case "text":
      return segment.value;
  }
}

/**
 * Renders the three link shapes MyTuums recognizes inside otherwise plain,
 * author-written text: syntactically valid `@handles` as profile links,
 * absolute http(s) URLs as external anchors, and `#tags` as game hashtags
 * (hover card + Discover filtered view) when the batch map resolves them, or
 * as links into post search filtered to the tag otherwise. Unknown handles
 * deliberately link to the canonical profile route, whose existing not-found
 * state is the fallback; malformed handles, malformed tags and every other
 * scheme stay untouched text. A tag has no minimum length, unlike a handle
 * (`USERNAME_MIN_LENGTH`): one character after the `#` is a complete tag, a
 * deliberate asymmetry with mentions. React text children keep the entire
 * surface HTML-safe.
 *
 * Nothing here stops a click from bubbling: the surrounding surfaces that
 * navigate on click (`PostCard`) already ignore clicks landing inside an
 * anchor, so a link opens its destination and nothing else.
 */
export function LinkedText({
  text,
  gameMentions,
}: {
  text: string;
  gameMentions?: Record<string, string>;
}) {
  return linkedSegments(text).map((segment) => (
    <Fragment key={`${segment.kind}-${segment.start}`}>
      {renderSegment(segment, gameMentions)}
    </Fragment>
  ));
}
