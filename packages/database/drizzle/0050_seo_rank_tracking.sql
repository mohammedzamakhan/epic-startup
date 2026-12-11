CREATE TABLE `SeoKeyword` (
	`id` text PRIMARY KEY NOT NULL,
	`organizationId` text NOT NULL,
	`phrase` text NOT NULL,
	`locale` text DEFAULT 'en' NOT NULL,
	`isPrimary` integer DEFAULT false NOT NULL,
	`pageRef` text,
	`createdAt` integer NOT NULL,
	`deletedAt` integer,
	FOREIGN KEY (`organizationId`) REFERENCES `Organization`(`id`) ON UPDATE cascade ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `SeoKeyword_organizationId_idx` ON `SeoKeyword` (`organizationId`);--> statement-breakpoint
CREATE UNIQUE INDEX `SeoKeyword_organizationId_phrase_key` ON `SeoKeyword` (`organizationId`,`phrase`) WHERE "SeoKeyword"."deletedAt" IS NULL;--> statement-breakpoint
CREATE TABLE `SeoRankCheck` (
	`id` text PRIMARY KEY NOT NULL,
	`organizationId` text NOT NULL,
	`keywordId` text NOT NULL,
	`checkedAt` integer NOT NULL,
	`status` text DEFAULT 'ok' NOT NULL,
	`reason` text,
	`gridSize` integer DEFAULT 5 NOT NULL,
	`spacingMeters` integer DEFAULT 1000 NOT NULL,
	`averageRank` real,
	`points` text DEFAULT '[]' NOT NULL,
	FOREIGN KEY (`organizationId`) REFERENCES `Organization`(`id`) ON UPDATE cascade ON DELETE cascade,
	FOREIGN KEY (`keywordId`) REFERENCES `SeoKeyword`(`id`) ON UPDATE cascade ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `SeoRankCheck_keywordId_checkedAt_idx` ON `SeoRankCheck` (`keywordId`,`checkedAt`);--> statement-breakpoint
CREATE INDEX `SeoRankCheck_organizationId_idx` ON `SeoRankCheck` (`organizationId`);--> statement-breakpoint
CREATE TABLE `SeoRankSettings` (
	`organizationId` text PRIMARY KEY NOT NULL,
	`latitude` real NOT NULL,
	`longitude` real NOT NULL,
	`businessName` text,
	`updatedAt` integer NOT NULL,
	FOREIGN KEY (`organizationId`) REFERENCES `Organization`(`id`) ON UPDATE cascade ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `SeoUsage` (
	`organizationId` text NOT NULL,
	`month` text NOT NULL,
	`checks` integer DEFAULT 0 NOT NULL,
	`skipped` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`organizationId`, `month`),
	FOREIGN KEY (`organizationId`) REFERENCES `Organization`(`id`) ON UPDATE cascade ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO "ConfigFlag" ("id", "key", "value", "level", "organizationId", "userId", "createdAt", "updatedAt")
SELECT lower(hex(randomblob(12))), 'seo.rank_tracking', 'false', 'system', NULL, NULL, CAST(strftime('%s','now') AS INTEGER) * 1000, CAST(strftime('%s','now') AS INTEGER) * 1000
WHERE NOT EXISTS (SELECT 1 FROM "ConfigFlag" WHERE "key" = 'seo.rank_tracking' AND "level" = 'system');
