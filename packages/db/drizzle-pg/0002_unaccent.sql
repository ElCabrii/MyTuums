-- The design's search normalisation starts with `unaccent`: the fold is
-- `casefold(unaccent(...))`. The extension belongs to the database, so it is
-- created here once and inherited by every copy of the template.
--
-- The immutable wrapper around it is deliberately NOT added yet: search is
-- ported in a later step, and the design says the full search tests must pass
-- before the generated folding tables are deleted. `pg_trgm` is not added, per
-- the design.
CREATE EXTENSION IF NOT EXISTS unaccent;
