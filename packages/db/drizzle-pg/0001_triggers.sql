-- The 13 database triggers docs/postgres-design.md keeps, translated from the
-- D1 triggers in drizzle-d1/. Behaviour is the same; what changes is the
-- mechanism, not the rule.
--
-- Every function pins `search_path` to the empty string and names `public.`
-- explicitly, so a caller's search_path cannot redirect a trigger's writes
-- (the standard hardening in the Postgres docs).
--
-- Dropped on purpose (design's "Drop" column):
--   user_delete_post_tree    -> post.parent_id is ON DELETE CASCADE now
--   game_favorite_move_count -> a favorite is keyed by its game; it never moves
--   link_card_media_deleted  -> nothing deletes link_card rows in production
--   game_cover_deleted       -> nothing deletes game rows in production
--   stream_video_deleted     -> nothing deletes live video rows; the only
--                               deleter is the cleanup job, which already
--                               refuses rows the trigger's WHEN excludes
-- The first was replaced by a foreign-key action. The last four were checked
-- against the code before dropping: only the test harness's truncation and the
-- video cleanup job delete those rows, and neither needs a cleanup intent.

-- Merged from D1's user_normalize_handle_insert + user_normalize_handle_update:
-- one BEFORE trigger can do what two AFTER triggers needed on SQLite. A null
-- username is left alone exactly as before.
CREATE FUNCTION public.normalize_user_handle() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.username IS NOT NULL THEN
    NEW.username := lower(NEW.username);
    NEW.display_username := lower(NEW.username);
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint

CREATE TRIGGER user_normalize_handle
BEFORE INSERT OR UPDATE OF username, display_username ON public."user"
FOR EACH ROW EXECUTE FUNCTION public.normalize_user_handle();
--> statement-breakpoint

-- Favourite counts, including account cascades. Two triggers as before; one
-- function branches on TG_OP because the two halves differ in one line.
CREATE FUNCTION public.game_favorite_count() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE public.game SET favorite_count = favorite_count + 1 WHERE igdb_id = NEW.game_id;
  ELSE
    UPDATE public.game SET favorite_count = favorite_count - 1 WHERE igdb_id = OLD.game_id;
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint

CREATE TRIGGER game_favorite_insert_count
AFTER INSERT ON public.game_favorite
FOR EACH ROW EXECUTE FUNCTION public.game_favorite_count();
--> statement-breakpoint

CREATE TRIGGER game_favorite_delete_count
AFTER DELETE ON public.game_favorite
FOR EACH ROW EXECUTE FUNCTION public.game_favorite_count();
--> statement-breakpoint

-- Profile media replacement. `json_array(...)` becomes an ARRAY[...] with the
-- same null slots for the columns that did not change.
CREATE FUNCTION public.user_media_replaced() RETURNS trigger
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
  ], clock_timestamp());
  RETURN NULL;
END;
$$;
--> statement-breakpoint

CREATE TRIGGER user_media_replaced
AFTER UPDATE OF image, image_original, banner_image, banner_image_original ON public."user"
FOR EACH ROW
WHEN ((OLD.image IS DISTINCT FROM NEW.image AND OLD.image LIKE '/media/%')
  OR (OLD.image_original IS DISTINCT FROM NEW.image_original AND OLD.image_original LIKE '/media/%')
  OR (OLD.banner_image IS DISTINCT FROM NEW.banner_image AND OLD.banner_image LIKE '/media/%')
  OR (OLD.banner_image_original IS DISTINCT FROM NEW.banner_image_original AND OLD.banner_image_original LIKE '/media/%'))
EXECUTE FUNCTION public.user_media_replaced();
--> statement-breakpoint

-- Profile deletion.
CREATE FUNCTION public.user_media_deleted() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.media_intent (id, scope, kind, paths, ready_at)
  VALUES (gen_random_uuid()::text, 'profile:' || OLD.id, 'cleanup',
    ARRAY[OLD.image, OLD.image_original, OLD.banner_image, OLD.banner_image_original],
    clock_timestamp());
  RETURN OLD;
END;
$$;
--> statement-breakpoint

CREATE TRIGGER user_media_deleted
BEFORE DELETE ON public."user"
FOR EACH ROW
WHEN (OLD.image LIKE '/media/%' OR OLD.image_original LIKE '/media/%'
  OR OLD.banner_image LIKE '/media/%' OR OLD.banner_image_original LIKE '/media/%')
EXECUTE FUNCTION public.user_media_deleted();
--> statement-breakpoint

-- Link-card image replaced.
CREATE FUNCTION public.link_card_media_replaced() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.media_intent (id, scope, kind, paths, ready_at)
  VALUES (gen_random_uuid()::text, 'link:' || OLD.url, 'cleanup',
    ARRAY[OLD.image_media_path], clock_timestamp());
  RETURN NULL;
END;
$$;
--> statement-breakpoint

CREATE TRIGGER link_card_media_replaced
AFTER UPDATE OF image_media_path ON public.link_card
FOR EACH ROW
WHEN (OLD.image_media_path IS DISTINCT FROM NEW.image_media_path AND OLD.image_media_path IS NOT NULL)
EXECUTE FUNCTION public.link_card_media_replaced();
--> statement-breakpoint

