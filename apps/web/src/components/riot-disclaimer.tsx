/**
 * Riot's own words, never translated. Shown in the legal notice, Settings and its Riot
 * linking dialog, the matches dialog and the composer's match picker, not on each post or profile card.
 */
export const RIOT_DISCLAIMER =
  "MyTuums isn't endorsed by Riot Games and doesn't reflect the views or opinions of Riot Games or anyone officially involved in producing or managing Riot Games properties. Riot Games, and all associated properties are trademarks or registered trademarks of Riot Games, Inc.";

export function RiotDisclaimer({ className }: { className?: string }) {
  return (
    <p lang="en" className={className}>
      {RIOT_DISCLAIMER}
    </p>
  );
}
