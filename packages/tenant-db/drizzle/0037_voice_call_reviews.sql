CREATE TABLE `voice_call_reviews` (
	`id` text PRIMARY KEY NOT NULL,
	`call_id` text NOT NULL,
	`reviewer_id` text NOT NULL,
	`verdict` text NOT NULL,
	`reasons` text DEFAULT '[]' NOT NULL,
	`note` text,
	`transcript_offset` integer,
	`created_at` integer DEFAULT (strftime('%s', 'now')) NOT NULL,
	`updated_at` integer DEFAULT (strftime('%s', 'now')) NOT NULL,
	FOREIGN KEY (`call_id`) REFERENCES `voice_calls`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uniq_voice_call_reviews_call_reviewer` ON `voice_call_reviews` (`call_id`,`reviewer_id`);--> statement-breakpoint
CREATE INDEX `idx_voice_call_reviews_verdict` ON `voice_call_reviews` (`verdict`,`updated_at`);