-- Post image deleted with its attachment. Video attachments own no object of
-- their own, so the video branch is excluded exactly as before.
CREATE FUNCTION public.post_attachment_media_deleted() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.media_intent (id, scope, kind, paths, ready_at)
  VALUES (gen_random_uuid()::text, 'post:' || OLD.post_id, 'cleanup',
    ARRAY[OLD.media_path], clock_timestamp());
  RETURN OLD;
END;
$$;
--> statement-breakpoint

CREATE TRIGGER post_attachment_media_deleted
BEFORE DELETE ON public.post_attachment
FOR EACH ROW
WHEN (OLD.video_id IS NULL)
EXECUTE FUNCTION public.post_attachment_media_deleted();
--> statement-breakpoint

-- Game cover replaced.
CREATE FUNCTION public.game_cover_replaced() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.media_intent (id, scope, kind, paths, ready_at)
  VALUES (gen_random_uuid()::text, 'catalog', 'cleanup',
    ARRAY[OLD.cover_media_path], clock_timestamp());
  RETURN NULL;
END;
$$;
--> statement-breakpoint

CREATE TRIGGER game_cover_replaced
AFTER UPDATE OF cover_media_path ON public.game
FOR EACH ROW
WHEN (OLD.cover_media_path IS DISTINCT FROM NEW.cover_media_path AND OLD.cover_media_path IS NOT NULL)
EXECUTE FUNCTION public.game_cover_replaced();
--> statement-breakpoint

-- Stream video became collectable: no author, a terminal state, or losing an
-- existing post reference. A message video has no post_id to begin with, so
-- only the loss of a real reference counts (the 0010/0018 D1 refinement).
-- `video_cleanup.video_id` is the key now, so the upsert targets it and the
-- prefix column is gone.
CREATE FUNCTION public.stream_video_cleanup() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.video_cleanup (video_id, stream_uid, next_attempt_at)
  VALUES (NEW.id, NEW.stream_uid, clock_timestamp())
  ON CONFLICT (video_id) DO UPDATE
    SET stream_uid = coalesce(excluded.stream_uid, public.video_cleanup.stream_uid),
        next_attempt_at = clock_timestamp();
  UPDATE public.video SET upload_url = NULL WHERE id = NEW.id;
  RETURN NULL;
END;
$$;
--> statement-breakpoint

CREATE TRIGGER stream_video_cleanup
AFTER UPDATE OF state, author_id, post_id ON public.video
FOR EACH ROW
WHEN (NEW.stream_creator_id IS NOT NULL AND (
  NEW.author_id IS NULL OR NEW.state IN ('failed', 'cancelled', 'deleted')
  OR (OLD.state = 'published' AND OLD.post_id IS NOT NULL AND NEW.post_id IS NULL)
))
EXECUTE FUNCTION public.stream_video_cleanup();
--> statement-breakpoint

-- Message media deleted with its message or its sender's account. A tombstoned
-- message keeps its rows; this fires only on a real row delete.
CREATE FUNCTION public.message_attachment_media_deleted() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.media_intent (id, scope, kind, paths, ready_at)
  VALUES (gen_random_uuid()::text, 'message:' || OLD.message_id, 'cleanup',
    ARRAY[OLD.media_path], clock_timestamp());
  RETURN OLD;
END;
$$;
--> statement-breakpoint

CREATE TRIGGER message_attachment_media_deleted
BEFORE DELETE ON public.message_attachment
FOR EACH ROW
WHEN (OLD.kind IN ('image', 'voice'))
EXECUTE FUNCTION public.message_attachment_media_deleted();
--> statement-breakpoint

-- A deleted message attachment retires its Stream video through the same
-- terminal state the cleanup job acts on.
CREATE FUNCTION public.message_attachment_video_deleted() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  UPDATE public.video SET state = 'deleted', upload_url = NULL WHERE id = OLD.video_id;
  RETURN OLD;
END;
$$;
--> statement-breakpoint

CREATE TRIGGER message_attachment_video_deleted
BEFORE DELETE ON public.message_attachment
FOR EACH ROW
WHEN (OLD.video_id IS NOT NULL)
EXECUTE FUNCTION public.message_attachment_video_deleted();
--> statement-breakpoint

-- Enqueue push deliveries inside the notification's own insert. No backfill:
-- only browsers already opted in and holding an unexpired session qualify.
CREATE FUNCTION public.notification_enqueue_push() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.push_delivery (subscription_id, notification_id)
  SELECT subscription.id, NEW.id
  FROM public.push_subscription AS subscription
  JOIN public.session ON session.id = subscription.session_id
  WHERE subscription.user_id = NEW.recipient_id
    AND session.expires_at > clock_timestamp();
  RETURN NULL;
END;
$$;
--> statement-breakpoint

CREATE TRIGGER notification_enqueue_push
AFTER INSERT ON public.notification
FOR EACH ROW EXECUTE FUNCTION public.notification_enqueue_push();
--> statement-breakpoint

-- Message text is immutable; sender deletion changes only the tombstone.
CREATE FUNCTION public.message_content_immutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.body IS DISTINCT FROM OLD.body THEN
    RAISE EXCEPTION 'Message content is immutable';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint

CREATE TRIGGER message_content_immutable
BEFORE UPDATE OF body ON public.message
FOR EACH ROW EXECUTE FUNCTION public.message_content_immutable();
