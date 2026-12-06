CREATE TABLE "account" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" text NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp (3) with time zone,
	"refresh_token_expires_at" timestamp (3) with time zone,
	"scope" text,
	"password" text,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "passkey" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text,
	"public_key" text NOT NULL,
	"user_id" text NOT NULL,
	"credential_id" text NOT NULL,
	"counter" integer NOT NULL,
	"device_type" text NOT NULL,
	"backed_up" boolean NOT NULL,
	"transports" text,
	"created_at" timestamp (3) with time zone,
	"aaguid" text
);
--> statement-breakpoint
CREATE TABLE "session" (
	"id" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp (3) with time zone NOT NULL,
	"token" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"user_id" text NOT NULL,
	"impersonated_by" text,
	CONSTRAINT "session_token_unique" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "two_factor" (
	"id" text PRIMARY KEY NOT NULL,
	"secret" text NOT NULL,
	"backup_codes" text NOT NULL,
	"user_id" text NOT NULL,
	"verified" boolean DEFAULT true,
	"failed_verification_count" integer DEFAULT 0,
	"locked_until" timestamp (3) with time zone
);
--> statement-breakpoint
CREATE TABLE "user" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"username" text,
	"display_username" text,
	"role" text,
	"banned" boolean DEFAULT false,
	"ban_reason" text,
	"ban_expires" timestamp (3) with time zone,
	"two_factor_enabled" boolean DEFAULT false,
	"last_login_method" text,
	"date_of_birth" timestamp (3) with time zone,
	"bio" text,
	"banner_image" text,
	"image_original" text,
	"banner_image_original" text,
	"theme_preference" text,
	"locale_preference" text,
	"legal_accepted_at" timestamp (3) with time zone,
	"legal_version" text,
	"is_private" boolean DEFAULT false,
	CONSTRAINT "user_email_unique" UNIQUE("email"),
	CONSTRAINT "user_username_unique" UNIQUE("username")
);
--> statement-breakpoint
CREATE TABLE "verification" (
	"id" text PRIMARY KEY NOT NULL,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp (3) with time zone NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "appeal" (
	"id" text PRIMARY KEY NOT NULL,
	"action_id" text NOT NULL,
	"appellant_id" text NOT NULL,
	"token_nonce" text NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"reviewed_by" text,
	"review_note" text,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"reviewed_at" timestamp (3) with time zone,
	CONSTRAINT "appeal_token_nonce_unique" UNIQUE("token_nonce"),
	CONSTRAINT "appeal_status" CHECK ("appeal"."status" in ('open', 'upheld', 'overturned', 'reversed', 'superseded', 'withdrawn'))
);
--> statement-breakpoint
CREATE TABLE "conversation" (
	"id" text PRIMARY KEY NOT NULL,
	"user_a_id" text,
	"user_b_id" text,
	"kind" text DEFAULT 'direct' NOT NULL,
	"name" text,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"last_message_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversation_pair_ordered" CHECK (("conversation"."kind" = 'direct' and "conversation"."user_a_id" is not null and "conversation"."user_b_id" is not null and "conversation"."user_a_id" < "conversation"."user_b_id" and "conversation"."name" is null) or ("conversation"."kind" = 'group' and "conversation"."user_a_id" is null and "conversation"."user_b_id" is null and "conversation"."name" is not null and length(trim("conversation"."name")) between 1 and 80))
);
--> statement-breakpoint
CREATE TABLE "conversation_participant" (
	"conversation_id" text NOT NULL,
	"user_id" text NOT NULL,
	"status" text NOT NULL,
	"membership" text DEFAULT 'joined' NOT NULL,
	"invited_by" text,
	"invited_at" timestamp (3) with time zone,
	"departed_at" timestamp (3) with time zone,
	"last_read_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversation_participant_conversation_id_user_id_pk" PRIMARY KEY("conversation_id","user_id"),
	CONSTRAINT "conversation_participant_status" CHECK ("conversation_participant"."status" in ('pending', 'active', 'hidden'))
);
--> statement-breakpoint
CREATE TABLE "feed_rank_snapshot" (
	"id" text PRIMARY KEY NOT NULL,
	"viewer_id" text NOT NULL,
	"scope" text NOT NULL,
	"q" text,
	"game_slug" text,
	"game_hashtag_key" text,
	"items" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"has_interests" boolean DEFAULT false NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "feed_rank_snapshot_scope" CHECK ("feed_rank_snapshot"."scope" in ('global', 'following', 'discover'))
);
--> statement-breakpoint
CREATE TABLE "follow" (
	"follower_id" text NOT NULL,
	"following_id" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "follow_follower_id_following_id_pk" PRIMARY KEY("follower_id","following_id"),
	CONSTRAINT "follow_not_self" CHECK ("follow"."follower_id" <> "follow"."following_id")
);
--> statement-breakpoint
CREATE TABLE "follow_request" (
	"requester_id" text NOT NULL,
	"target_id" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "follow_request_requester_id_target_id_pk" PRIMARY KEY("requester_id","target_id"),
	CONSTRAINT "follow_request_not_self" CHECK ("follow_request"."requester_id" <> "follow_request"."target_id")
);
--> statement-breakpoint
CREATE TABLE "game" (
	"igdb_id" integer PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"hashtag_key" text NOT NULL,
	"name" text NOT NULL,
	"summary" text,
	"cover_media_path" text,
	"cover_image_id" text,
	"first_release_year" integer,
	"genres" text[] DEFAULT '{}' NOT NULL,
	"platforms" text[] DEFAULT '{}' NOT NULL,
	"popularity_rank" integer,
	"favorite_count" integer DEFAULT 0 NOT NULL,
	"hype_count" integer DEFAULT 0 NOT NULL,
	"first_release_date" integer,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "game_slug_unique" UNIQUE("slug"),
	CONSTRAINT "game_hashtag_key_unique" UNIQUE("hashtag_key")
);
--> statement-breakpoint
CREATE TABLE "game_catalog_lease" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"lease_until" timestamp (3) with time zone,
	"last_synced_at" timestamp (3) with time zone,
	CONSTRAINT "game_catalog_lease_singleton" CHECK ("game_catalog_lease"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "game_favorite" (
	"game_id" integer NOT NULL,
	"user_id" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "game_favorite_game_id_user_id_pk" PRIMARY KEY("game_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "game_summary_translation" (
	"game_id" integer NOT NULL,
	"locale" text NOT NULL,
	"source_summary" text NOT NULL,
	"summary" text NOT NULL,
	CONSTRAINT "game_summary_translation_game_id_locale_pk" PRIMARY KEY("game_id","locale")
);
--> statement-breakpoint
CREATE TABLE "job_intent" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"entity_id" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"dispatched_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "job_intent_kind" CHECK ("job_intent"."kind" in ('video', 'game-sync', 'maintenance'))
);
--> statement-breakpoint
CREATE TABLE "link_card" (
	"id" text PRIMARY KEY NOT NULL,
	"url" text NOT NULL,
	"domain" text,
	"title" text,
	"description" text,
	"image_media_path" text,
	"fetched_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"purged_at" timestamp (3) with time zone,
	"purged_by" text,
	"purged_reason" text,
	CONSTRAINT "link_card_title" CHECK (("link_card"."title" is null and "link_card"."domain" is null) or ("link_card"."title" is not null and "link_card"."domain" is not null))
);
--> statement-breakpoint
CREATE TABLE "media_intent" (
	"id" text PRIMARY KEY NOT NULL,
	"scope" text NOT NULL,
	"kind" text NOT NULL,
	"paths" text[] NOT NULL,
	"ready_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "media_intent_kind" CHECK ("media_intent"."kind" in ('upload', 'cleanup'))
);
--> statement-breakpoint
CREATE TABLE "message" (
	"id" text PRIMARY KEY NOT NULL,
	"conversation_id" text NOT NULL,
	"sender_id" text NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp (3) with time zone,
	CONSTRAINT "message_body_length" CHECK (length(trim("message"."body")) <= 2000)
);
--> statement-breakpoint
CREATE TABLE "message_attachment" (
	"id" text PRIMARY KEY NOT NULL,
	"message_id" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"kind" text NOT NULL,
	"media_path" text NOT NULL,
	"content_type" text NOT NULL,
	"video_id" text,
	"byte_size" integer NOT NULL,
	"width" integer,
	"height" integer,
	"duration_ms" integer,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "message_attachment_kind" CHECK ("message_attachment"."kind" in ('image', 'voice', 'video')),
	CONSTRAINT "message_attachment_media_size" CHECK ("message_attachment"."byte_size" > 0)
);
--> statement-breakpoint
CREATE TABLE "moderation_action" (
	"id" text PRIMARY KEY NOT NULL,
	"action" text NOT NULL,
	"actor_id" text,
	"target_type" text NOT NULL,
	"target_id" text NOT NULL,
	"reason" text,
	"note" text,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "moderation_action_action" CHECK ("moderation_action"."action" in ('post_removed', 'post_restored', 'user_suspended', 'user_unsuspended', 'user_banned', 'user_unbanned', 'role_changed', 'case_resolved', 'appeal_resolved')),
	CONSTRAINT "moderation_action_target_type" CHECK ("moderation_action"."target_type" in ('post', 'user'))
);
--> statement-breakpoint
CREATE TABLE "moderation_email" (
	"sequence" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "moderation_email_sequence_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"id" text NOT NULL,
	"source_id" text NOT NULL,
	"user_id" text NOT NULL,
	"locale" text NOT NULL,
	"content" jsonb NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"lease_id" text,
	"lease_until" timestamp (3) with time zone,
	"failed_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp (3) with time zone DEFAULT now() + interval '1 day' NOT NULL,
	CONSTRAINT "moderation_email_id_unique" UNIQUE("id"),
	CONSTRAINT "moderation_email_locale" CHECK ("moderation_email"."locale" in ('en', 'fr')),
	CONSTRAINT "moderation_email_attempts" CHECK ("moderation_email"."attempts" >= 0),
	CONSTRAINT "moderation_email_lease" CHECK (("moderation_email"."lease_id" is null) = ("moderation_email"."lease_until" is null))
);
--> statement-breakpoint
CREATE TABLE "notification" (
	"id" text PRIMARY KEY NOT NULL,
	"recipient_id" text NOT NULL,
	"actor_id" text,
	"type" text NOT NULL,
	"post_id" text,
	"action_id" text,
	"video_id" text,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_type" CHECK ("notification"."type" in ('like', 'reply', 'repost', 'quote', 'follow', 'follow_request', 'moderation', 'video_failed')),
	CONSTRAINT "notification_post_ref" CHECK (("notification"."type" in ('like', 'reply', 'repost', 'quote')) = ("notification"."post_id" is not null)),
	CONSTRAINT "notification_action_ref" CHECK (("notification"."type" = 'moderation') = ("notification"."action_id" is not null)),
	CONSTRAINT "notification_video_ref" CHECK (("notification"."type" = 'video_failed') = ("notification"."video_id" is not null)),
	CONSTRAINT "notification_video_actor" CHECK ("notification"."type" <> 'video_failed' or "notification"."actor_id" is null),
	CONSTRAINT "notification_not_self" CHECK ("notification"."actor_id" is null or "notification"."actor_id" <> "notification"."recipient_id")
);
--> statement-breakpoint
CREATE TABLE "notification_last_seen" (
	"recipient_id" text PRIMARY KEY NOT NULL,
	"seen_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "post" (
	"id" text PRIMARY KEY NOT NULL,
	"author_id" text NOT NULL,
	"content" text NOT NULL,
	"parent_id" text,
	"quoted_post_id" text,
	"removed_at" timestamp (3) with time zone,
	"removed_by" text,
	"removed_reason" text,
	"deleted_at" timestamp (3) with time zone,
	"edited_at" timestamp (3) with time zone,
	"is_private" boolean DEFAULT false NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "post_attachment" (
	"id" text PRIMARY KEY NOT NULL,
	"post_id" text NOT NULL,
	"position" integer NOT NULL,
	"media_path" text NOT NULL,
	"content_type" text NOT NULL,
	"video_id" text,
	"byte_size" integer NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "post_attachment_position" CHECK ("post_attachment"."position" >= 0),
	CONSTRAINT "post_attachment_byte_size" CHECK ("post_attachment"."byte_size" > 0),
	CONSTRAINT "post_attachment_dimensions" CHECK ("post_attachment"."width" > 0 and "post_attachment"."height" > 0),
	CONSTRAINT "post_attachment_content_type" CHECK (("post_attachment"."video_id" is null and "post_attachment"."content_type" in ('image/png', 'image/jpeg', 'image/webp', 'image/gif')) or ("post_attachment"."video_id" is not null and "post_attachment"."content_type" = 'application/vnd.apple.mpegurl' and "post_attachment"."position" = 0))
);
--> statement-breakpoint
CREATE TABLE "post_bookmark" (
	"post_id" text NOT NULL,
	"user_id" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "post_bookmark_post_id_user_id_pk" PRIMARY KEY("post_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "post_edit" (
	"id" text PRIMARY KEY NOT NULL,
	"post_id" text NOT NULL,
	"content" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "post_like" (
	"post_id" text NOT NULL,
	"user_id" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "post_like_post_id_user_id_pk" PRIMARY KEY("post_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "post_repost" (
	"post_id" text NOT NULL,
	"user_id" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "post_repost_post_id_user_id_pk" PRIMARY KEY("post_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "push_delivery" (
	"subscription_id" text NOT NULL,
	"notification_id" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"lease" text,
	CONSTRAINT "push_delivery_subscription_id_notification_id_pk" PRIMARY KEY("subscription_id","notification_id")
);
--> statement-breakpoint
CREATE TABLE "push_subscription" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"session_id" text NOT NULL,
	"endpoint" text NOT NULL,
	"application_server_key" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "report" (
	"reporter_id" text NOT NULL,
	"target_type" text NOT NULL,
	"target_id" text NOT NULL,
	"reason" text NOT NULL,
	"snapshot_text" text,
	"snapshot_json" jsonb,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp (3) with time zone,
	"resolved_by" text,
	"resolved_outcome" text,
	"resolution_note" text,
	CONSTRAINT "report_reporter_id_target_type_target_id_pk" PRIMARY KEY("reporter_id","target_type","target_id"),
	CONSTRAINT "report_target_type" CHECK ("report"."target_type" in ('post', 'user', 'message')),
	CONSTRAINT "report_reason" CHECK ("report"."reason" in ('spam', 'harassment', 'hate_speech', 'misinformation', 'self_harm', 'illegal_content', 'nsfw', 'impersonation', 'underage')),
	CONSTRAINT "report_not_self" CHECK ("report"."reporter_id" <> "report"."target_id")
);
--> statement-breakpoint
CREATE TABLE "user_badge" (
	"user_id" text NOT NULL,
	"badge" text NOT NULL,
	"earned_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_badge_user_id_badge_pk" PRIMARY KEY("user_id","badge"),
	CONSTRAINT "user_badge_badge" CHECK ("user_badge"."badge" in ('popular', 'rising_star', 'star', 'superstar', 'supernova', 'noticed', 'trendy', 'big', 'exploding', 'giant', 'founder', 'super_early_access', 'early_access'))
);
--> statement-breakpoint
CREATE TABLE "user_block" (
	"blocker_id" text NOT NULL,
	"blocked_id" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_block_blocker_id_blocked_id_pk" PRIMARY KEY("blocker_id","blocked_id"),
	CONSTRAINT "user_block_not_self" CHECK ("user_block"."blocker_id" <> "user_block"."blocked_id")
);
--> statement-breakpoint
CREATE TABLE "video" (
	"id" text PRIMARY KEY NOT NULL,
	"author_id" text,
	"post_id" text,
	"state" text DEFAULT 'uploading' NOT NULL,
	"byte_size" integer NOT NULL,
	"stream_creator_id" text NOT NULL,
	"stream_uid" text,
	"upload_url" text,
	"playback_width" integer,
	"playback_height" integer,
	"playback_duration_seconds" double precision,
	"playback_caption_language" text,
	"expires_at" timestamp (3) with time zone NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "video_state" CHECK ("video"."state" in ('uploading', 'uploaded', 'queued', 'processing', 'ready', 'published', 'failed', 'cancelled', 'deleted')),
	CONSTRAINT "video_byte_size" CHECK ("video"."byte_size" > 0 and "video"."byte_size" <= 500000000),
	CONSTRAINT "video_ready_metadata" CHECK ("video"."state" not in ('ready', 'published') or ("video"."stream_uid" is not null
        and coalesce("video"."playback_width" > 0, false)
        and coalesce("video"."playback_height" > 0, false)
        and coalesce("video"."playback_duration_seconds" > 0 and "video"."playback_duration_seconds" <= 300, false)))
);
--> statement-breakpoint
CREATE TABLE "video_cleanup" (
	"video_id" text PRIMARY KEY NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"stream_uid" text
);
--> statement-breakpoint
CREATE TABLE "video_submission" (
	"video_id" text PRIMARY KEY NOT NULL,
	"author_id" text NOT NULL,
	"post_id" text NOT NULL,
	"content" text NOT NULL,
	"parent_id" text,
	"quoted_post_id" text,
	"is_private" boolean NOT NULL,
	"caption" text,
	"caption_language" text,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "video_submission_target" CHECK ("video_submission"."parent_id" is null or "video_submission"."quoted_post_id" is null)
);
--> statement-breakpoint
ALTER TABLE "account" ADD CONSTRAINT "account_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "passkey" ADD CONSTRAINT "passkey_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "two_factor" ADD CONSTRAINT "two_factor_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appeal" ADD CONSTRAINT "appeal_action_id_moderation_action_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."moderation_action"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appeal" ADD CONSTRAINT "appeal_appellant_id_user_id_fk" FOREIGN KEY ("appellant_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appeal" ADD CONSTRAINT "appeal_reviewed_by_user_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation" ADD CONSTRAINT "conversation_user_a_id_user_id_fk" FOREIGN KEY ("user_a_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation" ADD CONSTRAINT "conversation_user_b_id_user_id_fk" FOREIGN KEY ("user_b_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_participant" ADD CONSTRAINT "conversation_participant_conversation_id_conversation_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_participant" ADD CONSTRAINT "conversation_participant_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feed_rank_snapshot" ADD CONSTRAINT "feed_rank_snapshot_viewer_id_user_id_fk" FOREIGN KEY ("viewer_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "follow" ADD CONSTRAINT "follow_follower_id_user_id_fk" FOREIGN KEY ("follower_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "follow" ADD CONSTRAINT "follow_following_id_user_id_fk" FOREIGN KEY ("following_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "follow_request" ADD CONSTRAINT "follow_request_requester_id_user_id_fk" FOREIGN KEY ("requester_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "follow_request" ADD CONSTRAINT "follow_request_target_id_user_id_fk" FOREIGN KEY ("target_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game_favorite" ADD CONSTRAINT "game_favorite_game_id_game_igdb_id_fk" FOREIGN KEY ("game_id") REFERENCES "public"."game"("igdb_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game_favorite" ADD CONSTRAINT "game_favorite_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game_summary_translation" ADD CONSTRAINT "game_summary_translation_game_id_game_igdb_id_fk" FOREIGN KEY ("game_id") REFERENCES "public"."game"("igdb_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "link_card" ADD CONSTRAINT "link_card_purged_by_user_id_fk" FOREIGN KEY ("purged_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message" ADD CONSTRAINT "message_conversation_id_conversation_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversation"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message" ADD CONSTRAINT "message_sender_id_user_id_fk" FOREIGN KEY ("sender_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_attachment" ADD CONSTRAINT "message_attachment_message_id_message_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."message"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_attachment" ADD CONSTRAINT "message_attachment_video_id_video_id_fk" FOREIGN KEY ("video_id") REFERENCES "public"."video"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "moderation_action" ADD CONSTRAINT "moderation_action_actor_id_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "moderation_email" ADD CONSTRAINT "moderation_email_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_recipient_id_user_id_fk" FOREIGN KEY ("recipient_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_actor_id_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_post_id_post_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."post"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification" ADD CONSTRAINT "notification_action_id_moderation_action_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."moderation_action"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_last_seen" ADD CONSTRAINT "notification_last_seen_recipient_id_user_id_fk" FOREIGN KEY ("recipient_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post" ADD CONSTRAINT "post_author_id_user_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post" ADD CONSTRAINT "post_parent_id_post_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."post"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post" ADD CONSTRAINT "post_removed_by_user_id_fk" FOREIGN KEY ("removed_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_attachment" ADD CONSTRAINT "post_attachment_post_id_post_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."post"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_attachment" ADD CONSTRAINT "post_attachment_video_id_video_id_fk" FOREIGN KEY ("video_id") REFERENCES "public"."video"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_bookmark" ADD CONSTRAINT "post_bookmark_post_id_post_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."post"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_bookmark" ADD CONSTRAINT "post_bookmark_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_edit" ADD CONSTRAINT "post_edit_post_id_post_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."post"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_like" ADD CONSTRAINT "post_like_post_id_post_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."post"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_like" ADD CONSTRAINT "post_like_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_repost" ADD CONSTRAINT "post_repost_post_id_post_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."post"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "post_repost" ADD CONSTRAINT "post_repost_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_delivery" ADD CONSTRAINT "push_delivery_subscription_id_push_subscription_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."push_subscription"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_delivery" ADD CONSTRAINT "push_delivery_notification_id_notification_id_fk" FOREIGN KEY ("notification_id") REFERENCES "public"."notification"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_subscription" ADD CONSTRAINT "push_subscription_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_subscription" ADD CONSTRAINT "push_subscription_session_id_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."session"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "report" ADD CONSTRAINT "report_reporter_id_user_id_fk" FOREIGN KEY ("reporter_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "report" ADD CONSTRAINT "report_resolved_by_user_id_fk" FOREIGN KEY ("resolved_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_badge" ADD CONSTRAINT "user_badge_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_block" ADD CONSTRAINT "user_block_blocker_id_user_id_fk" FOREIGN KEY ("blocker_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_block" ADD CONSTRAINT "user_block_blocked_id_user_id_fk" FOREIGN KEY ("blocked_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "video" ADD CONSTRAINT "video_author_id_user_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "video" ADD CONSTRAINT "video_post_id_post_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."post"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "video_submission" ADD CONSTRAINT "video_submission_video_id_video_id_fk" FOREIGN KEY ("video_id") REFERENCES "public"."video"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "video_submission" ADD CONSTRAINT "video_submission_author_id_user_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_userId_idx" ON "account" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "account_provider_account_unique" ON "account" USING btree ("provider_id","account_id");--> statement-breakpoint
CREATE INDEX "passkey_userId_idx" ON "passkey" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "passkey_credentialID_idx" ON "passkey" USING btree ("credential_id");--> statement-breakpoint
CREATE INDEX "session_userId_idx" ON "session" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "twoFactor_secret_idx" ON "two_factor" USING btree ("secret");--> statement-breakpoint
CREATE INDEX "twoFactor_userId_idx" ON "two_factor" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "verification_identifier_idx" ON "verification" USING btree ("identifier");--> statement-breakpoint
CREATE INDEX "appeal_open_idx" ON "appeal" USING btree ("status","created_at") WHERE "appeal"."status" = 'open';--> statement-breakpoint
CREATE UNIQUE INDEX "appeal_action_idx" ON "appeal" USING btree ("action_id");--> statement-breakpoint
CREATE INDEX "appeal_appellant_idx" ON "appeal" USING btree ("appellant_id");--> statement-breakpoint
CREATE INDEX "appeal_reviewed_by_idx" ON "appeal" USING btree ("reviewed_by");--> statement-breakpoint
CREATE UNIQUE INDEX "conversation_pair_unique" ON "conversation" USING btree ("user_a_id","user_b_id");--> statement-breakpoint
CREATE INDEX "conversation_user_b_idx" ON "conversation" USING btree ("user_b_id");--> statement-breakpoint
CREATE INDEX "conversation_participant_user_idx" ON "conversation_participant" USING btree ("user_id","status","conversation_id");--> statement-breakpoint
CREATE INDEX "conversation_participant_inviter_idx" ON "conversation_participant" USING btree ("invited_by","invited_at");--> statement-breakpoint
CREATE INDEX "feed_rank_snapshot_viewer_expires_idx" ON "feed_rank_snapshot" USING btree ("viewer_id","expires_at");--> statement-breakpoint
CREATE INDEX "feed_rank_snapshot_expires_idx" ON "feed_rank_snapshot" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "follow_following_created_idx" ON "follow" USING btree ("following_id","created_at","follower_id");--> statement-breakpoint
CREATE INDEX "follow_follower_created_idx" ON "follow" USING btree ("follower_id","created_at","following_id");--> statement-breakpoint
CREATE INDEX "follow_request_target_created_idx" ON "follow_request" USING btree ("target_id","created_at","requester_id");--> statement-breakpoint
CREATE INDEX "follow_request_requester_created_idx" ON "follow_request" USING btree ("requester_id","created_at","target_id");--> statement-breakpoint
CREATE INDEX "game_popularity_idx" ON "game" USING btree (coalesce("popularity_rank", 2147483647),"igdb_id");--> statement-breakpoint
CREATE INDEX "game_year_idx" ON "game" USING btree (coalesce("first_release_year", 0),"igdb_id");--> statement-breakpoint
CREATE INDEX "game_name_idx" ON "game" USING btree ("name","igdb_id");--> statement-breakpoint
CREATE INDEX "game_favorite_count_idx" ON "game" USING btree ("favorite_count","igdb_id");--> statement-breakpoint
CREATE INDEX "game_hype_idx" ON "game" USING btree ("hype_count","igdb_id");--> statement-breakpoint
CREATE INDEX "game_favorite_user_created_idx" ON "game_favorite" USING btree ("user_id","created_at","game_id");--> statement-breakpoint
CREATE INDEX "job_intent_due_idx" ON "job_intent" USING btree ("dispatched_at","next_attempt_at");--> statement-breakpoint
CREATE UNIQUE INDEX "link_card_url_key" ON "link_card" USING btree ("url");--> statement-breakpoint
CREATE INDEX "link_card_purged_by_idx" ON "link_card" USING btree ("purged_by");--> statement-breakpoint
CREATE INDEX "media_intent_ready_idx" ON "media_intent" USING btree ("ready_at");--> statement-breakpoint
CREATE INDEX "media_intent_scope_ready_idx" ON "media_intent" USING btree ("scope","ready_at");--> statement-breakpoint
CREATE UNIQUE INDEX "media_intent_post_upload_key" ON "media_intent" USING btree ("scope") WHERE "media_intent"."kind" = 'upload' and "media_intent"."scope" like 'post:%';--> statement-breakpoint
CREATE INDEX "message_conversation_created_idx" ON "message" USING btree ("conversation_id","created_at","id");--> statement-breakpoint
CREATE INDEX "message_sender_idx" ON "message" USING btree ("sender_id");--> statement-breakpoint
CREATE UNIQUE INDEX "message_attachment_position_idx" ON "message_attachment" USING btree ("message_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "message_attachment_media_path_idx" ON "message_attachment" USING btree ("media_path");--> statement-breakpoint
CREATE UNIQUE INDEX "message_attachment_video_idx" ON "message_attachment" USING btree ("video_id");--> statement-breakpoint
CREATE INDEX "moderation_action_created_idx" ON "moderation_action" USING btree ("created_at","id");--> statement-breakpoint
CREATE INDEX "moderation_action_target_idx" ON "moderation_action" USING btree ("target_type","target_id","created_at");--> statement-breakpoint
CREATE INDEX "moderation_action_actor_idx" ON "moderation_action" USING btree ("actor_id");--> statement-breakpoint
CREATE UNIQUE INDEX "moderation_email_source_user_unique" ON "moderation_email" USING btree ("source_id","user_id");--> statement-breakpoint
CREATE INDEX "moderation_email_due_idx" ON "moderation_email" USING btree ("failed_at","next_attempt_at");--> statement-breakpoint
CREATE INDEX "moderation_email_expiry_idx" ON "moderation_email" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "moderation_email_user_sequence_idx" ON "moderation_email" USING btree ("user_id","sequence");--> statement-breakpoint
CREATE UNIQUE INDEX "notification_video_idx" ON "notification" USING btree ("video_id");--> statement-breakpoint
CREATE INDEX "notification_recipient_created_idx" ON "notification" USING btree ("recipient_id","created_at","id");--> statement-breakpoint
CREATE INDEX "notification_actor_idx" ON "notification" USING btree ("actor_id");--> statement-breakpoint
CREATE INDEX "notification_post_idx" ON "notification" USING btree ("post_id");--> statement-breakpoint
CREATE INDEX "notification_action_idx" ON "notification" USING btree ("action_id");--> statement-breakpoint
CREATE INDEX "post_created_idx" ON "post" USING btree ("created_at","id") WHERE "post"."parent_id" is null;--> statement-breakpoint
CREATE INDEX "post_author_created_idx" ON "post" USING btree ("author_id","created_at","id");--> statement-breakpoint
CREATE INDEX "post_parent_created_idx" ON "post" USING btree ("parent_id","created_at","id");--> statement-breakpoint
CREATE INDEX "post_removed_by_idx" ON "post" USING btree ("removed_by");--> statement-breakpoint
CREATE UNIQUE INDEX "post_attachment_position_idx" ON "post_attachment" USING btree ("post_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "post_attachment_media_path_idx" ON "post_attachment" USING btree ("media_path");--> statement-breakpoint
CREATE UNIQUE INDEX "post_attachment_video_idx" ON "post_attachment" USING btree ("video_id");--> statement-breakpoint
CREATE INDEX "post_bookmark_user_created_idx" ON "post_bookmark" USING btree ("user_id","created_at","post_id");--> statement-breakpoint
CREATE INDEX "post_edit_post_created_idx" ON "post_edit" USING btree ("post_id","created_at","id");--> statement-breakpoint
CREATE INDEX "post_like_user_created_idx" ON "post_like" USING btree ("user_id","created_at","post_id");--> statement-breakpoint
CREATE INDEX "post_repost_created_idx" ON "post_repost" USING btree ("created_at","post_id","user_id");--> statement-breakpoint
CREATE INDEX "post_repost_user_created_idx" ON "post_repost" USING btree ("user_id","created_at","post_id");--> statement-breakpoint
CREATE INDEX "push_delivery_due_idx" ON "push_delivery" USING btree ("next_attempt_at");--> statement-breakpoint
CREATE INDEX "push_delivery_notification_idx" ON "push_delivery" USING btree ("notification_id");--> statement-breakpoint
CREATE UNIQUE INDEX "push_subscription_endpoint_idx" ON "push_subscription" USING btree ("endpoint");--> statement-breakpoint
CREATE UNIQUE INDEX "push_subscription_session_idx" ON "push_subscription" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "push_subscription_user_idx" ON "push_subscription" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "report_open_idx" ON "report" USING btree ("created_at","target_type","target_id") WHERE "report"."resolved_at" is null;--> statement-breakpoint
CREATE INDEX "report_target_idx" ON "report" USING btree ("target_type","target_id","created_at");--> statement-breakpoint
CREATE INDEX "report_resolved_by_idx" ON "report" USING btree ("resolved_by");--> statement-breakpoint
CREATE INDEX "user_block_blocked_idx" ON "user_block" USING btree ("blocked_id");--> statement-breakpoint
CREATE UNIQUE INDEX "video_post_idx" ON "video" USING btree ("post_id");--> statement-breakpoint
CREATE UNIQUE INDEX "video_stream_uid_idx" ON "video" USING btree ("stream_uid");--> statement-breakpoint
CREATE INDEX "video_state_expiry_idx" ON "video" USING btree ("state","expires_at");--> statement-breakpoint
CREATE INDEX "video_author_created_idx" ON "video" USING btree ("author_id","created_at","id");--> statement-breakpoint
CREATE INDEX "video_cleanup_next_attempt_idx" ON "video_cleanup" USING btree ("next_attempt_at");--> statement-breakpoint
CREATE UNIQUE INDEX "video_submission_post_idx" ON "video_submission" USING btree ("post_id");--> statement-breakpoint
CREATE INDEX "video_submission_author_idx" ON "video_submission" USING btree ("author_id","created_at");