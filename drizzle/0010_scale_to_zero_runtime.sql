CREATE TABLE `application_scale_generations` (
	`id` text PRIMARY KEY NOT NULL,
	`application_id` text NOT NULL,
	`worker_id` text NOT NULL,
	`members` text NOT NULL,
	`phase` text DEFAULT 'warm' NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`armed_bundle` text,
	`proxy_session` text,
	`operation_id` text,
	FOREIGN KEY (`application_id`) REFERENCES `applications`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`worker_id`) REFERENCES `workers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `application_scale_generations_application_idx` ON `application_scale_generations` (`application_id`);--> statement-breakpoint
CREATE TABLE `application_scale_operations` (
	`id` text PRIMARY KEY NOT NULL,
	`generation_id` text NOT NULL,
	`revision` integer NOT NULL,
	`proxy_session` text NOT NULL,
	`action` text NOT NULL,
	`state` text DEFAULT 'accepted' NOT NULL,
	`created_at` integer NOT NULL,
	`finished_at` integer,
	FOREIGN KEY (`generation_id`) REFERENCES `application_scale_generations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `application_scale_operations_revision_idx` ON `application_scale_operations` (`generation_id`,`revision`);