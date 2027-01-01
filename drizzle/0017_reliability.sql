CREATE TABLE `worker_config_candidates` (
	`worker_id` text PRIMARY KEY NOT NULL,
	`token` text NOT NULL,
	FOREIGN KEY (`worker_id`) REFERENCES `workers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `alert_events` ADD `delivery_channel_id` text;--> statement-breakpoint
ALTER TABLE `alert_events` ADD `delivery_attempts` integer;--> statement-breakpoint
ALTER TABLE `alert_events` ADD `delivery_due_at` integer;--> statement-breakpoint
CREATE INDEX `alert_events_delivery_idx` ON `alert_events` (delivery_due_at);--> statement-breakpoint
ALTER TABLE `deployments` ADD `plan_snapshot` text;