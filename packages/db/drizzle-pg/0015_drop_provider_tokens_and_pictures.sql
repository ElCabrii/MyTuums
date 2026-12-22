-- Google, Discord and Twitch tokens were kept in plain text and nothing reads
-- them after sign-in. New sign-ins no longer store them (packages/auth).
UPDATE "account"
SET "access_token" = NULL,
    "refresh_token" = NULL,
    "id_token" = NULL,
    "access_token_expires_at" = NULL,
    "refresh_token_expires_at" = NULL
WHERE num_nonnulls("access_token", "refresh_token", "id_token", "access_token_expires_at", "refresh_token_expires_at") > 0;--> statement-breakpoint
-- A picture that still points at its provider makes every viewer's browser
-- contact that provider. Uploaded pictures are `/media/` paths and stay.
UPDATE "user" SET "image" = NULL WHERE "image" ~* '^https?://';--> statement-breakpoint
UPDATE "user" SET "banner_image" = NULL WHERE "banner_image" ~* '^https?://';
