-- Hand-written. Same fold, but Postgres can now inline it into the query, which
-- makes a search over short text (names) about three times faster.
--
-- Two things prevented that. `unaccent` is STABLE, so a function claiming
-- IMMUTABLE around it is never inlined, and neither is one with a SET clause
-- (added in 0006). Every name in the body is schema-qualified instead, so a
-- caller's `search_path` still cannot change the result.
--
-- An index on this expression would need an IMMUTABLE function again.
CREATE OR REPLACE FUNCTION public.mytuums_search_fold(value text)
RETURNS text
LANGUAGE sql
STABLE
PARALLEL SAFE
STRICT
AS $$
  select pg_catalog.translate(
    pg_catalog.casefold(
      public.unaccent('public.unaccent'::pg_catalog.regdictionary, value)
    ),
    'ς',
    'σ'
  )
$$;
