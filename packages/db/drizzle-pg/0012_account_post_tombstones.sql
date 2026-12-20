-- Deleting an account keeps other people's replies (owner decision, 2026-12-20).
--
-- A post of the deleted account that other accounts replied to, at any depth,
-- becomes a tombstone: author_id NULL, empty content, deleted_at set (the
-- "deleted post" the readers already know), no media, likes, reposts,
-- bookmarks, edit history or notifications. Every other post of the account is
-- deleted with its reply subtree, which is what the author_id cascade did.
-- Tombstones left with no reply are removed, so none outlives its thread.
--
-- It is a BEFORE DELETE trigger so the admin deletion and the grace-period
-- purge share one behaviour. It runs before the foreign-key cascade, which
-- then finds only the posts this function chose not to keep.
CREATE FUNCTION public.user_posts_tombstoned() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  kept text[];
  parents text[];
BEGIN
  -- Posts of this account with a reply by someone else: the parents of every
  -- other-authored child, then each ancestor of those, narrowed to the account.
  WITH RECURSIVE keep(id) AS (
    SELECT p.parent_id
    FROM public.post p
    JOIN public.post parent ON parent.id = p.parent_id
    WHERE parent.author_id = OLD.id AND p.author_id IS DISTINCT FROM OLD.id
    UNION
    SELECT up.parent_id
    FROM public.post up
    JOIN keep ON up.id = keep.id
    WHERE up.parent_id IS NOT NULL
  )
  SELECT array_agg(p.id) INTO kept
  FROM public.post p
  JOIN keep ON keep.id = p.id
  WHERE p.author_id = OLD.id;

  IF kept IS NOT NULL THEN
    DELETE FROM public.notification WHERE post_id = ANY (kept);
    DELETE FROM public.post_like WHERE post_id = ANY (kept);
    DELETE FROM public.post_repost WHERE post_id = ANY (kept);
    DELETE FROM public.post_bookmark WHERE post_id = ANY (kept);
    DELETE FROM public.post_edit WHERE post_id = ANY (kept);
    -- The same release the author's own delete does: retire the Stream video,
    -- then drop the attachments (their triggers record the storage cleanup).
    DELETE FROM public.video_submission
    WHERE video_id IN (SELECT id FROM public.video WHERE post_id = ANY (kept));
    UPDATE public.video
    SET state = 'deleted', playback_width = NULL, playback_height = NULL,
        playback_duration_seconds = NULL, playback_caption_language = NULL
    WHERE post_id = ANY (kept);
    DELETE FROM public.post_attachment WHERE post_id = ANY (kept);
    UPDATE public.post
    SET author_id = NULL, content = '', deleted_at = coalesce(deleted_at, clock_timestamp()),
        removed_at = NULL, removed_by = NULL, removed_reason = NULL,
        edited_at = NULL, quoted_post_id = NULL, is_private = false
    WHERE id = ANY (kept);
  END IF;

  -- Everything else the account wrote goes, with the replies under it; the
  -- parents of what went are where a tombstone may have lost its last reply.
  WITH gone AS (
    DELETE FROM public.post WHERE author_id = OLD.id RETURNING parent_id
  )
  SELECT array_agg(DISTINCT parent_id) INTO parents FROM gone WHERE parent_id IS NOT NULL;

  WHILE parents IS NOT NULL LOOP
    WITH orphan AS (
      DELETE FROM public.post t
      WHERE t.id = ANY (parents) AND t.author_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM public.post c WHERE c.parent_id = t.id)
      RETURNING t.parent_id
    )
    SELECT array_agg(DISTINCT parent_id) INTO parents FROM orphan WHERE parent_id IS NOT NULL;
  END LOOP;

  RETURN OLD;
END;
$$;
--> statement-breakpoint

CREATE TRIGGER user_posts_tombstoned
BEFORE DELETE ON public."user"
FOR EACH ROW
EXECUTE FUNCTION public.user_posts_tombstoned();
