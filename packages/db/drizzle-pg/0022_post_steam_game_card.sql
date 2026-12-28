-- The Steam game a post shows. drizzle-kit generated the table; the three triggers are hand-written.
CREATE TABLE "post_steam_game_card" (
	"post_id" text PRIMARY KEY NOT NULL,
	"link_id" text NOT NULL,
	"app_id" integer NOT NULL,
	"name" text NOT NULL,
	"igdb_id" integer,
	"playtime_minutes" integer NOT NULL,
	"achievements_unlocked" integer,
	"achievements_total" integer,
	"captured_at" timestamp (3) with time zone NOT NULL,
	"consent_version" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "post_steam_game_card_achievements" CHECK (("post_steam_game_card"."achievements_unlocked" is null) = ("post_steam_game_card"."achievements_total" is null) and ("post_steam_game_card"."achievements_total" is null or ("post_steam_game_card"."achievements_total" > 0 and "post_steam_game_card"."achievements_unlocked" between 0 and "post_steam_game_card"."achievements_total")))
);
--> statement-breakpoint
ALTER TABLE "post_steam_game_card" ADD CONSTRAINT "post_steam_game_card_post_id_post_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."post"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_steam_game_card" ADD CONSTRAINT "post_steam_game_card_link_id_user_gaming_account_link_id_fk" FOREIGN KEY ("link_id") REFERENCES "public"."user_gaming_account"("link_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "post_steam_game_card_link_idx" ON "post_steam_game_card" USING btree ("link_id");--> statement-breakpoint

-- What was posted is what people saw. The one change allowed takes the achievement counts away.
CREATE FUNCTION public.post_steam_game_card_immutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.achievements_unlocked IS NULL AND NEW.achievements_total IS NULL
    AND to_jsonb(NEW) - '{achievements_unlocked,achievements_total}'::text[]
      = to_jsonb(OLD) - '{achievements_unlocked,achievements_total}'::text[] THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'post_steam_game_card_immutable' USING ERRCODE = 'check_violation';
END;
$$;
--> statement-breakpoint

CREATE TRIGGER post_steam_game_card_immutable
BEFORE UPDATE ON public.post_steam_game_card
FOR EACH ROW EXECUTE FUNCTION public.post_steam_game_card_immutable();
--> statement-breakpoint

-- As `post_match_card_released` (0019): a tombstone is not deleted, so no cascade reaches its card.
CREATE FUNCTION public.post_steam_game_card_released() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  DELETE FROM public.post_steam_game_card WHERE post_id = NEW.id;
  RETURN NULL;
END;
$$;
--> statement-breakpoint

CREATE TRIGGER post_steam_game_card_released
AFTER UPDATE OF deleted_at ON public.post
FOR EACH ROW
WHEN (NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL)
EXECUTE FUNCTION public.post_steam_game_card_released();
--> statement-breakpoint

-- Turning achievements off withdraws the consent, so the posted counts go in the same transaction.
-- `insertPostSteamGameCard` holds the link FOR SHARE, so no card can be missed here.
CREATE FUNCTION public.post_steam_game_card_achievements_withdrawn() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  UPDATE public.post_steam_game_card
  SET achievements_unlocked = NULL, achievements_total = NULL
  WHERE link_id = NEW.link_id AND achievements_total IS NOT NULL;
  RETURN NULL;
END;
$$;
--> statement-breakpoint

CREATE TRIGGER post_steam_game_card_achievements_withdrawn
AFTER UPDATE OF achievements_consented_at ON public.user_gaming_account
FOR EACH ROW
WHEN (NEW.achievements_consented_at IS NULL AND OLD.achievements_consented_at IS NOT NULL)
EXECUTE FUNCTION public.post_steam_game_card_achievements_withdrawn();
