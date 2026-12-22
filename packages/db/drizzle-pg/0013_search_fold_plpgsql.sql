-- Hand-written. Same fold with less overhead per call: a `LANGUAGE sql` function
-- that Postgres cannot inline is slow to call, and so is the SET clause added in
-- 0006. Every name in the body is schema-qualified instead, so a caller's
-- `search_path` still cannot change the result.
--
-- Not an inlinable SQL function on purpose. Inlined, the fold looks almost free
-- to the planner, which then folds every post before the cheap joins and makes a
-- search inside the ranked feeds over 100 times slower. A plpgsql function keeps
-- its own cost (100), so it runs last.
--
-- STABLE because `unaccent` is. An index on this expression would need IMMUTABLE.
CREATE OR REPLACE FUNCTION public.mytuums_search_fold(value text)
RETURNS text
LANGUAGE plpgsql
STABLE
PARALLEL SAFE
STRICT
AS $$
BEGIN
  RETURN pg_catalog.translate(
    pg_catalog.casefold(
      public.unaccent('public.unaccent'::pg_catalog.regdictionary, value)
    ),
    'ς',
    'σ'
  );
END;
$$;
