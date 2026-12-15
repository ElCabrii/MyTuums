# Plan 002: Make the privacy policy and legal notice name the real database and its processor

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `advisor-plans/README.md`.
>
> **Drift check (run first)**: `git diff --stat 03e9f63..HEAD -- apps/web/messages/en.json apps/web/messages/fr.json packages/auth/src/rules.ts`
> On any change to the lines quoted below, STOP.

## Status

- **Priority**: P1
- **Effort**: S (code) — plus an owner/legal decision before merge
- **Risk**: MED (legal wording; a version bump forces every user to re-accept)
- **Depends on**: none
- **Category**: security (data-protection compliance)
- **Planned at**: commit `03e9f63`, 2026-12-14

## Why this matters

Since 2026-12-06 all user data lives in PlanetScale Postgres (host
`aws-eu-central-1-2.pg.psdb.cloud`, AWS eu-central-1 / Frankfurt — see
`docs/operations.md:3,18,52`). The published Privacy Policy still says the data is
in Cloudflare's D1 database, names Cloudflare as the processor that "provides ...
database", and never mentions PlanetScale. The Legal Notice's "Hosting" section
likewise says the database is hosted by Cloudflare. Under GDPR (Art. 13/14 —
recipients and processors; Chapter V — transfers) and the French LCEN hosting
disclosure, these statements are now inaccurate. The fix is a copy change in both
locales; whether it is a "material change" that must be announced or re-accepted is
the owner's call (STOP gate below).

## Current state

- `apps/web/messages/en.json:656`: `"legal_privacy_updated": "Last updated: September 13, 2026",` (fr.json:656 "Dernière mise à jour : 13 septembre 2026").
- `apps/web/messages/en.json:729` (`legal_privacy_sharing_li1_after`): "...our main technical processor, which provides the application runtime, database, media storage, email delivery and Cloudflare Zaraz. Cloudflare acts as a processor under Article 28 GDPR, under its Data Processing Addendum (" — the list items are `legal_privacy_sharing_li1_*` (lines 727–730), one list item per processor.
- `apps/web/messages/en.json:736` (`legal_privacy_transfers_p1`): "The Service's D1 database and R2 media storage use Cloudflare's EU jurisdiction. The application also runs on Cloudflare's global network. Cloudflare, Inc. is a US company, ..."
- `apps/web/messages/en.json:850` (`legal_notice_s3_p1`): "The Site, including the database and the application server, is hosted by:" followed by Cloudflare's address (851–855); `:856` (`legal_notice_s3_p2_before`): "The database and media storage use this host's EU jurisdiction, ..."
- `apps/web/messages/fr.json` has the same keys on the same lines in French.
- `apps/web/messages/en.json:783` (`legal_privacy_changes_p1`): "Material changes will be flagged via a notice on the Service or by email before they take effect."
- `packages/auth/src/rules.ts:238`: `export const LEGAL_VERSION = "2026-09-06";` — `hasCurrentLegalConsent` (same file, ~line 267) treats any other stored version as stale, so bumping it makes every signed-in user see the consent dialog and blocks the API (`protectedProcedure` / REST `requireLegalConsent`) until they accept.
- The renderer is `apps/web/src/components/legal/privacy-policy.tsx`: line ~148 renders item 1 (`m.legal_privacy_sharing_li1_strong()`, `_mid`, a link, `_after`, a link, `_tail`), line ~161 renders item 2 (`m.legal_privacy_sharing_li2()`, "Competent authorities..."). Add the PlanetScale item as NEW keys `legal_privacy_sharing_li1b_strong`, `_mid`, `_after`, `_tail` (do not renumber `li2`), rendered as a new `<li>` directly after item 1, copying item 1's markup.
- Paraglide is generated from these JSON files: `pnpm --filter @my-tuums/web paraglide` (git-ignored output).

## OWNER DECISIONS — required before Step 3 (STOP and ask if not answered in the task)

1. Approve the exact English and French wording (drafts in Step 1/2).
2. Confirm PlanetScale's legal entity name, postal address and DPA URL **from PlanetScale's own DPA/legal page** (do not guess them). Note whether the database is billed through Cloudflare — that does not change that PlanetScale, Inc. processes the data.
3. Decide whether this is a material change: (a) update text + date only, or (b) also bump `LEGAL_VERSION` to the new date, which forces every user to re-accept, and/or (c) announce it by notice/email. Recommendation: (a) plus a short in-app notice, because the legal basis and purposes did not change — but this is a legal judgment, not an engineering one.

## Commands you will need

| Purpose    | Command                                                                             | Expected on success |
| ---------- | ----------------------------------------------------------------------------------- | ------------------- |
| Install    | `pnpm install --offline --frozen-lockfile`                                          | exit 0              |
| Messages   | `pnpm --filter @my-tuums/web paraglide`                                             | exit 0              |
| Web checks | `pnpm --filter @my-tuums/web typecheck` and `pnpm --filter @my-tuums/web test:unit` | exit 0 / all pass   |
| Format     | `pnpm format` then `pnpm format:check`                                              | clean               |

