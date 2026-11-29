CREATE TABLE `ir_pdf_source_absence` (
	`tdnet_id` text PRIMARY KEY NOT NULL,
	`first_seen_at` text NOT NULL,
	`last_seen_at` text NOT NULL,
	`last_seen_date` text NOT NULL,
	`observed_days` integer NOT NULL,
	`resolved_at` text
);
