CREATE TABLE `voice_usage_days` (
	`day` text NOT NULL,
	`scope_key` text NOT NULL,
	`calls` integer DEFAULT 0 NOT NULL,
	`seconds` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`day`, `scope_key`)
);
