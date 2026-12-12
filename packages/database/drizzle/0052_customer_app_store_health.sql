CREATE TABLE `CustomerAppStoreHealth` (
	`appId` text NOT NULL,
	`store` text NOT NULL,
	`country` text NOT NULL,
	`status` text DEFAULT 'unknown' NOT NULL,
	`version` text,
	`ratingX100` integer,
	`ratingCount` integer DEFAULT 0 NOT NULL,
	`lastCheckedAt` integer,
	`lastSuccessAt` integer,
	`lastError` text,
	PRIMARY KEY(`appId`, `store`),
	FOREIGN KEY (`appId`) REFERENCES `CustomerApp`(`id`) ON UPDATE cascade ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `CustomerAppStoreReview` (
	`id` text PRIMARY KEY NOT NULL,
	`appId` text NOT NULL,
	`store` text NOT NULL,
	`externalId` text NOT NULL,
	`rating` integer NOT NULL,
	`title` text,
	`body` text NOT NULL,
	`appVersion` text,
	`reviewedAt` integer NOT NULL,
	FOREIGN KEY (`appId`) REFERENCES `CustomerApp`(`id`) ON UPDATE cascade ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `CustomerAppStoreReview_app_store_external_key` ON `CustomerAppStoreReview` (`appId`,`store`,`externalId`);--> statement-breakpoint
CREATE INDEX `CustomerAppStoreReview_appId_reviewedAt_idx` ON `CustomerAppStoreReview` (`appId`,`reviewedAt`);--> statement-breakpoint
CREATE TABLE `CustomerAppTap` (
	`appId` text NOT NULL,
	`placement` text NOT NULL,
	`store` text NOT NULL,
	`day` text NOT NULL,
	`count` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`appId`, `placement`, `store`, `day`),
	FOREIGN KEY (`appId`) REFERENCES `CustomerApp`(`id`) ON UPDATE cascade ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `CustomerAppTap_day_idx` ON `CustomerAppTap` (`day`);--> statement-breakpoint
ALTER TABLE `CustomerApp` ADD `inviteSettings` text;