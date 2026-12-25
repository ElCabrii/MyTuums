-- The function is hand-written; drizzle-kit generated the index.
--
-- Every tag a post may carry, so a feed for a rare tag looks its posts up instead of reading
-- them all. `containsHashtag` (packages/api/src/search-text.ts) still decides: this list may hold
-- a tag it refuses (`x#doom`, `#doom-way`), and must never miss one it accepts.
--
-- IMMUTABLE, as an index needs: with `collate "C"`, `lower` and the classes only know ASCII, so no
-- locale or Unicode upgrade changes a result. A post without a tag gives NULL and is not indexed.
--
-- shortcut: a GIN key holds 2,704 bytes at most and a longer tag would refuse the post. Posts have
-- 500 characters at most (POST_MAX_LENGTH); cap the tag here before raising that past 2,700.
--
-- Building the index holds back writes to `post`: 0.4 seconds for 120,000 posts.
CREATE FUNCTION public.mytuums_hashtags(value text)
RETURNS text[]
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
STRICT
AS $$
  SELECT pg_catalog.array_agg(DISTINCT tag[1])
  FROM pg_catalog.regexp_matches(pg_catalog.lower(value COLLATE pg_catalog."C"), '#([a-z0-9]+)', 'g') AS tag
$$;
--> statement-breakpoint

CREATE INDEX "post_hashtags_idx" ON "post" USING gin (public.mytuums_hashtags("content")) WHERE public.mytuums_hashtags("post"."content") is not null;
