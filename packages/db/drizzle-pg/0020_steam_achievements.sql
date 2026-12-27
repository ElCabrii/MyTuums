-- The consent to Steam achievements. drizzle-kit generated the columns and the check; the triggers are
-- hand-written: both of 0017 again, now that the consent is one of the settings Gaming must learn.
ALTER TABLE "user_gaming_account" ADD COLUMN "achievements_consented_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "user_gaming_account" ADD COLUMN "achievements_consent_version" text;--> statement-breakpoint
ALTER TABLE "user_gaming_account" ADD CONSTRAINT "user_gaming_account_achievements" CHECK (("user_gaming_account"."achievements_consented_at" is null) = ("user_gaming_account"."achievements_consent_version" is null) and ("user_gaming_account"."achievements_consented_at" is null or "user_gaming_account"."provider" = 'steam'));
--> statement-breakpoint

DROP TRIGGER user_gaming_account_revision ON public.user_gaming_account;
--> statement-breakpoint

CREATE TRIGGER user_gaming_account_revision
BEFORE UPDATE ON public.user_gaming_account
FOR EACH ROW
WHEN (NEW.revision < OLD.revision
  OR NEW.public_stats_profile IS DISTINCT FROM OLD.public_stats_profile
  OR NEW.show_library IS DISTINCT FROM OLD.show_library
  OR NEW.achievements_consented_at IS DISTINCT FROM OLD.achievements_consented_at)
EXECUTE FUNCTION public.user_gaming_account_revision();
--> statement-breakpoint

-- As in 0017 but for `syncAchievements`, which is always there: Gaming takes a missing one for
-- "unchanged", and a withdrawal must reach it as `false`.
CREATE OR REPLACE FUNCTION public.user_gaming_account_synced() RETURNS trigger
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
    jsonb_build_object('publicProfile', NEW.public_stats_profile, 'syncLibrary', true,
      'syncAchievements', NEW.achievements_consented_at IS NOT NULL))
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
