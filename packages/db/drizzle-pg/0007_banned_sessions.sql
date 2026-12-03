-- Better Auth checks a ban before it inserts a session, so a ban landing in
-- between left the person logged in. The row lock makes one of the two wait:
-- either the ban sees this session and deletes it, or this insert sees the ban.
CREATE FUNCTION public.refuse_banned_session()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  PERFORM 1 FROM public."user" WHERE id = NEW.user_id FOR SHARE;
  IF EXISTS (
    SELECT 1 FROM public."user"
    WHERE id = NEW.user_id AND banned
      AND (ban_expires IS NULL OR ban_expires > clock_timestamp())
  ) THEN
    RAISE EXCEPTION 'banned_session' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint

CREATE TRIGGER session_refuse_banned BEFORE INSERT ON public.session
FOR EACH ROW EXECUTE FUNCTION public.refuse_banned_session();