## Scope

**In scope**:

- `apps/web/messages/en.json`, `apps/web/messages/fr.json` (the keys above, plus new keys for a second processor list item if needed)
- The legal-page component that renders the processor list, only if a second item needs markup
- `apps/web/src/components/legal/privacy-policy.tsx` (one new `<li>`)
- `packages/auth/src/rules.ts` `LEGAL_VERSION` and `packages/api/src/account-rules.test.ts:345` (`expect(LEGAL_VERSION).toBe("2026-09-06")`) — ONLY if the owner chose (b). Every other user of the version imports the constant.

**Out of scope**:

- Terms of Service text, cookie/analytics sections, any other locale key.
- Any change to the consent mechanism itself.

## Git workflow

- Branch: `advisor/002-privacy-database-processor`; one commit, e.g. `fix(legal): name PlanetScale as the database processor`.

## Steps

### Step 1: Draft the English copy

- `legal_privacy_transfers_p1`: "The Service's database is a PlanetScale Postgres database hosted in the EU (AWS eu-central-1, Frankfurt). Its R2 media storage uses Cloudflare's EU jurisdiction, and the application runs on Cloudflare's global network. Cloudflare, Inc. and PlanetScale, Inc. are US companies, so support, control-plane and edge processing may involve access or processing outside the European Economic Area."
- `legal_privacy_transfers_p2`: name both DPAs ("Cloudflare's and PlanetScale's Data Processing Addenda").
- `legal_privacy_sharing_li1_after`: remove "database, " from Cloudflare's list.
- Add a second processor list item for PlanetScale, Inc. ("which hosts the Service's database ... acts as a processor under Article 28 GDPR, under its Data Processing Addendum (<URL from owner decision 2>)").
- `legal_notice_s3_p1` / `_p2_before`: state that the application server and media are hosted by Cloudflare and the database by PlanetScale, Inc. (address from owner decision 2) in the EU.
- `legal_privacy_updated`: the date the change takes effect.

**Verify**: `grep -n "D1" apps/web/messages/en.json` → no matches; `grep -c PlanetScale apps/web/messages/en.json` → 3 or more.

### Step 2: Mirror it in French (same keys, same meaning)

**Verify**: `grep -n "D1" apps/web/messages/fr.json` → no matches; `node -e "const a=Object.keys(require('./apps/web/messages/en.json')),b=Object.keys(require('./apps/web/messages/fr.json'));if(a.join()!==b.join())process.exit(1)"` → exit 0.

### Step 3: Apply the owner's decision 3

(a) needs nothing beyond Steps 1–2 (copy and date). (b): set `LEGAL_VERSION` in `packages/auth/src/rules.ts` and the expectation in `packages/api/src/account-rules.test.ts:345` to the new date; plan 003 must be merged first, because the moderation.random D1 fixture (deleted by 003) records the old version and its replay suite would fail. (c): STOP and report — a notice or email is outside this plan.

**Verify**: `pnpm --filter @my-tuums/web paraglide && pnpm --filter @my-tuums/web typecheck && pnpm --filter @my-tuums/web test:unit` → all pass; `pnpm format:check` → clean.

## Test plan

No new tests: this is copy. If the processor list gained a component change, run
the legal page's existing tests (`grep -rln "legal_privacy" apps/web/src --include=*.test.tsx`).
In a browser (`agent-browser` against `pnpm dev`), load the privacy policy and legal
notice pages in English and French (`grep -n createFileRoute apps/web/src/routes/*.tsx | grep -i "privacy\|legal"` gives the paths)
and confirm the text "PlanetScale" appears on both; attach screenshots.

## Done criteria

- [ ] No "D1" in either messages file
- [ ] PlanetScale named as processor (privacy) and database host (legal notice) in both locales, with owner-supplied entity/address/DPA
- [ ] `en.json` and `fr.json` have identical key sets
- [ ] `legal_privacy_updated` changed; `LEGAL_VERSION` changed only if the owner chose (b)
- [ ] Web typecheck and unit tests pass; `pnpm format:check` clean
- [ ] `advisor-plans/README.md` row for 002 updated

## STOP conditions

- Owner decisions 1–3 are not given in your task.
- You cannot find PlanetScale's entity/address/DPA on PlanetScale's own site.
- The legal pages read these strings from somewhere other than `apps/web/messages/*.json`.

## Maintenance notes

- Any future change of where personal data is stored or who processes it must
  update these keys in the same PR (add this to the owning CONTEXT if missing).
- Reviewer: compare EN and FR meaning sentence by sentence; check the dates.
