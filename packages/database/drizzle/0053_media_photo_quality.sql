ALTER TABLE `OrganizationMediaAsset` ADD `qualityScore` integer;--> statement-breakpoint
ALTER TABLE `OrganizationMediaAsset` ADD `qualityIssues` text;--> statement-breakpoint
ALTER TABLE `OrganizationMediaAsset` ADD `qualityAttempts` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `OrganizationMediaAsset` ADD `analyzedAt` integer;--> statement-breakpoint
ALTER TABLE `OrganizationMediaAsset` ADD `qualityClaimedAt` integer;--> statement-breakpoint
CREATE INDEX `OrganizationMediaAsset_organizationId_analyzedAt_idx` ON `OrganizationMediaAsset` (`organizationId`,`analyzedAt`);--> statement-breakpoint
INSERT INTO "ConfigFlag" ("id", "key", "value", "level", "organizationId", "userId", "createdAt", "updatedAt")
SELECT lower(hex(randomblob(12))), 'media.photo_quality', 'false', 'system', NULL, NULL, CAST(strftime('%s','now') AS INTEGER) * 1000, CAST(strftime('%s','now') AS INTEGER) * 1000
WHERE NOT EXISTS (SELECT 1 FROM "ConfigFlag" WHERE "key" = 'media.photo_quality' AND "level" = 'system');
