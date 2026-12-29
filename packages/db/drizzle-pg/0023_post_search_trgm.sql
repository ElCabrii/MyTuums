-- drizzle-kit generated the index; the rest is hand-written.
--
-- A post search that finds little no longer folds every post. The index answers `LIKE`, not
-- `position()`: see `containsPostText` (packages/api/src/search-text.ts). A Worker of the previous
-- release still searches with `position()`, which gives the same results at the old speed.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint

-- An index needs IMMUTABLE. The body is unchanged and names its dictionary, so a result only
-- changes with the accent rules or the Unicode tables of Postgres itself: after a major upgrade,
-- or a migration that changes the fold, `reindex index post_search_idx`, then `analyze post`.
ALTER FUNCTION public.mytuums_search_fold(text) IMMUTABLE;
--> statement-breakpoint

-- Building the index holds back writes to `post` until this migration ends.
CREATE INDEX "post_search_idx" ON "post" USING gin (public.mytuums_search_fold("content") public.gin_trgm_ops) WHERE "post"."parent_id" is null and "post"."removed_at" is null and "post"."deleted_at" is null;
--> statement-breakpoint

-- Never drop this and keep the index: Postgres would take a common word for a rare one, then fetch
-- and sort every match instead of stopping at the first page.
CREATE STATISTICS public.post_search_stats ON (public.mytuums_search_fold(content)) FROM public.post;
--> statement-breakpoint

-- Now, not at the next autovacuum: until then the statistics are empty.
ANALYZE public.post;
