-- Two corrections the millisecond columns force.
--
-- 1. Every trigger that stamps a deadline from the clock writes through a
--    `timestamptz(3)` column, which ROUNDS to the nearest millisecond. A stamp
--    taken at .1236 s therefore reads .124 s: up to half a millisecond in the
--    future, which made an immediately-due cleanup row look not-yet-due.
--    Truncation makes the stored value never later than the clock read it came
--    from. The bodies are otherwise unchanged from 0001_triggers.sql.
--
-- 2. `mytuums_search_fold` had no pinned `search_path`. It is IMMUTABLE, so a
--    caller's `search_path` cannot change the result (every object it names is
--    schema-qualified or in pg_catalog), but pinning it removes the search-path
--    lookup at each call and follows the trigger functions' rule.

CREATE OR REPLACE FUNCTION public.user_media_replaced() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.media_intent (id, scope, kind, paths, ready_at)
  VALUES (gen_random_uuid()::text, 'profile:' || OLD.id, 'cleanup', ARRAY[
    CASE WHEN OLD.image IS DISTINCT FROM NEW.image THEN OLD.image END,
    CASE WHEN OLD.image_original IS DISTINCT FROM NEW.image_original THEN OLD.image_original END,
    CASE WHEN OLD.banner_image IS DISTINCT FROM NEW.banner_image THEN OLD.banner_image END,
    CASE WHEN OLD.banner_image_original IS DISTINCT FROM NEW.banner_image_original THEN OLD.banner_image_original END
  ], date_trunc('milliseconds', clock_timestamp()));
  RETURN NULL;
END;
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.user_media_deleted() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.media_intent (id, scope, kind, paths, ready_at)
  VALUES (gen_random_uuid()::text, 'profile:' || OLD.id, 'cleanup',
    ARRAY[OLD.image, OLD.image_original, OLD.banner_image, OLD.banner_image_original],
    date_trunc('milliseconds', clock_timestamp()));
  RETURN OLD;
END;
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.link_card_media_replaced() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.media_intent (id, scope, kind, paths, ready_at)
  VALUES (gen_random_uuid()::text, 'link:' || OLD.url, 'cleanup',
    ARRAY[OLD.image_media_path], date_trunc('milliseconds', clock_timestamp()));
  RETURN NULL;
END;
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.post_attachment_media_deleted() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.media_intent (id, scope, kind, paths, ready_at)
  VALUES (gen_random_uuid()::text, 'post:' || OLD.post_id, 'cleanup',
    ARRAY[OLD.media_path], date_trunc('milliseconds', clock_timestamp()));
  RETURN OLD;
END;
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.game_cover_replaced() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.media_intent (id, scope, kind, paths, ready_at)
  VALUES (gen_random_uuid()::text, 'catalog', 'cleanup',
    ARRAY[OLD.cover_media_path], date_trunc('milliseconds', clock_timestamp()));
  RETURN NULL;
END;
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.stream_video_cleanup() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.video_cleanup (video_id, stream_uid, next_attempt_at)
  VALUES (NEW.id, NEW.stream_uid, date_trunc('milliseconds', clock_timestamp()))
  ON CONFLICT (video_id) DO UPDATE
    SET stream_uid = coalesce(excluded.stream_uid, public.video_cleanup.stream_uid),
        next_attempt_at = date_trunc('milliseconds', clock_timestamp());
  UPDATE public.video SET upload_url = NULL WHERE id = NEW.id;
  RETURN NULL;
END;
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.message_attachment_media_deleted() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.media_intent (id, scope, kind, paths, ready_at)
  VALUES (gen_random_uuid()::text, 'message:' || OLD.message_id, 'cleanup',
    ARRAY[OLD.media_path], date_trunc('milliseconds', clock_timestamp()));
  RETURN OLD;
END;
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.mytuums_search_fold(value text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
STRICT
SET search_path = ''
AS $$
  select translate(
    casefold(public.unaccent('public.unaccent'::regdictionary, value)),
    'ς',
    'σ'
  )
$$;
