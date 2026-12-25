-- Everything MyTuums-Gaming must learn about a link becomes one
-- `gaming_sync_intent` row, committed with the change itself, whichever path
-- made it: a settings save, an admin action, a sign-in or the account purge.
-- An `unlinked` intent is final: link IDs are never reused, and Gaming refuses
-- an ended one.

-- Gaming ignores a revision it has already seen, so a synced preference may
-- never change without a newer one, and a revision may never go back.
CREATE FUNCTION public.user_gaming_account_revision() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.revision := greatest(NEW.revision, OLD.revision + 1);
  RETURN NEW;
END;
$$;
--> statement-breakpoint

CREATE TRIGGER user_gaming_account_revision
BEFORE UPDATE ON public.user_gaming_account
FOR EACH ROW
WHEN (NEW.revision < OLD.revision
  OR NEW.public_stats_profile IS DISTINCT FROM OLD.public_stats_profile
  OR NEW.show_library IS DISTINCT FROM OLD.show_library)
EXECUTE FUNCTION public.user_gaming_account_revision();
--> statement-breakpoint

-- A new link sends revision 1, so Gaming holds Core's settings from the start
-- and a link published on a banned or closing account starts paused.
CREATE FUNCTION public.user_gaming_account_synced() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  is_paused boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- A ban in flight cannot see this new row, so wait for it and read its
    -- result. An update needs no lock: the ban updates the same row.
    PERFORM 1 FROM public."user" WHERE id = NEW.user_id FOR SHARE;
  END IF;
  SELECT coalesce(banned, false) OR deletion_requested_at IS NOT NULL INTO is_paused
  FROM public."user" WHERE id = NEW.user_id;

  INSERT INTO public.gaming_sync_intent AS intent (link_id, desired_state, revision, payload)
  VALUES (NEW.link_id, CASE WHEN is_paused THEN 'paused' ELSE 'active' END, NEW.revision,
    jsonb_build_object('publicProfile', NEW.public_stats_profile, 'syncLibrary', true))
  ON CONFLICT (link_id) DO UPDATE
    SET desired_state = excluded.desired_state, revision = excluded.revision,
        payload = excluded.payload, attempts = 0, next_attempt_at = now(), lease_until = NULL
    WHERE intent.desired_state <> 'unlinked';

  -- The attempt was given up before this link was published: Gaming will end it.
  IF TG_OP = 'INSERT' AND NOT FOUND THEN
    RAISE EXCEPTION 'gaming_link_ended' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint

CREATE TRIGGER user_gaming_account_insert_synced
AFTER INSERT ON public.user_gaming_account
FOR EACH ROW EXECUTE FUNCTION public.user_gaming_account_synced();
--> statement-breakpoint

CREATE TRIGGER user_gaming_account_update_synced
AFTER UPDATE ON public.user_gaming_account
FOR EACH ROW
WHEN (NEW.revision IS DISTINCT FROM OLD.revision)
EXECUTE FUNCTION public.user_gaming_account_synced();
--> statement-breakpoint

-- Covers an unlink, an admin deletion and the day-30 purge (account cascade).
CREATE FUNCTION public.user_gaming_account_unlinked() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.gaming_sync_intent AS intent (link_id, desired_state, revision)
  VALUES (OLD.link_id, 'unlinked', OLD.revision + 1)
  ON CONFLICT (link_id) DO UPDATE
    SET desired_state = 'unlinked', revision = greatest(excluded.revision, intent.revision + 1),
        payload = '{}'::jsonb, attempts = 0, next_attempt_at = now(), lease_until = NULL;
  RETURN NULL;
END;
$$;
--> statement-breakpoint

CREATE TRIGGER user_gaming_account_unlinked
AFTER DELETE ON public.user_gaming_account
FOR EACH ROW EXECUTE FUNCTION public.user_gaming_account_unlinked();
--> statement-breakpoint

-- A ban, a deletion request, or the end of either. The revision goes up on the
-- link itself, so the update trigger above writes the intent and a late retry
-- of an older state can never undo a pause.
CREATE FUNCTION public.user_gaming_paused() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  UPDATE public.user_gaming_account SET revision = revision + 1 WHERE user_id = NEW.id;
  RETURN NULL;
END;
$$;
--> statement-breakpoint

CREATE TRIGGER user_gaming_paused
AFTER UPDATE OF banned, deletion_requested_at ON public."user"
FOR EACH ROW
WHEN (NEW.banned IS DISTINCT FROM OLD.banned
  OR NEW.deletion_requested_at IS DISTINCT FROM OLD.deletion_requested_at)
EXECUTE FUNCTION public.user_gaming_paused();
--> statement-breakpoint

-- Gaming may have committed a link whose answer never arrived. It cannot commit
-- after `commit_before`, so the undo waits until a minute past that. An intent
-- that already exists comes from a published link, so it is left alone: the
-- publication may have committed too late for the NOT EXISTS below to see it.
CREATE FUNCTION public.gaming_link_attempt_abandoned() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.user_gaming_account WHERE link_id = OLD.link_id) THEN
    INSERT INTO public.gaming_sync_intent (link_id, desired_state, next_attempt_at)
    VALUES (OLD.link_id, 'unlinked', coalesce(OLD.commit_before, now()) + interval '1 minute')
    ON CONFLICT (link_id) DO NOTHING;
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint

CREATE TRIGGER gaming_link_attempt_abandoned
AFTER DELETE ON public.gaming_link_attempt
FOR EACH ROW
WHEN (OLD.status = 'verifying')
EXECUTE FUNCTION public.gaming_link_attempt_abandoned();
