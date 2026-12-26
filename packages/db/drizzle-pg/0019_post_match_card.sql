-- The Riot match a post shows. drizzle-kit generated the table; the two triggers are hand-written.
CREATE TABLE "post_match_card" (
	"post_id" text PRIMARY KEY NOT NULL,
	"link_id" text NOT NULL,
	"version" smallint NOT NULL,
	"game" text NOT NULL,
	"match_id" text NOT NULL,
	"match_started_at" timestamp (3) with time zone NOT NULL,
	"card" jsonb NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "post_match_card_game" CHECK ("post_match_card"."game" in ('lol', 'tft'))
);
--> statement-breakpoint
ALTER TABLE "post_match_card" ADD CONSTRAINT "post_match_card_post_id_post_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."post"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_match_card" ADD CONSTRAINT "post_match_card_link_id_user_gaming_account_link_id_fk" FOREIGN KEY ("link_id") REFERENCES "public"."user_gaming_account"("link_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "post_match_card_link_idx" ON "post_match_card" USING btree ("link_id");--> statement-breakpoint
CREATE INDEX "post_match_card_started_idx" ON "post_match_card" USING btree ("match_started_at");--> statement-breakpoint

-- What was posted is what people saw: a card is written once and only ever deleted.
CREATE FUNCTION public.post_match_card_immutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'post_match_card_immutable' USING ERRCODE = 'check_violation';
END;
$$;
--> statement-breakpoint

CREATE TRIGGER post_match_card_immutable
BEFORE UPDATE ON public.post_match_card
FOR EACH ROW EXECUTE FUNCTION public.post_match_card_immutable();
--> statement-breakpoint

-- A deleted post stays as a tombstone, so no cascade reaches its card. `deleted_at` is what every
-- tombstone sets: the author's own delete and `user_posts_tombstoned` (0012). A moderator's removal
-- sets `removed_at`, can be undone, and keeps the card, as it keeps the attachments.
CREATE FUNCTION public.post_match_card_released() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  DELETE FROM public.post_match_card WHERE post_id = NEW.id;
  RETURN NULL;
END;
$$;
--> statement-breakpoint

CREATE TRIGGER post_match_card_released
AFTER UPDATE OF deleted_at ON public.post
FOR EACH ROW
WHEN (NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL)
EXECUTE FUNCTION public.post_match_card_released();
