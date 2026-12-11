CREATE TABLE `SiteEvent` (
	`id` text PRIMARY KEY NOT NULL,
	`organizationId` text NOT NULL,
	`slug` text NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`title` text NOT NULL,
	`description` text,
	`imageUrl` text,
	`linkUrl` text,
	`linkLabel` text,
	`startLocal` text NOT NULL,
	`endLocal` text NOT NULL,
	`timezone` text NOT NULL,
	`recurrence` text DEFAULT '{"frequency":"none"}' NOT NULL,
	`exceptions` text DEFAULT '{"skipped":[],"moved":[]}' NOT NULL,
	`sourceId` text,
	`sourceKey` text,
	`createdAt` integer NOT NULL,
	`updatedAt` integer NOT NULL,
	FOREIGN KEY (`organizationId`) REFERENCES `Organization`(`id`) ON UPDATE cascade ON DELETE cascade,
	FOREIGN KEY (`sourceId`) REFERENCES `SiteEventCalendarSource`(`id`) ON UPDATE cascade ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `SiteEvent_sourceId_sourceKey_key` ON `SiteEvent` (`sourceId`,`sourceKey`) WHERE "SiteEvent"."sourceId" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `SiteEvent_organizationId_slug_key` ON `SiteEvent` (`organizationId`,`slug`);--> statement-breakpoint
CREATE INDEX `SiteEvent_organizationId_status_idx` ON `SiteEvent` (`organizationId`,`status`);--> statement-breakpoint
CREATE TABLE `SiteEventCalendarSource` (
	`id` text PRIMARY KEY NOT NULL,
	`organizationId` text NOT NULL,
	`label` text NOT NULL,
	`urlEncrypted` text NOT NULL,
	`urlHint` text NOT NULL,
	`timezone` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`lastError` text,
	`lastSyncedAt` integer,
	`nextSyncAt` integer,
	`createdById` text,
	`createdAt` integer NOT NULL,
	`updatedAt` integer NOT NULL,
	FOREIGN KEY (`organizationId`) REFERENCES `Organization`(`id`) ON UPDATE cascade ON DELETE cascade,
	FOREIGN KEY (`createdById`) REFERENCES `User`(`id`) ON UPDATE cascade ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `SiteEventCalendarSource_organizationId_idx` ON `SiteEventCalendarSource` (`organizationId`);--> statement-breakpoint
CREATE INDEX `SiteEventCalendarSource_nextSyncAt_idx` ON `SiteEventCalendarSource` (`nextSyncAt`);--> statement-breakpoint
INSERT INTO "ConfigFlag" ("id", "key", "value", "level", "organizationId", "userId", "createdAt", "updatedAt")
SELECT lower(hex(randomblob(12))), 'website.events', 'false', 'system', NULL, NULL, CAST(strftime('%s','now') AS INTEGER) * 1000, CAST(strftime('%s','now') AS INTEGER) * 1000
WHERE NOT EXISTS (SELECT 1 FROM "ConfigFlag" WHERE "key" = 'website.events' AND "level" = 'system');
