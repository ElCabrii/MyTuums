CREATE TABLE `push_device` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`session_id` text NOT NULL,
	`channel` text NOT NULL,
	`token` text NOT NULL,
	`environment` text,
	`app_build` text NOT NULL,
	`locale` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `session`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "push_device_channel" CHECK("push_device"."channel" in ('fcm', 'apns')),
	CONSTRAINT "push_device_environment" CHECK(("push_device"."channel" = 'apns' and "push_device"."environment" in ('production', 'sandbox')) or ("push_device"."channel" = 'fcm' and "push_device"."environment" is null))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `push_device_token_idx` ON `push_device` (`token`);--> statement-breakpoint
CREATE UNIQUE INDEX `push_device_session_idx` ON `push_device` (`session_id`);--> statement-breakpoint
CREATE INDEX `push_device_user_idx` ON `push_device` (`user_id`);--> statement-breakpoint
CREATE TABLE `push_device_delivery` (
	`device_id` text NOT NULL,
	`notification_id` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`lease` text,
	PRIMARY KEY(`device_id`, `notification_id`),
	FOREIGN KEY (`device_id`) REFERENCES `push_device`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`notification_id`) REFERENCES `notification`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `push_device_delivery_due_idx` ON `push_device_delivery` (`next_attempt_at`);--> statement-breakpoint
CREATE TABLE `push_device_message` (
	`device_id` text NOT NULL,
	`conversation_id` text NOT NULL,
	`message_id` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`lease` text,
	PRIMARY KEY(`device_id`, `conversation_id`),
	FOREIGN KEY (`device_id`) REFERENCES `push_device`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`conversation_id`) REFERENCES `conversation`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`message_id`) REFERENCES `message`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `push_device_message_due_idx` ON `push_device_message` (`next_attempt_at`);