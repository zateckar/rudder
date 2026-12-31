CREATE TABLE `writer_transfers` (
	`worker_id` text PRIMARY KEY NOT NULL,
	`application_id` text NOT NULL,
	`previous` text NOT NULL,
	`candidates` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `deployments` ADD `named_volumes` text;