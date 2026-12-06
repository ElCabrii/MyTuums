-- The design's search normalisation: `casefold(unaccent(...))`, in one
-- immutable SQL function so every PG search path folds identically. Declared
-- IMMUTABLE (despite unaccent being STABLE in the catalogue) because with an
-- explicit dictionary the result never changes for a given input; that is what
-- lets the planner treat the expression as constant within a statement.
--
-- `translate` folds the Greek final sigma, which `casefold` leaves alone. The
-- D1 generated dictionary folds both sigmas to one form; this keeps the two
-- implementations answering the existing search cases the same way.
CREATE OR REPLACE FUNCTION public.mytuums_search_fold(value text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
STRICT
AS $$
  select translate(
    casefold(public.unaccent('public.unaccent'::regdictionary, value)),
    'ς',
    'σ'
  )
$$;
