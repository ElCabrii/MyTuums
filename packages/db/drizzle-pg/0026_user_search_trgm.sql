-- drizzle-kit generated the indexes; the rest is hand-written.
--
-- People search no longer reads every account. The indexes answer `LIKE`, not `position()`: see
-- `containsIndexed` (packages/api/src/search-text.ts). A Worker of the previous release still
-- searches with `position()`, which gives the same results at the old speed.
--
-- Building them holds back writes to "user" until this migration ends.
CREATE INDEX "user_username_search_idx" ON "user" USING gin ("username" public.gin_trgm_ops) WHERE "user"."username" is not null;
--> statement-breakpoint
CREATE INDEX "user_name_search_idx" ON "user" USING gin (public.mytuums_search_fold("name") public.gin_trgm_ops);
--> statement-breakpoint

-- How common a name is. Postgres also learns this from the name index itself, because that index is
-- not partial like `post_search_idx`; this keeps the estimate if it ever becomes partial or is
-- dropped. A handle is indexed as it is, so its column's own statistics do.
--
-- The name index keeps folded text: after a major Postgres upgrade, or a migration that changes the
-- fold, `reindex index user_name_search_idx`, then `analyze "user"`.
CREATE STATISTICS public.user_name_search_stats ON (public.mytuums_search_fold(name)) FROM public."user";
--> statement-breakpoint

-- Now, not at the next autovacuum: until then the statistics are empty.
ANALYZE public."user";
