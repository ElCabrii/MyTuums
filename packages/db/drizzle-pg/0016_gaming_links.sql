CREATE TABLE "gaming_link_attempt" (
	"link_id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"session_id" text NOT NULL,
	"provider" text NOT NULL,
	"state_hash" text NOT NULL,
	"provider_code_verifier" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"expires_at" timestamp (3) with time zone NOT NULL,
	"commit_before" timestamp (3) with time zone,
	CONSTRAINT "gaming_link_attempt_state_hash_unique" UNIQUE("state_hash"),
	CONSTRAINT "gaming_link_attempt_provider" CHECK ("gaming_link_attempt"."provider" in ('steam', 'riot')),
	CONSTRAINT "gaming_link_attempt_status" CHECK ("gaming_link_attempt"."status" in ('pending', 'verifying', 'abandoned'))
);
--> statement-breakpoint
CREATE TABLE "gaming_sync_intent" (
	"link_id" text PRIMARY KEY NOT NULL,
	"desired_state" text NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"lease_until" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gaming_sync_intent_state" CHECK ("gaming_sync_intent"."desired_state" in ('active', 'paused', 'unlinked')),
	CONSTRAINT "gaming_sync_intent_revision" CHECK ("gaming_sync_intent"."revision" >= 0),
	CONSTRAINT "gaming_sync_intent_attempts" CHECK ("gaming_sync_intent"."attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "user_gaming_account" (
	"link_id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"provider" text NOT NULL,
	"display_name" text NOT NULL,
	"visibility" text DEFAULT 'only_me' NOT NULL,
	"show_ranks" boolean DEFAULT true NOT NULL,
	"show_library" boolean DEFAULT false NOT NULL,
	"show_matches" boolean DEFAULT false NOT NULL,
	"public_stats_profile" boolean DEFAULT false NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"consented_at" timestamp (3) with time zone NOT NULL,
	"consent_version" text NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_gaming_account_provider" CHECK ("user_gaming_account"."provider" in ('steam', 'riot')),
	CONSTRAINT "user_gaming_account_visibility" CHECK ("user_gaming_account"."visibility" in ('everyone', 'followers', 'only_me')),
	CONSTRAINT "user_gaming_account_revision" CHECK ("user_gaming_account"."revision" >= 1)
);
--> statement-breakpoint
ALTER TABLE "gaming_link_attempt" ADD CONSTRAINT "gaming_link_attempt_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gaming_link_attempt" ADD CONSTRAINT "gaming_link_attempt_session_id_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."session"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_gaming_account" ADD CONSTRAINT "user_gaming_account_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "gaming_link_attempt_exp_idx" ON "gaming_link_attempt" USING btree ("expires_at","link_id");--> statement-breakpoint
CREATE INDEX "gaming_link_attempt_user_idx" ON "gaming_link_attempt" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "gaming_link_attempt_session_idx" ON "gaming_link_attempt" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "gaming_sync_intent_due_idx" ON "gaming_sync_intent" USING btree ("next_attempt_at","link_id");--> statement-breakpoint
CREATE INDEX "user_gaming_account_user_idx" ON "user_gaming_account" USING btree ("user_id","created_at","link_id");