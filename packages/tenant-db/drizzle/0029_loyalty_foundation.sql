CREATE TABLE `loyalty_accounts` (
	`customer_id` text PRIMARY KEY NOT NULL,
	`balance` integer DEFAULT 0 NOT NULL,
	`lifetime_earned` integer DEFAULT 0 NOT NULL,
	`updated_at` integer DEFAULT (cast(strftime('%s', 'now') as integer) * 1000) NOT NULL,
	FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "chk_loyalty_accounts_balance" CHECK("loyalty_accounts"."balance" >= 0)
);
--> statement-breakpoint
CREATE INDEX `idx_loyalty_accounts_balance` ON `loyalty_accounts` (`balance`);--> statement-breakpoint
CREATE TABLE `loyalty_ledger` (
	`id` text PRIMARY KEY NOT NULL,
	`customer_id` text NOT NULL,
	`type` text NOT NULL,
	`points` integer NOT NULL,
	`balance_after` integer NOT NULL,
	`reason` text,
	`idempotency_key` text NOT NULL,
	`actor` text NOT NULL,
	`created_at` integer DEFAULT (cast(strftime('%s', 'now') as integer) * 1000) NOT NULL,
	FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "chk_loyalty_ledger_points" CHECK("loyalty_ledger"."points" <> 0),
	CONSTRAINT "chk_loyalty_ledger_type" CHECK("loyalty_ledger"."type" IN ('adjustment'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_loyalty_ledger_idempotency` ON `loyalty_ledger` (`idempotency_key`);--> statement-breakpoint
CREATE INDEX `idx_loyalty_ledger_customer` ON `loyalty_ledger` (`customer_id`,`created_at`,`id`);--> statement-breakpoint
CREATE TABLE `loyalty_program` (
	`id` text PRIMARY KEY DEFAULT 'default' NOT NULL,
	`status` text DEFAULT 'paused' NOT NULL,
	`unit_label` text DEFAULT 'points' NOT NULL,
	`updated_at` integer DEFAULT (cast(strftime('%s', 'now') as integer) * 1000) NOT NULL,
	`updated_by` text,
	CONSTRAINT "chk_loyalty_program_singleton" CHECK("loyalty_program"."id" = 'default'),
	CONSTRAINT "chk_loyalty_program_status" CHECK("loyalty_program"."status" IN ('paused', 'active')),
	CONSTRAINT "chk_loyalty_program_unit" CHECK("loyalty_program"."unit_label" IN ('points', 'stars'))
);
